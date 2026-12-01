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
import type { ArtifactRef, NodeErrorClass, NodeUsage, XlEventType } from '../events.ts'
import type { AgentAskAnswer, AgentAskQuestion } from './ask-protocol.ts'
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
    readonly timeoutMs: number
    readonly signal: AbortSignal
  }): Promise<{ readonly stdout: string, readonly truncated?: boolean }>
}

/** Executes one `tool` node. */
export interface ToolExecutor {
  (input: {
    readonly node: WorkflowNode & { kind: 'tool' }
    /** The node's declared arguments with every template rendered. */
    readonly args: Record<string, string>
    readonly signal: AbortSignal
  }): Promise<unknown>
}

/**
 * Persisted artifacts and journal for one run.
 *
 * When `persistRuns` is false nothing writes to the run directory: the journal
 * stays unwritten and node outputs are not produced, so the run view degrades
 * to digests exactly as `plan.md` §6.5 requires. Declared-artifact scanning is
 * read-only against the run cwd and works in both modes: the files it links
 * were written by the nodes themselves, not by this store.
 */
export interface RunArtifactStore {
  /** Create the run directory and write the executed workflow document. */
  init(document: WorkflowDocument): Promise<void>
  /** Append one durable record line to the run journal. */
  appendJournal(name: XlEventType, payload: XlRecordPayload): Promise<void>
  /** Write one node artifact; returns its reference, or undefined when runs are not persisted. */
  writeArtifact(nodeId: string, filename: string, content: string): ArtifactRef | undefined
  /** Resolve a node's declared artifact patterns against the run cwd into file references. */
  scanArtifacts(nodeId: string, patterns: readonly string[]): Promise<readonly ArtifactRef[]>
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
   * Session id of the run-root session that owns this run's journal. Recorded
   * on the run-start payload so clients can attribute the run to the session
   * deletion must target; absent when the host has no run-root session.
   */
  readonly runRootSessionId?: string
  /** Durable-record writer bound to the run's session. */
  readonly record: WorkflowRecordSink
  /** Artifact store for this run. */
  readonly artifacts: RunArtifactStore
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
   * Relay one ask round to the run initiator's user and wait for the answers.
   * Absent makes ask-shaped structured outputs pass through unchanged, so
   * workflows that split ask outputs through a router keep working on hosts
   * without an ask relay (the harness user-questions service).
   */
  readonly askUser?: (questions: readonly AgentAskQuestion[], signal: AbortSignal) => Promise<readonly AgentAskAnswer[]>
}

/** Run-level budgets the engine applies on top of the document's defaults. */
export interface WorkflowRunLimits {
  readonly maxConcurrentNodes: number
  readonly maxSteps: number
  readonly runTimeoutMs: number
  readonly scriptTimeoutMs: number
  readonly allowedScriptRuntimes: readonly string[]
  readonly retryableToolErrors: readonly string[]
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
  readonly limits: WorkflowRunLimits
  readonly services: WorkflowRunServices<P>
  /** External cancellation; the run's own timeout is separate. */
  readonly signal?: AbortSignal
}

/**
 * The host-side runtime behind the '/workflow run' command: it starts one run in a dormant
 * run-root session and delivers the completion notice to the initiating session.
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
}

/** A started run: its identity and the promise of its summary. */
export interface WorkflowRunHandle {
  readonly runId: string
  /** Settles when the run ends; never rejects — every failure is folded in. */
  readonly outcome: Promise<RunSummary>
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
  /** Tool error code for the retry whitelist; absent for other kinds. */
  readonly errorCode?: string

  constructor(errorClass: NodeErrorClass, message: string, errorCode?: string) {
    super(message)
    this.name = 'NodeExecutionError'
    this.errorClass = errorClass
    if (errorCode !== undefined) this.errorCode = errorCode
  }
}
