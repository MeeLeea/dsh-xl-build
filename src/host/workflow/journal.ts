/**
 * The engine's journal writers, in one place.
 *
 * Every durable record the run emits is built here, so `version: 1`, field
 * names, and the digest convention are decided once. The payload types come
 * from `events.ts`, and the composition root appends these through
 * `appendPluginRecord`, which adds the `ignorable` envelope.
 */
import type { AgentAskAnswer, AgentAskQuestion } from './ask-protocol.ts'
import type {
  ArtifactRef,
  AskSettledPayload,
  AskWaitingPayload,
  EdgeFormat,
  EdgeTransferPayload,
  HandoffFile,
  NodeDeltaPayload,
  NodeEndPayload,
  NodeErrorClass,
  NodeErrorPayload,
  NodeInputPayload,
  NodeModel,
  NodeStartPayload,
  NodeStatus,
  NodeUsage,
  RetryRefusal,
  RunEndPayload,
  RunRetriedPayload,
  RunStartPayload,
  XlJson,
} from '../events.ts'

/**
 * Stable digest of one text payload.
 *
 * FNV-1a over the UTF-16 code units: deterministic across processes and
 * versions, which is all the journal needs to prove two recorded payloads are
 * the same without storing them twice.
 * @param text - the payload text.
 * @returns an eight-character lowercase hexadecimal digest.
 */
