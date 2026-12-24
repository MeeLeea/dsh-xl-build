// Standalone build pipeline: tsc host face -> tsc client face -> tsdown host
// bundle (lib/index.js) -> tsdown client bundle (lib/client.js). Everything
// runs in this one process: the sandboxed session shell denies child spawns
// (EPERM), so neither tsc nor tsdown CLI can be shelled out to here; both
// expose the library APIs used below.
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, dirname, extname, isAbsolute, resolve as resolvePath, sep } from 'node:path'
import ts from 'typescript'
import { transform } from 'lightningcss'
import MagicString from 'magic-string'
import { build } from 'tsdown'

const ROOT = resolvePath(import.meta.dirname, '..')
const ID = 'dsh-xl-build'
const CLIENT_ENTRY = 'client.js'

// Output redirection for confined builds: a sandboxed process cannot write
// pre-existing directories such as lib/, so XL_BUILD_OUT_DIR can point the
// whole pipeline at a fresh directory (tsc outDir leaves, tsdown entries and
// outDir, and the source-rewrite marker all follow). Defaults restore the
// normal lib/ layout; XL_BUILD_TSCONFIG_* swap in alternate tsconfig leaves
// whose outDir matches the redirected root.
const OUT_DIR = process.env.XL_BUILD_OUT_DIR ?? 'lib'
const HOST_TSCONFIG = process.env.XL_BUILD_TSCONFIG_HOST ?? 'tsconfig.host.json'
const CLIENT_TSCONFIG = process.env.XL_BUILD_TSCONFIG_CLIENT ?? 'tsconfig.client.json'

// ---------------------------------------------------------------------------
// tsc faces

/** Compile one tsconfig leaf with the TypeScript API; throw on any diagnostic. */
function compileTsconfig(configPath) {
  const configFile = ts.readConfigFile(configPath, ts.sys.readFile)
  if (configFile.error !== undefined) throw new Error(ts.formatDiagnostics(configFile.error, formatHost))
  const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, dirname(configPath), undefined, configPath)
  if (parsed.errors.length > 0) throw new Error(ts.formatDiagnostics(parsed.errors, formatHost))
  const program = ts.createProgram({ rootNames: parsed.fileNames, options: parsed.options })
  const emitted = program.emit()
  const diagnostics = [...ts.getPreEmitDiagnostics(program), ...emitted.diagnostics]
  if (diagnostics.length > 0) throw new Error(ts.formatDiagnostics(diagnostics, formatHost))
  console.log(`tsc: ${basename(configPath)} -> ${parsed.options.outDir} (${parsed.fileNames.length} files)`)
}

const formatHost = {
  getCanonicalFileName: (fileName) => fileName,
  getCurrentDirectory: () => ROOT,
  getNewLine: () => '\n',
}

// ---------------------------------------------------------------------------
// Client bundle support, ported from deepseek-harness packages/client/tsdown.client.ts
// (the monorepo's shared client bundle recipe) with the repo-tree-only gates
// (input isolation, sourcemap URL rebasing) dropped.

// Specifiers the GUI module table answers at runtime; everything else inlines.
const CLIENT_EXTERNALS = new Set([
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/cordis',
  'zod',
  '@tanstack/react-virtual',
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-dockkit',
])

// Contract layers and pure folds a client bundle may inline (no shared runtime
// identity): same list as the monorepo's INLINE_SAFE.
const INLINE_SAFE = /^(?:@deepseek-ai\/dsh-(?:file-reference|session|llm|tools|brand|deque|output-retention|typert-protocol|util-crypto|util-values|util-workspace-path)(?:\/|$)|@deepseek-ai\/dsh-token-meter\/client$|@deepseek-ai\/dsh-native-command\/types$|@deepseek-ai\/dsh-host-open-in-app\/shared$|@deepseek-ai\/dsh-plugin-manager\/registry$|@deepseek-ai\/dsh-agent-preset-registry\/display$|@deepseek-ai\/dsh-api-workspace-controller\/default-workspace$|@deepseek-ai\/dsh-spill-policy\/notice$)/

