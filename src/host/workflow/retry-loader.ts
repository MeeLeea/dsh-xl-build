/**
 * The retry plan loader: turns one run's journal and output files into the
 * seed a new engine instance continues from (see '/workflow retry').
 *
 * The journal is a sequence of segments: a fresh run opens one with
 * run-start, a retry re-opens the same run with run-retried. A retry never
 * un-settles a node, so the loader carries completed nodes, answered ask
 * rounds, and router selections forward across run-retried boundaries and
 * resets them only at a fresh run-start — which also makes a journal torn by
 * a crash mid-seed degrade gracefully instead of losing earlier state.
 *
 * Restored outputs are trusted only when the persisted file's digest matches
 * the node-end record's outputDigest; a mismatch drops the node from the
 * seed so the engine re-executes it (run-retried lists it as degraded).
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ArtifactRef, HandoffFile } from '../events.ts'
import { XL_EVENTS } from '../events.ts'
import {
  AskSettledRecordSchema,
  EdgeTransferRecordSchema,
  NodeEndRecordSchema,
  RunEndRecordSchema,
  RunRetriedRecordSchema,
  RunStartRecordSchema,
} from '../events.ts'
import type { AgentAskAnswer } from './ask-protocol.ts'
import type { RetryLoadResult, RetryPlan, WorkflowResumeSeed } from './contracts.ts'
import { digestOf } from './journal.ts'

/** One appended journal line: its record name and raw payload. */
interface JournalLine {
  readonly name: string
  readonly payload: unknown
}

/**
 * Read a journal into parsed lines, tolerating a torn tail: the host appends
 * line by line, so a crash mid-append leaves one truncated line that carries
 * no state. Returns undefined when the journal is missing or unreadable.
 */
function readJournalLines(journalPath: string): readonly JournalLine[] | undefined {
  if (!existsSync(journalPath)) return undefined
  let raw: string
  try {
    raw = readFileSync(journalPath, 'utf8')
  } catch {
    return undefined
  }
  const lines: JournalLine[] = []
  for (const line of raw.split('\n')) {
    const text = line.trim()
    if (text === '') continue
    try {
      const parsed: unknown = JSON.parse(text)
      if (parsed === null || typeof parsed !== 'object' || !('name' in parsed)) continue
      const record = parsed as { readonly name?: unknown, readonly payload?: unknown }
      if (typeof record.name !== 'string') continue
      lines.push({ name: record.name, payload: record.payload })
    } catch {
      // A torn tail line is not a record; skip it.
    }
  }
  return lines
}

/**
 * Read one node's persisted output payload; undefined when the file is
 * missing or does not parse (the run predates output persistence, the write
 * failed, or the file is torn).
 */
