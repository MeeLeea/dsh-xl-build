/**
 * Simulation subprocess bridge. A job is persisted and journaled before its
 * Python process starts; callers receive the id immediately while `completion`
 * owns all later phase and terminal records.
 */
import { mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import type { ShellExecRequest, ShellExecSpec, ShellRunResult } from '@deepseek-ai/dsh-shell'
import type { PluginRecordMap } from '@deepseek-ai/dsh-session/types'
import type { Config } from '../config.ts'
import {
  SimJobEndStatusSchema,
  SimProjectSettingsSchema,
  SimToolSchema,
  XlJsonSchema,
  XL_EVENTS,
  type XlEventType,
  type SimArtifact,
  type SimDiagnostic,
  type SimJobEndPayload,
  type SimJobStartPayload,
  type SimPhasePayload,
  type SimProject,
  type SimProjectSettings,
  type SimTool,
} from '../events.ts'
import { isPathInside } from '../paths.ts'
import { newSimulationId } from './project.ts'

const MAX_DIAGNOSTIC_MESSAGE = 500
const pythonProbes = new WeakMap<SimulationShell, Map<string, Promise<string[]>>>()

/** Narrow shell surface, shared with the workflow script executor's contract. */
export interface SimulationShell {
  readonly program?: { readonly dialect: 'bash' | 'pwsh' }
  resolve(request: ShellExecRequest): ShellExecSpec
  execute(spec: ShellExecSpec): Promise<{ result(): Promise<ShellRunResult> }>
}

export type SimulationRecord = <K extends XlEventType>(event: K, payload: PluginRecordMap[K]) => Promise<void>

/** Quote one argv token for the selected shell; tokens never become shell syntax. */
export function quoteSimulationArgument(value: string, dialect: 'bash' | 'pwsh'): string {
  if (dialect === 'pwsh') return `'${value.replaceAll("'", "''")}'`
  return `'${value.replaceAll("'", `'"'"'`)}'`
}

/** Small shell-like splitter for configured executable plus optional fixed arguments. */
export function splitSimulationCommand(input: string): string[] {
  const tokens: string[] = []
  let current = ''
  let quote: '"' | '\'' | undefined
  let started = false
  for (const character of input) {
    if (quote !== undefined) {
      if (character === quote) quote = undefined
      else current += character
    } else if (character === '"' || character === '\'') {
      quote = character
      started = true
    } else if (/\s/.test(character)) {
      if (started) tokens.push(current)
      current = ''
      started = false
    } else {
      current += character
      started = true
    }
  }
  if (quote !== undefined) throw new Error(`unterminated quote in configured command: ${input}`)
  if (started) tokens.push(current)
  return tokens
}

/** Locate py/xl_sim in source trees and packaged installs without assuming a fixed checkout. */
export function simulationPythonPackageDir(): string {
  let directory = dirname(fileURLToPath(import.meta.url))
  for (let level = 0; level < 6; level += 1) {
    if (existsSync(join(directory, 'py', 'xl_sim', '__main__.py'))) return join(directory, 'py')
    directory = dirname(directory)
  }
  throw new Error('the bundled Python package py/xl_sim is missing; reinstall dsh-xl-build with its py directory')
}

/** Purely additive Python import path; the user's existing PYTHONPATH is retained. */
export function simulationPythonEnvironment(packageDir: string, ambient: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(ambient)) if (value !== undefined) env[key] = value
  env.PYTHONPATH = [packageDir, env.PYTHONPATH].filter(Boolean).join(delimiter)
  return env
}

async function probePython(shell: SimulationShell, python: readonly string[], cwd: string, signal: AbortSignal): Promise<boolean> {
  const dialect = shell.program?.dialect ?? (process.platform === 'win32' ? 'pwsh' : 'bash')
  try {
    const execution = await shell.execute(shell.resolve({
      command: simulationCommandLine([...python, '--version'], dialect),
      workdir: cwd,
      timeoutMs: 10_000,
      stdoutMaxBytes: 16_384,
      signal,
    }))
    const result = await execution.result()
    return result.exitCode === 0 && /Python \d/.test(`${result.stdout.text}\n${result.stderr.text}`)
  } catch {
    return false
  }
}

