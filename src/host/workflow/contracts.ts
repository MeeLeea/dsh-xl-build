/**
 * The contracts one workflow run exchanges with its host: the services the
 * engine calls, the budgets it applies, the options it accepts, and the
 * results it reports.
 *
 * Implementations (`script-exec.ts`, `artifact-store.ts`) and consumers
 * (`memory.ts`, the command layer, the composition root) depend on this module
 * instead of on the engine, so the engine is never a type hub and no
 * implementation has to import the run executor to satisfy a port.
 */
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { PluginRecordMap } from '@deepseek-ai/dsh-session/types'
import type { AgentRunner } from '../agents/run.ts'
import type { AgentSpec } from '../agents/spec.ts'
import type { ArtifactHandoffMode } from '../config.ts'
import type { ArtifactRef, HandoffFile, NodeErrorClass, NodeModel, NodeUsage, XlEventType } from '../events.ts'
import type { AgentAskAnswer, AgentAskQuestion } from './ask-protocol.ts'
import type { ArtifactDeclaration } from './artifacts.ts'
import type { WorkflowDocument, WorkflowNode } from './domain.ts'
import type { RunOutcome } from './engine-policy.ts'
import type { NodeProgress } from './preview.ts'

/** The durable record payloads this engine writes. */
export type XlRecordPayload = PluginRecordMap[XlEventType]

/** The durable-record writer the composition root binds to the run session. */
export interface WorkflowRecordSink {
  <P extends XlEventType>(name: P, payload: PluginRecordMap[P]): Promise<void>
}

/** Executes one `script` node. */
export interface ScriptExecutor {
  (input: {
    readonly node: WorkflowNode & { kind: 'script' }
    /** Text fed to stdin when the node declares `stdin: 'edges'`; empty otherwise. */
    readonly stdin: string
    /** The node's `env` values, rendered; empty when it declares none. */
    readonly env: Readonly<Record<string, string>>
    readonly timeoutMs: number
    readonly signal: AbortSignal
  }): Promise<{ readonly stdout: string, readonly truncated?: boolean }>
}

/** Executes one `tool` node. */
export interface ToolExecutor {
  (input: {
    readonly node: WorkflowNode & { kind: 'tool' }
    /** The node's declared arguments: string templates rendered, everything else passed through. */
    readonly args: Readonly<Record<string, unknown>>
    readonly signal: AbortSignal
  }): Promise<unknown>
}

/** What a declared-artifact baseline remembers about one pre-existing file. */
export interface ArtifactBaselineEntry {
  /** Modification time at snapshot time. */
  readonly mtimeMs: number
  /** Byte size at snapshot time. */
  readonly size: number
}

/**
 * Pre-run snapshot of the files a node's declarations already matched, keyed
 * by absolute path. The run cwd is shared with earlier runs, so comparing the
 * post-run scan against this snapshot is what separates this node's writes
 * from their leftovers.
 */
export type ArtifactBaseline = ReadonlyMap<string, ArtifactBaselineEntry>

/**
 * Persisted artifacts and journal for one run.
 *
 * When `persistRuns` is false nothing writes to the run directory: the journal
 * stays unwritten and node outputs are not produced, so the run view degrades
 * to digests. Declared-artifact scanning is
 * read-only against the run cwd and works in both modes: the files it links
 * were written by the nodes themselves, not by this store. Handoff manifests
 * are kept in memory in both modes so the artifact index is always available.
 */
