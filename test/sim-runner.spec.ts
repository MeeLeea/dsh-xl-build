import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import type { PluginRecordMap } from '@deepseek-ai/dsh-session-store'
import type { ShellExecRequest, ShellExecSpec, ShellRunResult } from '@deepseek-ai/dsh-shell'
import { describe, expect, it } from 'vitest'
import { Config } from '../src/host/config.ts'
import { XL_EVENTS, type SimProject } from '../src/host/events.ts'
import { loadSimulationJob, parseSimulationJson, pruneSimulationJobs, simulationCommandLine, simulationDiagnostics, simulationSettings, splitSimulationCommand, type SimulationRecord, type SimulationShell } from '../src/host/sim/runner.ts'
import { startSimulationJob } from '../src/host/sim/runner.ts'
import { startSimulationCheck } from '../src/host/sim/check.ts'

function result(stdout: string, overrides: Partial<ShellRunResult> = {}): ShellRunResult {
  return {
    exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: 1,
    stdout: { text: stdout, truncated: false }, stderr: { text: '', truncated: false },
    ...overrides,
  }
}

class FakeShell implements SimulationShell {
  readonly program = { dialect: 'pwsh' as const }
  readonly requests: ShellExecSpec[] = []
  runStdout = JSON.stringify({ version: 1, job_id: 'python-id', status: 'passed', phases: [], warnings: [], artifacts: [] })
  pythonVersion = 'Python 3.13.0'
  runError?: Error
  runResultOverrides: Partial<ShellRunResult> = {}
  waitForAbort = false
  onRun?: (workdir: string) => Promise<void>
  checkStdout = JSON.stringify({ ok: true, diagnostics: [{ severity: 'warning', message: '  padded  ', file: 'tb.v', line: 2 }] })

  resolve(request: ShellExecRequest): ShellExecSpec {
    const spec: ShellExecSpec = {
      command: request.command, workdir: request.workdir,
      env: request.env, signal: request.signal, timeoutMs: request.timeoutMs,
      onExpiry: 'kill', sandboxPolicy: request.sandboxPolicy,
      stdoutMaxBytes: request.stdoutMaxBytes ?? 1024 * 1024,
    }
    return spec
  }

  async execute(spec: ShellExecSpec) {
    this.requests.push(spec)
    const args = splitSimulationCommand(spec.command)
    if (args.includes('--version')) {
      return { result: () => Promise.resolve(result(this.pythonVersion, this.pythonVersion === '' ? { exitCode: 1 } : {})) }
    }
    if (this.runError !== undefined) return Promise.reject(this.runError)
    const isCheck = args.includes('check')
    if (!isCheck) await this.onRun?.(spec.workdir!)
    return {
      result: () => new Promise<ShellRunResult>((resolve) => {
        if (this.waitForAbort && !isCheck) {
          if (spec.signal?.aborted === true) resolve(result(this.runStdout, { ...this.runResultOverrides, aborted: true }))
          else spec.signal?.addEventListener('abort', () => resolve(result(this.runStdout, { ...this.runResultOverrides, aborted: true })), { once: true })
          return
        }
        resolve(result(isCheck ? this.checkStdout : this.runStdout, this.runResultOverrides))
      }),
    }
  }
}

function tempRoot(): string {
  return join(tmpdir(), `xl-sim-host-${randomUUID()}`)
}

function project(root: string): SimProject {
  return {
    projectId: 'project-1', rootPath: root, updatedAt: 1,
    manifest: { entries: [{ kind: 'verilog', path: 'tb.v', absolutePath: join(root, 'tb.v'), included: true }], settings: {} },
  }
}

function config(root: string) {
  return Config({ simEnabled: true, simDir: '.sim', simRecentJobs: 2, simVerilogCommand: 'iverilog -g2012' })
}

function recorder(events: Array<{ type: string, data: unknown }>): SimulationRecord {
  return async <K extends keyof PluginRecordMap>(event: K, data: PluginRecordMap[K]) => {
    events.push({ type: event, data })
  }
}

function runOptions(shell: FakeShell, root: string, events: Array<{ type: string, data: unknown }>) {
  return {
    shell, config: config(root), project: project(root), settings: {}, tool: 'verilog' as const,
    simDir: join(root, '.sim'), cwd: root, sessionId: 'session-1',
    record: recorder(events), pythonPackageDir: root, warn: () => {},
  }
}

