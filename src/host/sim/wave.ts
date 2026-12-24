/** Background GTKWave launcher. Launching a viewer never settles a simulation job. */
import { realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, resolve } from 'node:path'
import { z } from 'zod'
import type { ShellExecRequest } from '@deepseek-ai/dsh-shell'
import { SimArtifactSchema } from '../events.ts'
import { isPathInside } from '../paths.ts'
import { loadSimulationJob, simulationCommandLine, splitSimulationCommand, type SimulationShell } from './runner.ts'

export interface WaveEnvironment {
  readonly env: Record<string, string>
  readonly executable: string
  readonly args: readonly string[]
}

/** Build a purely additive environment; absolute Windows installs supply bin/share. */
export function gtkWaveEnvironment(
  command: string,
  platform: NodeJS.Platform = process.platform,
  ambient: NodeJS.ProcessEnv = process.env,
): WaveEnvironment {
  const [executable = '', ...args] = splitSimulationCommand(command)
  if (executable === '') throw new Error('Config.simGtkWaveCommand is empty; configure gtkwave or an absolute gtkwave.exe')
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(ambient)) if (value !== undefined) env[key] = value
  if (platform === 'win32' && isAbsolute(executable)) {
    const bin = dirname(executable)
    const share = resolve(bin, '..', 'share')
    env.PATH = [bin, env.PATH].filter(Boolean).join(';')
    env.XDG_DATA_DIRS = [share, env.XDG_DATA_DIRS].filter(Boolean).join(';')
  }
  return { env, executable, args }
}

export interface LaunchGtkWaveOptions {
  readonly shell: SimulationShell
  readonly command: string
  readonly wavePath: string
  readonly cwd: string
  readonly warn: (message: string) => void
  readonly sandboxPolicy?: ShellExecRequest['sandboxPolicy']
  readonly platform?: NodeJS.Platform
  readonly ambient?: NodeJS.ProcessEnv
}

function launchFailure(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error)
  return new Error(`GTKWave failed to start: ${message}; install GTKWave or configure Config.simGtkWaveCommand`, { cause: error })
}

/** Start through the Host shell, observe startup briefly, and never await GUI exit. */
export async function launchGtkWave(options: LaunchGtkWaveOptions): Promise<void> {
  const configured = gtkWaveEnvironment(options.command, options.platform, options.ambient)
  let execution: Awaited<ReturnType<SimulationShell['execute']>>
  try {
    execution = await options.shell.execute(options.shell.resolve({
      command: simulationCommandLine(
        [configured.executable, ...configured.args, options.wavePath],
        options.shell.program?.dialect ?? ((options.platform ?? process.platform) === 'win32' ? 'pwsh' : 'bash'),
      ),
      workdir: options.cwd,
      // Shell timeout values must be positive; `none` means this placeholder arms no timer.
      timeoutMs: 1,
      onExpiry: 'none',
      stdoutMaxBytes: 64 * 1024,
      env: configured.env,
      sandboxPolicy: options.sandboxPolicy,
    }))
  } catch (error) {
    throw launchFailure(error)
  }
  const completion = execution.result()
  let timer: NodeJS.Timeout | undefined
  const early = await Promise.race([
    completion.then(
      result => ({ kind: 'settled' as const, result }),
      (error: unknown) => ({ kind: 'failed' as const, error }),
    ),
    new Promise<{ kind: 'pending' }>(resolvePending => {
      timer = setTimeout(() => resolvePending({ kind: 'pending' }), 50)
    }),
  ]).finally(() => { if (timer !== undefined) clearTimeout(timer) })
  if (early.kind === 'failed') throw launchFailure(early.error)
  if (early.kind === 'settled' && early.result.exitCode !== 0) {
    throw launchFailure(new Error(`process exited with code ${String(early.result.exitCode)}: ${early.result.stderr.text.trim()}`))
  }
  void completion.then(result => {
    if (result.exitCode !== 0 || result.aborted) {
      options.warn(`xl-build GTKWave exited with code ${String(result.exitCode)}${result.aborted ? ' (aborted)' : ''}`)
    }
  }, (error: unknown) => options.warn(`xl-build GTKWave failed after launch: ${error instanceof Error ? error.message : String(error)}`))
}

const WaveResultSchema = z.object({ artifacts: z.array(SimArtifactSchema).default([]) })

/** Resolve a job-owned VCD without allowing an artifact record to escape the job directory. */
export async function simulationWavePath(simDir: string, jobId: string, requestedPath?: string, sessionId?: string): Promise<string> {
  await loadSimulationJob(simDir, jobId, sessionId)
  const jobDir = resolve(simDir, jobId)
  let artifacts: z.infer<typeof SimArtifactSchema>[] = []
  try {
    const { readFile } = await import('node:fs/promises')
    artifacts = WaveResultSchema.parse(JSON.parse(await readFile(resolve(jobDir, 'result.json'), 'utf8'))).artifacts
  } catch {
    // A missing result file falls back to the contract's conventional wave.vcd.
  }
  const candidate = requestedPath ?? artifacts.find(artifact => {
    const lower = artifact.path.toLowerCase()
    return lower.endsWith('.vcd') || lower.endsWith('.ghw') || lower.endsWith('.fst') || artifact.kind.toLowerCase().includes('wave')
  })?.path ?? resolve(jobDir, 'wave.vcd')
  const wavePath = isAbsolute(candidate) ? resolve(candidate) : resolve(jobDir, candidate)
  if (!isPathInside(jobDir, wavePath)) throw new Error(`wave artifact escapes job ${jobId}: ${candidate}`)
  const [canonicalJobDir, canonicalWavePath] = await Promise.all([
    realpath(jobDir).catch(() => undefined),
    realpath(wavePath).catch(() => undefined),
  ])
  if (canonicalJobDir !== undefined && canonicalWavePath !== undefined && !isPathInside(canonicalJobDir, canonicalWavePath)) {
    throw new Error(`wave artifact escapes job ${jobId} through a symbolic link: ${candidate}`)
  }
  const info = canonicalWavePath === undefined ? undefined : await stat(canonicalWavePath).catch(() => undefined)
  if (canonicalWavePath === undefined || info?.isFile() !== true) {
    throw new Error(`job ${jobId} has no VCD waveform. Add $dumpfile/$dumpvars to the Verilog testbench and rerun it (expected ${wavePath})`)
  }
  return canonicalWavePath
}