export interface RunArtifactStore {
  /** Create the run directory and write the executed workflow document. */
  init(document: WorkflowDocument): Promise<void>
  /** Append one durable record line to the run journal. */
  appendJournal(name: XlEventType, payload: XlRecordPayload): Promise<void>
  /** Write one node artifact; returns its reference, or undefined when runs are not persisted. */
  writeArtifact(nodeId: string, filename: string, content: string): ArtifactRef | undefined
  /**
   * Snapshot the current matches of a node's declared patterns, taken before
   * the node runs so {@link scanArtifacts} can exclude files the node did not
   * create or rewrite.
   */
  snapshotArtifacts(patterns: readonly string[]): Promise<ArtifactBaseline>
  /**
   * Resolve a node's declared artifact patterns against the run cwd into file
   * references. With a `baseline`, only files absent from it or whose size or
   * modification time changed since the snapshot are kept: earlier runs share
   * the cwd, and their leftovers match the same patterns without being this
   * node's output. Without one every match counts.
   */
  scanArtifacts(nodeId: string, patterns: readonly string[], baseline?: ArtifactBaseline): Promise<readonly ArtifactRef[]>
  /**
   * Resolve a node's rendered declarations into clickable references and the
   * handoff manifest of its settlement. With `artifactHandoff: 'off'` this
   * degrades to the legacy reference-only scan ({@link scanArtifacts}).
   * Otherwise each matched file keeps its declaration role, gains a SHA-256
   * digest, and — under `copy` and within the byte caps — is copied into the
   * run directory with a `storedPath`. A file already present and unchanged
   * since `baseline` is skipped as a leftover; one that vanished is recorded
   * `missing` and excluded from the index.
   */
  scanDeclared(nodeId: string, decls: readonly ArtifactDeclaration[], baseline?: ArtifactBaseline): Promise<DeclaredArtifactScan>
  /**
   * Record one node's settlement: the latest `nodes/<nodeId>/manifest.json`,
   * the dated history under `nodes/<nodeId>/attempts/<round>-<attempt>/`, and
   * the run-root index merged by `path` (last completed node wins, recording
   * `supersededBy`). Without persistence only the in-memory views update.
   */
  writeNodeManifest(input: NodeManifestInput): Promise<void>
  /**
   * Read the run's artifact index: one entry per settled node, in settlement
   * order, with the node's files in declaration order and `missing` entries
   * excluded. Used to build the `{{artifacts.<id>}}` template roots.
   */
  artifactIndex(): readonly NodeArtifactIndex[]
  /**
   * Persist one node's output payload under `outputs/<nodeId>.json` so a
   * retry can restore it without re-executing the node. Best-effort and
   * synchronous, like `writeArtifact`: a failed write never fails the node —
   * a later retry degrades to re-execution. A no-op when runs are not
   * persisted.
   */
  saveNodeOutput(nodeId: string, output: unknown): void
  /**
   * Delete this run's `scratch/` directory after settlement unless scratch
   * retention is on. Only `scratch/` is touched, the removal is best-effort,
   * and the call is a no-op while handoff is `off` (the legacy run had no
   * draft area) or runs are not persisted.
   */
  cleanupScratch(): Promise<void>
  /** The handoff mode this store was created with; `off` keeps the legacy scan behavior. */
  readonly handoff: ArtifactHandoffMode
  /** Byte budget for the rendered `.files` index; undefined lets the engine fall back to `edgeMaxBytes`. */
  readonly indexMaxBytes?: number
  /** This run's scratch directory, when the run persists; the `{{run.scratchDir}}` root value. */
  readonly scratchDir?: string
}

/** One node's declared-artifact scan: the clickable refs and the handoff manifest. */
export interface DeclaredArtifactScan {
  /** Focused files the node created or rewrote, as `node-end.artifacts` carries them. */
  readonly refs: readonly ArtifactRef[]
  /** The same files classified for the handoff manifest, digests included. */
  readonly handoff: readonly HandoffFile[]
}

/** Inputs one node settlement records into its manifest. */
export interface NodeManifestInput {
  /** The node that settled. */
  readonly nodeId: string
  /** Loop round the settlement belongs to (`1` outside a loop). */
  readonly round: number
  /** Retry attempt that settled the node. */
  readonly attempt: number
  /** Node-level summary rendered from the node's `summary` template, when it has one. */
  readonly summary?: string
  /** Declared handoff files in declaration order; `missing` entries stay in the manifest. */
  readonly files: readonly HandoffFile[]
}