describe('simulation command and result contracts', () => {
  it('splits PowerShell/Unix command strings and re-quotes persisted argv losslessly', () => {
    const argv = ['C:\\Program Files\\iverilog\\bin\\iverilog.exe', '-DNAME=a b', 'a"b', 'a$b', '', '--', 'literal']
    const quoted = simulationCommandLine(argv, 'pwsh')
    expect(quoted.startsWith('& ')).toBe(true)
    expect(splitSimulationCommand(quoted.slice(2))).toEqual(argv)
    expect(simulationCommandLine(splitSimulationCommand(quoted.slice(2)), 'pwsh')).toBe(quoted)
    const unix = simulationCommandLine(argv, 'bash')
    expect(splitSimulationCommand(unix)).toEqual(argv)
    expect(splitSimulationCommand('')).toEqual([])
  })

  it('uses the last complete JSON object and rejects missing/malformed output', () => {
    expect(parseSimulationJson('noise\n{"version":1,"status":"passed"}\n')).toMatchObject({ status: 'passed' })
    expect(parseSimulationJson('{"version":1,"status":"passed"}\ntrailing')).toMatchObject({ status: 'passed' })
    expect(() => parseSimulationJson('{"version":1,"status":"passed"} trailing')).toThrow(/final JSON/)
    expect(() => parseSimulationJson('{"version":1')).toThrow(/final JSON/)
    expect(() => parseSimulationJson('"not an object"')).toThrow(/final JSON/)
  })

  it('builds typed settings and normalizes diagnostics', () => {
    const cfg = config('C:\\work')
    const settings = simulationSettings(project('C:\\work'), 'verilog', { files: ['a b.v'] }, cfg)
    expect(settings.iverilog).toBe('iverilog -g2012')
    expect(settings.files).toEqual(['a b.v'])
    expect(settings).not.toHaveProperty('systemcHome')
    expect(simulationSettings(project('C:\\work'), 'systemc', {}, { ...cfg, simSystemcHome: 'D:\\SystemC' }).systemcHome)
      .toBe('D:\\SystemC')
    expect(simulationDiagnostics([{ severity: 'info', message: 'x'.repeat(600), file: 'C:\\Work\\RTL\\a.v' }], 'c:\\work\\rtl'))
      .toEqual([{ severity: 'info', message: 'x'.repeat(500), messageTruncated: true, file: 'a.v', line: 0, column: 0 }])
    expect(() => splitSimulationCommand("'unterminated")).toThrow(/unterminated quote/)
  })
})

