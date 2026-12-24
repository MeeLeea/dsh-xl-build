import type { ShellExecRequest, ShellExecSpec, ShellRunResult } from '@deepseek-ai/dsh-shell'
import { mkdir, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { splitSimulationCommand, type SimulationShell } from '../src/host/sim/runner.ts'
import { launchGtkWave, simulationWavePath } from '../src/host/sim/wave.ts'

function result(overrides: Partial<ShellRunResult> = {}): ShellRunResult {
  return {
    exitCode: 0, signal: null, timedOut: false, aborted: false, timeoutMs: 0,
    stdout: { text: '', truncated: false }, stderr: { text: '', truncated: false }, ...overrides,
  }
}

class WaveShell implements SimulationShell {
  readonly program = { dialect: 'pwsh' as const }
  readonly requests: ShellExecSpec[] = []
  failure?: Error
  exitCode: number | null = null

  resolve(request: ShellExecRequest): ShellExecSpec {
    return {
      command: request.command, workdir: request.workdir, timeoutMs: request.timeoutMs,
      onExpiry: request.onExpiry ?? 'kill', stdoutMaxBytes: request.stdoutMaxBytes ?? 1024,
      env: request.env, sandboxPolicy: request.sandboxPolicy,
    }
  }

  async execute(spec: ShellExecSpec) {
    this.requests.push(spec)
    return {
      result: () => this.failure !== undefined
        ? Promise.reject(this.failure)
        : this.exitCode === null ? new Promise<ShellRunResult>(() => {}) : Promise.resolve(result({ exitCode: this.exitCode })),
    }
  }
}

describe('GTKWave Host shell launch', () => {
  it('uses the shell without a deadline and returns while the GUI remains running', async () => {
    const shell = new WaveShell()
    const started = Date.now()
    await launchGtkWave({
      shell, command: 'C:\\tools\\GTKWave\\bin\\gtkwave.exe --fast', wavePath: 'D:\\work dir\\job 1\\wave.vcd',
      cwd: 'D:\\work dir', platform: 'win32', ambient: { PATH: 'C:\\msys64\\ucrt64\\bin;D:\\mingw64\\bin' }, warn: () => {},
    })
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(shell.requests).toHaveLength(1)
    const request = shell.requests[0]!
    expect(request.onExpiry).toBe('none')
    expect(request.workdir).toBe('D:\\work dir')
    expect(request.command.startsWith('& ')).toBe(true)
    expect(splitSimulationCommand(request.command.slice(2))).toEqual([
      'C:\\tools\\GTKWave\\bin\\gtkwave.exe', '--fast', 'D:\\work dir\\job 1\\wave.vcd',
    ])
    expect(request.env?.PATH?.split(';')[0]).toBe('C:\\tools\\GTKWave\\bin')
    expect(request.env?.XDG_DATA_DIRS?.split(';')[0]).toBe('C:\\tools\\GTKWave\\share')
  })

  it('reports immediate spawn failures instead of pretending launch succeeded', async () => {
    const shell = new WaveShell()
    shell.failure = new Error('spawn gtkwave ENOENT')
    await expect(launchGtkWave({
      shell, command: 'gtkwave', wavePath: 'wave.vcd', cwd: '.', warn: () => {},
    })).rejects.toThrow(/GTKWave failed to start.*ENOENT.*simGtkWaveCommand/)
  })

  it('reports an executable that exits during startup', async () => {
    const shell = new WaveShell()
    shell.exitCode = 1
    await expect(launchGtkWave({
      shell, command: 'gtkwave', wavePath: 'wave.vcd', cwd: '.', warn: () => {},
    })).rejects.toThrow(/GTKWave failed to start.*code 1/)
  })
})

describe('simulation waveform containment', () => {
  it('rejects a waveform symlink that resolves outside the job directory', async () => {
    const root = join(tmpdir(), `xl-sim-wave-${randomUUID()}`)
    const simDir = join(root, '.sim')
    const jobDir = join(simDir, 'job-one')
    const outside = join(root, 'outside')
    await mkdir(jobDir, { recursive: true })
    await mkdir(outside, { recursive: true })
    await writeFile(join(outside, 'wave.vcd'), 'secret\n')
    await writeFile(join(jobDir, 'job.json'), JSON.stringify({
      version: 1, jobId: 'job-one', projectId: 'project-one', tool: 'verilog', rootPath: root,
      settings: {}, startedAt: 1, status: 'passed', endedAt: 2,
    }))
    await writeFile(join(jobDir, 'result.json'), JSON.stringify({ artifacts: [{
      path: 'linked/wave.vcd', kind: 'vcd',
      ref: { id: 'linked/wave.vcd', nodeId: 'job-one', path: join(jobDir, 'linked', 'wave.vcd'), kind: 'vcd' },
    }] }))
    await symlink(outside, join(jobDir, 'linked'), 'junction')
    await expect(simulationWavePath(simDir, 'job-one')).rejects.toThrow(/escapes job job-one through a symbolic link/)
  })
})