/** One file in a node's template artifact index; reading is `storedPath ?? path`. */
export interface ArtifactIndexFile {
  /** Run-relative path in the origin working directory. */
  readonly path: string
  /** Run-root-relative path of the stored copy; absent on a reference entry. */
  readonly storedPath?: string
  /** Display name from the declaration. */
  readonly title?: string
  /** Byte size at settlement. */
  readonly bytes: number
  /** SHA-256 of the file content at settlement. */
  readonly sha256: string
  /** One-line explanation from the declaration. */
  readonly summary?: string
  /** Whether the entry is a handoff or an in-place modification. */
  readonly role: 'handoff' | 'inplace'
}

/** One node's entry in the run artifact index. */
export interface NodeArtifactIndex {
  /** The node that settled. */
  readonly nodeId: string
  /** Node-level summary; the empty string when the node declared none. */
  readonly summary: string
  /** Files in declaration order, `missing` entries already excluded. */
  readonly files: readonly ArtifactIndexFile[]
}

/** Host services one workflow run needs. */
export interface WorkflowRunServices<P> {
  /** Starts agent activations (the shared agent runner). */
  readonly runner: AgentRunner<P>
  /** Activation parent for nodes without `self`. */
  readonly parent: P
  /** Activation parent for `self` nodes (the command's originating agent). */
  readonly initiatorParent: P
  /** Resolve an agent id to its definition; throws a readable error when unknown. */
  readonly resolveAgent: (id: string) => AgentSpec
  /**
   * Session id of the run root that owns this run's journal — the initiating
   * session itself. Recorded on the run-start payload so clients can attribute
   * the run to its conversation; absent when the host has no session.
   */
  readonly runRootSessionId?: string
  /**
   * Session id of the conversation that started the run; equals the run root
   * for current runs (runs recorded before the change name a separate dormant
   * run-root here). Recorded on the run-start payload so orphan recovery —
   * which reads only the journal after the engine died — knows which stored
   * logs to settle; absent when the host has no initiating session.
   */
  readonly initiatorSessionId?: string
  /** Durable-record writer bound to the run's session. */
  readonly record: WorkflowRecordSink
  /** Artifact store for this run. */
  readonly artifacts: RunArtifactStore
  /**
   * Build the artifact store of a nested run. `segments` is the child run
   * directory's path relative to this run's own directory — the subworkflow
   * executor appends `['subworkflows', nodeId, childRunId]` per nesting level,
   * so each run writes its journal, manifests, and copied files into its own
   * root instead of the parent's.
   */
  readonly artifactsFor: (segments: readonly string[]) => RunArtifactStore
  /**
   * Build the durable-record sink bound to one run's store. The sink appends
   * every record to that store's journal (the only destination that differs
   * per run) and keeps the same session log flush and initiator mirror the
   * parent run writes, so a nested run's records stay visible to the board
   * while its parent's journal stays free of them.
   */
  readonly recordFor: (store: RunArtifactStore) => WorkflowRecordSink
  /** Load a saved workflow document by id; throws a readable error when unknown. */
  readonly loadSubworkflow: (id: string) => WorkflowDocument
  /** Script execution; absent makes script nodes fail loud. */
  readonly runScript?: ScriptExecutor
  /** Tool execution; absent makes tool nodes fail loud. */
  readonly runTool?: ToolExecutor
  /** Read the workflow's distilled memory; called once per (sub)run at start, '' when disabled or missing. */
  readonly readMemory: (workflowId: string) => string
  /**
   * Read the live progress of one agent child by its session id; undefined
   * disables live node previews (the host has no usable source).
   */
  readonly readNodeProgress?: (childId: string) => NodeProgress | undefined
  /**
   * Read one agent child's settled token usage by its session id; undefined
   * disables per-node token accounting (the host has no usable source).
   */
  readonly readNodeUsage?: (childId: string) => NodeUsage | undefined
  /**
   * Read the model route one agent child's latest model request used, by its
   * session id; undefined leaves the node's model blank (the host has no
   * modelSelection unit, or the child never reached a model request).
   */
  readonly readNodeModel?: (childId: string) => NodeModel | undefined
  /**
   * Relay one ask round to the run initiator's user and wait for the answers.
   * The request carries the asking run/node/round, so the host can register
   * the round for late answers (a chat reply in the initiating session, or
   * '/workflow answer') while the round waits. Absent makes ask-shaped
   * structured outputs pass through unchanged, so workflows that split ask
   * outputs through a router keep working on hosts without an ask relay.
   */
  readonly askUser?: (round: AskRoundRequest, signal: AbortSignal) => Promise<readonly AgentAskAnswer[]>
}

