import { describe, expect, it } from 'vitest'
import { parseSimulationCommand, tokenizeSimulationCommand } from '../src/host/sim/command.ts'
import { gtkWaveEnvironment } from '../src/host/sim/wave.ts'

describe('/sim parsing', () => {
  it('tokenizes quoting and supports the client positional tool form', () => {
    expect(tokenizeSimulationCommand('run "project one" verilog')).toEqual(['run', 'project one', 'verilog'])
    expect(parseSimulationCommand('run project-1 verilog')).toEqual({ kind: 'run', projectId: 'project-1', settings: {}, tool: 'verilog' })
    expect(parseSimulationCommand("run project-1 --name 'ALU smoke test' verilog")).toEqual({
      kind: 'run', projectId: 'project-1', settings: {}, tool: 'verilog', name: 'ALU smoke test',
    })
    expect(parseSimulationCommand('run project-1 --top "my top" --duration-ns 20 --tool cpp a.cpp')).toEqual({
      kind: 'run', projectId: 'project-1', settings: { top: 'my top', durationNs: 20, files: ['a.cpp'] }, tool: 'cpp',
    })
  })

  it('round-trips Client double-quote escaping for POSIX and Windows paths', () => {
    const paths = [
      String.raw`/tmp/it's\a "top".v`,
      String.raw`C:\work\it's\a "top".v`,
    ]
    for (const path of paths) {
      const quoted = `"${path.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
      expect(tokenizeSimulationCommand(`run project-1 ${quoted}`)).toEqual(['run', 'project-1', path])
    }
    expect(tokenizeSimulationCommand(String.raw`run project-1 "C:\new\top"`)).toEqual(['run', 'project-1', String.raw`C:\new\top`])
    expect(tokenizeSimulationCommand(String.raw`run project-1 'C:\new\\top'`)).toEqual(['run', 'project-1', String.raw`C:\new\\top`])
  })

  it('parses wave path, settings and cancel, and returns usage for malformed input', () => {
    expect(parseSimulationCommand('wave job-1 waves/a.vcd')).toEqual({ kind: 'wave', jobId: 'job-1', path: 'waves/a.vcd' })
    expect(parseSimulationCommand('top p1')).toEqual({ kind: 'top', projectId: 'p1', top: undefined })
    expect(parseSimulationCommand('include p1 a.v b.v')).toEqual({ kind: 'included', included: true, projectId: 'p1', paths: ['a.v', 'b.v'] })
    expect(parseSimulationCommand('remove p1')).toEqual({ kind: 'remove', projectId: 'p1' })
    expect(parseSimulationCommand('remove')).toMatchObject({ kind: 'usage', reason: 'remove expects exactly one project id' })
    expect(parseSimulationCommand('cancel j')).toEqual({ kind: 'cancel', jobId: 'j' })
    expect(parseSimulationCommand('run p1 --duration-ns nope').kind).toBe('usage')
    expect(parseSimulationCommand("run p1 --name ''").kind).toBe('usage')
    expect(parseSimulationCommand('unknown')).toMatchObject({ kind: 'usage', reason: 'unknown subcommand "unknown"' })
    expect(parseSimulationCommand('')).toEqual({ kind: 'help' })
  })
})

describe('GTKWave launch environment', () => {
  it('derives share/bin from an absolute Windows exe without hard-coded machine paths', () => {
    const configured = gtkWaveEnvironment(
      'C:\\tools\\GTKWave\\bin\\gtkwave.exe', 'win32',
      { PATH: 'C:\\msys64\\ucrt64\\bin;D:\\mingw64\\bin', XDG_DATA_DIRS: 'D:\\existing\\share' },
    )
    expect(configured.executable).toBe('C:\\tools\\GTKWave\\bin\\gtkwave.exe')
    expect(configured.env.XDG_DATA_DIRS?.split(';')).toEqual(['C:\\tools\\GTKWave\\share', 'D:\\existing\\share'])
    expect(configured.env.PATH?.split(';').slice(0, 3)).toEqual(['C:\\tools\\GTKWave\\bin', 'C:\\msys64\\ucrt64\\bin', 'D:\\mingw64\\bin'])
    expect(configured.env.PATH).not.toContain('D:\\work\\deepseek-harness\\scratch-plugin\\gtkwave')
  })

  it('leaves non-Windows environments unchanged apart from the configured command', () => {
    const configured = gtkWaveEnvironment('gtkwave --fast', 'linux', { PATH: '/usr/bin', XDG_DATA_DIRS: '/usr/share' })
    expect(configured.args).toEqual(['--fast'])
    expect(configured.env.PATH).toBe('/usr/bin')
    expect(configured.env.XDG_DATA_DIRS).toBe('/usr/share')
  })
})