/** Probe real version output (not just an exit code) and cache a working interpreter per shell/config. */
export function resolveSimulationPython(shell: SimulationShell, configured: string, cwd: string, signal: AbortSignal): Promise<string[]> {
  let cache = pythonProbes.get(shell)
  if (cache === undefined) {
    cache = new Map()
    pythonProbes.set(shell, cache)
  }
  const cached = cache.get(configured)
  if (cached !== undefined) return cached
  const pending = (async (): Promise<string[]> => {
    const candidates = configured.trim() === 'python' ? ['python', 'python3'] : [configured]
    for (const candidate of candidates) {
      if (signal.aborted) throw signal.reason
      const python = splitSimulationCommand(candidate)
      if (python.length > 0 && await probePython(shell, python, cwd, signal)) return python
    }
    throw new Error(`no usable Python interpreter found (${candidates.join(', ')}); configure Config.simPython to an interpreter whose --version prints Python <version>`)
  })()
  cache.set(configured, pending)
  pending.catch(() => cache.delete(configured))
  return pending
}

/** Compose a command without evaluating any project path or setting as code. */
export function simulationCommandLine(tokens: readonly string[], dialect: 'bash' | 'pwsh'): string {
  const argv = tokens.map(token => quoteSimulationArgument(token, dialect)).join(' ')
  // A quoted executable is a string expression in PowerShell unless invoked with `&`.
  return dialect === 'pwsh' ? `& ${argv}` : argv
}

/** Parse the final status JSON line, tolerating tool output before or after it. */
export function parseSimulationJson(output: string): unknown {
  const lines = output.replaceAll('\0', '').split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      const value: unknown = JSON.parse(lines[index]!)
      if (typeof value === 'object' && value !== null) return value
    } catch {
      // Ordinary compiler output is not the status line.
    }
  }
  throw new Error(`xl_sim did not emit a final JSON status object; inspect the job logs (output tail: ${output.slice(-1_000)})`)
}

const PythonPhaseSchema = z.object({
  name: z.string(),
  exitCode: z.number().int().nullable().optional(),
  durationMs: z.number().nonnegative().optional(),
  log: z.string().optional(),
})
const PythonArtifactSchema = z.object({
  path: z.string(),
  kind: z.string().default('file'),
  bytes: z.number().int().nonnegative().optional(),
})
const PythonResultSchema = z.object({
  tool: SimToolSchema.optional(),
  status: z.enum(['passed', 'failed', 'error']),
  phases: z.array(PythonPhaseSchema).default([]),
  diagnostics: z.array(z.record(z.string(), z.unknown())).default([]),
  summary: z.record(z.string(), XlJsonSchema).optional(),
  artifacts: z.array(PythonArtifactSchema).default([]),
  error: z.string().optional(),
  truncated: z.boolean().optional(),
})

/** Normalize parser-specific diagnostics into the stable wire schema. */
export function simulationDiagnostics(values: readonly Record<string, unknown>[], rootPath?: string): SimDiagnostic[] {
  return values.map(value => {
    const message = typeof value.message === 'string' ? value.message : String(value.message ?? 'unknown diagnostic')
    const severity = value.severity === 'error' || value.severity === 'warning' ? value.severity : 'info'
    let file = typeof value.file === 'string' ? value.file : ''
    if (rootPath !== undefined && isAbsolute(file)) {
      const relativePath = relative(rootPath, resolve(file))
      if (relativePath !== '' && relativePath !== '..' && !relativePath.startsWith(`..${sep}`) && !isAbsolute(relativePath)) file = relativePath
    }
    file = file.split(sep).join('/').replaceAll('\\', '/')
    if (process.platform === 'win32') file = file.toLowerCase()
    return {
      file,
      line: typeof value.line === 'number' && Number.isInteger(value.line) && value.line >= 0 ? value.line : 0,
      column: typeof value.column === 'number' && Number.isInteger(value.column) && value.column >= 0 ? value.column : 0,
      severity,
      message: message.slice(0, MAX_DIAGNOSTIC_MESSAGE),
      messageTruncated: message.length > MAX_DIAGNOSTIC_MESSAGE || value.messageTruncated === true,
      ...value.category === 'unknown-module' ? { category: 'unknown-module' as const } : {},
    }
  })
}

