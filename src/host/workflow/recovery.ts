/**
 * Orphaned-run recovery.
 *
 * A run whose engine died without writing a run-end record — the host
 * restarted mid-run, a provider request never returned, the run-root session
 * was archived — leaves the journal, the run-root session's projection fold,
 * AND the initiating conversation's mirrored copy stuck on "running" forever:
 * the xlBuild projection only settles a run when a run-end record lands, and
 * no engine exists anymore to write one. This module scans the runs directory
 * for those orphans and settles them durably as cancelled: one synthesized
 * node-end record for every node that started but never ended, then a run-end
 * record, appended to the journal (the durable truth), to the run-root
 * session's stored log, and to the initiating session's stored log when the
 * run-start record tagged it (what each projection folds), with each
 * projection cache row refreshed through a cold fold so the panel and the
 * conversation card settle without waiting for the next session open.
 */

import { appendFile, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session'
import { XL_EVENTS } from '../events.ts'
import type { NodeEndPayload, RunEndPayload, XlEventType } from '../events.ts'
import type { XlRecordPayload } from './contracts.ts'
import { nodeEndRecord, runEndRecord } from './journal.ts'

/**
 * Structural slice of the host session-persistence service the recovery
 * needs. The plugin cannot depend on the persistence package directly, so it
 * discovers the service structurally, exactly like it discovers
 * 'userQuestions', 'sandboxPolicy', and 'workspaceRegistry'.
 */
export interface SessionPersistenceFace {
  open(id: SessionId, access: 'read' | 'write'): Promise<SessionPersistenceHandleFace>
}

/** Structural slice of a persistence session handle. */
export interface SessionPersistenceHandleFace {
  readonly header: SessionHeader
  readonly inheritedEventCount: number
  read(): Promise<{ readonly events: readonly SessionEvent[] }>
  append(events: readonly SessionEvent[]): Promise<void>
  flush(): Promise<void>
  close(): Promise<void>
}

/**
 * Structural slice of the session-projection cache: a cold fold over the
 * complete log that also refreshes the cached row, so the settled state is
 * visible to readers of cachedSnapshot without a session open.
 */
export interface ProjectionCacheFace {
  coldSnapshot(meta: SessionHeader, inheritedEventCount: number, events: readonly SessionEvent[]): unknown
}

/** One journal in the runs directory whose run never wrote a run-end record. */
export interface OrphanedRun {
  readonly runId: string
  readonly journalPath: string
  /** Run-root session id from the run-start record, when it was recorded. */
  readonly sessionId?: string
  /** Initiating session id from the run-start record, when it was recorded. */
  readonly initiatorSessionId?: string
}

/** One parsed journal line as written by the artifact store. */
interface JournalLine { name?: unknown, payload?: unknown }

interface JournalDigest {
  readonly runId: string
  readonly sessionId?: string
  readonly initiatorSessionId?: string
  readonly hasRunEnd: boolean
  readonly openNodes: readonly { readonly nodeId: string, readonly startedAt: number }[]
  readonly runStartedAt: number
}

const JOURNAL_FILE = 'journal.jsonl'

/**
 * Parse one journal and report whether its run is orphaned, plus what a
 * synthesized settlement needs: the run identity and every node that started
 * without ending. Torn trailing lines (a crash mid-append) are skipped, which
 * also keeps a half-written record from looking like settlement.
 *
 * The journal is segmented by run boundaries: a fresh run-start opens one, a
 * run-retried re-opens the same run identity for a retry. Settlement is
 * judged against the LAST segment only — a retry's run-end-in-waiting must
 * not be mistaken for the earlier segment's settled run-end — and the run
 * identity (session ids included) is whatever the last boundary recorded, so
 * a mid-retry crash settles against the retrying run-root and initiator.
 */
function digestJournal(lines: readonly string[]): JournalDigest | undefined {
  let runId: string | undefined
  let sessionId: string | undefined
  let initiatorSessionId: string | undefined
  let hasRunEnd = false
  let runStartedAt = 0
  const started = new Map<string, number>()
  const ended = new Set<string>()
  /** Open the next segment: forget the previous segment's node state. */
  const openSegment = (body: Record<string, unknown>): void => {
    if (typeof body.runId === 'string') runId = body.runId
    if (typeof body.sessionId === 'string') sessionId = body.sessionId
    if (typeof body.initiatorSessionId === 'string') initiatorSessionId = body.initiatorSessionId
    started.clear()
    ended.clear()
    hasRunEnd = false
    runStartedAt = 0
  }
  for (const line of lines) {
    if (line.trim() === '') continue
    let record: JournalLine
    try {
      record = JSON.parse(line) as JournalLine
    } catch {
      continue
    }
    const { name, payload } = record
    if (typeof name !== 'string' || typeof payload !== 'object' || payload === null) continue
    if (name === XL_EVENTS.runStart || name === XL_EVENTS.runRetried) {
      openSegment(payload as Record<string, unknown>)
    } else if (name === XL_EVENTS.runEnd) {
      hasRunEnd = true
    } else if (name === XL_EVENTS.nodeStart) {
      const body = payload as Record<string, unknown>
      if (typeof body.nodeId === 'string' && typeof body.startedAt === 'number') {
        started.set(body.nodeId, body.startedAt)
        if (runStartedAt === 0 || body.startedAt < runStartedAt) runStartedAt = body.startedAt
      }
    } else if (name === XL_EVENTS.nodeEnd) {
      const body = payload as Record<string, unknown>
      if (typeof body.nodeId === 'string') ended.add(body.nodeId)
    }
  }
  if (runId === undefined || hasRunEnd) return undefined
  const openNodes = [...started.entries()]
    .filter(([nodeId]) => !ended.has(nodeId))
    .map(([nodeId, startedAt]) => ({ nodeId, startedAt }))
  return {
    runId,
    hasRunEnd,
    openNodes,
    runStartedAt,
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(initiatorSessionId !== undefined ? { initiatorSessionId } : {}),
  }
}

/**
 * Scan the runs directory for orphaned runs: journals with a run-start but no
 * run-end. Live runs are excluded through 'isLive' — a run started by this
 * host process has no run-end yet and must not be settled under itself.
 */
export async function scanOrphanedRuns(
  runsDir: string,
  options?: { readonly isLive?: ((runId: string) => boolean) | undefined },
): Promise<readonly OrphanedRun[]> {
  const orphans: OrphanedRun[] = []
  let entries
  try {
    entries = await readdir(runsDir, { withFileTypes: true })
  } catch {
    return orphans
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const journalPath = join(runsDir, entry.name, JOURNAL_FILE)
    let text: string
    try {
      text = await readFile(journalPath, 'utf8')
    } catch {
      continue
    }
    const digest = digestJournal(text.split('\n'))
    if (digest === undefined) continue
    if (options?.isLive?.(digest.runId) === true) continue
    orphans.push({
      runId: digest.runId,
      journalPath,
      ...(digest.sessionId !== undefined ? { sessionId: digest.sessionId } : {}),
      ...(digest.initiatorSessionId !== undefined ? { initiatorSessionId: digest.initiatorSessionId } : {}),
    })
  }
  return orphans
}

/** Build the cancelled settlement records for one orphaned run. */
function settlementRecords(digest: JournalDigest, now: number): readonly { name: XlEventType, payload: XlRecordPayload }[] {
  const records: { name: XlEventType, payload: XlRecordPayload }[] = []
  for (const node of digest.openNodes) {
    const payload: NodeEndPayload = nodeEndRecord({
      runId: digest.runId,
      nodeId: node.nodeId,
      status: 'cancelled',
      durationMs: Math.max(0, now - node.startedAt),
      artifacts: [],
      output: null,
    })
    records.push({ name: XL_EVENTS.nodeEnd, payload })
  }
  const runEnd: RunEndPayload = runEndRecord({
    runId: digest.runId,
    outcome: 'cancelled',
    totalDurationMs: digest.runStartedAt > 0 ? Math.max(0, now - digest.runStartedAt) : 0,
    artifacts: [],
  })
  records.push({ name: XL_EVENTS.runEnd, payload: runEnd })
  return records
}

/** Append settlement records to the journal in its established line format. */
async function appendJournalRecords(journalPath: string, records: readonly { name: XlEventType, payload: XlRecordPayload }[]): Promise<void> {
  const text = records.map((record) => JSON.stringify({ name: record.name, payload: record.payload }) + '\n').join('')
  await appendFile(journalPath, text, 'utf8')
}

/** Build the session-log event mirroring the engine's own plugin records. */
function toSessionEvent(name: XlEventType, payload: XlRecordPayload, seq: number, time: number): SessionEvent {
  return { type: name, seq: SessionSeq(seq), time, data: payload, ignorable: true } as unknown as SessionEvent
}

/**
 * Mirror the settlement records into one session's stored log and refresh the
 * projection cache row through a cold fold. Used for the run-root session and
 * for the initiating session's mirrored copy alike. All failures are
 * contained by the caller; the journal remains the durable truth when this
 * pass cannot run.
 */
async function mirrorToSession(
  sessionId: string,
  records: readonly { name: XlEventType, payload: XlRecordPayload }[],
  sessions: SessionPersistenceFace,
  projections?: ProjectionCacheFace,
): Promise<void> {
  const handle = await sessions.open(SessionId(sessionId), 'write')
  try {
    const { events } = await handle.read()
    let nextSeq = handle.inheritedEventCount
    for (const event of events) nextSeq = Math.max(nextSeq, event.seq + 1)
    const time = Date.now()
    const appended = records.map((record) => toSessionEvent(record.name, record.payload, nextSeq++, time))
    await handle.append(appended)
    await handle.flush()
    if (projections !== undefined) {
      // The cold fold also writes the refreshed row back to the cache, so
      // panel reads of the dead session see the settled run immediately.
      projections.coldSnapshot(handle.header, handle.inheritedEventCount, [...events, ...appended])
    }
  } finally {
    await handle.close()
  }
}

/**
 * Settle one orphaned run as cancelled. The journal is updated first; the
 * session-log mirror and cache refresh run afterwards and best-effort.
 * The journal is re-read here, so a run that settled (or turned live) since
 * the scan is skipped instead of double-settled.
 * @returns the settled run id, or undefined when the run no longer needs settling.
 */
export async function settleOrphanedRun(
  orphan: OrphanedRun,
  options: { readonly isLive?: ((runId: string) => boolean) | undefined, readonly sessions?: SessionPersistenceFace | undefined, readonly projections?: ProjectionCacheFace | undefined, readonly warn?: ((message: string) => void) | undefined },
): Promise<string | undefined> {
  const digest = digestJournal((await readFile(orphan.journalPath, 'utf8')).split('\n'))
  if (digest === undefined) return undefined
  if (options.isLive?.(digest.runId) === true) return undefined
  const records = settlementRecords(digest, Date.now())
  await appendJournalRecords(orphan.journalPath, records)
  if (orphan.sessionId !== undefined && options.sessions !== undefined) {
    try {
      await mirrorToSession(orphan.sessionId, records, options.sessions, options.projections)
    } catch (error) {
      options.warn?.(`xl-build recovery: run ${orphan.runId} settled in its journal, but mirroring to session ${orphan.sessionId} failed: ${describeRecoveryError(error)}`)
    }
  }
  const initiatorSessionId = digest.initiatorSessionId
  if (
    options.sessions !== undefined
    && initiatorSessionId !== undefined
    && initiatorSessionId !== orphan.sessionId
  ) {
    // The engine mirrors every record to the initiating conversation live;
    // settle that mirrored copy too so its fold cannot outlive the run. A
    // run started without an initiating session — or by an engine too old to
    // record it — carries no initiator id and is skipped.
    try {
      await mirrorToSession(initiatorSessionId, records, options.sessions, options.projections)
    } catch (error) {
      options.warn?.(`xl-build recovery: run ${orphan.runId} settled in its journal, but mirroring to initiator session ${initiatorSessionId} failed: ${describeRecoveryError(error)}`)
    }
  }
  return orphan.runId
}

/**
 * Settle every orphaned run in the runs directory.
 * @returns the run ids that were settled as cancelled.
 */
export async function recoverOrphanedRuns(
  runsDir: string,
  options: { readonly isLive?: ((runId: string) => boolean) | undefined, readonly sessions?: SessionPersistenceFace | undefined, readonly projections?: ProjectionCacheFace | undefined, readonly warn?: ((message: string) => void) | undefined },
): Promise<readonly string[]> {
  const orphans = await scanOrphanedRuns(runsDir, { isLive: options.isLive })
  const settledRuns: string[] = []
  for (const orphan of orphans) {
    try {
      const settled = await settleOrphanedRun(orphan, { isLive: options.isLive, sessions: options.sessions, projections: options.projections, warn: options.warn })
      if (settled !== undefined) settledRuns.push(settled)
    } catch (error) {
      options.warn?.(`xl-build recovery: settling run ${orphan.runId} failed: ${describeRecoveryError(error)}`)
    }
  }
  return settledRuns
}

function describeRecoveryError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
