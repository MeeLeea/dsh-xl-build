/**
 * Permanently delete one settled run's private journal and artifacts.
 *
 * The session event log stays append-only. A run-delete tombstone removes the
 * run from every mirrored projection and makes retry/orphan recovery fail
 * closed before the run directory is removed.
 */
import { readdirSync } from 'node:fs'
import { appendFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import {
  RunDeleteRecordSchema,
  RunEndRecordSchema,
  RunRetriedRecordSchema,
  RunStartRecordSchema,
  XL_EVENTS,
} from '../events.ts'
import type { WorkflowDeleteResult } from './contracts.ts'
import { readJournalLines } from './retry-loader.ts'

export interface DeleteRunOptions {
  readonly runsDir: string
  readonly runId: string
  /** Initiating session owning the new run-root projection model. */
  readonly initiatorSessionId: string
  /** A live engine must be stopped before any record is deleted. */
  readonly isLive: (runId: string) => boolean
  /** Append the tombstone to one live or stored session and flush it. */
  readonly mirror: (sessionId: string, runId: string) => Promise<void>
}

function resolveRunDirectory(
  runsDir: string,
  input: string,
): { readonly kind: 'resolved', readonly runId: string } | WorkflowDeleteResult {
  let names: string[]
  try {
    names = readdirSync(runsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
  } catch {
    return { kind: 'missing' }
  }
  if (names.includes(input)) return { kind: 'resolved', runId: input }
  const candidates = names.filter((name) => name.startsWith(input))
  const candidate = candidates[0]
  if (candidates.length === 1 && candidate !== undefined) return { kind: 'resolved', runId: candidate }
  if (candidates.length > 1) return { kind: 'ambiguous', candidates }
  return { kind: 'missing' }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Stop, tombstone, mirror, then remove; workspace products are never touched. */
export async function deleteRunRecord(options: DeleteRunOptions): Promise<WorkflowDeleteResult> {
  const input = options.runId.trim()
  if (!input) return { kind: 'rejected', reason: 'usage: /workflow delete <runId>' }
  const resolved = resolveRunDirectory(options.runsDir, input)
  if (resolved.kind !== 'resolved') return resolved
  const runId = resolved.runId
  if (options.isLive(runId)) {
    return { kind: 'rejected', reason: `run "${runId}" is active; stop it first` }
  }

  const runDir = join(options.runsDir, runId)
  const journalPath = join(runDir, 'journal.jsonl')
  const lines = readJournalLines(journalPath)
  if (lines === undefined) return { kind: 'missing' }
  const sessionIds = new Set<string>([options.initiatorSessionId])
  let hasBoundary = false
  let settled = false
  let tombstoned = false
  for (const line of lines) {
    if (line.name === XL_EVENTS.runDelete) {
      const parsed = RunDeleteRecordSchema.safeParse(line.payload)
      if (parsed.success && parsed.data.runId === runId) tombstoned = true
      continue
    }
    if (line.name === XL_EVENTS.runStart || line.name === XL_EVENTS.runRetried) {
      const parsed = (line.name === XL_EVENTS.runStart ? RunStartRecordSchema : RunRetriedRecordSchema).safeParse(line.payload)
      if (!parsed.success) continue
      hasBoundary = true
      settled = false
      if (parsed.data.sessionId !== undefined) sessionIds.add(parsed.data.sessionId)
      if (parsed.data.initiatorSessionId !== undefined) sessionIds.add(parsed.data.initiatorSessionId)
      continue
    }
    if (line.name === XL_EVENTS.runEnd && RunEndRecordSchema.safeParse(line.payload).success) settled = true
  }
  if (!hasBoundary) return { kind: 'rejected', reason: `run "${runId}" has no valid start record` }
  if (!settled && !tombstoned) {
    return { kind: 'rejected', reason: `run "${runId}" has not settled; stop it before deleting` }
  }
  // The engine may have started between directory resolution and this write.
  if (options.isLive(runId)) {
    return { kind: 'rejected', reason: `run "${runId}" is active; stop it first` }
  }

  try {
    if (!tombstoned) {
      await appendFile(journalPath, `${JSON.stringify({ name: XL_EVENTS.runDelete, payload: { version: 1, runId } })}\n`, 'utf8')
    }
  } catch (error) {
    return { kind: 'rejected', reason: `could not tombstone run "${runId}": ${errorText(error)}` }
  }

  // Both sides matter for legacy runs: the run-root owns its projection,
  // while the initiator retains the mirrored copy. Set deduplicates equality.
  for (const sessionId of sessionIds) {
    try {
      await options.mirror(sessionId, runId)
    } catch (error) {
      return {
        kind: 'rejected',
        reason: `run "${runId}" was tombstoned, but session ${sessionId} could not be refreshed: ${errorText(error)}; retry the delete`,
      }
    }
  }

  try {
    await rm(runDir, { recursive: true, force: true })
  } catch (error) {
    return {
      kind: 'rejected',
      reason: `run "${runId}" was hidden, but its private directory could not be removed: ${errorText(error)}; retry the delete`,
    }
  }
  return { kind: 'deleted', runId }
}
