import { dirname, join } from 'node:path'
import { defineConfig } from 'vitest/config'
import ts from 'typescript'

// Vitest 5/oxc preserves TC39 decorators, which Node cannot execute. Lower
// Typert's @Remote declarations before its parser sees the Host source.
const decoratorSyntax = /^\s*@[A-Za-z_$][\w$]*/m
const lowerDecorators = {
  name: 'xl-build-lower-decorators',
  enforce: 'pre',
  transform(code, id) {
    const file = id.split('?', 1)[0]
    if (!/\.[cm]?tsx?$/.test(file) || id.includes('node_modules') || !decoratorSyntax.test(code)) return null
    const result = ts.transpileModule(code, {
      fileName: file,
      compilerOptions: {
        target: ts.ScriptTarget.ES2024,
        module: ts.ModuleKind.ESNext,
        jsx: file.endsWith('x') ? ts.JsxEmit.ReactJSX : undefined,
        sourceMap: true,
      },
    })
    return {
      code: result.outputText.replace(/\n?\/\/# sourceMappingURL=.*$/u, '\n'),
      map: result.sourceMapText,
    }
  },
}

// Unit/integration specs live in test/*.spec.ts (and .tsx for JSX assertions)
// and import src/ directly. Snapshots are plugin-local under test/snapshots/.
export default defineConfig({
  plugins: [lowerDecorators],
  resolve: {
    alias: {
      // The built /client bundle calls window.__ModuleLoader__ at import time;
      // route it to the local stub before any spec's module graph loads it.
      '@deepseek-ai/dsh-client-ui-primitives/client': join(import.meta.dirname, 'test', 'primitives-client-stub.tsx'),
    },
  },
  test: {
    include: ['test/**/*.spec.{ts,tsx}'],
    environment: 'node',
    testTimeout: 30000,
    resolveSnapshotPath: (testPath, ext) => {
      const name = testPath.replace(/.*[/\\](.+)\.(spec|test)\.[cm]?[jt]sx?$/, '$1')
      return join(dirname(testPath), 'snapshots', name + ext)
    },
  },
})
