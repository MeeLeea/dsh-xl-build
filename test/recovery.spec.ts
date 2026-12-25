/**
 * Orphaned-run recovery tests: a journal whose run never wrote a run-end —
 * the host restarted mid-run, or a provider request never returned — settles
 * as cancelled in the journal, mirrors the settlement into the run-root
 * session's stored log — and into the initiating session's mirrored copy
 * when the run-start recorded it — refreshing each projection-cache row
 * through a cold fold.
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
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
  options: { readonly sessionId?: string, readonly initiatorSessionId?: string, readonly openNode?: string, readonly settled?: boolean } = {},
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
      ...(options.initiatorSessionId !== undefined ? { initiatorSessionId: options.initiatorSessionId } : {}),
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
    writeJournal(runsDir, 'orphan-1', { sessionId: 'sess-1', initiatorSessionId: 'init-1' })
    writeJournal(runsDir, 'settled-1', { settled: true })
    writeJournal(runsDir, 'live-1', {})
    mkdirSync(join(runsDir, 'no-journal'))
    mkdirSync(join(runsDir, 'no-run-start'), { recursive: true })
    writeFileSync(join(runsDir, 'no-run-start', 'journal.jsonl'), journalLine(XL_EVENTS.nodeStart, {
      version: 1, runId: 'x', nodeId: 'n', kind: 'note', attempt: 1, frame: {}, startedAt: 1, inputsDigest: 'd',
    }))

    const orphans = await scanOrphanedRuns(runsDir, { isLive: (runId) => runId === 'live-1' })
    expect(orphans).toEqual([
      {
        runId: 'orphan-1',
        journalPath: join(runsDir, 'orphan-1', 'journal.jsonl'),
        sessionId: 'sess-1',
        initiatorSessionId: 'init-1',
      },
    ])
  })

  it('treats a missing runs directory and torn journal lines as no orphans', async () => {
    expect(await scanOrphanedRuns(join(tmpdir(), 'absent-dsh-xl-build-recovery'))).toEqual([])
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-recovery-'))
    mkdirSync(join(runsDir, 'torn'))
    writeFileSync(join(runsDir, 'torn', 'journal.jsonl'), '{"name":"plugin:xl-build/run-start","payload":{"ver')
    expect(await scanOrphanedRuns(runsDir)).toEqual([])
  })

  /** Write a nested child journal under subworkflows/<nodeId>/<childRunId>/. */
  function writeChildJournal(
    runsDir: string,
    topLevelRunId: string,
    nodeId: string,
    childRunId: string,
    options: { readonly sessionId?: string, readonly initiatorSessionId?: string, readonly settled?: boolean } = {},
  ): string {
    const journalPath = join(runsDir, topLevelRunId, 'subworkflows', nodeId, childRunId, 'journal.jsonl')
    mkdirSync(dirname(journalPath), { recursive: true })
    const lines = [
      journalLine(XL_EVENTS.runStart, {
        version: 1,
        runId: childRunId,
        workflowId: 'child',
        workflowHash: 'hash',
        inputs: {},
        ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
        ...(options.initiatorSessionId !== undefined ? { initiatorSessionId: options.initiatorSessionId } : {}),
      }),
      journalLine(XL_EVENTS.nodeStart, {
        version: 1, runId: childRunId, nodeId: 'cwork', kind: 'agent', attempt: 1, frame: {}, startedAt: 2000, inputsDigest: 'd',
      }),
    ]
    if (options.settled === true) {
      lines.push(journalLine(XL_EVENTS.runEnd, { version: 1, runId: childRunId, outcome: 'completed', totalDurationMs: 5, artifacts: [] }))
    }
    writeFileSync(journalPath, lines.join(''), 'utf8')
    return journalPath
  }

  it('never resurrects children when a parent is tombstoned or its journal was already removed', async () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-recovery-'))
    const deletedJournal = writeJournal(runsDir, 'deleted-parent', { settled: true })
    writeFileSync(deletedJournal, journalLine(XL_EVENTS.runDelete, { version: 1, runId: 'deleted-parent' }), { flag: 'a' })
    writeChildJournal(runsDir, 'deleted-parent', 'delegate', 'deleted-child')
    mkdirSync(join(runsDir, 'partial-parent'), { recursive: true })
    writeChildJournal(runsDir, 'partial-parent', 'delegate', 'partial-child')
    writeJournal(runsDir, 'healthy-parent', { settled: true })
    writeChildJournal(runsDir, 'healthy-parent', 'delegate', 'healthy-child')

    const orphans = await scanOrphanedRuns(runsDir)
    expect(orphans.map((orphan) => orphan.runId)).toEqual(['healthy-child'])
  })

  it('scans nested subworkflow journals and settles an orphaned child as cancelled', async () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-recovery-'))
    // The parent settled; its child crashed. The child is still an orphan even
    // though the parent folder looks complete.
    writeJournal(runsDir, 'parent-run', { settled: true })
    const childJournalPath = writeChildJournal(runsDir, 'parent-run', 'sub', 'child-run', {
      sessionId: 'run-root-1', initiatorSessionId: 'init-1',
    })

    const orphans = await scanOrphanedRuns(runsDir, { isLive: () => false })
    expect(orphans).toEqual([{
      runId: 'child-run',
      journalPath: childJournalPath,
      sessionId: 'run-root-1',
      initiatorSessionId: 'init-1',
      topLevelRunId: 'parent-run',
    }])

    const settled = await settleOrphanedRun(orphans[0]!, {})
    expect(settled).toBe('child-run')
    const records = readFileSync(childJournalPath, 'utf8').trim().split('\n')
      .map((line) => JSON.parse(line) as { name: string, payload: Record<string, unknown> })
    expect(records.find((record) => record.name === XL_EVENTS.nodeEnd)?.payload)
      .toMatchObject({ nodeId: 'cwork', status: 'cancelled' })
    expect(records.find((record) => record.name === XL_EVENTS.runEnd)?.payload)
      .toMatchObject({ runId: 'child-run', outcome: 'cancelled' })
  })

  it('skips a live parent whole subtree so its running children are never settled', async () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-recovery-'))
    writeJournal(runsDir, 'live-parent', {})
    const childJournalPath = writeChildJournal(runsDir, 'live-parent', 'sub', 'child-run')

    const isLive = (runId: string): boolean => runId === 'live-parent'
    expect(await scanOrphanedRuns(runsDir, { isLive })).toEqual([])

    // A child handed directly to settle also refuses while its parent is live.
    const settled = await settleOrphanedRun(
      { runId: 'child-run', journalPath: childJournalPath, topLevelRunId: 'live-parent' },
      { isLive },
    )
    expect(settled).toBeUndefined()
    expect(readFileSync(childJournalPath, 'utf8')).not.toContain(XL_EVENTS.runEnd)
  })

  it('ignores a settled child journal and reports only the open one', async () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-recovery-'))
    writeJournal(runsDir, 'parent-settled', { settled: true })
    writeChildJournal(runsDir, 'parent-settled', 'sub', 'child-done', { settled: true })
    writeChildJournal(runsDir, 'parent-settled', 'sub2', 'child-open')

    const orphans = await scanOrphanedRuns(runsDir)
    expect(orphans.map((orphan) => orphan.runId)).toEqual(['child-open'])
  })

  it('judges settlement against the last retry segment and reports its session ids', async () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-recovery-'))
    // A first attempt that settled, then a retry segment that crashed open:
    // the earlier run-end must not make the journal look settled, and the
    // identity must come from the run-retried boundary.
    const retriedPath = join(runsDir, 'retried-crash', 'journal.jsonl')
    mkdirSync(join(runsDir, 'retried-crash'), { recursive: true })
    writeFileSync(retriedPath, [
      journalLine(XL_EVENTS.runStart, {
        version: 1, runId: 'retried-crash', workflowId: 'wf', workflowHash: 'hash', inputs: {},
        sessionId: 'run-root-1', initiatorSessionId: 'init-1',
      }),
      journalLine(XL_EVENTS.nodeStart, {
        version: 1, runId: 'retried-crash', nodeId: 'n1', kind: 'agent', attempt: 1, frame: {}, startedAt: 1000, inputsDigest: 'd',
      }),
      journalLine(XL_EVENTS.nodeEnd, {
        version: 1, runId: 'retried-crash', nodeId: 'n1', status: 'completed', durationMs: 5, artifacts: [], outputDigest: 'o',
      }),
      journalLine(XL_EVENTS.runEnd, { version: 1, runId: 'retried-crash', outcome: 'failed', totalDurationMs: 5, artifacts: [] }),
      journalLine(XL_EVENTS.runRetried, {
        version: 1, runId: 'retried-crash', workflowId: 'wf', workflowHash: 'hash',
        sessionId: 'run-root-2', initiatorSessionId: 'init-2', reusedNodeIds: ['n1'], retriedAt: 2000,
      }),
      journalLine(XL_EVENTS.nodeStart, {
        version: 1, runId: 'retried-crash', nodeId: 'n2', kind: 'agent', attempt: 1, frame: {}, startedAt: 3000, inputsDigest: 'd',
      }),
    ].join(''), 'utf8')
    // A retry that already wrote its own run-end is settled, not orphaned.
    mkdirSync(join(runsDir, 'retried-settled'), { recursive: true })
    writeFileSync(join(runsDir, 'retried-settled', 'journal.jsonl'), [
      journalLine(XL_EVENTS.runStart, {
        version: 1, runId: 'retried-settled', workflowId: 'wf', workflowHash: 'hash', inputs: {}, sessionId: 'run-root-1',
      }),
      journalLine(XL_EVENTS.runEnd, { version: 1, runId: 'retried-settled', outcome: 'failed', totalDurationMs: 5, artifacts: [] }),
      journalLine(XL_EVENTS.runRetried, {
        version: 1, runId: 'retried-settled', workflowId: 'wf', workflowHash: 'hash', sessionId: 'run-root-3', reusedNodeIds: [], retriedAt: 2000,
      }),
      journalLine(XL_EVENTS.nodeEnd, { version: 1, runId: 'retried-settled', nodeId: 'n2', status: 'completed', durationMs: 1, artifacts: [], outputDigest: 'o' }),
      journalLine(XL_EVENTS.runEnd, { version: 1, runId: 'retried-settled', outcome: 'completed', totalDurationMs: 5, artifacts: [] }),
    ].join(''), 'utf8')

    const orphans = await scanOrphanedRuns(runsDir)
    expect(orphans).toEqual([
      {
        runId: 'retried-crash',
        journalPath: retriedPath,
        sessionId: 'run-root-2',
        initiatorSessionId: 'init-2',
      },
    ])
  })
})

