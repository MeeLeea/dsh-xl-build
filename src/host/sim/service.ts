/** Global simulation projects and processes; no runtime state belongs to a Session. */
import { createHash, randomUUID } from 'node:crypto'
import { cp, lstat, mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, relative, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Session } from '@deepseek-ai/dsh-session'
import type { Config } from '../config.ts'
import {
  SimProjectSettingsSchema,
  XL_EVENTS,
  type SimProject,
  type SimProjectSettings,
  type SimTool,
} from '../events.ts'
import { isPathInside } from '../paths.ts'
import { startSimulationCheck, type SimulationCheckHandle } from './check.ts'
import { SimulationProjectStore } from './project.ts'
import type {
  SimulationDocumentErrorCode,
  SimulationDocumentFailure,
  SimulationDocumentRead,
  SimulationDocumentWrite,
} from './remote-types.ts'
import {
  loadSimulationJob,
  pruneSimulationJobs,
  startSimulationJob,
  type SimulationJobHandle,
  type SimulationShell,
} from './runner.ts'
import { SimulationStateStore, type XlBuildSimView } from './store.ts'
import { launchGtkWave, simulationWavePath } from './wave.ts'

const MAX_SOURCE_BYTES = 8 * 1024 * 1024
const MAX_SOURCE_LINES = 5_000

export interface SimulationSourceRange {
  readonly offset?: number
  readonly limit?: number
}

/** Public Host service consumed by `/sim` and the global Typert Remote. */
export interface SimulationService {
  snapshot(signal?: AbortSignal): Promise<XlBuildSimView>
  importProject(rootPath: string): Promise<SimProject>
  removeProject(projectId: string): Promise<void>
  settings(projectId: string, patch: SimProjectSettings): Promise<SimProject>
  top(projectId: string, top?: string): Promise<SimProject>
  included(projectId: string, paths: readonly string[], included: boolean): Promise<SimProject>
  newFile(projectId: string, path: string): Promise<{ project: SimProject, absolutePath: string }>
  /** Create a manifest source and its complete contents in one save action. */
  createSourceDocument(projectId: string, path: string, text: string, signal?: AbortSignal): Promise<SimulationDocumentWrite>
  run(projectId: string, patch?: SimProjectSettings, tool?: SimTool, name?: string): Promise<{ jobId: string }>
  rerun(jobId: string): Promise<{ jobId: string }>
  check(projectId: string, path: string): Promise<{ path: string }>
  cancel(jobId: string): { jobId: string }
  wave(jobId: string, path?: string): Promise<{ jobId: string, path: string, pid?: number }>
  prune(): Promise<readonly string[]>
  readSource(projectId: string, path: string, range?: SimulationSourceRange, signal?: AbortSignal): Promise<string>
  /** Whole-file read for the source editor; failures are values with a stable code. */
  readSourceDocument(projectId: string, path: string, signal?: AbortSignal): Promise<SimulationDocumentRead>
  /** Optimistic write guarded by the sha256 version returned by readSourceDocument. */
  writeSourceDocument(projectId: string, path: string, text: string, version: string, signal?: AbortSignal): Promise<SimulationDocumentWrite>
  /** One-time filesystem migration only; this never binds or cancels a process. */
  migrateSession(session: Pick<Session, 'id' | 'header'>): Promise<readonly SimProject[]>
  dispose(): Promise<void>
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw signal.reason instanceof Error ? signal.reason : new Error('simulation request was aborted')
}