/** Settings file consumed by the Python runner; command paths come only from Config. */
export function simulationSettings(
  project: SimProject,
  tool: SimTool,
  settings: SimProjectSettings,
  config: Pick<Config, 'simVerilogCommand' | 'simCppCompiler' | 'simSystemcCommand' | 'simSystemcHome'>,
): Record<string, unknown> {
  const files = settings.files ?? project.manifest.entries.filter(entry => entry.included).map(entry => entry.displayPath ?? entry.path)
  return {
    tool,
    project: project.rootPath,
    ...settings.top !== undefined ? { top: settings.top } : {},
    files,
    ...settings.durationNs !== undefined ? { durationNs: settings.durationNs } : {},
    iverilog: config.simVerilogCommand,
    cppCompiler: config.simCppCompiler,
    systemcCommand: config.simSystemcCommand,
    ...config.simSystemcHome ? { systemcHome: config.simSystemcHome } : {},
  }
}

export const SimulationJobFileSchema = z.object({
  version: z.literal(1),
  jobId: z.string(),
  name: z.string().min(1).optional(),
  /** Legacy ownership metadata is readable but never used for global authorization. */
  sessionId: z.string().min(1).optional(),
  projectId: z.string(),
  tool: SimToolSchema,
  rootPath: z.string(),
  settings: SimProjectSettingsSchema,
  startedAt: z.number().int().nonnegative(),
  status: z.enum(['running', 'passed', 'failed', 'error', 'aborted']),
  endedAt: z.number().int().nonnegative().optional(),
})
export type SimulationJobFile = z.infer<typeof SimulationJobFileSchema>

export interface SimulationJobHandle {
  readonly jobId: string
  readonly jobDir: string
  readonly completion: Promise<SimJobEndPayload>
  cancel(reason: string): void
}

export interface StartSimulationJobOptions {
  readonly shell: SimulationShell
  readonly config: Config
  /** Deprecated input accepted for source compatibility; never persisted. */
  readonly sessionId?: string
  readonly cwd: string
  readonly simDir: string
  readonly project: SimProject
  readonly tool: SimTool
  readonly name?: string
  readonly settings: SimProjectSettings
  readonly sandboxPolicy?: ShellExecRequest['sandboxPolicy']
  readonly record: SimulationRecord
  readonly warn: (message: string) => void
  /** Test/package override; production discovers the bundled py directory. */
  readonly pythonPackageDir?: string
}

async function writeJobJson(jobDir: string, value: unknown): Promise<void> {
  const path = join(jobDir, 'job.json')
  const temporary = `${path}.${process.pid}.tmp`
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  try {
    await rename(temporary, path)
  } catch {
    await rm(path, { force: true })
    await rename(temporary, path)
  }
}

