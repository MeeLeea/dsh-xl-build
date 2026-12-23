/**
 * Unit tests for the retry plan loader: turning one run's journal and
 * persisted node outputs into the resume seed '/workflow retry' continues
 * from, including segment semantics across run-retried boundaries, degraded
 * outputs on digest mismatch, and the rejection diagnoses.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { XL_EVENTS } from '../src/host/events.ts'
import { loadRetryPlan } from '../src/host/workflow/retry-loader.ts'
import {
  askSettledRecord,
  edgeTransferRecord,
  nodeEndRecord,
  nodeStartRecord,
  runEndRecord,
  runRetriedRecord,
  runStartRecord,
} from '../src/host/workflow/journal.ts'
import type { ArtifactRef, HandoffFile } from '../src/host/events.ts'

const RUN_ID = 'run-42'
const WORKFLOW_ID = 'wf-chain'
const WORKFLOW_HASH = 'hash-1'

/** One journal line as the host appends it: the record name plus payload. */
function line(name: string, payload: unknown): { name: string, payload: unknown } {
  return { name, payload }
}

function artifact(nodeId: string, id: string): ArtifactRef {
  return {
    id,
    nodeId,
    kind: 'file',
    path: `dsh-resource://file/session/sess-1/${id}`,
    bytes: 4,
    title: id,
  }
}

function handoffFile(path: string): HandoffFile {
  return {
    path,
    bytes: 12,
    sha256: 'a'.repeat(64),
    role: 'handoff',
    copied: false,
  }
}

/** Write one node manifest exactly as the artifact store does. */
function writeNodeManifest(runsDir: string, nodeId: string, summary: string | undefined, files: readonly HandoffFile[]): void {
  mkdirSync(join(runsDir, RUN_ID, 'nodes', nodeId), { recursive: true })
  writeFileSync(
    join(runsDir, RUN_ID, 'nodes', nodeId, 'manifest.json'),
    JSON.stringify({ version: 1, runId: RUN_ID, nodeId, round: 2, attempt: 3, generatedAt: '2026-12-18T00:00:00.000Z', ...(summary !== undefined ? { summary } : {}), files }, null, 2),
    'utf8',
  )
}

/** Write a journal (one JSON line per record) into runsDir/<runId>/journal.jsonl. */
function writeJournal(runsDir: string, lines: readonly { name: string, payload: unknown }[]): string {
  const dir = join(runsDir, RUN_ID)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'journal.jsonl'), lines.map((entry) => JSON.stringify(entry)).join('\n') + '\n', 'utf8')
  return dir
}

/** Write one persisted node output exactly as the artifact store does. */
function writeOutput(runsDir: string, nodeId: string, output: unknown): void {
  mkdirSync(join(runsDir, RUN_ID, 'outputs'), { recursive: true })
  writeFileSync(
    join(runsDir, RUN_ID, 'outputs', `${nodeId}.json`),
    JSON.stringify({ version: 1, output: output === undefined ? null : output }) + '\n',
    'utf8',
  )
}

function started(): { name: string, payload: unknown } {
  return line(XL_EVENTS.runStart, runStartRecord({
    runId: RUN_ID, workflowId: WORKFLOW_ID, workflowHash: WORKFLOW_HASH,
    inputs: { topic: 'ship it', count: 3 },
  }))
}

