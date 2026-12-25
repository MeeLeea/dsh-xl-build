import { describe, expect, it } from 'vitest'
import { XL_EVENTS } from '../src/host/events.ts'
import {
  applyXlBuildRecord,
  buildXlBuildView,
  createXlBuildProjection,
  emptyXlBuildProjection,
  truncatePreview,
} from '../src/host/projection.ts'
import type { XlBuildProjectionState } from '../src/host/projection.ts'

const OPTIONS = { recentRuns: 2, wirePreviewBytes: 2_048 }

interface TestRecord {
  type: string
  seq: number
  data: unknown
}

/** Fold a record list into a fresh projection state. */
function fold(records: TestRecord[]): XlBuildProjectionState {
  return records.reduce(applyXlBuildRecord, emptyXlBuildProjection())
}

const RUN_START = (runId: string, seq: number): TestRecord => ({
  type: XL_EVENTS.runStart,
  seq,
  data: {
    version: 1,
    runId,
    workflowId: 'release',
    workflowHash: 'abc123',
    selfNodeId: 'n1',
    inputs: { version: '1.2.3' },
  },
})

/** A run-start record that tags its run-root session id. */
const RUN_START_TAGGED = (runId: string, sessionId: string, seq: number): TestRecord => ({
  type: XL_EVENTS.runStart,
  seq,
  data: {
    version: 1,
    runId,
    workflowId: 'release',
    workflowHash: 'abc123',
    sessionId,
    inputs: { version: '1.2.3' },
  },
})

const NODE_START = (runId: string, nodeId: string, seq: number, attempt = 1): TestRecord => ({
  type: XL_EVENTS.nodeStart,
  seq,
  data: {
    version: 1,
    runId,
    nodeId,
    kind: 'agent',
    attempt,
    frame: { input: { version: '1.2.3' } },
    startedAt: seq,
    inputsDigest: 'digest',
  },
})

const NODE_DELTA = (runId: string, nodeId: string, text: string, seq: number): TestRecord => ({
  type: XL_EVENTS.nodeDelta,
  seq,
  data: { version: 1, runId, nodeId, text },
})

const NODE_END = (runId: string, nodeId: string, seq: number): TestRecord => ({
  type: XL_EVENTS.nodeEnd,
  seq,
  data: {
    version: 1,
    runId,
    nodeId,
    status: 'completed',
    durationMs: 25,
    artifacts: [{ id: 'a1', nodeId, kind: 'text', path: 'dsh-resource://file/session/sess-1/a1.md', title: 'a1.md' }],
    outputDigest: 'out-digest',
  },
})

/** A node-end record that tags the child's settled token usage. */
const NODE_END_WITH_USAGE = (
  runId: string,
  nodeId: string,
  usage: { uncachedInputTokens: number, cacheReadTokens: number, cacheWriteTokens: number, outputTokens: number },
  seq: number,
): TestRecord => ({
  type: XL_EVENTS.nodeEnd,
  seq,
 data: { ...NODE_END(runId, nodeId, seq).data, usage },
})

/** A node-end record that tags the model routes the node's activations ran on. */
const NODE_END_WITH_MODELS = (
  runId: string,
  nodeId: string,
  models: { provider: string, model: string, reasoningEffort?: string }[],
  seq: number,
): TestRecord => ({
  type: XL_EVENTS.nodeEnd,
  seq,
  data: { ...NODE_END(runId, nodeId, seq).data, models },
})

const RUN_END = (runId: string, seq: number): TestRecord => ({
  type: XL_EVENTS.runEnd,
  seq,
  data: { version: 1, runId, outcome: 'completed', totalDurationMs: 900, artifacts: [] },
})

const RUN_DELETE = (runId: string, seq: number): TestRecord => ({
  type: XL_EVENTS.runDelete,
  seq,
  data: { version: 1, runId },
})