/** Start a job after its durable start record; subprocess completion stays in the background. */
export async function startSimulationJob(options: StartSimulationJobOptions): Promise<SimulationJobHandle> {
  const jobId = newSimulationId('job')
  const jobDir = join(options.simDir, jobId)
  if (!isPathInside(options.simDir, jobDir)) throw new Error(`invalid simulation job directory: ${jobDir}`)
  try {
    await mkdir(jobDir, { recursive: true })
  } catch (error) {
    throw new Error(`cannot create simulation job directory ${jobDir}; use a workspace-write session and keep Config.simDir inside the workspace`, { cause: error })
  }
  const startedAt = Date.now()
  const start: SimJobStartPayload = {
    version: 1,
    jobId,
    ...options.name !== undefined ? { name: options.name } : {},
    projectId: options.project.projectId,
    tool: options.tool,
    rootPath: options.project.rootPath,
    settings: options.settings,
    startedAt,
  }
  await writeFile(join(jobDir, 'settings.json'), `${JSON.stringify(simulationSettings(options.project, options.tool, options.settings, options.config), null, 2)}\n`, 'utf8')
  await writeJobJson(jobDir, { ...start, status: 'running' })
  await options.record(XL_EVENTS.simJobStart, start)
  const controller = new AbortController()
  let completion: Promise<SimJobEndPayload>
  completion = (async (): Promise<SimJobEndPayload> => {
    const phases: SimPhasePayload[] = []
    let terminal: SimJobEndPayload | undefined
    try {
      const dialect = options.shell.program?.dialect ?? (process.platform === 'win32' ? 'pwsh' : 'bash')
      const python = await resolveSimulationPython(options.shell, options.config.simPython, jobDir, controller.signal)
      if (python.length === 0) throw new Error('Config.simPython is empty; configure a Python interpreter with xl_sim installed')
      const command = simulationCommandLine([
        ...python, '-m', 'xl_sim', 'run', '--settings', join(jobDir, 'settings.json'), '--out', jobDir,
      ], dialect)
      const spec = options.shell.resolve({
        command,
        workdir: jobDir,
        timeoutMs: options.config.simTimeoutMs,
        stdoutMaxBytes: 1024 * 1024,
        env: simulationPythonEnvironment(options.pythonPackageDir ?? simulationPythonPackageDir()),
        signal: controller.signal,
        ...options.sandboxPolicy !== undefined ? { sandboxPolicy: options.sandboxPolicy } : {},
      })
      const execution = await options.shell.execute(spec)
      const result = await execution.result()
      if (result.timedOut) throw new Error(`simulation timed out after ${result.timeoutMs}ms`)
      const raw = parseSimulationJson(result.stdout.text)
      const parsed = PythonResultSchema.parse(raw)
      for (const phase of parsed.phases) {
        if (phase.name !== 'compile' && phase.name !== 'simulate' && phase.name !== 'report') continue
        const record: SimPhasePayload = {
          version: 1,
          jobId,
          phase: phase.name,
          status: phase.exitCode === 0 ? 'completed' : 'failed',
          ...phase.durationMs !== undefined ? { durationMs: phase.durationMs } : {},
        }
        phases.push(record)
        await options.record(XL_EVENTS.simPhase, record)
      }
      const artifacts: SimArtifact[] = []
      const canonicalJobDir = await realpath(jobDir)
      for (const artifact of parsed.artifacts) {
        const absolutePath = isAbsolute(artifact.path) ? resolve(artifact.path) : resolve(jobDir, artifact.path)
        if (!isPathInside(jobDir, absolutePath)) {
          options.warn(`xl-build simulation ${jobId}: ignored artifact outside job directory: ${artifact.path}`)
          continue
        }
        let canonicalPath: string
        let info: Awaited<ReturnType<typeof stat>>
        try {
          canonicalPath = await realpath(absolutePath)
          info = await stat(canonicalPath)
        } catch {
          options.warn(`xl-build simulation ${jobId}: ignored unavailable artifact: ${artifact.path}`)
          continue
        }
        if (!isPathInside(canonicalJobDir, canonicalPath) || !info.isFile()) {
          options.warn(`xl-build simulation ${jobId}: ignored artifact that is not a regular file inside the job directory: ${artifact.path}`)
          continue
        }
        const displayPath = relative(jobDir, canonicalPath).replaceAll('\\', '/')
        artifacts.push({
          ref: {
            id: canonicalPath,
            nodeId: jobId,
            kind: artifact.kind,
            path: canonicalPath,
            title: displayPath.split('/').pop() ?? displayPath,
            ...artifact.bytes !== undefined ? { bytes: artifact.bytes } : {},
          },
          path: canonicalPath,
          kind: artifact.kind,
          ...artifact.bytes !== undefined ? { bytes: artifact.bytes } : {},
        })
      }
      const resultPath = join(jobDir, 'result.json')
      artifacts.push({
        ref: { id: resultPath, nodeId: jobId, kind: 'json', path: resultPath, title: 'result.json' },
        path: resultPath,
        kind: 'json',
      })
      const endedAt = Date.now()
      const status = controller.signal.aborted || result.aborted ? 'aborted' : parsed.status
      terminal = {
        ...start,
        endedAt,
        durationMs: endedAt - startedAt,
        status,
        phases: phases.map(({ version: _version, jobId: _jobId, ...phase }) => phase),
        ...parsed.error !== undefined ? { error: parsed.error } : {},
        ...parsed.summary !== undefined ? { summary: parsed.summary } : {},
        diagnostics: simulationDiagnostics(parsed.diagnostics, options.project.rootPath),
        truncated: parsed.truncated ?? result.stdout.truncated,
        artifacts,
      }
    } catch (error) {
      const endedAt = Date.now()
      terminal = {
        ...start,
        endedAt,
        durationMs: endedAt - startedAt,
        status: controller.signal.aborted ? 'aborted' : 'error',
        phases: phases.map(({ version: _version, jobId: _jobId, ...phase }) => phase),
        error: error instanceof Error ? error.message : String(error),
        diagnostics: [],
        truncated: false,
        artifacts: [],
      }
    }
    const parsedTerminal = SimJobEndStatusSchema.parse(terminal.status)
    terminal = { ...terminal, status: parsedTerminal }
    await writeJobJson(jobDir, { ...start, status: terminal.status, endedAt: terminal.endedAt })
    await writeFile(join(jobDir, 'result.json'), `${JSON.stringify(terminal, null, 2)}\n`, 'utf8')
    await options.record(XL_EVENTS.simJobEnd, terminal)
    return terminal
  })()
  // The service observes this promise; this handler only prevents an
  // unobserved record/flush rejection from becoming an unhandled rejection.
  completion.catch(error => options.warn(`xl-build simulation ${jobId}: terminal record failed: ${error instanceof Error ? error.message : String(error)}`))
  return {
    jobId,
    jobDir,
    completion,
    cancel: reason => controller.abort(new Error(reason)),
  }
}