// Vendored framework libraries rescoped into @deepseek-ai (no shared identity).
const VENDORED_LIBRARY = /^@deepseek-ai\/(cosmokit|schemastery)(\/|$)/

// Like the monorepo's `coversRequest`, a `<specifier>/client` import is answered by the
// module-table row of `<specifier>` (the GUI strips that suffix when it holds no exact
// row), so both spellings of a requested row stay external.
function isClientExternal(specifier) {
  return CLIENT_EXTERNALS.has(specifier) || CLIENT_EXTERNALS.has(specifier.replace(/\/client$/, ''))
}

// File name of one package-local chunk emitted beside the client entry: the only
// shape the GUI module system registers, downloads and resolves (the monorepo's
// CLIENT_CHUNK_FILE in @deepseek-ai/dsh-client-modules/src/chunks.ts).
const CLIENT_CHUNK_FILE = /^client\.[A-Za-z0-9][A-Za-z0-9._-]*\.js$/

/** Package-local chunks one chunk requires synchronously, by emitted file name. */
function localImports(chunk) {
  return chunk.imports.map((file) => file.replace(/^\.\//u, '')).filter((file) => CLIENT_CHUNK_FILE.test(file))
}

/** Chunks reachable from `start` through synchronous requires, dependencies before dependents. */
function localClosure(chunks, start) {
  const order = []
  const seen = new Set([start])
  const visit = (file) => {
    for (const dependency of localImports(chunks[file] ?? { imports: [] })) {
      if (seen.has(dependency)) continue
      seen.add(dependency)
      visit(dependency)
      order.push(dependency)
    }
  }
  visit(start)
  return order
}

/**
 * Name the client chunks. `client.[name].js` alone breaks down for split points that come from package
 * entry files: every `dist/index.js` chunk is called `dist`, and rolldown's collision suffix lands before
 * the first dot (`client2.dist.js`), which CLIENT_CHUNK_FILE rejects. A chunk therefore takes the name of
 * its last module whose file name says more than `index`, else the name of that module's package, else
 * rolldown's own chunk name; collisions get a `-2`, `-3`, ... suffix inside the name.
 */
function clientChunkFileNames() {
  const used = new Map()
  return (chunk) => {
    const described = (chunk.moduleIds ?? []).map((id) => ({ id, stem: basename(id).replace(/\.[^.]+$/u, '') }))
    const informative = described.findLast((module) => module.stem !== 'index' && module.stem !== 'mod')
    const last = described.at(-1)
    const base = informative?.stem
      ?? (last === undefined ? null : packageName(last.id))
      ?? String(chunk.name)
    const safe = base.replace(/[^A-Za-z0-9._-]+/gu, '-').replace(/^[._-]+/u, '') || 'chunk'
    const count = used.get(safe) ?? 0
    used.set(safe, count + 1)
    return `client.${count === 0 ? safe : `${safe}-${count + 1}`}.js`
  }
}

/** Package name (without scope) of the last `node_modules` segment of an id: `.pnpm/` nesting lists two. */
function packageName(id) {
  const found = [...id.matchAll(/node_modules[\\/]((?:@[^\\/]+[\\/])?[^\\/]+)[\\/]/gu)].at(-1)
  return found === undefined ? null : found[1].replace(/^@[^/\\]+[/\\]/u, '')
}

const CSS_VIRTUAL_PREFIX = '\0dsh-css:'
const GLOBAL_CSS_VIRTUAL_PREFIX = '\0dsh-global-css:'
const INLINE_CSS_VIRTUAL_PREFIX = '\0dsh-inline-css:'
const CSS_VIRTUAL_SUFFIX = '.mjs'
const INLINE_CSS_QUERY = '?inline'

const IMAGE_MEDIA_TYPES = new Map([['.svg', 'image/svg+xml'], ['.png', 'image/png'], ['.webp', 'image/webp']])

/** Path segment separating tsc output from the sources it was emitted from. */
const TYPES_MARKER = `${sep}${OUT_DIR}${sep}types${sep}`

/** Trailing sourcemap reference tsc appends to every emitted module. */
const SOURCEMAP_COMMENT = /\n\/\/# sourceMappingURL=.*\s*$/

/** Emit one plugin-owned style injector and an optional CSS Modules export. */
function styleInjectionModule(fileId, css, classMap) {
  const source = [
    `const css = ${JSON.stringify(css)};`,
    `const tagId = ${JSON.stringify(`${ID}/${basename(fileId)}`)};`,
    'if (typeof document !== \'undefined\' && document.querySelector(\'style[data-plugin-css=\' + JSON.stringify(tagId) + \']\') === null) {',
    '  const tag = document.createElement(\'style\');',
    `  tag.dataset.plugin = ${JSON.stringify(ID)};`,
    '  tag.dataset.pluginCss = tagId;',
    '  tag.textContent = css;',
    '  document.head.appendChild(tag);',
    '}',
  ]
  source.push(classMap === undefined ? 'export {};' : `export default ${JSON.stringify(classMap)};`)
  return source.join('\n')
}

/** Resolve an emitted JS asset import against its source-tree counterpart. */
function sourceAssetPath(source, importer) {
  if (!source.startsWith('.') && !isAbsolute(source)) return createRequire(importer).resolve(source)
  const emitted = resolvePath(dirname(importer), source)
  if (existsSync(emitted)) return emitted
  const boundary = emitted.indexOf(TYPES_MARKER)
  if (boundary < 0) return emitted
  return resolvePath(emitted.slice(0, boundary), 'src', emitted.slice(boundary + TYPES_MARKER.length))
}

/** Chain tsc's emitted maps into the client bundle when lib/types carries them. */
function tscSourceMapPlugin() {
  return {
    name: 'dsh-tsc-sourcemap',
    async load(id) {
      if (!id.includes(TYPES_MARKER) || !id.endsWith('.js') || !existsSync(`${id}.map`)) return null
      const code = await readFile(id, 'utf8')
      const mapPath = `${id}.map`
      const map = JSON.parse(await readFile(mapPath, 'utf8'))
      if (!Array.isArray(map.sources) || map.sources.some((source) => typeof source !== 'string')) {
        throw new Error(`client sourcemap: ${mapPath} has invalid sources`)
      }
      if (
        !Array.isArray(map.sourcesContent)
        || map.sourcesContent.length !== map.sources.length
        || map.sourcesContent.some((source) => typeof source !== 'string')
      ) {
        const sourceRoot = typeof map.sourceRoot === 'string' ? map.sourceRoot : ''
        map.sourcesContent = await Promise.all(map.sources.map(async (source) =>
          await readFile(resolvePath(dirname(mapPath), sourceRoot, source), 'utf8')))
      }
      return { code: code.replace(SOURCEMAP_COMMENT, ''), map }
    },
  }
}

function clientPlugins() {
  return [{
    // Bundle purity gate: platform module-table rows stay external, inline-safe
    // wire layers inline, every other @deepseek-ai value import is a build error.
    name: 'dsh-client-bundle-purity',
    resolveId(source) {
      if (!source.startsWith('@deepseek-ai/')) return null
      if (isClientExternal(source)) return null
      if (VENDORED_LIBRARY.test(source)) return null
      if (INLINE_SAFE.test(source)) return null
      throw new Error(
        `client bundle purity: "${source}" is not a platform client external, a vendored library, or an inline-safe wire layer -`
        + 'cross-plugin value imports are forbidden; collaborate through cordis services instead',
      )
    },
  }, tscSourceMapPlugin(), {
    name: 'dsh-css-modules-inline',
    resolveId(source, importer) {
      if (!source.endsWith('.module.css')) return null
      const abs = importer !== undefined ? sourceAssetPath(source, importer) : source
      return CSS_VIRTUAL_PREFIX + abs + CSS_VIRTUAL_SUFFIX
    },
    async load(virtualId) {
      if (!virtualId.startsWith(CSS_VIRTUAL_PREFIX)) return null
      const fileId = virtualId.slice(CSS_VIRTUAL_PREFIX.length, -CSS_VIRTUAL_SUFFIX.length)
      this.addWatchFile(fileId)
      const source = await readFile(fileId)
      const { code, exports: cssExports } = transform({
        filename: fileId,
        code: source,
        cssModules: { pattern: '[hash]_[local]' },
        minify: true,
      })
      const classMap = {}
      const exportEntries = Object.entries(cssExports ?? {})
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      for (const [local, exp] of exportEntries) classMap[local] = exp.name
      return styleInjectionModule(fileId, code.toString(), classMap)
    },
  }, {
    name: 'dsh-css-text-inline',
    resolveId(source, importer) {
      if (!source.endsWith(`.css${INLINE_CSS_QUERY}`)) return null
      const stylesheet = source.slice(0, -INLINE_CSS_QUERY.length)
      const abs = importer !== undefined ? sourceAssetPath(stylesheet, importer) : stylesheet
      return INLINE_CSS_VIRTUAL_PREFIX + abs + CSS_VIRTUAL_SUFFIX
    },
    async load(virtualId) {
      if (!virtualId.startsWith(INLINE_CSS_VIRTUAL_PREFIX)) return null
      const fileId = virtualId.slice(INLINE_CSS_VIRTUAL_PREFIX.length, -CSS_VIRTUAL_SUFFIX.length)
      this.addWatchFile(fileId)
      const source = await readFile(fileId)
      const { code } = transform({ filename: fileId, code: source, minify: true })
      return `export default ${JSON.stringify(code.toString())};`
    },
  }, {
    name: 'dsh-css-global-inline',
    resolveId(source, importer) {
      if (!source.endsWith('.css') || source.endsWith('.module.css')) return null
      const abs = importer !== undefined ? sourceAssetPath(source, importer) : source
      return GLOBAL_CSS_VIRTUAL_PREFIX + abs + CSS_VIRTUAL_SUFFIX
    },
    async load(virtualId) {
      if (!virtualId.startsWith(GLOBAL_CSS_VIRTUAL_PREFIX)) return null
      const fileId = virtualId.slice(GLOBAL_CSS_VIRTUAL_PREFIX.length, -CSS_VIRTUAL_SUFFIX.length)
      this.addWatchFile(fileId)
      const source = await readFile(fileId)
      const { code } = transform({ filename: fileId, code: source, minify: true })
      return styleInjectionModule(fileId, code.toString())
    },
  }, {
    name: 'dsh-image-inline',
    resolveId(source, importer) {
      if (importer === undefined || !IMAGE_MEDIA_TYPES.has(extname(source))) return null
      return sourceAssetPath(source, importer)
    },
    async load(fileId) {
      const mediaType = IMAGE_MEDIA_TYPES.get(extname(fileId))
      if (mediaType === undefined) return null
      this.addWatchFile(fileId)
      const data = await readFile(fileId)
      return `export default ${JSON.stringify(`data:${mediaType};base64,${data.toString('base64')}`)};`
    },
  }, clientAsyncChunkRequirePlugin()]
}

/**
 * Render package-local dynamic imports for the Client module loader. Rolldown's CJS
 * output turns `import()` of a split chunk into a synchronous `require` inside a
 * resolved promise, which only resolves a chunk a script has already registered;
 * the loader fetches a chunk on demand only through `require.async`, so each such
 * expression becomes one that also names the target's synchronous chunk closure as
 * a parallel download hint.
 */
function clientAsyncChunkRequirePlugin() {
  return {
    name: 'dsh-client-async-chunk-require',
    renderChunk(code, chunk, outputOptions, meta) {
      if (outputOptions.format !== 'cjs') return null
      // The loader keys the entry by its package id, so no chunk can reach it by a relative request.
      const reached = [...chunk.imports, ...chunk.dynamicImports].map((file) => file.replace(/^\.\//u, ''))
      if (!chunk.isEntry && reached.includes(CLIENT_ENTRY)) {
        throw new Error(
          `client bundle: ${chunk.fileName} imports the package entry ${CLIENT_ENTRY}; `
          + 'move the code it shares with the entry into a module that both import',
        )
      }
      const chunks = meta?.chunks ?? {}
      const transformed = new MagicString(code)
      for (const dynamicImport of chunk.dynamicImports) {
        const file = dynamicImport.replace(/^\.\//u, '')
        if (!CLIENT_CHUNK_FILE.test(file)) continue
        const specifier = `./${file}`
        const expression = new RegExp(
          `Promise\\.resolve\\(\\)\\.then\\(\\(\\)\\s*=>\\s*require\\((['"])${specifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\1\\)\\)`,
          'gu',
        )
        const matches = [...code.matchAll(expression)]
        if (matches.length === 0) {
          throw new Error(`client bundle: ${chunk.fileName} dynamically imports ${specifier} without a generated import expression`)
        }
        const preload = localClosure(chunks, file).map((dependency) => `./${dependency}`)
        const call = preload.length === 0
          ? `require.async(${JSON.stringify(specifier)})`
          : `require.async(${JSON.stringify(specifier)}, { deps: ${JSON.stringify(preload)} })`
        for (const match of matches) transformed.overwrite(match.index, match.index + match[0].length, call)
      }
      return transformed.hasChanged()
        ? { code: transformed.toString(), map: transformed.generateMap({ hires: true }) }
        : null
    },
  }
}

// ---------------------------------------------------------------------------
// Pipeline

const mode = process.env.NODE_ENV ?? 'production'

await compileTsconfig(resolvePath(ROOT, HOST_TSCONFIG))
// Generate the global simulation Remote after Host declarations exist and
// before the Client face imports its generated contribution.
await import('./generate-typert.mjs')
await compileTsconfig(resolvePath(ROOT, CLIENT_TSCONFIG))

// Host bundle: ESM for the plugin Loader, every package.json dep/peer external
// (tsdown default).
await build({
  name: `${ID}/host`,
  cwd: ROOT,
  // Standalone package nested under the monorepo: never climb to an ancestor
  // tsdown.config.ts, it describes a pnpm workspace this package left behind.
  config: false,
  entry: [resolvePath(ROOT, OUT_DIR, 'types', 'index.js')],
  outDir: OUT_DIR,
  format: 'esm',
  platform: 'node',
  target: 'es2024',
  fixedExtension: false,
  dts: false,
  clean: false,
  sourcemap: false,
})
console.log('tsdown: lib/index.js (host)')

// Client bundle: CJS factory registered with window.__ModuleLoader__, platform
// externals only, CSS Modules/global styles/images inlined.
await build({
  name: `${ID}/client`,
  cwd: ROOT,
  config: false,
  entry: { client: resolvePath(ROOT, OUT_DIR, 'types', 'client', 'index.js') },
  outDir: OUT_DIR,
  format: 'cjs',
  platform: 'browser',
  dts: false,
  sourcemap: true,
  clean: false,
  deps: {
    neverBundle: isClientExternal,
    alwaysBundle: (specifier) => !isClientExternal(specifier),
  },
  inputOptions: {
    resolve: {
      conditionNames: [mode === 'development' ? 'development' : 'production', 'browser', 'import', 'module', 'default'],
      alias: {
        // The generated Remote contribution is part of this client bundle.
        'dsh-xl-build/remote': resolvePath(ROOT, OUT_DIR, 'typert.remote-client.js'),
      },
    },
  },
  define: {
    'process.env.NODE_ENV': JSON.stringify(mode),
    'import.meta.env.MODE': JSON.stringify(mode),
    'import.meta.env': JSON.stringify({ MODE: mode }),
  },
  plugins: clientPlugins(),
  outputOptions: {
    entryFileNames: CLIENT_ENTRY,
    chunkFileNames: clientChunkFileNames(),
    sourcemapExcludeSources: false,
    banner: (chunk) => {
      // Chunks this one requires synchronously: the loader downloads them after the
      // registration and before it materializes the chunk.
      const deps = localImports(chunk).map((file) => `./${file}`)
      return `window.__ModuleLoader__.load({ id: ${JSON.stringify(ID)}, ${chunk.isEntry ? '' : `chunk: ${JSON.stringify(chunk.fileName)}, `}${deps.length === 0 ? '' : `deps: ${JSON.stringify(deps)}, `}factory: (require) => {`
    },
    footer: 'return module.exports; } });',
    intro: 'var module = { exports: {} }; var exports = module.exports;',
  },
})
console.log('tsdown: lib/client.js (client)')
console.log('build: done')