describe('xlBuild projection fold', () => {
  it('keeps deletion tombstones and never rebuilds a deleted run from later mirrors', () => {
    const deleted = fold([RUN_START('r1', 1), RUN_END('r1', 2), RUN_DELETE('r1', 3)])
    expect(deleted.runs).toEqual([])
    expect(deleted.deletedRunIds).toEqual(['r1'])
    expect(buildXlBuildView(deleted, OPTIONS)).toMatchObject({ runs: [], deletedRunIds: ['r1'] })
    expect(applyXlBuildRecord(deleted, RUN_START('r1', 4))).toBe(deleted)
    expect(applyXlBuildRecord(deleted, {
      type: XL_EVENTS.runRetried,
      seq: 5,
      data: { version: 1, runId: 'r1', workflowId: 'release', workflowHash: 'abc123', inputs: {} },
    })).toBe(deleted)
    const unrelated = fold([RUN_START('other', 1), RUN_DELETE('r1', 2)])
    expect(unrelated.runs.map((run) => run.runId)).toEqual(['other'])
    expect(unrelated.deletedRunIds).toEqual(['r1'])
  })

  it('carries node token usage into state and view and omits it for legacy records', () => {
    const usage = { uncachedInputTokens: 1200, cacheReadTokens: 340, cacheWriteTokens: 50, outputTokens: 560 }
    const state = fold([
      RUN_START('r1', 1),
      NODE_START('r1', 'n1', 2),
      NODE_END_WITH_USAGE('r1', 'n1', usage, 3),
      RUN_END('r1', 4),
    ])
    const view = buildXlBuildView(state, OPTIONS)
    expect(view.runs[0]?.nodes[0]?.usage).toEqual(usage)

    // Legacy node-end records keep the field absent, not null.
    const legacy = fold([
      RUN_START('r2', 1),
      NODE_START('r2', 'n1', 2),
      NODE_END('r2', 'n1', 3),
      RUN_END('r2', 4),
    ])
   expect(buildXlBuildView(legacy, OPTIONS).runs[0]?.nodes[0]).not.toHaveProperty('usage')
 })

  it('carries node model routes into state and view and omits them for legacy records', () => {
    const models = [{ provider: 'deepseek', model: 'deepseek-chat' }, { provider: 'openai', model: 'gpt-x', reasoningEffort: 'high' }]
    const state = fold([
      RUN_START('r1', 1),
      NODE_START('r1', 'n1', 2),
      NODE_END_WITH_MODELS('r1', 'n1', models, 3),
      RUN_END('r1', 4),
    ])
    expect(buildXlBuildView(state, OPTIONS).runs[0]?.nodes[0]?.models).toEqual(models)

    // Legacy node-end records keep the field absent, not null.
    const legacy = fold([
      RUN_START('r2', 1),
      NODE_START('r2', 'n1', 2),
      NODE_END('r2', 'n1', 3),
      RUN_END('r2', 4),
    ])
    expect(buildXlBuildView(legacy, OPTIONS).runs[0]?.nodes[0]).not.toHaveProperty('models')
  })

 it('carries the run-root session id from the record into the run view', () => {
    const state = fold([
      RUN_START_TAGGED('r1', 'run-root-9', 1),
      NODE_START('r1', 'n1', 2),
      NODE_END('r1', 'n1', 3),
      RUN_END('r1', 4),
    ])
    const view = buildXlBuildView(state, OPTIONS)
    expect(view.runs[0]).toMatchObject({ runId: 'r1', sessionId: 'run-root-9' })

    // Legacy records without the field keep it absent, not null.
    const legacy = fold([RUN_START('r2', 1), RUN_END('r2', 2)])
    expect(buildXlBuildView(legacy, OPTIONS).runs[0]).not.toHaveProperty('sessionId')
  })

  it('folds a complete run into the client view', () => {
    const state = fold([
      RUN_START('r1', 1),
      NODE_START('r1', 'n1', 2),
      { type: XL_EVENTS.nodeInput, seq: 3, data: { version: 1, runId: 'r1', nodeId: 'n1', edges: [], text: 'do the thing' } },
      NODE_DELTA('r1', 'n1', 'hel', 4),
      NODE_DELTA('r1', 'n1', 'hello', 5),
      NODE_END('r1', 'n1', 6),
      {
        type: XL_EVENTS.edgeTransfer,
        seq: 7,
        data: { version: 1, runId: 'r1', edgeId: 'e1', from: 'n1', to: 'n2', kind: 'normal', format: 'md', bytes: 12 },
      },
      {
        ...RUN_END('r1', 8),
        data: {
          ...RUN_END('r1', 8).data,
          artifacts: [{ id: 'run-a1', nodeId: '', kind: 'text', path: 'dsh-resource://file/session/sess-1/run-a1.md', title: 'run-a1.md' }],
        },
      },
    ])

    const view = buildXlBuildView(state, OPTIONS)
    expect(view.runs).toHaveLength(1)
    const [run] = view.runs
    const storedRun = state.runs[0]
    expect(storedRun).toMatchObject({ workflowHash: 'abc123', selfNodeId: 'n1' })
    expect(storedRun?.nodes.n1?.artifacts[0]).toMatchObject({ nodeId: 'n1' })
    expect(storedRun?.artifacts).toEqual([{ id: 'run-a1', nodeId: '', kind: 'text', path: 'dsh-resource://file/session/sess-1/run-a1.md', title: 'run-a1.md' }])
    expect(run?.status).toBe('completed')
    expect(run?.totalDurationMs).toBe(900)
    expect(run?.nodes).toHaveLength(1)
    expect(run?.nodes[0]).toMatchObject({
      nodeId: 'n1',
      kind: 'agent',
      attempt: 1,
      status: 'completed',
      inputPreview: 'do the thing',
      outputPreview: 'hello',
      outputTruncated: false,
      durationMs: 25,
      artifacts: [{ id: 'a1', kind: 'text', path: 'dsh-resource://file/session/sess-1/a1.md', title: 'a1.md' }],
    })
    expect(run).not.toHaveProperty('workflowHash')
    expect(run).not.toHaveProperty('selfNodeId')
    expect(run?.artifacts).toEqual([{ id: 'run-a1', kind: 'text', path: 'dsh-resource://file/session/sess-1/run-a1.md', title: 'run-a1.md' }])
    expect(run?.edges).toEqual([
      { edgeId: 'e1', from: 'n1', to: 'n2', kind: 'normal', format: 'md', bytes: 12 },
    ])
  })

  it('replaces the node preview with each node-delta snapshot', () => {
    const state = fold([
      RUN_START('r1', 1),
      NODE_START('r1', 'n1', 2),
      NODE_DELTA('r1', 'n1', 'step 1 · drafting', 3),
      NODE_DELTA('r1', 'n1', 'step 2 · verifying', 4),
    ])
    const view = buildXlBuildView(state, OPTIONS)
    expect(view.runs[0]?.nodes[0]?.outputPreview).toBe('step 2 · verifying')
    // A repeated identical snapshot keeps the same state reference.
    const again = applyXlBuildRecord(state, NODE_DELTA('r1', 'n1', 'step 2 · verifying', 5))
    expect(again).toBe(state)
  })

  it('returns the same state reference for foreign and malformed records', () => {
    const state = fold([RUN_START('r1', 1)])
    expect(applyXlBuildRecord(state, { type: 'plugin:other/event', seq: 2, data: {} })).toBe(state)
    expect(applyXlBuildRecord(state, { type: 'agent-multi/run-start', seq: 2, data: {} })).toBe(state)
    expect(applyXlBuildRecord(state, { type: XL_EVENTS.nodeDelta, seq: 2, data: { version: 2 } })).toBe(state)
    expect(applyXlBuildRecord(state, { type: XL_EVENTS.nodeEnd, seq: 2, data: { version: 1, runId: 'missing' } })).toBe(state)
    expect(applyXlBuildRecord(state, { type: XL_EVENTS.runRetried, seq: 2, data: { version: 1 } })).toBe(state)
  })

  it('marks a failed attempt and keeps its error', () => {
    const state = fold([
      RUN_START('r1', 1),
      NODE_START('r1', 'n1', 2),
      {
        type: XL_EVENTS.nodeError,
        seq: 3,
        data: {
          version: 1,
          runId: 'r1',
          nodeId: 'n1',
          class: 'timeout',
          message: 'took too long',
          attempt: 1,
          refusal: 'attempts-exhausted',
        },
      },
    ])
    expect(buildXlBuildView(state, OPTIONS).runs[0]?.nodes[0]).toMatchObject({
      status: 'failed',
      error: { class: 'timeout', message: 'took too long', refusal: 'attempts-exhausted' },
    })
    expect(state.runs[0]?.nodes.n1?.error).toMatchObject({ attempt: 1 })
  })

  it('re-opens a settled run at run-retried with the reuse note and fresh node state', () => {
    const state = fold([
      { ...RUN_START('r1', 1), data: { ...RUN_START('r1', 1).data, memoryBytes: 120 } },
      NODE_START('r1', 'n1', 2),
      NODE_END('r1', 'n1', 3),
      { type: XL_EVENTS.runEnd, seq: 4, data: { version: 1, runId: 'r1', outcome: 'failed', totalDurationMs: 900, artifacts: [] } },
      {
        type: XL_EVENTS.runRetried,
        seq: 5,
        data: {
          version: 1,
          runId: 'r1',
          workflowId: 'release',
          workflowHash: 'abc123',
          sessionId: 'run-root-9',
          reusedNodeIds: ['n1'],
          retriedAt: 50,
        },
      },
      NODE_START('r1', 'n1', 6),
      NODE_END('r1', 'n1', 7),
    ])

    const view = buildXlBuildView(state, OPTIONS)
    expect(view.runs).toHaveLength(1)
    expect(view.runs[0]).toMatchObject({
      runId: 'r1',
      workflowId: 'release',
      status: 'running',
      sessionId: 'run-root-9',
      memoryBytes: 120,
      retried: { reusedNodeIds: ['n1'], retriedAt: 50 },
      nodes: [{ nodeId: 'n1', status: 'completed' }],
    })
    // Settled marks from the failed attempt are dropped with the re-open.
    expect(view.runs[0]).not.toHaveProperty('totalDurationMs')
  })

  it('creates a run from a run-retried record alone', () => {
    const state = fold([
      {
        type: XL_EVENTS.runRetried,
        seq: 1,
        data: {
          version: 1,
          runId: 'r1',
          workflowId: 'release',
          workflowHash: 'abc123',
          initiatorSessionId: 'init-2',
          reusedNodeIds: [],
          retriedAt: 5,
        },
      },
      NODE_START('r1', 'n1', 2),
    ])

    const view = buildXlBuildView(state, OPTIONS)
    expect(view.runs[0]).toMatchObject({
      runId: 'r1',
      workflowId: 'release',
      status: 'running',
      initiatorSessionId: 'init-2',
      nodes: [{ nodeId: 'n1', status: 'running' }],
    })
    expect(view.runs[0]).not.toHaveProperty('sessionId')
  })

  it('keeps active runs and only the most recent settled runs', () => {
    const state = fold([
      RUN_START('old', 1),
      RUN_END('old', 2),
      RUN_START('newer', 3),
      RUN_END('newer', 4),
      RUN_START('live', 5),
      NODE_START('live', 'n1', 6),
    ])

    const view = buildXlBuildView(state, { ...OPTIONS, recentRuns: 1 })
    expect(view.runs.map((run) => run.runId)).toEqual(['live', 'newer'])
  })

  it('truncates previews by UTF-8 bytes without splitting a code point', () => {
    expect(truncatePreview('ab', 4)).toEqual({ text: 'ab', truncated: false })
    expect(truncatePreview('中文文本', 4)).toEqual({ text: '中', truncated: true })
    expect(truncatePreview('abcd', 4)).toEqual({ text: 'abcd', truncated: false })

    const state = fold([
      RUN_START('r1', 1),
      NODE_START('r1', 'n1', 2),
      NODE_DELTA('r1', 'n1', '中文文本', 3),
    ])
    const node = buildXlBuildView(state, { ...OPTIONS, wirePreviewBytes: 4 }).runs[0]?.nodes[0]
    expect(node?.outputPreview).toBe('中')
    expect(node?.outputTruncated).toBe(true)
  })

  it('folds the catalog record', () => {
    const state = fold([{
      type: XL_EVENTS.catalog,
      seq: 1,
      data: {
        version: 1,
        agents: [{ id: 'reviewer', name: 'Reviewer', description: 'Reviews.', prompt: '## Role\nYou review.' }],
        workflows: [{ id: 'release', name: 'Release', description: 'Host only', mermaid: 'flowchart TD\n  %% note: x\n' }],
      },
    }])
    expect(buildXlBuildView(state, OPTIONS).catalog).toEqual({
      agents: [{ id: 'reviewer', name: 'Reviewer', description: 'Reviews.', prompt: '## Role\nYou review.' }],
      workflows: [{
        id: 'release',
        name: 'Release',
        mermaid: 'flowchart TD\n  %% note: x\n',
        nodes: [],
        edges: [],
      }],
    })
    expect(state.catalog.workflows[0]?.description).toBe('Host only')
  })
})

describe('xlBuild projection unit', () => {
  it('reuses the wire view reference for an unchanged state', () => {
    const definition = createXlBuildProjection(OPTIONS)
    const state = fold([RUN_START('r1', 1)])
    const first = definition.wire?.view(state)
    const second = definition.wire?.view(state)
    expect(first).toBe(second)
  })

  it('starts empty and declares its key', () => {
    const definition = createXlBuildProjection(OPTIONS)
    expect(definition.key).toBe('xlBuild')
    expect(definition.stateVersion).toBe(4)
    const state = definition.init({} as never, 0)
    expect(buildXlBuildView(state, OPTIONS)).toEqual({ catalog: { agents: [], workflows: [] }, runs: [] })
  })
})