/** A persistence double over several per-id in-memory session logs. */
function fakeSessionsById(
  logs: Record<string, readonly SessionEvent[]>,
  options: { readonly failOn?: string } = {},
): SessionPersistenceFace & { appendedBy: Record<string, readonly SessionEvent[]> } {
  const eventsById = new Map<string, SessionEvent[]>(
    Object.entries(logs).map(([id, events]) => [id, [...events]]))
  const appendedBy: Record<string, SessionEvent[]> = {}
  return {
    appendedBy,
    async open(id): Promise<SessionPersistenceHandleFace> {
      // SessionId brands a string in place, so the runtime value is the id itself.
      const key = (typeof id === 'string' ? id : String(id)) as string
      if (options.failOn === key) throw new Error('session log is gone')
      const events = eventsById.get(key) ?? []
      if (!eventsById.has(key)) eventsById.set(key, events)
      const header = { version: 4, id: SessionId(key), createdAt: 0, isSeeded: false } as SessionHeader
      return {
        header,
        inheritedEventCount: 0,
        async read() { return { events: [...events] } },
        async append(newEvents) { events.push(...newEvents); appendedBy[key] = [...(appendedBy[key] ?? []), ...newEvents] },
        async flush() {},
        async close() {},
      }
    },
  }
}

describe('settleOrphanedRun', () => {
  it('mirrors the settlement to the initiator session when the run-start recorded it', async () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-recovery-'))
    const journalPath = writeJournal(runsDir, 'orphan-init', {
      sessionId: 'run-root-1', initiatorSessionId: 'initiator-1', openNode: 'builder',
    })
    const sessions = fakeSessionsById({ 'run-root-1': [storedRecord('orphan-init', 0)], 'initiator-1': [storedRecord('orphan-init', 0)] })
    const coldFolds: readonly SessionEvent[][] = []
    const projections: ProjectionCacheFace = {
      coldSnapshot(_meta, _inheritedEventCount, events) { coldFolds.push([...events]) },
    }

    const settled = await settleOrphanedRun(
      { runId: 'orphan-init', journalPath, sessionId: 'run-root-1', initiatorSessionId: 'initiator-1' },
      { sessions, projections },
    )
    expect(settled).toBe('orphan-init')

    for (const id of ['run-root-1', 'initiator-1']) {
      expect(sessions.appendedBy[id]?.map((event) => event.type)).toEqual([XL_EVENTS.nodeEnd, XL_EVENTS.runEnd])
      expect(sessions.appendedBy[id]?.every((event) => event.ignorable === true)).toBe(true)
      expect(sessions.appendedBy[id]?.[0]?.seq).toBe(1)
    }
    expect(coldFolds).toHaveLength(2)
    expect(coldFolds.every((fold) => fold.length === 3)).toBe(true)
  })

  it('settles only the retry segment: a reused attempt node stays closed', async () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-recovery-'))
    const journalPath = join(runsDir, 'retry-orphan', 'journal.jsonl')
    mkdirSync(join(runsDir, 'retry-orphan'), { recursive: true })
    writeFileSync(journalPath, [
      journalLine(XL_EVENTS.runStart, {
        version: 1, runId: 'retry-orphan', workflowId: 'wf', workflowHash: 'hash', inputs: {},
        sessionId: 'run-root-1', initiatorSessionId: 'initiator-1',
      }),
      journalLine(XL_EVENTS.nodeStart, {
        version: 1, runId: 'retry-orphan', nodeId: 'n1', kind: 'agent', attempt: 1, frame: {}, startedAt: 1000, inputsDigest: 'd',
      }),
      journalLine(XL_EVENTS.nodeEnd, {
        version: 1, runId: 'retry-orphan', nodeId: 'n1', status: 'completed', durationMs: 5, artifacts: [], outputDigest: 'o',
      }),
      journalLine(XL_EVENTS.runEnd, { version: 1, runId: 'retry-orphan', outcome: 'failed', totalDurationMs: 5, artifacts: [] }),
      journalLine(XL_EVENTS.runRetried, {
        version: 1, runId: 'retry-orphan', workflowId: 'wf', workflowHash: 'hash',
        sessionId: 'run-root-9', initiatorSessionId: 'initiator-9', reusedNodeIds: ['n1'], retriedAt: 2000,
      }),
      journalLine(XL_EVENTS.nodeStart, {
        version: 1, runId: 'retry-orphan', nodeId: 'n2', kind: 'agent', attempt: 1, frame: {}, startedAt: 3000, inputsDigest: 'd',
      }),
    ].join(''), 'utf8')
    const sessions = fakeSessionsById({ 'run-root-9': [], 'initiator-9': [] })
    const coldFolds: readonly SessionEvent[][] = []
    const projections: ProjectionCacheFace = {
      coldSnapshot(_meta, _inheritedEventCount, events) { coldFolds.push([...events]) },
    }

    const settled = await settleOrphanedRun(
      { runId: 'retry-orphan', journalPath, sessionId: 'run-root-9', initiatorSessionId: 'initiator-9' },
      { sessions, projections },
    )
    expect(settled).toBe('retry-orphan')

    // Only the retry segment's open node is synthesized as cancelled; the
    // reused node n1 from the settled first attempt is left alone.
    for (const id of ['run-root-9', 'initiator-9']) {
      const appended = sessions.appendedBy[id] ?? []
      expect(appended.map((event) => event.type)).toEqual([XL_EVENTS.nodeEnd, XL_EVENTS.runEnd])
      expect((appended[0]?.data as Record<string, unknown>)?.nodeId).toBe('n2')
      expect((appended[0]?.data as Record<string, unknown>)?.status).toBe('cancelled')
    }
    expect(coldFolds).toHaveLength(2)
    expect(readFileSync(journalPath, 'utf8')).toContain('"nodeId":"n2"')
    expect(readFileSync(journalPath, 'utf8')).not.toContain('"nodeId":"n1","status":"cancelled"')
  })

  it('settles only the run-root when no initiator was recorded', async () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-recovery-'))
    const journalPath = writeJournal(runsDir, 'orphan-noinit', { sessionId: 'run-root-2' })
    const sessions = fakeSessionsById({ 'run-root-2': [] })
    const coldFolds: readonly SessionEvent[][] = []
    const projections: ProjectionCacheFace = {
      coldSnapshot(_meta, _inheritedEventCount, events) { coldFolds.push([...events]) },
    }

    await settleOrphanedRun({ runId: 'orphan-noinit', journalPath, sessionId: 'run-root-2' }, { sessions, projections })
    expect(Object.keys(sessions.appendedBy)).toEqual(['run-root-2'])
    expect(coldFolds).toHaveLength(1)
  })

  it('does not mirror twice when the initiator is the run-root session', async () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-recovery-'))
    const journalPath = writeJournal(runsDir, 'orphan-same', { sessionId: 'sess-9', initiatorSessionId: 'sess-9' })
    const sessions = fakeSessionsById({ 'sess-9': [] })
    const coldFolds: readonly SessionEvent[][] = []
    const projections: ProjectionCacheFace = {
      coldSnapshot(_meta, _inheritedEventCount, events) { coldFolds.push([...events]) },
    }

    await settleOrphanedRun({ runId: 'orphan-same', journalPath, sessionId: 'sess-9', initiatorSessionId: 'sess-9' }, { sessions, projections })
    expect(sessions.appendedBy['sess-9']?.map((event) => event.type)).toEqual([XL_EVENTS.nodeEnd, XL_EVENTS.runEnd])
    expect(coldFolds).toHaveLength(1)
  })

  it('still settles the journal and run-root when the initiator mirror fails, and warns', async () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-recovery-'))
    const journalPath = writeJournal(runsDir, 'orphan-initfail', {
      sessionId: 'run-root-3', initiatorSessionId: 'initiator-3',
    })
    const warnings: string[] = []
    const sessions = fakeSessionsById({ 'run-root-3': [], 'initiator-3': [] }, { failOn: 'initiator-3' })

    const settled = await settleOrphanedRun(
      { runId: 'orphan-initfail', journalPath, sessionId: 'run-root-3', initiatorSessionId: 'initiator-3' },
      { sessions, warn: (message) => warnings.push(message) },
    )
    expect(settled).toBe('orphan-initfail')
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('mirroring to initiator session initiator-3 failed')
    expect(warnings[0]).toContain('session log is gone')
    expect(sessions.appendedBy['run-root-3']?.map((event) => event.type)).toEqual([XL_EVENTS.nodeEnd, XL_EVENTS.runEnd])
    expect(readFileSync(journalPath, 'utf8')).toContain(XL_EVENTS.runEnd)
  })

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