function normalizedPath(path: string): string {
  const normalized = resolve(path)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

type JsonObject = Record<string, unknown>

/** A manifest source or a registered job artifact, plus its containment root. */
interface ResolvedSimulationSource {
  readonly path: string
  readonly container: string
  readonly entry: SimProject['manifest']['entries'][number] | undefined
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Rewrite copied job artifacts to their canonical paths in the global jobDir. */
async function rewriteMigratedJobJson(
  jsonPath: string,
  sourceJobDir: string,
  targetJobDir: string,
  warn: (message: string) => void,
): Promise<void> {
  let document: unknown
  try {
    document = JSON.parse(await readFile(jsonPath, 'utf8'))
  } catch {
    return // The normal recovery scan reports malformed legacy JSON.
  }
  if (!isJsonObject(document) || !Array.isArray(document.artifacts)) return
  const canonicalTargetJobDir = await realpath(targetJobDir)
  const migratePath = async (rawPath: string): Promise<string> => {
    const oldAbsolute = resolve(sourceJobDir, rawPath)
    if (!isPathInside(sourceJobDir, oldAbsolute)) throw new Error(`legacy artifact escapes its job directory: ${rawPath}`)
    const copied = resolve(targetJobDir, relative(sourceJobDir, oldAbsolute))
    if (!isPathInside(targetJobDir, copied)) throw new Error(`migrated artifact escapes its job directory: ${rawPath}`)
    const canonical = await realpath(copied)
    if (!isPathInside(canonicalTargetJobDir, canonical) || !(await stat(canonical)).isFile()) {
      throw new Error(`migrated artifact is not a regular file inside its job directory: ${rawPath}`)
    }
    return canonical
  }
  const artifacts: unknown[] = []
  for (const candidate of document.artifacts) {
    if (!isJsonObject(candidate)) continue
    const rawPath = typeof candidate.path === 'string' ? candidate.path : undefined
    const ref = isJsonObject(candidate.ref) ? candidate.ref : undefined
    const rawRefPath = typeof ref?.path === 'string' ? ref.path : undefined
    try {
      if (rawPath === undefined && rawRefPath === undefined) throw new Error('legacy artifact has no filesystem path')
      const path = await migratePath(rawPath ?? rawRefPath!)
      const refPath = rawRefPath === undefined ? path : await migratePath(rawRefPath)
      if (normalizedPath(path) !== normalizedPath(refPath)) throw new Error('legacy artifact and ref paths disagree')
      let id = ref?.id
      if (typeof id === 'string' && rawRefPath !== undefined && normalizedPath(id) === normalizedPath(rawRefPath)) id = refPath
      artifacts.push({
        ...candidate,
        path,
        ...(ref !== undefined ? { ref: { ...ref, path: refPath, ...(id !== undefined ? { id } : {}) } } : {}),
      })
    } catch (error) {
      warn(`xl-build simulation migration: ignored invalid artifact in ${jsonPath}: ${describe(error)}`)
    }
  }
  await writeFile(jsonPath, `${JSON.stringify({ ...document, artifacts }, null, 2)}\n`, 'utf8')
}

/** Construct the process-wide simulation service anchored at the Host cwd. */
export function createSimulationService(ctx: Context, config: Config): SimulationService {
  const cwd = resolve(process.cwd())
  const simDir = resolve(cwd, config.simDir ?? '.dsh/xl-build/sim')
  if (!isPathInside(cwd, simDir)) {
    throw new Error(`Config.simDir must stay inside the Host workspace: ${simDir} is outside ${cwd}`)
  }
  const shell = ctx.shell as SimulationShell
  const warn = (message: string): void => { ctx.logger.warn(message) }
  const projectStore = new SimulationProjectStore({ simDir, warn })
  const snapshots = new SimulationStateStore(config, simDir, projectStore, warn)
  const jobs = new Map<string, SimulationJobHandle>()
  const checks = new Map<string, SimulationCheckHandle>()
  const startingChecks = new Map<string, Promise<SimulationCheckHandle>>()
  const migrationsPath = resolve(simDir, 'migrations.json')
  const migrated = new Set<string>()
  let migrationQueue: Promise<void> = Promise.resolve()
  let disposed = false

  const active = (): void => {
    if (!config.simEnabled) throw new Error('simulation is disabled; enable Config.simEnabled before using /sim')
    if (disposed) throw new Error('simulation Host has been disposed')
  }
  const publish = async (project: SimProject): Promise<SimProject> => {
    await snapshots.record(XL_EVENTS.simProjectUpdated, { version: 1, ...project })
    return project
  }
  const settlePrune = async (): Promise<void> => {
    try {
      const removed = await pruneSimulationJobs(simDir, config.simRecentJobs, warn)
      if (removed.length > 0) await snapshots.record(XL_EVENTS.simJobsPruned, { version: 1, jobIds: removed })
    } catch (error) {
      warn(`xl-build simulation prune failed: ${describe(error)}`)
    }
  }

  const run = async (projectId: string, patch: SimProjectSettings = {}, requestedTool?: SimTool, name?: string): Promise<{ jobId: string }> => {
    await snapshots.ready
    active()
    const project = await projectStore.load(projectId)
    const settings = SimProjectSettingsSchema.parse({ ...project.manifest.settings, ...patch })
    const tool = requestedTool ?? (project.manifest.entries.some(entry => entry.kind === 'systemc')
      ? 'systemc'
      : project.manifest.entries.some(entry => entry.kind === 'cpp') ? 'cpp' : 'verilog')
    const handle = await startSimulationJob({
      shell,
      config,
      cwd,
      simDir,
      project,
      tool,
      ...name !== undefined ? { name } : {},
      settings,
      record: (event, payload) => snapshots.record(event, payload),
      warn,
    })
    jobs.set(handle.jobId, handle)
    if (disposed) handle.cancel('simulation process cancelled because the xl-build Host was disposed')
    void handle.completion.then(() => settlePrune()).catch(error => {
      warn(`xl-build simulation ${handle.jobId} failed to settle: ${describe(error)}`)
    }).finally(() => {
      if (jobs.get(handle.jobId) === handle) jobs.delete(handle.jobId)
    })
    return { jobId: handle.jobId }
  }

  const cancelProcesses = (reason: string): void => {
    for (const handle of jobs.values()) handle.cancel(reason)
    for (const handle of checks.values()) handle.cancel(reason)
  }

  const migrationsReady = snapshots.ready.then(async () => {
    try {
      const values: unknown = JSON.parse(await readFile(migrationsPath, 'utf8'))
      if (Array.isArray(values)) for (const value of values) if (typeof value === 'string') migrated.add(value)
    } catch {
      // First migration into this global directory.
    }
  })

  const migrateSession = async (session: Pick<Session, 'id' | 'header'>): Promise<readonly SimProject[]> => {
    await migrationsReady
    active()
    const legacyCwd = resolve(session.header.cwd ?? cwd)
    const legacyDir = resolve(legacyCwd, config.simDir)
    if (!isPathInside(legacyCwd, legacyDir)) return []
    if (normalizedPath(legacyDir) === normalizedPath(simDir)) return projectStore.list()
    const key = normalizedPath(legacyDir)
    if (migrated.has(key)) return []
    let result: readonly SimProject[] = []
    const operation = migrationQueue.then(async () => {
      if (migrated.has(key)) {
        result = []
        return
      }
      const info = await stat(legacyDir).catch(() => undefined)
      if (info?.isDirectory() === true) {
        await mkdir(simDir, { recursive: true })
        const canonicalSimDir = await realpath(simDir)
        const existingTargetJobs = new Set(await readdir(simDir).catch(() => [] as string[]))
        const targetContained = async (target: string): Promise<boolean> => {
          if (!isPathInside(simDir, target)) return false
          let existing = target
          while (true) {
            try {
              return isPathInside(canonicalSimDir, await realpath(existing))
            } catch {
              const parent = dirname(existing)
              if (parent === existing) return false
              existing = parent
            }
          }
        }
        await cp(legacyDir, simDir, {
          recursive: true,
          force: false,
          errorOnExist: false,
          filter: async source => {
            const part = relative(legacyDir, source).split(/[\\/]/)[0]
            if (part === 'snapshot.json' || part === 'checks.json' || part === 'migrations.json') return false
            if ((await lstat(source)).isSymbolicLink()) return false
            return targetContained(resolve(simDir, relative(legacyDir, source)))
          },
        })
        for (const entry of await readdir(legacyDir, { withFileTypes: true })) {
          if (!entry.isDirectory() || !entry.name.startsWith('job-') || existingTargetJobs.has(entry.name)) continue
          const sourceJobDir = resolve(legacyDir, entry.name)
          const targetJobDir = resolve(simDir, entry.name)
          for (const filename of ['result.json', 'job.json']) {
            await rewriteMigratedJobJson(resolve(targetJobDir, filename), sourceJobDir, targetJobDir, warn)
          }
        }
        await snapshots.recover()
        result = await projectStore.list()
      }
      migrated.add(key)
      await writeFile(migrationsPath, `${JSON.stringify([...migrated], null, 2)}\n`, 'utf8')
    })
    migrationQueue = operation.catch(() => {})
    await operation
    return result
  }

  /** Resolve a manifest source or a same-project registered artifact. */
  const resolveSource = async (projectId: string, requestedPath: string): Promise<ResolvedSimulationSource> => {
    const project = await projectStore.load(projectId)
    const normalizedRequest = process.platform === 'win32'
      ? requestedPath.replaceAll('\\', '/').toLowerCase()
      : requestedPath.replaceAll('\\', '/')
    const entry = project.manifest.entries.find(candidate => candidate.path === normalizedRequest
      || candidate.displayPath === requestedPath.replaceAll('\\', '/')
      || normalizedPath(candidate.absolutePath) === normalizedPath(requestedPath))
    if (entry !== undefined) {
      return { path: resolve(entry.absolutePath), container: resolve(project.rootPath), entry }
    }
    const view = await snapshots.snapshot()
    for (const job of view.jobs.filter(candidate => candidate.projectId === projectId)) {
      const artifact = job.artifacts.find(candidate => normalizedPath(candidate.path) === normalizedPath(requestedPath))
      if (artifact === undefined) continue
      const jobDir = resolve(simDir, job.jobId)
      if (isPathInside(jobDir, resolve(artifact.path))) {
        return { path: resolve(artifact.path), container: jobDir, entry: undefined }
      }
    }
    const check = Object.values(view.checks).find(candidate => candidate.projectId === projectId
      && candidate.logPath !== undefined
      && normalizedPath(candidate.logPath) === normalizedPath(requestedPath))
    const checksRoot = resolve(simDir, 'checks')
    if (check?.logPath !== undefined && isPathInside(checksRoot, resolve(check.logPath))) {
      return { path: resolve(check.logPath), container: checksRoot, entry: undefined }
    }
    throw new Error(`path ${requestedPath} is not a manifest source or registered artifact/check log of project ${projectId}`)
  }

  const failure = (code: SimulationDocumentErrorCode, message: string): SimulationDocumentFailure => ({ ok: false, code, message })

  /** Realpath containment, regular-file and size checks shared by document IO. */
  const readSourceBytes = async (resolved: ResolvedSimulationSource, requestedPath: string): Promise<Buffer | SimulationDocumentFailure> => {
    const [realContainer, realFile] = await Promise.all([realpath(resolved.container), realpath(resolved.path)])
    if (!isPathInside(realContainer, realFile)) {
      return failure('forbidden', `source path escapes its project or job directory: ${requestedPath}`)
    }
    const info = await stat(realFile)
    if (!info.isFile()) return failure('forbidden', `source is not a regular file: ${requestedPath}`)
    if (info.size > MAX_SOURCE_BYTES) return failure('too_large', `source exceeds the ${MAX_SOURCE_BYTES}-byte limit: ${requestedPath}`)
    const bytes = await readFile(realFile)
    if (bytes.byteLength > MAX_SOURCE_BYTES) {
      return failure('too_large', `source exceeds the ${MAX_SOURCE_BYTES}-byte limit: ${requestedPath}`)
    }
    return bytes
  }

  return {
    snapshot: async signal => {
      throwIfAborted(signal)
      await snapshots.ready
      active()
      const view = await snapshots.snapshot()
      throwIfAborted(signal)
      return view
    },

    importProject: async rootPath => {
      await snapshots.ready
      active()
      return publish(await projectStore.import(resolve(cwd, rootPath)))
    },

    removeProject: async projectId => {
      await snapshots.ready
      active()
      await projectStore.remove(projectId)
      await snapshots.record(XL_EVENTS.simProjectRemoved, { version: 1, projectId })
    },

    settings: async (projectId, patch) => {
      await snapshots.ready
      active()
      return publish(await projectStore.settings(projectId, SimProjectSettingsSchema.parse(patch)))
    },

    top: async (projectId, top) => {
      await snapshots.ready
      active()
      return publish(await projectStore.top(projectId, top))
    },

    included: async (projectId, paths, included) => {
      await snapshots.ready
      active()
      return publish(await projectStore.included(projectId, paths, included))
    },

    newFile: async (projectId, path) => {
      await snapshots.ready
      active()
      const created = await projectStore.newFile(projectId, path)
      return { ...created, project: await publish(created.project) }
    },

    createSourceDocument: async (projectId, path, text, signal) => {
      throwIfAborted(signal)
      await snapshots.ready
      active()
      const bytes = Buffer.from(text, 'utf8')
      if (bytes.byteLength > MAX_SOURCE_BYTES) {
        return failure('too_large', `source exceeds the ${MAX_SOURCE_BYTES}-byte limit: ${path}`)
      }
      try {
        const created = await projectStore.newFile(projectId, path, text)
        // Creation may already have reached disk and the manifest. Like the
        // command endpoint, publish and return that applied mutation even if
        // the caller disconnected while it was in flight.
        const project = await publish(created.project)
        const entry = project.manifest.entries.find(candidate => candidate.absolutePath === created.absolutePath)
        if (entry === undefined) return failure('write_failed', `created source is missing from the project manifest: ${path}`)
        return {
          ok: true,
          path: entry.path,
          version: createHash('sha256').update(bytes).digest('hex'),
          size: bytes.byteLength,
        }
      } catch (error) {
        if (signal?.aborted === true) throw error
        return failure('write_failed', describe(error))
      }
    },

    run,

    rerun: async jobId => {
      await snapshots.ready
      active()
      const previous = await loadSimulationJob(simDir, jobId)
      const project = await projectStore.load(previous.projectId)
      if (project.rootPath !== previous.rootPath) {
        throw new Error(`job ${jobId} belongs to ${previous.rootPath}, but project ${project.projectId} now points to ${project.rootPath}; import a fresh project instead`)
      }
      return run(project.projectId, previous.settings, previous.tool, previous.name)
    },

    check: async (projectId, path) => {
      await snapshots.ready
      active()
      const project = await projectStore.load(projectId)
      const normalized = process.platform === 'win32' ? path.replaceAll('\\', '/').toLowerCase() : path.replaceAll('\\', '/')
      const entry = project.manifest.entries.find(candidate => candidate.path === normalized
        || candidate.displayPath === path || normalizedPath(candidate.absolutePath) === normalizedPath(path))
      if (entry === undefined) throw new Error(`file ${path} is not in simulation project ${projectId}; use its manifest path`)
      const checkKey = `${project.projectId}:${entry.path}`
      const current = checks.get(checkKey)
      if (current !== undefined) {
        // Share startup success/failure as well as the eventual process handle.
        const starting = startingChecks.get(checkKey)
        if (starting !== undefined) await starting
        return { path: current.path }
      }
      const starting = startSimulationCheck({
        shell,
        config,
        project,
        entry,
        simDir,
        record: (event, payload) => snapshots.record(event, payload),
      })
      // Register a placeholder before the first startup await. A second Client
      // reuses this entry instead of launching another lint for the same key.
      let handle: SimulationCheckHandle | undefined
      let cancelReason: string | undefined
      const placeholder: SimulationCheckHandle = {
        path: entry.path,
        completion: starting.then(started => {
          handle = started
          if (cancelReason !== undefined) started.cancel(cancelReason)
          return started.completion
        }),
        cancel: reason => {
          cancelReason = reason
          handle?.cancel(reason)
        },
      }
      checks.set(checkKey, placeholder)
      startingChecks.set(checkKey, starting)
      // The originating call below observes startup failure; this handler keeps
      // prune/dispose or a detached caller from producing an unhandled rejection.
      void placeholder.completion.catch(() => {})
      try {
        handle = await starting
      } catch (error) {
        if (checks.get(checkKey) === placeholder) checks.delete(checkKey)
        if (startingChecks.get(checkKey) === starting) startingChecks.delete(checkKey)
        throw error
      }
      if (startingChecks.get(checkKey) === starting) startingChecks.delete(checkKey)
      if (cancelReason !== undefined) handle.cancel(cancelReason)
      checks.set(checkKey, handle)
      if (disposed) handle.cancel('simulation check cancelled because the xl-build Host was disposed')
      void handle.completion.catch(error => warn(`xl-build check ${entry.path} failed to settle: ${describe(error)}`)).finally(() => {
        if (checks.get(checkKey) === handle) checks.delete(checkKey)
      })
      return { path: entry.path }
    },

    cancel: jobId => {
      active()
      const exact = jobs.get(jobId)
      const matches = exact !== undefined ? [jobId] : [...jobs.keys()].filter(candidate => candidate.startsWith(jobId))
      if (matches.length === 0) throw new Error(`running simulation job "${jobId}" was not found`)
      if (matches.length > 1) throw new Error(`simulation job prefix "${jobId}" is ambiguous: ${matches.join(', ')}`)
      const resolved = matches[0]!
      jobs.get(resolved)!.cancel(`simulation job ${resolved} cancelled through /sim cancel`)
      return { jobId: resolved }
    },

    wave: async (jobId, requestedPath) => {
      await snapshots.ready
      active()
      const path = await simulationWavePath(simDir, jobId, requestedPath)
      await launchGtkWave({ shell, command: config.simGtkWaveCommand, wavePath: path, cwd, warn })
      return { jobId, path }
    },

    prune: async () => {
      await snapshots.ready
      active()
      cancelProcesses('simulation process cancelled because job retention was pruned')
      await Promise.allSettled([
        ...[...jobs.values()].map(handle => handle.completion),
        ...[...checks.values()].map(handle => handle.completion),
      ])
      const removed = await pruneSimulationJobs(simDir, config.simRecentJobs, warn)
      if (removed.length > 0) await snapshots.record(XL_EVENTS.simJobsPruned, { version: 1, jobIds: removed })
      return removed
    },

    readSource: async (projectId, requestedPath, range = {}, signal) => {
      throwIfAborted(signal)
      await snapshots.ready
      active()
      const offset = range.offset ?? 0
      const limit = range.limit ?? 2_000
      if (!Number.isSafeInteger(offset) || offset < 0
        || !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_SOURCE_LINES) {
        throw new Error(`source range requires a nonnegative offset and a limit between 1 and ${MAX_SOURCE_LINES}`)
      }
      const resolved = await resolveSource(projectId, requestedPath)
      const [realContainer, realFile] = await Promise.all([realpath(resolved.container), realpath(resolved.path)])
      if (!isPathInside(realContainer, realFile)) throw new Error(`source path escapes its project or job directory: ${requestedPath}`)
      const info = await stat(realFile)
      if (!info.isFile() || info.size > MAX_SOURCE_BYTES) {
        throw new Error(`source is not a regular file within the ${MAX_SOURCE_BYTES}-byte limit: ${requestedPath}`)
      }
      const text = await readFile(realFile, 'utf8')
      throwIfAborted(signal)
      const selected = text.split(/\r?\n/).slice(offset, offset + limit).join('\n')
      if (Buffer.byteLength(selected, 'utf8') > MAX_SOURCE_BYTES) throw new Error(`selected source exceeds ${MAX_SOURCE_BYTES} bytes`)
      return selected
    },

    readSourceDocument: async (projectId, requestedPath, signal) => {
      throwIfAborted(signal)
      await snapshots.ready
      active()
      let resolved: ResolvedSimulationSource
      try {
        resolved = await resolveSource(projectId, requestedPath)
      } catch (error) {
        if (signal?.aborted === true) throw error
        return failure('not_found', describe(error))
      }
      let bytes: Buffer | SimulationDocumentFailure
      try {
        bytes = await readSourceBytes(resolved, requestedPath)
      } catch (error) {
        if (signal?.aborted === true) throw error
        const code = (error as NodeJS.ErrnoException | null)?.code === 'ENOENT' ? 'not_found' : 'read_failed'
        return failure(code, describe(error))
      }
      if (!Buffer.isBuffer(bytes)) return bytes
      throwIfAborted(signal)
      return {
        ok: true,
        path: resolved.entry === undefined ? requestedPath : resolved.entry.displayPath ?? resolved.entry.path,
        text: bytes.toString('utf8'),
        version: createHash('sha256').update(bytes).digest('hex'),
        size: bytes.byteLength,
      }
    },

    writeSourceDocument: async (projectId, requestedPath, text, version, signal) => {
      throwIfAborted(signal)
      await snapshots.ready
      active()
      const bytes = Buffer.from(text, 'utf8')
      if (bytes.byteLength > MAX_SOURCE_BYTES) {
        return failure('too_large', `source exceeds the ${MAX_SOURCE_BYTES}-byte limit: ${requestedPath}`)
      }
      let resolved: ResolvedSimulationSource
      try {
        resolved = await resolveSource(projectId, requestedPath)
      } catch (error) {
        if (signal?.aborted === true) throw error
        return failure('not_found', describe(error))
      }
      // Job artifacts and logs are outputs: only manifest sources are editable.
      if (resolved.entry === undefined) {
        return failure('forbidden', `only manifest source files are writable: ${requestedPath}`)
      }
      let temporary: string | undefined
      try {
        const [realContainer, realFile] = await Promise.all([realpath(resolved.container), realpath(resolved.path)])
        if (!isPathInside(realContainer, realFile)) {
          return failure('forbidden', `source path escapes its project or job directory: ${requestedPath}`)
        }
        const info = await stat(realFile)
        if (!info.isFile()) return failure('forbidden', `source is not a regular file: ${requestedPath}`)
        if (info.size > MAX_SOURCE_BYTES) {
          return failure('too_large', `source exceeds the ${MAX_SOURCE_BYTES}-byte limit: ${requestedPath}`)
        }
        const current = await readFile(realFile)
        const currentVersion = createHash('sha256').update(current).digest('hex')
        if (currentVersion !== version) {
          return {
            ok: false,
            code: 'stale',
            message: `source changed on disk since it was read: ${requestedPath}`,
            version: currentVersion,
          }
        }
        throwIfAborted(signal)
        temporary = resolve(dirname(realFile), `.${basename(realFile)}.${randomUUID()}.tmp`)
        await writeFile(temporary, bytes)
        await rename(temporary, realFile)
        temporary = undefined
        return {
          ok: true,
          path: resolved.entry.displayPath ?? resolved.entry.path,
          version: createHash('sha256').update(bytes).digest('hex'),
          size: bytes.byteLength,
        }
      } catch (error) {
        if (temporary !== undefined) await rm(temporary, { force: true }).catch(() => {})
        if (signal?.aborted === true) throw error
        const code = (error as NodeJS.ErrnoException | null)?.code === 'ENOENT' ? 'not_found' : 'write_failed'
        return failure(code, describe(error))
      }
    },

    migrateSession,

    dispose: async () => {
      if (disposed) return
      disposed = true
      const completions = [...jobs.values(), ...checks.values()].map(handle => handle.completion)
      cancelProcesses('simulation process cancelled because the xl-build Host was disposed')
      await Promise.allSettled(completions)
    },
  }
}