/** One ask round the engine relays to the run initiator's user. */
export interface AskRoundRequest {
  /** The run that asked. */
  readonly runId: string
  /** The node whose activation asked. */
  readonly nodeId: string
  /** Ask-round index within the node; ask nodes always use 0. */
  readonly round: number
  /** The questions this round asks. */
  readonly questions: readonly AgentAskQuestion[]
}

/** One completed node a retry restores instead of re-executing. */
export interface ResumedNode {
  /** The node's recorded output payload. */
  readonly output: unknown
  /** The node's declared artifacts, replayed into the run's artifact list. */
  readonly artifacts: readonly ArtifactRef[]
  /**
   * The node's last settled handoff files, restored from the journal and
   * rewritten into the manifests without a rescan. Absent on nodes settled
   * before `node-end.handoff` existed, or when handoff was off.
   */
  readonly handoff?: readonly HandoffFile[]
  /** Loop round of the restored settle; defaults to 1 when the journal predates the field. */
  readonly round?: number
  /** Retry attempt of the restored settle; defaults to 1 when the journal predates the field. */
  readonly attempt?: number
  /** Node-level summary from the persisted node manifest, when it could be read. */
  readonly summary?: string
}

/**
 * Journal-derived state a retry seeds a new engine with: the completed nodes
 * to restore and the answered ask rounds to replay, both restored from the
 * run's own journal (see retry-loader.ts).
 */
export interface WorkflowResumeSeed {
  /** Completed nodes to restore, keyed by node id. */
  readonly completed: ReadonlyMap<string, ResumedNode>
  /** Answered ask rounds to replay, keyed by `${nodeId}:${round}`. */
  readonly askAnswers: ReadonlyMap<string, readonly AgentAskAnswer[]>
  /** Router selections to restore: router node id -> the branch target it chose. */
  readonly selections: ReadonlyMap<string, string>
}

/** Run-level budgets the engine applies on top of the document's defaults. */
export interface WorkflowRunLimits {
  readonly maxConcurrentNodes: number
  readonly maxSteps: number
  readonly runTimeoutMs: number
  readonly scriptTimeoutMs: number
  readonly allowedScriptRuntimes: readonly string[]
  /** How often a running agent node's progress is polled for its live preview. */
  readonly progressIntervalMs?: number
  /** Byte budget for the preview snapshots the engine records. */
  readonly previewBudgetBytes?: number
  /** Ask rounds one agent node may spend before its ask output passes through. */
  readonly maxAskRounds?: number
  /**
   * While any ask node waits for the user, the run starts no new nodes — an
   * interrupt. Set false to let independent branches keep scheduling in parallel.
   */
  readonly pauseWhileAsking?: boolean
}

/** One workflow run request. */
export interface WorkflowRunOptions<P> {
  readonly document: WorkflowDocument
  /** Pre-assigned run identity; generated when absent so the host can share it with the artifact store. */
  readonly runId?: string
  /** Supplied run inputs (`--input k=v`); validated against every `input` node. */
  readonly inputs: Record<string, string>
  /** Node id forced to `self` for this run (`--self`); the document is not modified. */
  readonly selfNodeId?: string
  /**
   * Path of this run's directory relative to the top-level run directory;
   * omitted for the top-level run. A nested run appends
   * `['subworkflows', nodeId, childRunId]` per level, so a child's own
   * subworkflow children compose under its directory.
   */
  readonly artifactSegments?: readonly string[]
  readonly limits: WorkflowRunLimits
  readonly services: WorkflowRunServices<P>
  /** External cancellation; the run's own timeout is separate. */
  readonly signal?: AbortSignal
  /**
   * Seed restored from this run's own journal by a retry. A seeded run skips
   * the run-start record (writing run-retried instead), restores completed
   * nodes and answered ask rounds, and continues under the same run identity.
   */
  readonly resume?: WorkflowResumeSeed
}