describe('loadRetryPlan', () => {
  it('reports missing when the run has no journal', () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-retry-'))
    expect(loadRetryPlan({ runsDir, runId: 'never-ran' })).toEqual({ kind: 'missing' })
  })

  it('rejects a journal without a run-start record', () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-retry-'))
    writeJournal(runsDir, [
      line(XL_EVENTS.nodeEnd, nodeEndRecord({ runId: RUN_ID, nodeId: 'n1', status: 'completed', durationMs: 5, artifacts: [], output: 'x' })),
    ])
    const result = loadRetryPlan({ runsDir, runId: RUN_ID })
    expect(result).toEqual({ kind: 'rejected', reason: `journal for run "${RUN_ID}" has no run-start record` })
  })

  it('rejects a journal that never settled', () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-retry-'))
    writeJournal(runsDir, [started()])
    const result = loadRetryPlan({ runsDir, runId: RUN_ID })
    expect(result).toEqual({ kind: 'rejected', reason: `run "${RUN_ID}" never settled (no run-end record)` })
  })

  it('rejects a run that completed successfully', () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-retry-'))
    writeJournal(runsDir, [
      started(),
      line(XL_EVENTS.runEnd, runEndRecord({ runId: RUN_ID, outcome: 'completed', totalDurationMs: 10, artifacts: [] })),
    ])
    const result = loadRetryPlan({ runsDir, runId: RUN_ID })
    expect(result).toEqual({ kind: 'rejected', reason: `run "${RUN_ID}" completed successfully; start a fresh run instead` })
  })

  it('builds a plan from a failed run carrying outputs, ask answers, and branch selections', () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-retry-'))
    const art = artifact('n1', 'doc/a.md')
    writeJournal(runsDir, [
      started(),
      line(XL_EVENTS.nodeStart, nodeStartRecord({ runId: RUN_ID, nodeId: 'n1', kind: 'agent', attempt: 1, frame: { topic: 'ship it' }, startedAt: 1 })),
      line(XL_EVENTS.nodeEnd, nodeEndRecord({ runId: RUN_ID, nodeId: 'n1', status: 'completed', durationMs: 9, artifacts: [art], output: { answer: 'ok' } })),
      line(XL_EVENTS.askSettled, askSettledRecord({ runId: RUN_ID, nodeId: 'n2', round: 0, outcome: 'answered', answers: [{ id: 'q1', selected: ['a'], custom: 'extra' }] })),
      line(XL_EVENTS.edgeTransfer, edgeTransferRecord({ runId: RUN_ID, edgeId: 'e1', from: 'router', to: 'n2', kind: 'branch', format: 'json', bytes: 8 })),
      line(XL_EVENTS.nodeEnd, nodeEndRecord({ runId: RUN_ID, nodeId: 'n2', status: 'failed', durationMs: 3, artifacts: [], output: null })),
      line(XL_EVENTS.runEnd, runEndRecord({ runId: RUN_ID, outcome: 'failed', totalDurationMs: 40, artifacts: [] })),
    ])
    writeOutput(runsDir, 'n1', { answer: 'ok' })

    const result = loadRetryPlan({ runsDir, runId: RUN_ID })
    expect(result.kind).toBe('plan')
    if (result.kind !== 'plan') return
    expect(result.plan).toMatchObject({
      runId: RUN_ID, workflowId: WORKFLOW_ID, workflowHash: WORKFLOW_HASH,
      outcome: 'failed', degradedNodeIds: [], inputs: { topic: 'ship it', count: '3' },
    })
    expect(result.plan.seed.completed.get('n1')).toEqual({ output: { answer: 'ok' }, artifacts: [art] })
    expect(result.plan.seed.askAnswers.get('n2:0')).toEqual([{ id: 'q1', selected: ['a'], custom: 'extra' }])
    expect(result.plan.seed.selections.get('router')).toBe('n2')
  })

  it('degrades a completed node whose output file is missing or tampered', () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-retry-'))
    writeJournal(runsDir, [
      started(),
      line(XL_EVENTS.nodeEnd, nodeEndRecord({ runId: RUN_ID, nodeId: 'gone', status: 'completed', durationMs: 1, artifacts: [], output: 'v1' })),
      line(XL_EVENTS.nodeEnd, nodeEndRecord({ runId: RUN_ID, nodeId: 'tampered', status: 'completed', durationMs: 1, artifacts: [], output: 'v2' })),
      line(XL_EVENTS.runEnd, runEndRecord({ runId: RUN_ID, outcome: 'failed', totalDurationMs: 12, artifacts: [] })),
    ])
    // 'gone' has no output file; 'tampered' persisted a different payload.
    writeOutput(runsDir, 'tampered', 'rewritten')

    const result = loadRetryPlan({ runsDir, runId: RUN_ID })
    expect(result.kind).toBe('plan')
    if (result.kind !== 'plan') return
    expect(result.plan.degradedNodeIds).toEqual(['gone', 'tampered'])
    expect(result.plan.seed.completed.size).toBe(0)
  })

  it('restores a node whose recorded output was null', () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-retry-'))
    writeJournal(runsDir, [
      started(),
      line(XL_EVENTS.nodeEnd, nodeEndRecord({ runId: RUN_ID, nodeId: 'n0', status: 'completed', durationMs: 1, artifacts: [], output: undefined })),
      line(XL_EVENTS.runEnd, runEndRecord({ runId: RUN_ID, outcome: 'failed', totalDurationMs: 5, artifacts: [] })),
    ])
    writeOutput(runsDir, 'n0', null)

    const result = loadRetryPlan({ runsDir, runId: RUN_ID })
    expect(result.kind).toBe('plan')
    if (result.kind !== 'plan') return
    expect(result.plan.seed.completed.get('n0')).toEqual({ output: null, artifacts: [] })
    expect(result.plan.degradedNodeIds).toEqual([])
  })

  it('restores handoff, round, attempt, and the manifest summary of a completed node', () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-retry-'))
    const files = [handoffFile('doc/design.md'), handoffFile('src/main.ts')]
    writeJournal(runsDir, [
      started(),
      line(XL_EVENTS.nodeEnd, nodeEndRecord({
        runId: RUN_ID, nodeId: 'n1', status: 'completed', durationMs: 4, artifacts: [], output: 'one',
        handoff: files, round: 2, attempt: 3,
      })),
      line(XL_EVENTS.runEnd, runEndRecord({ runId: RUN_ID, outcome: 'failed', totalDurationMs: 9, artifacts: [] })),
    ])
    writeOutput(runsDir, 'n1', 'one')
    writeNodeManifest(runsDir, 'n1', '设计说明，实现前必读', files)

    const result = loadRetryPlan({ runsDir, runId: RUN_ID })
    expect(result.kind).toBe('plan')
    if (result.kind !== 'plan') return
    expect(result.plan.seed.completed.get('n1')).toEqual({
      output: 'one',
      artifacts: [],
      handoff: files,
      round: 2,
      attempt: 3,
      summary: '设计说明，实现前必读',
    })
  })

  it('restores handoff without a persisted manifest: no summary, round/attempt default to 1', () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-retry-'))
    const files = [handoffFile('doc/design.md')]
    writeJournal(runsDir, [
      started(),
      line(XL_EVENTS.nodeEnd, nodeEndRecord({
        runId: RUN_ID, nodeId: 'n1', status: 'completed', durationMs: 4, artifacts: [], output: 'one',
        handoff: files,
      })),
      line(XL_EVENTS.runEnd, runEndRecord({ runId: RUN_ID, outcome: 'failed', totalDurationMs: 9, artifacts: [] })),
    ])
    writeOutput(runsDir, 'n1', 'one')

    const result = loadRetryPlan({ runsDir, runId: RUN_ID })
    expect(result.kind).toBe('plan')
    if (result.kind !== 'plan') return
    expect(result.plan.seed.completed.get('n1')).toEqual({
      output: 'one',
      artifacts: [],
      handoff: files,
      round: 1,
      attempt: 1,
    })
  })

  it('keeps a tampered handoff record out when the node output degraded', () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-retry-'))
    const files = [handoffFile('doc/design.md')]
    writeJournal(runsDir, [
      started(),
      line(XL_EVENTS.nodeEnd, nodeEndRecord({
        runId: RUN_ID, nodeId: 'gone', status: 'completed', durationMs: 1, artifacts: [], output: 'v1',
        handoff: files, round: 1, attempt: 2,
      })),
      line(XL_EVENTS.runEnd, runEndRecord({ runId: RUN_ID, outcome: 'failed', totalDurationMs: 5, artifacts: [] })),
    ])

    const result = loadRetryPlan({ runsDir, runId: RUN_ID })
    expect(result.kind).toBe('plan')
    if (result.kind !== 'plan') return
    expect(result.plan.degradedNodeIds).toEqual(['gone'])
    expect(result.plan.seed.completed.size).toBe(0)
  })

  it('carries state across a run-retried boundary so a second retry reuses it', () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-retry-'))
    const reused = artifact('n1', 'doc/a.md')
    const fresh = artifact('n3', 'doc/c.md')
    writeJournal(runsDir, [
      // Original attempt: n1 completed, then the run failed.
      started(),
      line(XL_EVENTS.nodeEnd, nodeEndRecord({ runId: RUN_ID, nodeId: 'n1', status: 'completed', durationMs: 5, artifacts: [reused], output: 'one' })),
      line(XL_EVENTS.runEnd, runEndRecord({ runId: RUN_ID, outcome: 'failed', totalDurationMs: 20, artifacts: [] })),
      // Retry: n1 re-seeded, n3 completed, then failed again.
      line(XL_EVENTS.runRetried, runRetriedRecord({ runId: RUN_ID, workflowId: WORKFLOW_ID, workflowHash: WORKFLOW_HASH, reusedNodeIds: ['n1'] })),
      line(XL_EVENTS.nodeEnd, nodeEndRecord({ runId: RUN_ID, nodeId: 'n1', status: 'completed', durationMs: 0, artifacts: [reused], output: 'one' })),
      line(XL_EVENTS.nodeEnd, nodeEndRecord({ runId: RUN_ID, nodeId: 'n3', status: 'completed', durationMs: 4, artifacts: [fresh], output: 'three' })),
      line(XL_EVENTS.runEnd, runEndRecord({ runId: RUN_ID, outcome: 'failed', totalDurationMs: 30, artifacts: [] })),
    ])
    writeOutput(runsDir, 'n1', 'one')
    writeOutput(runsDir, 'n3', 'three')

    const result = loadRetryPlan({ runsDir, runId: RUN_ID })
    expect(result.kind).toBe('plan')
    if (result.kind !== 'plan') return
    expect([...result.plan.seed.completed.keys()].sort()).toEqual(['n1', 'n3'])
    expect(result.plan.outcome).toBe('failed')
    expect(result.plan.degradedNodeIds).toEqual([])
  })

  it('resets carried state at a fresh run-start inside the same journal', () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-retry-'))
    writeJournal(runsDir, [
      started(),
      line(XL_EVENTS.nodeEnd, nodeEndRecord({ runId: RUN_ID, nodeId: 'n1', status: 'completed', durationMs: 5, artifacts: [], output: 'one' })),
      line(XL_EVENTS.askSettled, askSettledRecord({ runId: RUN_ID, nodeId: 'n2', round: 0, outcome: 'answered', answers: [{ id: 'q1', selected: ['a'] }] })),
      // A fresh run-start reopens the run: nothing before it counts.
      started(),
      line(XL_EVENTS.nodeEnd, nodeEndRecord({ runId: RUN_ID, nodeId: 'n9', status: 'completed', durationMs: 2, artifacts: [], output: 'nine' })),
      line(XL_EVENTS.runEnd, runEndRecord({ runId: RUN_ID, outcome: 'failed', totalDurationMs: 15, artifacts: [] })),
    ])
    writeOutput(runsDir, 'n9', 'nine')

    const result = loadRetryPlan({ runsDir, runId: RUN_ID })
    expect(result.kind).toBe('plan')
    if (result.kind !== 'plan') return
    expect([...result.plan.seed.completed.keys()]).toEqual(['n9'])
    expect(result.plan.seed.askAnswers.size).toBe(0)
  })

  it('drops an aborted ask round and ignores non-branch transfers', () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-retry-'))
    writeJournal(runsDir, [
      started(),
      line(XL_EVENTS.askSettled, askSettledRecord({ runId: RUN_ID, nodeId: 'n2', round: 0, outcome: 'answered', answers: [{ id: 'q1', selected: ['a'] }] })),
      line(XL_EVENTS.askSettled, askSettledRecord({ runId: RUN_ID, nodeId: 'n2', round: 0, outcome: 'aborted' })),
      line(XL_EVENTS.edgeTransfer, edgeTransferRecord({ runId: RUN_ID, edgeId: 'e2', from: 'a', to: 'b', kind: 'flow', format: 'json', bytes: 2 })),
      line(XL_EVENTS.runEnd, runEndRecord({ runId: RUN_ID, outcome: 'cancelled', totalDurationMs: 7, artifacts: [] })),
    ])

    const result = loadRetryPlan({ runsDir, runId: RUN_ID })
    expect(result.kind).toBe('plan')
    if (result.kind !== 'plan') return
    expect(result.plan.seed.askAnswers.size).toBe(0)
    expect(result.plan.seed.selections.size).toBe(0)
    expect(result.plan.outcome).toBe('cancelled')
  })

  it('tolerates a torn tail line', () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-retry-'))
    const dir = join(runsDir, RUN_ID)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'journal.jsonl'), [
      JSON.stringify(started()),
      JSON.stringify(line(XL_EVENTS.nodeEnd, nodeEndRecord({ runId: RUN_ID, nodeId: 'n1', status: 'completed', durationMs: 1, artifacts: [], output: 'one' }))),
      '{"name":"plugin:xl-build/run-e',
    ].join('\n') + '\n', 'utf8')
    writeOutput(runsDir, 'n1', 'one')

    const result = loadRetryPlan({ runsDir, runId: RUN_ID })
    expect(result.kind).toBe('rejected')
    if (result.kind !== 'rejected') return
    expect(result.reason).toContain('never settled')
  })
})
