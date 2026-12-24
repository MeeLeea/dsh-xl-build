/** Projection parsing degrades per run and per catalog instead of blanking the panel. */
import { describe, expect, it } from 'vitest'
import { parseXlBuildView } from '../src/client/wire.ts'

/** A run that satisfies the wire schema with no members. */
const validRun = {
  runId: 'run-1',
  workflowId: 'chain',
  status: 'completed',
  nodes: [],
  edges: [],
  artifacts: [],
}

const catalog = {
  agents: [{ id: 'reviewer', name: 'Reviewer', description: 'Reviews.', prompt: '## Role\nYou review.' }],
  workflows: [{ id: 'chain', name: 'Chain', mermaid: 'graph TD' }],
}

describe('parseXlBuildView', () => {
  it('keeps valid runs, drops a malformed one, and preserves order', () => {
    const view = parseXlBuildView({
      catalog,
      runs: [validRun, { runId: 42 }, { ...validRun, runId: 'run-2' }],
    })
    expect(view?.runs.map((run) => run.runId)).toEqual(['run-1', 'run-2'])
    expect(view?.runs[0]).not.toHaveProperty('workflowHash')
    expect(view?.runs[0]).not.toHaveProperty('selfNodeId')
  })

  it('keeps the agent prompt and tolerates its absence for legacy records', () => {
    const view = parseXlBuildView({ catalog, runs: [validRun] })
    expect(view?.catalog.agents[0]?.prompt).toBe('## Role\nYou review.')
    const legacy = parseXlBuildView({
      catalog: { agents: [{ id: 'reviewer', name: 'Reviewer', description: 'Reviews.' }], workflows: [] },
      runs: [validRun],
    })
    expect(legacy?.catalog.agents[0]?.prompt).toBeUndefined()
  })

  it('keeps a tagged run session id and omits it for legacy runs', () => {
    const tagged = parseXlBuildView({ catalog, runs: [{ ...validRun, sessionId: 'session-run-root' }] })
    expect(tagged?.runs[0]?.sessionId).toBe('session-run-root')
    const legacy = parseXlBuildView({ catalog, runs: [validRun] })
    expect(legacy?.runs[0]?.sessionId).toBeUndefined()
  })

  it('keeps a node usage figure and omits it for legacy nodes', () => {
    const usage = {
      uncachedInputTokens: 1200, cacheReadTokens: 340, cacheWriteTokens: 50, outputTokens: 560,
    }
    const nodes = [{
      nodeId: 'n1', kind: 'agent', attempt: 1, status: 'completed', startedAt: 0,
      inputPreview: '', inputTruncated: false, outputPreview: '', outputTruncated: false,
      artifacts: [], durationMs: 7, usage,
    }]
    const withUsage = parseXlBuildView({ catalog, runs: [{ ...validRun, nodes }] })
    expect(withUsage?.runs[0]?.nodes[0]?.usage).toEqual(usage)
    const legacy = parseXlBuildView({
      catalog,
      runs: [{ ...validRun, nodes: [{ ...nodes[0], usage: undefined }] }],
    })
   expect(legacy?.runs[0]?.nodes[0]?.usage).toBeUndefined()
 })

  it('keeps a node model route and omits it for legacy nodes', () => {
    const models = [{ provider: 'deepseek', model: 'deepseek-chat' }, { provider: 'openai', model: 'gpt-x', reasoningEffort: 'high' }]
    const node = {
      nodeId: 'n1', kind: 'agent', attempt: 1, status: 'completed', startedAt: 0,
      inputPreview: '', inputTruncated: false, outputPreview: '', outputTruncated: false,
      artifacts: [], durationMs: 7, models,
    }
    expect(parseXlBuildView({ catalog, runs: [{ ...validRun, nodes: [node] }] })?.runs[0]?.nodes[0]?.models).toEqual(models)
    // A legacy host omits the key entirely rather than sending an empty route list.
    const legacyNode = Object.fromEntries(Object.entries(node).filter(([key]) => key !== 'models'))
    const legacy = parseXlBuildView({ catalog, runs: [{ ...validRun, nodes: [legacyNode] }] })
    expect(legacy?.runs[0]?.nodes[0]).not.toHaveProperty('models')
  })

 it('falls back to an empty catalog while keeping valid runs', () => {
    const view = parseXlBuildView({ catalog: { agents: 'nope' }, runs: [validRun] })
    expect(view?.catalog).toEqual({ agents: [], workflows: [] })
    expect(view?.runs).toHaveLength(1)
  })

  it('treats a non-array runs value as no runs', () => {
    expect(parseXlBuildView({ catalog, runs: 'x' })?.runs).toEqual([])
  })

  it('defaults a legacy catalog workflow to an empty structural graph and parses a structural one', () => {
    // A catalog persisted before the structural projection exists: nodes and
    // edges default to [] so the cached view still validates.
    const legacy = parseXlBuildView({ catalog, runs: [validRun] })
    expect(legacy?.catalog.workflows[0]?.nodes).toEqual([])
    expect(legacy?.catalog.workflows[0]?.edges).toEqual([])

    const structural = parseXlBuildView({
      catalog: {
        agents: [],
        workflows: [{
          id: 'chain',
          name: 'Chain',
          mermaid: 'graph TD',
          nodes: [{ id: 'start', kind: 'input' }, { id: 'plan', kind: 'agent', agent: 'planner' }],
          edges: [{ id: 'start-to-plan', from: 'start', to: 'plan', kind: 'flow' }],
        }],
      },
      runs: [validRun],
    })
    expect(structural?.catalog.workflows[0]?.nodes.map((node) => node.id)).toEqual(['start', 'plan'])
    expect(structural?.catalog.workflows[0]?.nodes[1]?.agent).toBe('planner')
    expect(structural?.catalog.workflows[0]?.edges).toHaveLength(1)
  })

  it('returns undefined for a non-object or an object with neither key', () => {
    expect(parseXlBuildView(undefined)).toBeUndefined()
    expect(parseXlBuildView(null)).toBeUndefined()
    expect(parseXlBuildView('text')).toBeUndefined()
    expect(parseXlBuildView({ other: true })).toBeUndefined()
  })

  it('supplies an empty sim slice for legacy projections', () => {
    expect(parseXlBuildView({ catalog, runs: [validRun] })?.sim).toEqual({ projects: [], jobs: [], checks: {} })
    expect(parseXlBuildView({ sim: { projects: [], jobs: [], checks: {} } })?.runs).toEqual([])
  })

  it('parses the Host sim contract, including phase objects and relative diagnostics', () => {
    const view = parseXlBuildView({
      catalog,
      runs: [],
      sim: {
        projects: [{
          projectId: 'project-1', rootPath: 'D:/work/sim', updatedAt: 1,
          manifest: {
            entries: [{ path: 'rtl/tbtop.sv', displayPath: 'RTL/TbTop.sv', absolutePath: 'D:/work/sim/rtl/tbtop.sv', included: true, kind: 'systemverilog' }],
            settings: { top: 'TbTop', files: ['rtl/tbtop.sv'], durationNs: 1000 },
          },
        }],
        jobs: [{
          jobId: 'job-1', projectId: 'project-1', tool: 'verilog', status: 'failed',
          phase: { phase: 'compile', status: 'failed', durationMs: 4 },
          phases: [{ phase: 'compile', status: 'failed', durationMs: 4 }],
          startedAt: 1, endedAt: 5, durationMs: 4,
          diagnostics: [{ file: 'src/top.v', line: 2, column: 3, severity: 'error', message: 'bad', messageTruncated: false, category: 'unknown-module' }],
          diagnosticsTruncated: true,
          logPreviewLines: 17,
          artifacts: [{ ref: { id: 'wave', kind: 'vcd', path: 'dsh-resource://file/session-1/wave.vcd', title: 'wave.vcd' }, path: 'D:/work/sim/wave.vcd', kind: 'vcd', bytes: 10 }],
          summary: { assertions: 2 },
        }],
        checks: {},
      },
    })
    expect(view?.sim.projects[0]?.manifest.entries[0]?.displayPath).toBe('RTL/TbTop.sv')
    expect(view?.sim.projects[0]?.manifest.settings).toEqual({ top: 'TbTop', files: ['rtl/tbtop.sv'], durationNs: 1000 })
    expect(view?.sim.jobs[0]?.phase).toEqual({ phase: 'compile', status: 'failed', durationMs: 4 })
    expect(view?.sim.jobs[0]?.diagnostics[0]?.file).toBe('src/top.v')
    expect(view?.sim.jobs[0]?.logPreviewLines).toBe(17)
    expect(view?.sim.jobs[0]?.artifacts[0]?.ref.path).toBe('dsh-resource://file/session-1/wave.vcd')
  })

  it('degrades sim records and diagnostics independently', () => {
    const project = {
      projectId: 'project-1', rootPath: '/sim', updatedAt: 1,
      manifest: { entries: [], settings: {} },
    }
    const job = {
      jobId: 'job-1', projectId: 'project-1', tool: 'verilog', status: 'failed',
      diagnostics: [{ file: 42 }, { file: 'src/top.v', line: 1, column: 1, severity: 'error', message: 'bad', messageTruncated: false }],
    }
    const view = parseXlBuildView({
      catalog,
      runs: [],
      sim: {
        projects: [{ projectId: 42 }, project],
        jobs: [{ jobId: 42 }, job],
        checks: {
          'bad.v': { projectId: 42 },
          'src/top.v': { projectId: 'project-1', path: 'src/top.v', tool: 'verilog', status: 'done', ok: false, diagnostics: job.diagnostics },
        },
      },
    })
    expect(view?.sim.projects.map((item) => item.projectId)).toEqual(['project-1'])
    expect(view?.sim.jobs.map((item) => item.jobId)).toEqual(['job-1'])
    expect(view?.sim.jobs[0]?.diagnostics).toHaveLength(1)
    expect(Object.keys(view?.sim.checks ?? {})).toEqual(['src/top.v'])
    expect(view?.sim.checks['src/top.v']?.diagnostics).toHaveLength(1)
  })
})