/**
 * The host-side runtime behind the '/workflow run' command: it starts one run rooted in
 * the initiating session and delivers the completion notice there.
 * The command layer only parses; this interface owns execution.
 */
export interface WorkflowRunRuntime {
  /**
   * Start one workflow run.
   * @param input - the validated document, supplied inputs, and optional self-node override.
   * @param initiator - the session agent that accepted the command; it receives the
   *   completion follow-up and parents self-node activations.
   * @returns the accepted run's identity, before the run settles.
   */
  startRun(
    input: { readonly document: WorkflowDocument, readonly inputs: Record<string, string>, readonly selfNodeId?: string },
    initiator: Agent,
  ): Promise<{ readonly runId: string }>
  /**
   * Stop one run. A live run is aborted — its engine then settles the run
   * through the normal record path (cancelled node-ends plus a cancelled
   * run-end). A run whose journal has a run-start but no run-end and no live
   * engine (the host restarted mid-run) is settled durably as cancelled by
   * the recovery pass instead.
   * @param input - the run id to stop; a unique prefix also resolves.
   * @returns what the stop did, or ambiguity/missing diagnostics.
   */
  /**
   * Retry one settled run (failed or cancelled): seed a new engine from the
   * run's journal — completed node outputs and answered ask rounds — and
   * continue under the same run identity, re-using the run directory. Live
   * runs, successfully completed runs, and runs whose workflow definition
   * hash no longer matches the saved catalog are rejected.
   * @param input - the run id to retry; a unique prefix also resolves.
   * @param initiator - the session agent that accepted the command; it
   *   receives the completion follow-up and parents self-node activations.
   * @returns what the retry did, or rejection/ambiguity diagnostics.
   */
  retryRun(input: { readonly runId: string }, initiator: Agent): Promise<WorkflowRetryResult>
  stopRun(input: { readonly runId: string }): Promise<WorkflowStopResult>
  /** Permanently delete one settled run's private records, leaving workspace files untouched. */
  deleteRun(input: { readonly runId: string }, initiator: Agent): Promise<WorkflowDeleteResult>
  /**
   * Abort every live run whose run root owns `sessionId`.
   * @param sessionId - the run-root session (the initiating conversation) being stopped or archived.
   * @returns the run ids this call aborted.
   */
  stopSessionRuns(sessionId: string): readonly string[]
  /**
   * Answer one pending ask round of a live run — the '/workflow answer'
   * executor. The answers are explicit answer tokens (see
   * parseAskAnswers): '<question>=<answer>' pairs, or a bare answer for a
   * single-question round. Resolving the round dismisses the transient
   * composer card and hands the answers to the waiting engine.
   * @param input - the addressed run id (a unique prefix also resolves) and the answer tokens.
   * @returns what the answer did, or incompleteness/ambiguity diagnostics.
   */
  answerAsk(input: { readonly runId: string, readonly answers: readonly string[] }): WorkflowAnswerResult
  /**
   * Offer one user-authored message from an initiating session to every
   * pending ask of that session. A message resolves a round only when it
   * parses as a complete answer (every question answered with option
   * selections — free text needs '/workflow answer').
   * @param input - the session the message belongs to and the message text.
   * @returns the run ids whose pending ask this message answered.
   */
  notifyUserMessage(input: { readonly sessionId: string, readonly text: string }): readonly string[]
  /**
   * Settle every orphaned run in the runs directory as cancelled: journals
   * with a run-start but no run-end and no live engine (the host restarted
   * mid-run). Idempotent — journals that already carry a run-end are skipped,
   * and live runs of this process are never touched.
   * @returns the run ids settled by this call.
   */
  recoverOrphanedRuns(): Promise<readonly string[]>
}