describe('simulation runner', () => {
  it('runs in the job directory, passes PYTHONPATH, emits records and persists result.json', async () => {
    const root = tempRoot()
    await mkdir(root, { recursive: true })
    const shell = new FakeShell()
    const events: Array<{ type: string, data: unknown }> = []
    const handle = await startSimulationJob({ ...runOptions(shell, root, events), name: 'ALU smoke test' })
    const settled = await handle.completion
    expect(settled.status).toBe('passed')
    const run = shell.requests.find(request => splitSimulationCommand(request.command).includes('run'))!
    expect(run.workdir).toBe(handle.jobDir)
    expect(run.env?.PYTHONPATH).toContain(root)
    expect(run.stdoutMaxBytes).toBe(1024 * 1024)
    expect(events.map(event => event.type)).toEqual([XL_EVENTS.simJobStart, XL_EVENTS.simJobEnd])
    expect(events[0]?.data).toMatchObject({ name: 'ALU smoke test' })
    const stored = JSON.parse(await readFile(join(handle.jobDir, 'result.json'), 'utf8'))
    expect(stored.artifacts.some((artifact: { kind: string }) => artifact.kind === 'json')).toBe(true)
    const jobFile = JSON.parse(await readFile(join(handle.jobDir, 'job.json'), 'utf8'))
    expect(jobFile.status).toBe('passed')
    expect(jobFile.name).toBe('ALU smoke test')
    expect((await loadSimulationJob(join(root, '.sim'), handle.jobId)).name).toBe('ALU smoke test')
    expect(jobFile).not.toHaveProperty('sessionId')
    expect(stored.artifacts.every((artifact: { ref: { path: string } }) => !artifact.ref.path.startsWith('dsh-resource:'))).toBe(true)
  })

  it('fails before launching when no usable Python interpreter exists', async () => {
    const root = tempRoot()
    const shell = new FakeShell()
    shell.pythonVersion = ''
    const events: Array<{ type: string, data: unknown }> = []
    const handle = await startSimulationJob(runOptions(shell, root, events))
    expect((await handle.completion).status).toBe('error')
    expect(shell.requests.filter(request => splitSimulationCommand(request.command).includes('run'))).toHaveLength(0)
    expect(shell.requests.filter(request => splitSimulationCommand(request.command).includes('--version'))).toHaveLength(2)
  })

  it('records only regular artifacts whose real paths remain inside the job', async () => {
    const root = tempRoot()
    const outside = join(root, 'outside')
    await mkdir(outside, { recursive: true })
    await writeFile(join(outside, 'escape.vcd'), 'secret\n')
    const shell = new FakeShell()
    shell.runStdout = JSON.stringify({
      version: 1, job_id: 'python-id', status: 'passed', phases: [], warnings: [],
      artifacts: [
        { path: 'inside.vcd', kind: 'vcd' },
        { path: 'linked/escape.vcd', kind: 'vcd' },
        { path: 'missing.vcd', kind: 'vcd' },
      ],
    })
    shell.onRun = async workdir => {
      await writeFile(join(workdir, 'inside.vcd'), 'wave\n')
      await symlink(outside, join(workdir, 'linked'), 'junction')
    }
    const handle = await startSimulationJob(runOptions(shell, root, []))
    const settled = await handle.completion
    expect(settled.status).toBe('passed')
    expect(settled.artifacts.map(artifact => artifact.path)).toContain(join(handle.jobDir, 'inside.vcd'))
    expect(settled.artifacts.some(artifact => artifact.path.includes('escape.vcd') || artifact.path.includes('missing.vcd'))).toBe(false)
  })

  it('turns a launcher failure into an error terminal without unhandled rejection', async () => {
    const root = tempRoot()
    const shell = new FakeShell()
    shell.runError = new Error('iverilog not installed')
    const handle = await startSimulationJob(runOptions(shell, root, []))
    const settled = await handle.completion
    expect(settled.status).toBe('error')
    expect(settled.error).toContain('iverilog not installed')
  })

  it('cancels a running child and writes an aborted terminal', async () => {
    const root = tempRoot()
    const shell = new FakeShell()
    shell.waitForAbort = true
    const handle = await startSimulationJob(runOptions(shell, root, []))
    while (shell.requests.filter(request => splitSimulationCommand(request.command).includes('run')).length === 0) await new Promise(resolve => setImmediate(resolve))
    handle.cancel('test cancellation')
    expect((await handle.completion).status).toBe('aborted')
  })

  it('records a shell timeout as an error even if stdout contains a passing JSON result', async () => {
    const root = tempRoot()
    const shell = new FakeShell()
    shell.runResultOverrides = { timedOut: true, timeoutMs: 123 }
    const handle = await startSimulationJob(runOptions(shell, root, []))
    const settled = await handle.completion
    expect(settled.status).toBe('error')
    expect(settled.error).toContain('timed out after 123ms')
  })

  it('reloads a terminal job and prunes only the oldest settled jobs', async () => {
    const root = tempRoot()
    const shell = new FakeShell()
    const original = await startSimulationJob(runOptions(shell, root, []))
    await original.completion
    expect((await loadSimulationJob(join(root, '.sim'), original.jobId)).status).toBe('passed')
    const next = await startSimulationJob(runOptions(shell, root, []))
    await next.completion
    const third = await startSimulationJob(runOptions(shell, root, []))
    await third.completion
    expect(await pruneSimulationJobs(join(root, '.sim'), 2, () => {})).toEqual([original.jobId])
    await expect(loadSimulationJob(join(root, '.sim'), original.jobId)).rejects.toThrow()
  })

  it('reads legacy session-tagged jobs without ownership filtering and prunes globally', async () => {
    const root = tempRoot()
    const shell = new FakeShell()
    const owned = await startSimulationJob(runOptions(shell, root, []))
    await owned.completion
    const other = await startSimulationJob({ ...runOptions(shell, root, []), sessionId: 'session-2' })
    await other.completion
    const legacyPath = join(root, '.sim', owned.jobId, 'job.json')
    const legacy = JSON.parse(await readFile(legacyPath, 'utf8'))
    legacy.sessionId = 'session-1'
    const { writeFile } = await import('node:fs/promises')
    await writeFile(legacyPath, JSON.stringify(legacy), 'utf8')
    expect((await loadSimulationJob(join(root, '.sim'), owned.jobId, 'session-2')).sessionId).toBe('session-1')
    const removed = await pruneSimulationJobs(join(root, '.sim'), 0, () => {}, 'session-1')
    expect(new Set(removed)).toEqual(new Set([owned.jobId, other.jobId]))
  })

  it('runs a file check with the same interpreter and normalized diagnostics', async () => {
    const root = tempRoot()
    const shell = new FakeShell()
    const events: Array<{ type: string, data: unknown }> = []
    const handle = await startSimulationCheck({
      shell, config: config(root), project: project(root), entry: project(root).manifest.entries[0]!, simDir: join(root, '.sim'),
      record: recorder(events), pythonPackageDir: root,
    })
    const settled = await handle.completion
    expect(settled.ok).toBe(true)
    expect(settled.logPath?.endsWith(join('logs', 'check.log'))).toBe(true)
    expect(settled.diagnostics[0]?.message).toBe('  padded  ')
    expect(shell.requests.at(-1)?.workdir).toContain(join('.sim', 'checks'))
    expect(events.map(event => event.type)).toEqual([XL_EVENTS.simCheckStart, XL_EVENTS.simCheckDone])
    expect(events[0]?.data).toMatchObject({ logPath: settled.logPath })
    expect(events[1]?.data).toMatchObject({ logPath: settled.logPath })
    shell.runResultOverrides = { timedOut: true, timeoutMs: 123 }
    const timedOut = await startSimulationCheck({
      shell, config: config(root), project: project(root), entry: project(root).manifest.entries[0]!, simDir: join(root, '.sim'),
      record: recorder([]), pythonPackageDir: root,
    })
    expect(await timedOut.completion).toMatchObject({ ok: false, error: 'simulation check timed out after 123ms' })
  })
})
