import { describe, expect, it } from 'vitest'
import { Config } from '../src/host/config.ts'

describe('Config', () => {
  it('fills every tunable with its documented default', () => {
    expect(Config({})).toEqual({
      agentsDir: 'agents',
      workflowsDir: 'workflows',
      runsDir: '.dsh/xl-build/runs',
      maxConcurrentNodes: 4,
      maxConcurrentAgentTools: 4,
      runTimeoutMs: 3_600_000,
      maxSteps: 200,
      scriptTimeoutMs: 120_000,
      allowedScriptRuntimes: ['shell', 'ptc'],
      allowedTools: [],
      retryableToolErrors: [],
      wirePreviewBytes: 2_048,
      recentRuns: 5,
      persistRuns: true,
      memoryEnabled: true,
      memoryDir: '.dsh/xl-build/memory',
      memoryMaxBytes: 16_000,
      memoryCurator: 'memory-curator',
      presetIdPrefix: 'xl-',
      pauseWhileAsking: true,
      artifactHandoff: 'off',
      artifactMaxBytes: 8_388_608,
      artifactMaxTotalBytes: 67_108_864,
      artifactIndexMaxBytes: 64_000,
      keepScratch: false,
      artifactAttemptHistory: 1,
      fileViewWriteMaxBytes: 8_388_608,
      simEnabled: false,
      simPython: 'python',
      simVerilogCommand: 'iverilog',
      simCppCompiler: 'g++',
      simSystemcCommand: 'cmake',
      simSystemcHome: '',
      simGtkWaveCommand: 'gtkwave',
      simTimeoutMs: 600_000,
      simDir: '.dsh/xl-build/sim',
      simLogPreviewLines: 500,
      simRecentJobs: 5,
      simMaxChecks: 200,
      simMaxProjects: 20,
      simDiagnosticsMax: 100,
    })
  })

  it('leaves the run-root route unset so runs inherit the initiating session', () => {
    const config = Config({})
    expect(config.runRootProvider).toBeUndefined()
    expect(config.runRootModel).toBeUndefined()
  })

  it('lets a cordis.yml override win over the default', () => {
    const config = Config({
      agentsDir: 'my-agents',
      maxSteps: 5,
      allowedScriptRuntimes: ['ptc'],
      memoryEnabled: false,
    })
    expect(config.agentsDir).toBe('my-agents')
    expect(config.maxSteps).toBe(5)
    expect(config.allowedScriptRuntimes).toEqual(['ptc'])
    expect(config.memoryEnabled).toBe(false)
    expect(config.maxConcurrentNodes).toBe(4)
  })

  it('rejects a script runtime outside the allowed union', () => {
    expect(() => Config({ allowedScriptRuntimes: ['bash'] })).toThrow()
  })
})
