/**
 * Orphaned-run recovery tests: a journal whose run never wrote a run-end —
 * the host restarted mid-run, or a provider request never returned — settles
 * as cancelled in the journal, mirrors the settlement into the run-root
 * session's stored log, and refreshes the projection-cache row through a
 * cold fold.
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session'
import { XL_EVENTS } from '../src/host/events.ts'
import { recoverOrphanedRuns, scanOrphanedRuns, settleOrphanedRun } from '../src/host/workflow/recovery.ts'
import type { OrphanedRun, ProjectionCacheFace, SessionPersistenceFace, SessionPersistenceHandleFace } from '../src/host/workflow/recovery.ts'

/** One journal line in the artifact store's established format. */
function journalLine(name: string, payload: Record<string, unknown>): string {
  return JSON.stringify({ name, payload }) + '\n'
}

/** Write one journal for a run that started and never ended. */
function writeJournal(
  runsDir: string,
  runId: string,
  options: { readonly sessionId?: string, readonly openNode?: string, readonly settled?: boolean } = {},
): string {
  const journalPath = join(runsDir, runId, 'journal.jsonl')
  mkdirSync(join(runsDir, runId), { recursive: true })
  const lines = [
    journalLine(XL_EVENTS.runStart, {
      version: 1,
      runId,
      workflowId: 'wf',
      workflowHash: 'hash',
      inputs: {},
      ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
    }),
    journalLine(XL_EVENTS.nodeStart, {
      version: 1,
      runId,
      nodeId: options.openNode ?? 'designer',
      kind: 'agent',
      attempt: 1,
      frame: {},
      startedAt: 1000,
      inputsDigest: 'digest',
    }),
  ]
  if (options.settled === true) {
    lines.push(journalLine(XL_EVENTS.runEnd, { version: 1, runId, outcome: 'completed', totalDurationMs: 5, artifacts: [] }))
  }
  writeFileSync(journalPath, lines.join(''), 'utf8')
  return journalPath
}

/** One plugin-record event already present in a stored session log. */
function storedRecord(runId: string, seq: number): SessionEvent {
  return {
    type: XL_EVENTS.runStart,
    seq: SessionSeq(seq),
    time: 100,
    data: { version: 1, runId, workflowId: 'wf', workflowHash: 'hash', inputs: {} },
    ignorable: true,
  } as unknown as SessionEvent
}

/** A structural persistence double over one in-memory session log. */
function fakeSessions(initial: readonly SessionEvent[]): SessionPersistenceFace & { appended: readonly SessionEvent[] } {
  const events = [...initial]
  const appended: SessionEvent[] = []
  const header = { version: 4, id: SessionId('run-root'), createdAt: 0, isSeeded: false } as SessionHeader
  return {
    appended,
    async open(): Promise<SessionPersistenceHandleFace> {
      return {
        header,
        inheritedEventCount: 0,
        async read() { return { events: [...events] } },
        async append(newEvents) { events.push(...newEvents); appended.push(...newEvents) },
        async flush() {},
        async close() {},
      }
    },
  }
}

describe('scanOrphanedRuns', () => {
  it('finds journals with a run-start but no run-end, skipping settled and live runs', async () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-recovery-'))
    writeJournal(runsDir, 'orphan-1', { sessionId: 'sess-1' })
    writeJournal(runsDir, 'settled-1', { settled: true })
    writeJournal(runsDir, 'live-1', {})
    mkdirSync(join(runsDir, 'no-journal'))
    mkdirSync(join(runsDir, 'no-run-start'), { recursive: true })
    writeFileSync(join(runsDir, 'no-run-start', 'journal.jsonl'), journalLine(XL_EVENTS.nodeStart, {
      version: 1, runId: 'x', nodeId: 'n', kind: 'note', attempt: 1, frame: {}, startedAt: 1, inputsDigest: 'd',
    }))

    const orphans = await scanOrphanedRuns(runsDir, { isLive: (runId) => runId === 'live-1' })
    expect(orphans).toEqual([
      { runId: 'orphan-1', journalPath: join(runsDir, 'orphan-1', 'journal.jsonl'), sessionId: 'sess-1' },
    ])
  })

  it('treats a missing runs directory and torn journal lines as no orphans', async () => {
    expect(await scanOrphanedRuns(join(tmpdir(), 'absent-dsh-xl-build-recovery'))).toEqual([])
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-recovery-'))
    mkdirSync(join(runsDir, 'torn'))
    writeFileSync(join(runsDir, 'torn', 'journal.jsonl'), '{"name":"plugin:xl-build/run-start","payload":{"ver')
    expect(await scanOrphanedRuns(runsDir)).toEqual([])
  })
})

