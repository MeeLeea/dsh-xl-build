import { describe, expect, it } from 'vitest'
import { XL_EVENTS, type SimDiagnostic } from '../src/host/events.ts'
import { applyXlBuildRecord, buildXlBuildView, createXlBuildProjection, emptyXlBuildProjection, type XlBuildRecordEvent, type XlBuildProjectionOptions } from '../src/host/projection.ts'

const options: XlBuildProjectionOptions = {
  recentRuns: 5, wirePreviewBytes: 100, simRecentJobs: 1, simMaxChecks: 1, simMaxProjects: 1, simDiagnosticsMax: 1,
  simLogPreviewLines: 37,
}

function event(type: string, seq: number, data: unknown): XlBuildRecordEvent {
  return { type, seq, data }
}

function diagnostic(message: string): SimDiagnostic {
  return { file: 'tb.v', line: 1, column: 2, severity: 'error', message, messageTruncated: false }
}

function start(jobId: string, seq: number): XlBuildRecordEvent {
  return event(XL_EVENTS.simJobStart, seq, { version: 1, jobId, name: `Task ${jobId}`, projectId: 'p1', tool: 'verilog', rootPath: '/work', settings: {}, startedAt: seq })
}

function end(jobId: string, seq: number, messages: string[] = []): XlBuildRecordEvent {
  return event(XL_EVENTS.simJobEnd, seq, {
    version: 1, jobId, projectId: 'p1', tool: 'verilog', rootPath: '/work', settings: {}, startedAt: seq - 1,
    endedAt: seq, durationMs: 1, status: 'passed', phases: [], diagnostics: messages.map(diagnostic), truncated: false, artifacts: [],
  })
}

describe('simulation projection', () => {
  it('uses state version 4 and seeds an empty sim view', () => {
    const definition = createXlBuildProjection(options)
    expect(definition.stateVersion).toBe(4)
    expect(buildXlBuildView(definition.init({} as never, 0), options)).toMatchObject({
      sim: { projects: [], jobs: [], checks: {} },
    })
  })

  it('folds the complete job history but retains active jobs plus the newest configured settled jobs in the view', () => {
    let state = emptyXlBuildProjection()
    for (const [index, id] of ['j1', 'j2', 'j3'].entries()) {
      state = applyXlBuildRecord(state, start(id, index * 2 + 1))
      state = applyXlBuildRecord(state, end(id, index * 2 + 2))
    }
    state = applyXlBuildRecord(state, start('active', 10))
    expect(state.sim.jobs).toHaveLength(4)
    const view = buildXlBuildView(state, options)
    expect(view.sim?.jobs.map(job => job.jobId)).toEqual(['active', 'j3'])
    expect(view.sim?.jobs.map(job => job.name)).toEqual(['Task active', 'Task j3'])
  })

  it('truncates diagnostics only at the wire boundary and keeps the truncation marker', () => {
    let state = applyXlBuildRecord(emptyXlBuildProjection(), start('j1', 1))
    state = applyXlBuildRecord(state, end('j1', 2, ['first', 'second']))
    expect(state.sim.jobs[0]?.diagnostics).toHaveLength(2)
    const job = buildXlBuildView(state, options).sim?.jobs[0]
    expect(job?.diagnostics.map(item => item.message)).toEqual(['first'])
    expect(job?.diagnosticsTruncated).toBe(true)
    expect(job?.logPreviewLines).toBe(37)
  })

  it('preserves project namespaces when multiple equal paths pass the check view cap', () => {
    let state = emptyXlBuildProjection()
    for (const [index, projectId] of ['p1', 'p2'].entries()) {
      state = applyXlBuildRecord(state, event(XL_EVENTS.simCheckDone, index + 1, {
        version: 1, projectId, path: 'same.v', tool: 'verilog', startedAt: index + 1,
        finishedAt: index + 2, ok: true, diagnostics: [], diagnosticsTruncated: false,
        logPath: `/work/${projectId}/check.log`,
      }))
    }
    const view = buildXlBuildView(state, { ...options, simMaxChecks: 2, simMaxProjects: 2 })
    expect(Object.keys(view.sim?.checks ?? {})).toEqual(['p1:same.v', 'p2:same.v'])
    expect(view.sim?.checks['p1:same.v']?.logPath).toBe('/work/p1/check.log')
  })

  it('keys checks by project and path, then caps projects/checks only in the view', () => {
    let state = emptyXlBuildProjection()
    for (const [index, projectId] of ['p1', 'p2'].entries()) {
      state = applyXlBuildRecord(state, event(XL_EVENTS.simProjectUpdated, index + 1, {
        version: 1, projectId, rootPath: `/${projectId}`, updatedAt: index + 1,
        manifest: { entries: [], settings: {} },
      }))
      state = applyXlBuildRecord(state, event(XL_EVENTS.simCheckStart, index + 3, {
        version: 1, projectId, path: 'same.v', tool: 'verilog', startedAt: index + 1,
      }))
    }
    expect(Object.keys(state.sim.checks)).toEqual(['p1:same.v', 'p2:same.v'])
    expect(state.sim.projects).toHaveLength(2)
    const view = buildXlBuildView(state, options)
    expect(view.sim?.projects.map(project => project.projectId)).toEqual(['p2'])
    expect(Object.values(view.sim?.checks ?? {}).map(check => check.projectId)).toEqual(['p2'])
  })

  it('removes a project from the fold and ignores malformed removal records', () => {
    let state = applyXlBuildRecord(emptyXlBuildProjection(), event(XL_EVENTS.simProjectUpdated, 1, {
      version: 1, projectId: 'p1', rootPath: '/work/p1', updatedAt: 1,
      manifest: { entries: [], settings: {} },
    }))
    const unchanged = applyXlBuildRecord(state, event(XL_EVENTS.simProjectRemoved, 2, { version: 1 }))
    expect(unchanged).toBe(state)
    state = applyXlBuildRecord(state, event(XL_EVENTS.simProjectRemoved, 3, { version: 1, projectId: 'p1' }))
    expect(state.sim.projects).toEqual([])
  })

  it('applies durable pruning and ignores malformed or foreign records', () => {
    let state = applyXlBuildRecord(emptyXlBuildProjection(), start('j1', 1))
    state = applyXlBuildRecord(state, end('j1', 2))
    const unchanged = applyXlBuildRecord(state, event(XL_EVENTS.simJobEnd, 3, { version: 1 }))
    expect(unchanged).toBe(state)
    expect(applyXlBuildRecord(state, event('plugin:other', 3, {}))).toBe(state)
    state = applyXlBuildRecord(state, event(XL_EVENTS.simJobsPruned, 4, { version: 1, jobIds: ['j1'] }))
    expect(state.sim.jobs).toEqual([])
  })
})