export function digestOf(text: string): string {
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

/** Build the run-start record. */
export function runStartRecord(input: {
  runId: string
  workflowId: string
  workflowHash: string
  selfNodeId?: string
  /**
   * Run-root session id that owns this run's journal; recorded so clients
   * can attribute the run to the session deletion must target.
   */
  sessionId?: string
  /**
   * Session id of the conversation that started the run; recorded so orphan
   * recovery can settle the initiator's mirrored copy of the records.
   */
  initiatorSessionId?: string
  /** Byte length of the memory injected into this run; absent when nothing was injected. */
  memoryBytes?: number
  inputs: Record<string, XlJson>
}): RunStartPayload {
  return {
    version: 1,
    runId: input.runId,
    workflowId: input.workflowId,
    workflowHash: input.workflowHash,
    inputs: input.inputs,
    ...input.selfNodeId !== undefined ? { selfNodeId: input.selfNodeId } : {},
    ...input.sessionId !== undefined ? { sessionId: input.sessionId } : {},
    ...input.initiatorSessionId !== undefined ? { initiatorSessionId: input.initiatorSessionId } : {},
    ...input.memoryBytes !== undefined ? { memoryBytes: input.memoryBytes } : {},
  }
}

/** Build the node-start record. */
export function nodeStartRecord(input: {
  runId: string
  nodeId: string
  kind: string
  attempt: number
  frame: XlJson
  startedAt: number
}): NodeStartPayload {
  return {
    version: 1,
    runId: input.runId,
    nodeId: input.nodeId,
    kind: input.kind,
    attempt: input.attempt,
    frame: input.frame,
    startedAt: input.startedAt,
    inputsDigest: digestOf(JSON.stringify(input.frame)),
  }
}

/** Build the node-input record; `text` is what the model received. */
export function nodeInputRecord(input: {
  runId: string
  nodeId: string
  edges: { edgeId: string, from: string, format: EdgeFormat, bytes: number }[]
  text: string
}): NodeInputPayload {
  return { version: 1, runId: input.runId, nodeId: input.nodeId, edges: input.edges, text: input.text }
}

/** Build the node-delta record; `text` is the full progress snapshot for the node. */
export function nodeDeltaRecord(input: {
  runId: string
  nodeId: string
  text: string
}): NodeDeltaPayload {
  return { version: 1, runId: input.runId, nodeId: input.nodeId, text: input.text }
}

/** Build the edge-transfer record. */
export function edgeTransferRecord(input: {
  runId: string
  edgeId: string
  from: string
  to: string
  kind: string
  format: EdgeFormat
  bytes: number
}): EdgeTransferPayload {
  return {
    version: 1,
    runId: input.runId,
    edgeId: input.edgeId,
    from: input.from,
    to: input.to,
    kind: input.kind,
    format: input.format,
    bytes: input.bytes,
  }
}

/** Build the node-end record. */
export function nodeEndRecord(input: {
  runId: string
  nodeId: string
  status: NodeStatus
  durationMs: number
  artifacts: ArtifactRef[]
  output: unknown
  /** Token usage the node's activations consumed; absent when the host reported none. */
  usage?: NodeUsage
  /** Model routes the node's activations ran on, deduplicated in first-use order; absent when the host reported none. */
  models?: readonly NodeModel[]
  /** Handoff manifest of the node's settle; absent when handoff is off. */
  handoff?: readonly HandoffFile[]
  /** Loop round the settle belongs to; absent on records written before it existed. */
  round?: number
  /** Retry attempt within the round; absent on records written before it existed. */
  attempt?: number
}): NodeEndPayload {
  return {
    version: 1,
    runId: input.runId,
    nodeId: input.nodeId,
    status: input.status,
    durationMs: input.durationMs,
    artifacts: input.artifacts,
    outputDigest: digestOf(JSON.stringify(input.output ?? null)),
    ...input.usage !== undefined ? { usage: input.usage } : {},
    ...input.models !== undefined && input.models.length > 0 ? { models: [...input.models] } : {},
    ...input.handoff !== undefined ? { handoff: [...input.handoff] } : {},
    ...input.round !== undefined ? { round: input.round } : {},
    ...input.attempt !== undefined ? { attempt: input.attempt } : {},
  }
}

/** Build the node-error record. */
export function nodeErrorRecord(input: {
  runId: string
  nodeId: string
  class: NodeErrorClass
  message: string
  attempt: number
  /** Why this failure settled the node when it was not retried. */
  refusal?: RetryRefusal
}): NodeErrorPayload {
  return {
    version: 1,
    runId: input.runId,
    nodeId: input.nodeId,
    class: input.class,
    message: input.message,
    attempt: input.attempt,
    ...input.refusal !== undefined ? { refusal: input.refusal } : {},
  }
}

/**
 * Build the ask-waiting record; written when the engine relays one ask round.
 *
 * The engine carries its questions as the domain's readonly types; the record
 * payload is plain JSON, so each entry is copied into a mutable shape here.
 */
export function askWaitingRecord(input: {
  runId: string
  nodeId: string
  round: number
  questions: readonly AgentAskQuestion[]
}): AskWaitingPayload {
  return {
    version: 1,
    runId: input.runId,
    nodeId: input.nodeId,
    round: input.round,
    questions: input.questions.map((question) => ({
      id: question.id,
      question: question.question,
      ...question.header !== undefined ? { header: question.header } : {},
      ...question.options !== undefined
        ? { options: question.options.map((option) => ({
            label: option.label,
            ...option.description !== undefined ? { description: option.description } : {},
          })) }
        : {},
    })),
  }
}

/** Build the ask-settled record; written when one ask round ends, answered or not. */
export function askSettledRecord(input: {
  runId: string
  nodeId: string
  round: number
  outcome: 'answered' | 'aborted'
  answers?: readonly AgentAskAnswer[]
}): AskSettledPayload {
  return {
    version: 1,
    runId: input.runId,
    nodeId: input.nodeId,
    round: input.round,
    outcome: input.outcome,
    ...input.answers !== undefined
      ? {
        answers: input.answers.map((answer) => ({
          id: answer.id,
          selected: [...answer.selected],
          ...answer.custom !== undefined ? { custom: answer.custom } : {},
        })),
      }
      : {},
  }
}

/** Build the run-end record. */
export function runEndRecord(input: {
  runId: string
  outcome: 'completed' | 'failed' | 'cancelled'
  totalDurationMs: number
  artifacts: ArtifactRef[]
}): RunEndPayload {
  return {
    version: 1,
    runId: input.runId,
    outcome: input.outcome,
    totalDurationMs: input.totalDurationMs,
    artifacts: input.artifacts,
  }
}

/** Build the run-retried record (see `RunRetriedRecordSchema`). */
export function runRetriedRecord(input: {
  runId: string
  workflowId: string
  workflowHash: string
  sessionId?: string
  initiatorSessionId?: string
  reusedNodeIds: readonly string[]
}): RunRetriedPayload {
  return {
    version: 1,
    runId: input.runId,
    workflowId: input.workflowId,
    workflowHash: input.workflowHash,
    reusedNodeIds: [...input.reusedNodeIds],
    retriedAt: Date.now(),
    ...input.sessionId !== undefined ? { sessionId: input.sessionId } : {},
    ...input.initiatorSessionId !== undefined ? { initiatorSessionId: input.initiatorSessionId } : {},
  }
}