/** What '/workflow stop' did to the addressed run. */
export type WorkflowStopResult =
  | { readonly kind: 'aborted', readonly runId: string }
  | { readonly kind: 'recovered', readonly runId: string }
  | { readonly kind: 'ambiguous', readonly candidates: readonly string[] }
  | { readonly kind: 'missing' }

/** What '/workflow delete' did to the addressed run. */
export type WorkflowDeleteResult =
  | { readonly kind: 'deleted', readonly runId: string }
  | { readonly kind: 'rejected', readonly reason: string }
  | { readonly kind: 'ambiguous', readonly candidates: readonly string[] }
  | { readonly kind: 'missing' }

/**
 * Journal-derived state one retry needs beyond the seed the engine consumes:
 * the run's identity, its recorded inputs, and the settled outcome being
 * re-opened. Built by retry-loader.ts.
 */
export interface RetryPlan {
  readonly runId: string
  readonly workflowId: string
  readonly workflowHash: string
  /** The run's recorded inputs, restored for the input nodes to resolve. */
  readonly inputs: Record<string, string>
  /** The settled outcome being re-opened; a retry only re-opens failed/cancelled. */
  readonly outcome: 'failed' | 'cancelled'
  /** The engine seed: completed nodes, answered ask rounds, router selections. */
  readonly seed: WorkflowResumeSeed
  /** Nodes whose persisted output is missing or digest-mismatched; the retry re-executes them. */
  readonly degradedNodeIds: readonly string[]
}

/** What loading one run's retry plan from its journal produced. */
export type RetryLoadResult =
  | { readonly kind: 'plan', readonly plan: RetryPlan }
  | { readonly kind: 'missing' }
  | { readonly kind: 'rejected', readonly reason: string }

/** What '/workflow retry' did to the addressed run. */
export type WorkflowRetryResult =
  | { readonly kind: 'retried', readonly runId: string, readonly reusedNodeIds: readonly string[] }
  | { readonly kind: 'rejected', readonly reason: string }
  | { readonly kind: 'ambiguous', readonly candidates: readonly string[] }
  | { readonly kind: 'missing' }

/** What '/workflow answer' did to the addressed pending ask. */
export type WorkflowAnswerResult =
  | { readonly kind: 'answered', readonly runId: string }
  | { readonly kind: 'incomplete', readonly runId: string, readonly missing: readonly string[] }
  | { readonly kind: 'ambiguous', readonly candidates: readonly string[] }
  | { readonly kind: 'missing' }

/** A started run: its identity and the promise of its summary. */
export interface WorkflowRunHandle {
  readonly runId: string
  /** Settles when the run ends; never rejects — every failure is folded in. */
  readonly outcome: Promise<RunSummary>
  /**
   * Stop the live run: aborts the engine's controller and cancels its
   * in-flight agent activations, so settlement still flows through the
   * normal record path (node-end and run-end records land as cancelled).
   * Safe to call before or after the run settles.
   */
  readonly abort: (reason?: unknown) => void
}

/** The terminal outcome of one run. */
export interface RunSummary {
  readonly runId: string
  readonly workflowId: string
  readonly outcome: RunOutcome
  readonly totalDurationMs: number
  /** Artifacts written by the run's `output` nodes, in completion order. */
  readonly artifacts: readonly ArtifactRef[]
  /** Node or engine failures that made the run fail; empty when completed. */
  readonly failures: readonly { readonly nodeId: string, readonly message: string }[]
  /** The run's rendered `outputs` mapping. */
  readonly outputs: Record<string, string>
}

/**
 * A node execution failure with its durable classification.
 *
 * Kind executors throw this; the retry loop turns it into `node-error`
 * records and the retry decision.
 */
export class NodeExecutionError extends Error {
  /** The durable failure classification. */
  readonly errorClass: NodeErrorClass

  constructor(errorClass: NodeErrorClass, message: string) {
    super(message)
    this.name = 'NodeExecutionError'
    this.errorClass = errorClass
  }
}
