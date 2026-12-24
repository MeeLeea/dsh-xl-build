import { describe, expect, it } from 'vitest'
import { parseSimulationCommand } from '../src/host/sim/command.ts'
import { simCommand, simTopForEntry } from '../src/client/panel/sim-shared.ts'

describe('Client /sim command generation', () => {
  it('round-trips quoted paths and every workbench action through the Host grammar', () => {
    const source = "rtl/O'Neil top.v"
    const cases = [
      { command: simCommand('run', ['project one', 'verilog']), expected: { kind: 'run', projectId: 'project one', tool: 'verilog' } },
      { command: simCommand('rerun', ['job one']), expected: { kind: 'rerun', jobId: 'job one' } },
      { command: simCommand('remove', ['project one']), expected: { kind: 'remove', projectId: 'project one' } },
      { command: simCommand('cancel', ['job one']), expected: { kind: 'cancel', jobId: 'job one' } },
      { command: simCommand('top', ['project one', simTopForEntry(source)]), expected: { kind: 'top', projectId: 'project one', top: "O'Neil top" } },
      { command: simCommand('include', ['project one', source]), expected: { kind: 'included', projectId: 'project one', paths: [source], included: true } },
      { command: simCommand('exclude', ['project one', source]), expected: { kind: 'included', projectId: 'project one', paths: [source], included: false } },
      { command: simCommand('newfile', ['project one', source]), expected: { kind: 'newfile', projectId: 'project one', path: source } },
      { command: simCommand('check', ['project one', source]), expected: { kind: 'check', projectId: 'project one', path: source } },
      { command: simCommand('wave', ['job one', 'waves/a wave.vcd']), expected: { kind: 'wave', jobId: 'job one', path: 'waves/a wave.vcd' } },
      { command: simCommand('prune'), expected: { kind: 'prune' } },
    ] as const

    for (const item of cases) {
      expect(item.command.startsWith('/sim ')).toBe(false)
      expect(parseSimulationCommand(item.command)).toMatchObject(item.expected)
    }
  })

  it('derives a Windows top module from the original-case displayPath', () => {
    const entry = {
      path: 'rtl/tbtop.sv', displayPath: 'RTL/TbTop.sv', absolutePath: 'D:/sim/rtl/tbtop.sv', included: true, kind: 'systemverilog',
    }
    expect(simTopForEntry(entry)).toBe('TbTop')
    expect(simTopForEntry({ ...entry, displayPath: undefined })).toBe('tbtop')
    expect(parseSimulationCommand(simCommand('top', ['project one', simTopForEntry(entry)])))
      .toMatchObject({ kind: 'top', projectId: 'project one', top: 'TbTop' })
  })

  it.each([
    '/tmp/O\'Neil/"shared" dir/top.v',
    'C:\\work\\O\'Neil\\"shared" dir\\',
  ])('round-trips POSIX/Windows paths containing both quote styles: %s', (path) => {
    const command = simCommand('newfile', ['project one', path])
    expect(parseSimulationCommand(command)).toEqual({ kind: 'newfile', projectId: 'project one', path })
  })
})
