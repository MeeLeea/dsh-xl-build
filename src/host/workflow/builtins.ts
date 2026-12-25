/**
 * The shipped built-in workflow catalog: the package's own `workflow/` dir,
 * resolved like the built-in agents dir and merged under the user's
 * `workflowsDir`. A valid user document with the same id shadows the shipped
 * one; shipped documents fill every id the user directory does not define.
 *
 * The shipped directory is a packaging surface, not user data: a file that
 * fails to parse or validate fails the plugin load (readBuiltInWorkflowCatalog),
 * and shipped files with a duplicate id are an allowed redundancy resolved by
 * file-name order — first valid document per id wins.
 *
 * After load, `createBuiltInWorkflowCatalog` keeps the directory hot: the
 * plugin watches it and refreshes it at each command or run start, so edits
 * apply to the next run. A failed rescan keeps the previous snapshot and
 * reports through `onError`.
 */
import { existsSync, readdirSync, statSync, watch } from 'node:fs'
import { dirname, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadWorkflowDirectory, WORKFLOW_FILE_EXTENSIONS } from './loaders.ts'
import type { WorkflowLoadResult } from './loaders.ts'

/** File whose presence marks a directory as the shipped built-in workflow directory. */
export const BUILT_IN_WORKFLOW_MARKER = 'xl-build-pipeline.yml'

/** Upward search depth for the shipped workflow directory, relative to this module. */
const MAX_BUILT_IN_WALK_LEVELS = 5

/**
 * Local watcher debounce. This is a refresh cadence, not a deployment
 * difference, so it stays out of `Config`.
 */
export const BUILT_IN_WORKFLOW_RELOAD_DEBOUNCE_MS = 150

/** Render an unknown thrown value as a readable message. */
function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Locate the shipped built-in workflows directory by walking up from this
 * module (works from the source tree and from the bundled `lib/index.js`).
 * @returns the directory holding `workflow/` with the shipped example, or
 *   undefined when the marker is missing (package unpacked without `workflow/`).
 */
export function resolveBuiltInWorkflowsDir(): string | undefined {
  let current = dirname(fileURLToPath(import.meta.url))
  for (let depth = 0; depth < MAX_BUILT_IN_WALK_LEVELS; depth += 1) {
    const candidate = join(current, 'workflow', BUILT_IN_WORKFLOW_MARKER)
    if (existsSync(candidate)) return join(current, 'workflow')
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return undefined
}

/**
 * Cheap source signature of one workflow directory: name, mtime, and size of
 * every accepted workflow file; a missing directory is empty.
 * @param dir - absolute workflow directory.
 * @returns a stable string that changes when the directory contents change.
 */
export function workflowDirectorySignature(dir: string): string {
  let names: string[]
  try {
    names = readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && WORKFLOW_FILE_EXTENSIONS.has(extname(entry.name)))
      .map((entry) => entry.name)
      .sort()
  } catch (error) {
    // A removed directory is an empty source; anything else is a real failure.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '[]'
    throw error
  }
  return JSON.stringify(names.map((name) => {
    const stat = statSync(join(dir, name))
    return [name, stat.mtimeMs, stat.size]
  }))
}

/**
 * Scan the shipped workflow directory and refuse a broken package: an invalid
 * file there is a packaging error, not user data, so it must fail the plugin
 * load instead of silently vanishing from the catalog.
 * @param dir - the shipped workflow directory.
 * @returns every shipped entry; all valid when the call returns.
 * @throws {Error} when any shipped file fails to parse or validate.
 */
export function readBuiltInWorkflowCatalog(dir: string): WorkflowLoadResult[] {
  const entries = loadWorkflowDirectory(dir)
  const broken = entries.filter((entry) => entry.status === 'invalid')
  if (broken.length > 0) {
    throw new Error(`broken built-in workflow definitions in ${dir}: ${broken.map((entry) => entry.error).join('; ')}`)
  }
  return entries
}

/** Live shipped workflow catalog: the last good snapshot and its directory watcher. */
export interface BuiltInWorkflowCatalog {
  /** Absolute shipped workflow directory. */
  readonly dir: string
  /** The last successful scan; `refresh()` replaces it only with an all-valid scan. */
  current(): readonly WorkflowLoadResult[]
  /**
   * Rescan when the directory signature moved since the snapshot.
   * @returns true when the snapshot was replaced; false when unchanged or failed.
   */
  refresh(): boolean
  /** Directory signature of the snapshot `current()` returns; cheap for change detection. */
  signature(): string
  /** Stop the watcher and cancel a pending debounced refresh. */
  dispose(): void
}