/** Load a global job; a legacy sessionId is metadata, never an ownership filter. */
export async function loadSimulationJob(simDir: string, jobId: string, sessionId?: string): Promise<SimulationJobFile> {
  if (!/^job-[a-zA-Z0-9-]+$/.test(jobId)) throw new Error(`invalid simulation job id "${jobId}"`)
  const path = join(simDir, jobId, 'job.json')
  const parsed = SimulationJobFileSchema.safeParse(JSON.parse(await readFile(path, 'utf8')))
  if (!parsed.success) throw new Error(`simulation job ${jobId} is missing or invalid at ${path}`)
  void sessionId
  return parsed.data
}

/** Remove settled global jobs beyond retention; legacy session filters are ignored. */
export async function pruneSimulationJobs(simDir: string, keep: number, warn: (message: string) => void, sessionId?: string): Promise<string[]> {
  void sessionId
  let names: string[]
  try {
    names = await readdir(simDir)
  } catch {
    return []
  }
  const jobs: SimulationJobFile[] = []
  for (const name of names.filter(candidate => candidate.startsWith('job-'))) {
    try {
      const job = await loadSimulationJob(simDir, name)
      if (job.status !== 'running') jobs.push(job)
    } catch (error) {
      warn(`xl-build simulation: ignored invalid job ${name} during prune: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  jobs.sort((left, right) => (right.endedAt ?? 0) - (left.endedAt ?? 0))
  const removed = jobs.slice(keep)
  for (const job of removed) await rm(join(simDir, job.jobId), { recursive: true, force: true })
  return removed.map(job => job.jobId)
}