describe('settleOrphanedRun', () => {
  it('appends cancelled records to the journal, mirrors them to the session log, and refreshes the cache', async () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-recovery-'))
    const journalPath = writeJournal(runsDir, 'orphan-1', { sessionId: 'sess-1', openNode: 'builder' })
    const sessions = fakeSessions([storedRecord('orphan-1', 0)])
    const coldFolds: readonly SessionEvent[][] = []
    const projections: ProjectionCacheFace = {
      coldSnapshot(_meta, _inheritedEventCount, events) { coldFolds.push([...events]) },
    }

    const settled = await settleOrphanedRun({ runId: 'orphan-1', journalPath, sessionId: 'sess-1' }, { sessions, projections })
    expect(settled).toBe('orphan-1')

    const journal = readFileSync(journalPath, 'utf8').trim().split('\n')
      .map((line) => JSON.parse(line) as { name: string, payload: Record<string, unknown> })
    expect(journal.map((record) => record.name))
      .toEqual([XL_EVENTS.runStart, XL_EVENTS.nodeStart, XL_EVENTS.nodeEnd, XL_EVENTS.runEnd])
    expect(journal.find((record) => record.name === XL_EVENTS.nodeEnd)?.payload).toMatchObject({
      version: 1, runId: 'orphan-1', nodeId: 'builder', status: 'cancelled', artifacts: [],
    })
    expect(journal.find((record) => record.name === XL_EVENTS.runEnd)?.payload).toMatchObject({
      version: 1, runId: 'orphan-1', outcome: 'cancelled', artifacts: [],
    })

    expect(sessions.appended.map((event) => event.type)).toEqual([XL_EVENTS.nodeEnd, XL_EVENTS.runEnd])
    expect(sessions.appended.every((event) => event.ignorable === true)).toBe(true)
    expect(sessions.appended[0]?.seq).toBe(1)
    expect(coldFolds).toHaveLength(1)
    expect(coldFolds[0]).toHaveLength(3)
  })

  it('is idempotent: a second pass skips the already-settled journal', async () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-recovery-'))
    const journalPath = writeJournal(runsDir, 'orphan-2', { sessionId: 'sess-2' })
    const orphan: OrphanedRun = { runId: 'orphan-2', journalPath, sessionId: 'sess-2' }

    expect(await settleOrphanedRun(orphan, {})).toBe('orphan-2')
    expect(await settleOrphanedRun(orphan, {})).toBeUndefined()
    const names = readFileSync(journalPath, 'utf8').trim().split('\n')
      .map((line) => (JSON.parse(line) as { name: string }).name)
    expect(names.filter((name) => name === XL_EVENTS.runEnd)).toHaveLength(1)
  })

  it('skips a run that is live in this process', async () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-recovery-'))
    const journalPath = writeJournal(runsDir, 'live-2', {})
    const settled = await settleOrphanedRun({ runId: 'live-2', journalPath }, { isLive: () => true })
    expect(settled).toBeUndefined()
    expect(readFileSync(journalPath, 'utf8')).not.toContain(XL_EVENTS.runEnd)
  })

  it('still settles the journal when the session mirror fails, and warns', async () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-recovery-'))
    const journalPath = writeJournal(runsDir, 'orphan-3', { sessionId: 'sess-3' })
    const warnings: string[] = []
    const sessions: SessionPersistenceFace = {
      async open() { throw new Error('session log is gone') },
    }

    const settled = await settleOrphanedRun(
      { runId: 'orphan-3', journalPath, sessionId: 'sess-3' },
      { sessions, warn: (message) => warnings.push(message) },
    )
    expect(settled).toBe('orphan-3')
    expect(warnings[0]).toContain('mirroring to session sess-3 failed')
    expect(warnings[0]).toContain('session log is gone')
    expect(readFileSync(journalPath, 'utf8')).toContain(XL_EVENTS.runEnd)
  })
})

describe('recoverOrphanedRuns', () => {
  it('settles every orphan once and reports their ids', async () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-recovery-'))
    writeJournal(runsDir, 'orphan-a', { sessionId: 'sess-a' })
    writeJournal(runsDir, 'orphan-b', {})
    writeJournal(runsDir, 'settled-b', { settled: true })

    const first = await recoverOrphanedRuns(runsDir, {})
    expect(first.sort()).toEqual(['orphan-a', 'orphan-b'])
    const second = await recoverOrphanedRuns(runsDir, {})
    expect(second).toEqual([])
  })
})
