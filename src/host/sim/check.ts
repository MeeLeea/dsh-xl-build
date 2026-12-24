/** Background single-file checks, using the same shell and JSON boundary as runs. */
import { createHash } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import type { ShellExecRequest } from '@deepseek-ai/dsh-shell'
import type { Config } from '../config.ts'
import { XL_EVENTS, type SimCheckDonePayload, type SimCheckStartPayload, type SimProject, type SimProjectEntry } from '../events.ts'
import { parseSimulationJson, resolveSimulationPython, simulationCommandLine, simulationDiagnostics, simulationPythonEnvironment, simulationPythonPackageDir, type SimulationRecord, type SimulationShell } from './runner.ts'

const CheckResultSchema = z.object({
  ok: z.boolean(),
  diagnostics: z.array(z.record(z.string(), z.unknown())).default([]),
  truncated: z.boolean().optional(),
  error: z.string().optional(),
})

export interface SimulationCheckHandle {
  readonly path: string
  readonly completion: Promise<SimCheckDonePayload>
  cancel(reason: string): void
}

export interface StartSimulationCheckOptions {
  readonly shell: SimulationShell
  readonly config: Config
  readonly project: SimProject
  readonly entry: SimProjectEntry
  readonly simDir: string
  readonly sandboxPolicy?: ShellExecRequest['sandboxPolicy']
  readonly record: SimulationRecord
  readonly pythonPackageDir?: string
}

/** Start one check and return before the compiler settles. */
export async function startSimulationCheck(options: StartSimulationCheckOptions): Promise<SimulationCheckHandle> {
  const tool = options.entry.kind === 'cpp' || options.entry.kind === 'systemc' || options.entry.path.toLowerCase().endsWith('.h') ? 'cpp' : 'verilog'
  const startedAt = Date.now()
  const checkDir = join(options.simDir, 'checks', createHash('sha256').update(`${options.project.projectId}\0${options.entry.path}`).digest('hex').slice(0, 24))
  const start: SimCheckStartPayload = {
    version: 1,
    projectId: options.project.projectId,
    path: options.entry.path,
    logPath: join(checkDir, 'logs', 'check.log'),
    tool,
    startedAt,
  }
  await mkdir(checkDir, { recursive: true })
  await options.record(XL_EVENTS.simCheckStart, start)
  const controller = new AbortController()
  const completion = (async (): Promise<SimCheckDonePayload> => {
    try {
      const dialect = options.shell.program?.dialect ?? (process.platform === 'win32' ? 'pwsh' : 'bash')
      const python = await resolveSimulationPython(options.shell, options.config.simPython, checkDir, controller.signal)
      const commandTokens = [
        ...python, '-m', 'xl_sim', 'check', '--tool', tool,
        '--project', options.project.rootPath, '--file', options.entry.absolutePath, '--out', checkDir,
        ...(tool === 'verilog'
          ? ['--iverilog', options.config.simVerilogCommand]
          : ['--cpp-compiler', options.config.simCppCompiler]),
      ]
      const execution = await options.shell.execute(options.shell.resolve({
        command: simulationCommandLine(commandTokens, dialect),
        workdir: checkDir,
        timeoutMs: options.config.simTimeoutMs,
        stdoutMaxBytes: 1024 * 1024,
        env: simulationPythonEnvironment(options.pythonPackageDir ?? simulationPythonPackageDir()),
        signal: controller.signal,
        ...options.sandboxPolicy !== undefined ? { sandboxPolicy: options.sandboxPolicy } : {},
      }))
      const result = await execution.result()
      if (result.timedOut) throw new Error(`simulation check timed out after ${result.timeoutMs}ms`)
      const parsed = CheckResultSchema.parse(parseSimulationJson(result.stdout.text))
      return {
        ...start,
        finishedAt: Date.now(),
        ok: controller.signal.aborted || result.aborted ? false : parsed.ok,
        ...parsed.error !== undefined ? { error: parsed.error } : {},
        diagnostics: simulationDiagnostics(parsed.diagnostics, options.project.rootPath),
        truncated: parsed.truncated ?? result.stdout.truncated,
      }
    } catch (error) {
      return {
        ...start,
        finishedAt: Date.now(),
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        diagnostics: [],
        truncated: false,
      }
    }
  })()
  const recorded = completion.then(async result => {
    await options.record(XL_EVENTS.simCheckDone, result)
    return result
  })
  return { path: options.entry.path, completion: recorded, cancel: reason => controller.abort(new Error(reason)) }
}