/**
 * Create the hot shipped workflow catalog. The initial scan is fail-loud like
 * `readBuiltInWorkflowCatalog`; later rescans keep the previous snapshot on any
 * invalid file or read failure and report through `onError`, so a half-saved
 * edit never takes the catalog down.
 * @param dir - the shipped workflow directory.
 * @param options - watcher toggle, debounce, and reload-failure sink.
 * @returns the live catalog snapshot plus its watcher controls.
 */
export function createBuiltInWorkflowCatalog(
  dir: string,
  options: { onError?: (message: string) => void, watch?: boolean, debounceMs?: number } = {},
): BuiltInWorkflowCatalog {
  let entries = readBuiltInWorkflowCatalog(dir)
  let currentSignature = workflowDirectorySignature(dir)
  let lastFailureSignature: string | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let watcher: ReturnType<typeof watch> | undefined
  const onError = options.onError ?? (() => {})

  const refresh = (): boolean => {
    let signature: string
    try {
      signature = workflowDirectorySignature(dir)
    } catch (error) {
      onError(`built-in workflow directory scan failed: ${describe(error)}`)
      return false
    }
    if (signature === currentSignature) return false
    let next: WorkflowLoadResult[]
    try {
      next = loadWorkflowDirectory(dir)
    } catch (error) {
      if (lastFailureSignature !== signature) {
        lastFailureSignature = signature
        onError(`built-in workflow directory rescan failed: ${describe(error)}`)
      }
      return false
    }
    const broken = next.filter((entry) => entry.status === 'invalid')
    if (broken.length > 0) {
      if (lastFailureSignature !== signature) {
        lastFailureSignature = signature
        onError(`broken built-in workflow definitions in ${dir} kept the previous snapshot: ${broken.map((entry) => entry.error).join('; ')}`)
      }
      return false
    }
    lastFailureSignature = undefined
    entries = next
    currentSignature = signature
    return true
  }

  const schedule = (): void => {
    if (timer !== undefined) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = undefined
      refresh()
    }, options.debounceMs ?? BUILT_IN_WORKFLOW_RELOAD_DEBOUNCE_MS)
  }
  if (options.watch !== false) {
    try {
      watcher = watch(dir, { persistent: false }, schedule)
      watcher.on('error', (error) => {
        onError(`built-in workflow watcher failed: ${describe(error)}`)
        refresh()
      })
    } catch (error) {
      onError(`built-in workflow watcher failed: ${describe(error)}`)
    }
  }

  return {
    dir,
    current: () => entries,
    refresh,
    signature: () => currentSignature,
    dispose: () => {
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      watcher?.close()
      watcher = undefined
    },
  }
}

/** The user directory and the shipped directory merged, with shipped provenance. */
export interface MergedWorkflowCatalog {
  /** User entries first, then shipped entries the user catalog does not own. */
  readonly entries: WorkflowLoadResult[]
  /** Ids served from the shipped directory in this snapshot. */
  readonly builtInIds: ReadonlySet<string>
}

/**
 * Merge user and shipped workflow entries: a valid user document with the same
 * id shadows the shipped one, and shipped files with duplicate ids collapse to
 * the first valid document in file-name order.
 * @param user - entries from the user `workflowsDir`.
 * @param builtIn - entries from the shipped directory.
 * @returns the merged snapshot with shipped id provenance.
 */
export function mergeWorkflowCatalogs(
  user: readonly WorkflowLoadResult[],
  builtIn: readonly WorkflowLoadResult[],
): MergedWorkflowCatalog {
  const userIds = new Set(user.flatMap((entry) => entry.status === 'valid' ? [entry.document.id] : []))
  const builtInIds = new Set<string>()
  const shipped: WorkflowLoadResult[] = []
  for (const entry of builtIn) {
    if (entry.status !== 'valid') continue
    if (userIds.has(entry.document.id) || builtInIds.has(entry.document.id)) continue
    builtInIds.add(entry.document.id)
    shipped.push(entry)
  }
  return { entries: [...user, ...shipped], builtInIds }
}

/**
 * Scan both workflow directories and merge them.
 * @param userDir - the user `workflowsDir`.
 * @param builtIn - the shipped workflow directory, or a live built-in catalog
 *   snapshot source; omitted when the package ships none.
 * @returns the merged snapshot with shipped id provenance.
 */
export function loadMergedWorkflowCatalog(
  userDir: string,
  builtIn?: string | Pick<BuiltInWorkflowCatalog, 'current'>,
): MergedWorkflowCatalog {
  const user = loadWorkflowDirectory(userDir)
  const builtInEntries = builtIn === undefined
    ? []
    : typeof builtIn === 'string'
      ? readBuiltInWorkflowCatalog(builtIn)
      : builtIn.current()
  return mergeWorkflowCatalogs(user, builtInEntries)
}