function readNodeOutputFile(runsDir: string, runId: string, nodeId: string): unknown {
  try {
    const raw = readFileSync(join(runsDir, runId, 'outputs', `${nodeId}.json`), 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (parsed === null || typeof parsed !== 'object' || !('output' in parsed)) return undefined
    return (parsed as { readonly output: unknown }).output
  } catch {
    return undefined
  }
}

/**
 * Read the node-level summary from the node's persisted manifest. The journal
 * does not carry the summary, so the manifest is its only source; undefined
 * when the manifest is missing, torn, or predates the field (the restored
 * manifest then ships without one, as the compatibility rules describe).
 */
function readNodeManifestSummary(runsDir: string, runId: string, nodeId: string): string | undefined {
  try {
    const raw = readFileSync(join(runsDir, runId, 'nodes', nodeId, 'manifest.json'), 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (parsed === null || typeof parsed !== 'object' || !('summary' in parsed)) return undefined
    const summary = (parsed as { readonly summary?: unknown }).summary
    return typeof summary === 'string' && summary !== '' ? summary : undefined
  } catch {
    return undefined
  }
}

/**
 * Load one run's retry plan from its journal and persisted node outputs.
 * @param options - the configured runs directory and the exact run id.
 * @returns the plan, or a missing/rejected diagnosis a caller can surface.
 */
export function loadRetryPlan(options: { readonly runsDir: string, readonly runId: string }): RetryLoadResult {
  const lines = readJournalLines(join(options.runsDir, options.runId, 'journal.jsonl'))
  if (lines === undefined) return { kind: 'missing' }

  let runStart: { readonly workflowId: string, readonly workflowHash: string, readonly inputs: Record<string, unknown> } | undefined
  let lastOutcome: 'completed' | 'failed' | 'cancelled' | undefined
  const completed = new Map<string, {
    readonly artifacts: readonly ArtifactRef[]
    readonly outputDigest: string
    readonly handoff?: readonly HandoffFile[]
    readonly round?: number
    readonly attempt?: number
  }>()
  const askAnswers = new Map<string, readonly AgentAskAnswer[]>()
  const selections = new Map<string, string>()

  for (const line of lines) {
    if (line.name === XL_EVENTS.runStart) {
      const parsed = RunStartRecordSchema.safeParse(line.payload)
      if (!parsed.success) continue
      runStart = {
        workflowId: parsed.data.workflowId,
        workflowHash: parsed.data.workflowHash,
        inputs: parsed.data.inputs,
      }
      // A fresh run-start resets the carried state: nothing before it belongs
      // to the run identity being loaded.
      completed.clear()
      askAnswers.clear()
      selections.clear()
      lastOutcome = undefined
    } else if (line.name === XL_EVENTS.runRetried) {
      // A retry boundary carries state forward; validating the record keeps
      // the owner-validation contract for restored payloads.
      RunRetriedRecordSchema.safeParse(line.payload)
    } else if (line.name === XL_EVENTS.nodeEnd) {
      const parsed = NodeEndRecordSchema.safeParse(line.payload)
      if (!parsed.success) continue
      if (parsed.data.status === 'completed') {
        completed.set(parsed.data.nodeId, {
          artifacts: parsed.data.artifacts,
          outputDigest: parsed.data.outputDigest,
          ...(parsed.data.handoff !== undefined ? { handoff: parsed.data.handoff } : {}),
          ...(parsed.data.round !== undefined ? { round: parsed.data.round } : {}),
          ...(parsed.data.attempt !== undefined ? { attempt: parsed.data.attempt } : {}),
        })
      } else {
        completed.delete(parsed.data.nodeId)
      }
    } else if (line.name === XL_EVENTS.askSettled) {
      const parsed = AskSettledRecordSchema.safeParse(line.payload)
      if (!parsed.success) continue
      const key = `${parsed.data.nodeId}:${parsed.data.round}`
      if (parsed.data.outcome === 'answered') {
        askAnswers.set(key, (parsed.data.answers ?? []).map((answer) => ({
          id: answer.id,
          selected: [...answer.selected],
          ...answer.custom !== undefined ? { custom: answer.custom } : {},
        })))
      } else {
        // An aborted round is not an answer; a carried one stops replaying.
        askAnswers.delete(key)
      }
    } else if (line.name === XL_EVENTS.edgeTransfer) {
      const parsed = EdgeTransferRecordSchema.safeParse(line.payload)
      if (parsed.success && parsed.data.kind === 'branch') selections.set(parsed.data.from, parsed.data.to)
    } else if (line.name === XL_EVENTS.runEnd) {
      const parsed = RunEndRecordSchema.safeParse(line.payload)
      if (parsed.success) lastOutcome = parsed.data.outcome
    }
  }

  if (runStart === undefined) {
    return { kind: 'rejected', reason: `journal for run "${options.runId}" has no run-start record` }
  }
  if (lastOutcome === undefined) {
    return { kind: 'rejected', reason: `run "${options.runId}" never settled (no run-end record)` }
  }
  if (lastOutcome === 'completed') {
    return { kind: 'rejected', reason: `run "${options.runId}" completed successfully; start a fresh run instead` }
  }

  const seedCompleted = new Map<string, { output: unknown, artifacts: readonly ArtifactRef[], handoff?: readonly HandoffFile[], round?: number, attempt?: number, summary?: string }>()
  const degradedNodeIds: string[] = []
  for (const [nodeId, entry] of completed) {
    const output = readNodeOutputFile(options.runsDir, options.runId, nodeId)
    if (output === undefined || digestOf(JSON.stringify(output)) !== entry.outputDigest) {
      degradedNodeIds.push(nodeId)
      continue
    }
    // A restored handoff keeps the journal as the source of truth for the
    // files and takes only the summary — which the journal does not carry —
    // from the persisted manifest. Missing round/attempt default to 1, per
    // the compatibility rules for journals written before the fields existed.
    const summary = entry.handoff !== undefined ? readNodeManifestSummary(options.runsDir, options.runId, nodeId) : undefined
    seedCompleted.set(nodeId, {
      output,
      artifacts: entry.artifacts,
      ...(entry.handoff !== undefined ? { handoff: entry.handoff } : {}),
      ...(entry.handoff !== undefined ? { round: entry.round ?? 1, attempt: entry.attempt ?? 1 } : {}),
      ...(summary !== undefined ? { summary } : {}),
    })
  }
  const inputs: Record<string, string> = {}
  for (const [key, value] of Object.entries(runStart.inputs)) {
    inputs[key] = typeof value === 'string' ? value : JSON.stringify(value) ?? 'null'
  }
  const seed: WorkflowResumeSeed = { completed: seedCompleted, askAnswers, selections }
  const plan: RetryPlan = {
    runId: options.runId,
    workflowId: runStart.workflowId,
    workflowHash: runStart.workflowHash,
    inputs,
    outcome: lastOutcome,
    seed,
    degradedNodeIds,
  }
  return { kind: 'plan', plan }
}
