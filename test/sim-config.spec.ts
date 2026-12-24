import { describe, expect, it } from 'vitest'
import { Config } from '../src/host/config.ts'

describe('simulation Host configuration', () => {
  it('defaults to disabled with bounded local execution and view limits', () => {
    expect(Config({})).toMatchObject({
      simEnabled: false,
      simDir: '.dsh/xl-build/sim',
      simPython: 'python',
      simVerilogCommand: 'iverilog',
      simCppCompiler: 'g++',
      simSystemcCommand: 'cmake',
      simSystemcHome: '',
      simGtkWaveCommand: 'gtkwave',
      simTimeoutMs: 600_000,
      simRecentJobs: 5,
      simMaxProjects: 20,
      simMaxChecks: 200,
      simDiagnosticsMax: 100,
      simLogPreviewLines: 500,
    })
    expect(Config({ simSystemcHome: 'D:\\SystemC' }).simSystemcHome).toBe('D:\\SystemC')
  })

  it('rejects a zero log preview limit', () => {
    expect(() => Config({ simLogPreviewLines: 0 })).toThrow()
    expect(() => Config({ simLogPreviewLines: 5001 })).toThrow()
    expect(Config({ simLogPreviewLines: 5000 }).simLogPreviewLines).toBe(5000)
  })
})
