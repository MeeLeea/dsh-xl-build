/**
 * The host-bound workflow run executor.
 *
 * Every decision the run makes lives in a pure module beside this one:
 * scheduling (`ready.ts`, `step.ts`), settlement and loop rounds
 * (`engine-policy.ts`), payload merging (`join.ts`, `node-input.ts`), templates
 * (`template.ts`), retries (`retry.ts`), and document lookups (`graph.ts`).
 * This module holds the run state, starts activations through the shared agent
 * runner, appends durable records through a caller-bound sink, writes
 * artifacts, and applies the run-level budgets. The services it calls and the
 * results it reports are declared in `contracts.ts`; ask parsing, previews,
 * artifact persistence, and the completion notice each live in their own
 * module.
 *
 * The executor is generic over its activation parent so tests can drive it
 * with a fake parent and the composition root can bind the real `Agent`
 * without casts.
 */
import { randomUUID } from 'node:crypto'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { AgentSpec } from '../agents/spec.ts'
import { withAgentConvention } from '../agents/convention.ts'
import type {
  ArtifactRef,
  EdgeFormat,
  HandoffFile,
  NodeErrorClass,
  NodeStatus,
  XlEventType,
  XlJson,
} from '../events.ts'
import { XL_EVENTS } from '../events.ts'
import { truncatePreview } from '../projection.ts'
import { AGENT_ASK_PROTOCOL_TEXT, agentAskQuestions, askAnswersText, textAskQuestions } from './ask-protocol.ts'
import type { AgentAskAnswer, AgentAskQuestion } from './ask-protocol.ts'
import { renderedArtifactDeclarations } from './artifacts.ts'
import { NodeExecutionError } from './contracts.ts'
import type {
  ArtifactBaseline,
  ArtifactIndexFile,
  DeclaredArtifactScan,
  NodeArtifactIndex,
  ResumedNode,
  RunArtifactStore,
  RunSummary,
  WorkflowRunHandle,
  WorkflowRunOptions,
  WorkflowRunServices,
  WorkflowResumeSeed,
  XlRecordPayload,
} from './contracts.ts'
import type { WorkflowDocument, WorkflowEdge, WorkflowNode } from './domain.ts'
import { decideLoopRound, settleRun } from './engine-policy.ts'
import type { ArtifactIndexRoot } from './expr.ts'
import type { RunOutcome } from './engine-policy.ts'
import { executeDeterministicNode, resolveRunInputs } from './execute.ts'
import { bodyClosure, edgeIn, nodeOf, upstreamIds } from './graph.ts'
import { mergeJoinInputs } from './join.ts'
import {
  askSettledRecord,
  askWaitingRecord,
  digestOf,
  edgeTransferRecord,
  nodeDeltaRecord,
  nodeEndRecord,
  nodeErrorRecord,
  nodeInputRecord,
  nodeStartRecord,
  runEndRecord,
  runRetriedRecord,
  runStartRecord,
} from './journal.ts'
import { composeNodeInput } from './node-input.ts'
import type { NodeInbound } from './node-input.ts'
import { askWaitingPreviewText, createNodeUsageSink, finalPreviewText, progressPreviewText } from './preview.ts'
import type { NodeUsageSink } from './preview.ts'
import { shouldRetry, attemptCap } from './retry.ts'
import { planRunStep } from './step.ts'
import { serializeEdgeValue } from './envelope.ts'
import { renderTemplate } from './template.ts'
import type { TemplateFrame } from './template.ts'

/** Default poll interval for a running agent node's live progress. */
const NODE_PROGRESS_INTERVAL_MS = 5_000
/** Default byte budget for the preview snapshots this engine records. */
const NODE_PREVIEW_BUDGET_BYTES = 2_048
/** Default cap on interactive ask rounds one agent node may spend. */
const DEFAULT_MAX_ASK_ROUNDS = 3

/** Fixed nesting cap for `subworkflow` nodes; rule `V11` already forbids cycles. */
const SUBWORKFLOW_MAX_DEPTH = 8

/**
 * Render one node's compact artifact index: the node summary first when it has
 * one, then one `path — bytes — title — summary` line per handoff file. Only
 * `handoff` entries appear; `inplace` files stay out of the default index.
 */
function compactArtifactIndex(summary: string, files: readonly ArtifactIndexFile[]): string {
  const lines: string[] = []
  if (summary !== '') lines.push(summary)
  for (const file of files) {
    if (file.role !== 'handoff') continue
    const parts = [file.path, String(file.bytes)]
    if (file.title !== undefined && file.title !== '') parts.push(file.title)
    if (file.summary !== undefined && file.summary !== '') parts.push(file.summary)
    lines.push(parts.join(' — '))
  }
  return lines.join('\n')
}

/**
 * Truncate the `.files` index entries to the byte budget at frame construction.
 * @param files - the node's index entries, in declaration order.
 * @param maxBytes - the rendered JSON byte budget.
 * @returns the entries that fit plus whether any were dropped; never silent.
 */
function truncateArtifactFiles(
  files: readonly ArtifactIndexFile[],
  maxBytes: number,
): { readonly files: readonly ArtifactIndexFile[], readonly truncated: boolean } {
  if (Buffer.byteLength(JSON.stringify(files), 'utf8') <= maxBytes) {
    return { files, truncated: false }
  }
  const kept = [...files]
  // Drop the trailing entries a renderer cannot fit; the flag tells a
  // consumer that more entries exist instead of losing them silently.
  while (kept.length > 0 && Buffer.byteLength(JSON.stringify(kept), 'utf8') > maxBytes) kept.pop()
  return { files: kept, truncated: true }
}

/** One scoped execution state: the whole run at the top, one loop round inside a body. */
interface GraphScope {
  /** The (sub)document this scope schedules; a node and edge subset of the run document. */
  readonly document: WorkflowDocument
  /** Scope-local frame identity written into every node-start record. */
  readonly frame: { readonly id: string, readonly loopId?: string, readonly iteration?: number }
  /**
   * The scope this one runs inside. A loop round reads through it (its body
   * templates see the nodes that settled before the loop) and folds its
   * settled values back into it when the loop ends; the top scope has none.
   */
  readonly parent?: GraphScope
  readonly statuses: Map<string, NodeStatus>
  readonly outputs: Map<string, unknown>
  readonly edgePayloads: Map<string, unknown>
  /** Inbound payloads waiting to be consumed, keyed by target node id. */
  readonly inbound: Map<string, NodeInbound[]>
  readonly active: Map<string, Promise<void>>
  /** Router selections in this scope: router node id -> the branch target it chose. */
  readonly selections: Map<string, string>
  /** First failure inside this scope, propagated to a loop node when scoped. */
  firstFailure?: { readonly errorClass: NodeErrorClass, readonly message: string }
}

/** Join an agent result's text blocks with newlines. */
function textOfBlocks(blocks: readonly ContentBlock[]): string {
  return blocks.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n')
}

/** One node kind's execution result, before the settlement folds it into the run. */
interface NodeKindOutcome {
  /** The value the node hands downstream. */
  readonly output: unknown
  /** Artifacts the kind itself wrote (run-level `output` nodes); empty otherwise. */
  readonly artifacts: readonly ArtifactRef[]
  /** Router selection carried along the chosen branch; absent on other kinds. */
  readonly nextNode?: string
  /**
   * Handoff entries a nested run surfaced for this node. The settlement merges
   * them with the node's own declared scan; only subworkflow nodes set it.
   */
  readonly handoff?: readonly HandoffFile[]
}

/** Map a document edge format onto the record-level format (`str` records as `text`). */
function recordFormat(format: WorkflowEdge['format']): EdgeFormat {
  return format === 'str' ? 'text' : format
}

/**
 * Start one workflow run.
 * @param options - the document, inputs, budgets, and host services.
 * @returns the run handle; the outcome promise never rejects.
 */
export function startWorkflowRun<P>(options: WorkflowRunOptions<P>): WorkflowRunHandle {
  const run = new WorkflowRun(options, 0)
  return { runId: run.runId, outcome: run.start(), abort: (reason?: unknown) => run.abort(reason) }
}

class WorkflowRun<P> {
  readonly runId: string
  private readonly controller = new AbortController()
  /** This run's directory path relative to the top-level run directory; empty for the top run. */
  private readonly artifactSegments: readonly string[]
  private readonly statuses = new Map<string, NodeStatus>()
  private readonly outputs = new Map<string, unknown>()
  private readonly edgePayloads = new Map<string, unknown>()
  private readonly inbound = new Map<string, NodeInbound[]>()
  private readonly active = new Map<string, Promise<void>>()
  private readonly artifacts: ArtifactRef[] = []
  private readonly failures: { nodeId: string, message: string }[] = []
  private stepsExecuted = 0
  /** Ask rounds (agent nodes and ask nodes) waiting for the user right now. */
  private pendingAsks = 0
  private inputs: Record<string, unknown> = {}
  /** The workflow's memory, read once in `start()` before the graph runs. */
  private memory = ''
  /** Cached `{{artifacts.*}}` frame root; rebuilt after every settlement. */
  private artifactsRootCache?: Record<string, ArtifactIndexRoot>
  /** Whether the cached artifact root predates a settlement. */
  private artifactsRootDirty = true

  constructor(
    private readonly options: WorkflowRunOptions<P>,
    private readonly depth: number,
  ) {
    this.runId = options.runId ?? randomUUID()
    this.artifactSegments = options.artifactSegments ?? []
    if (options.signal !== undefined) {
      const forward = (): void => { this.controller.abort(options.signal?.reason) }
      options.signal.addEventListener('abort', forward, { once: true })
    }
  }

  /**
   * Stop the live run from outside the engine.
   *
   * The controller abort unwinds every await through the cancellation paths:
   * in-flight agent activations are disposed (their results settle as
   * aborted), pending ask rounds reject, and the node-level catch turns both
   * into cancelled node-end records; the run-level catch then records the
   * cancelled run-end. Aborting after settlement is a no-op.
   */
  abort(reason?: unknown): void {
    this.controller.abort(reason)
  }

  /**
   * The engine's view of one scope as a template frame.
   *
   * A loop round reads through its enclosing scope: the outer values are the
   * base layer the round's own results override, so a body template can cite
   * nodes that settled before the loop ({{nodes.designer.facts.*}}), and
   * nested rounds compose the same way up the parent chain.
   */
  private frameOf(scope: GraphScope): TemplateFrame {
    const artifacts = this.artifactRoot()
    const run = this.runRoot()
    if (scope.parent === undefined) {
      return {
        input: this.inputs,
        nodes: Object.fromEntries(scope.outputs),
        edges: Object.fromEntries(scope.edgePayloads),
        memory: this.memory,
        ...(artifacts !== undefined ? { artifacts } : {}),
        ...(run !== undefined ? { run } : {}),
      }
    }
    const inherited = this.frameOf(scope.parent)
    return {
      input: this.inputs,
      nodes: { ...inherited.nodes, ...Object.fromEntries(scope.outputs) },
      edges: { ...inherited.edges, ...Object.fromEntries(scope.edgePayloads) },
      memory: this.memory,
      ...(artifacts !== undefined ? { artifacts } : {}),
      ...(run !== undefined ? { run } : {}),
    }
  }

  /**
   * The `artifacts` template root: one entry per settled node, rebuilt from
   * the store's index after a settlement and reused otherwise. Absent while
   * handoff is off, so `{{artifacts.*}}` renders empty exactly as before.
   */
  private artifactRoot(): Record<string, ArtifactIndexRoot> | undefined {
    const store = this.options.services.artifacts
    if (store.handoff === 'off') return undefined
    if (this.artifactsRootCache !== undefined && !this.artifactsRootDirty) return this.artifactsRootCache
    const budget = store.indexMaxBytes ?? this.options.document.defaults.edgeMaxBytes
    const root: Record<string, ArtifactIndexRoot> = {}
    for (const entry of store.artifactIndex()) {
      root[entry.nodeId] = {
        summary: entry.summary,
        files: truncateArtifactFiles(entry.files, budget),
        list: entry.files.filter((file) => file.role === 'handoff').map((file) => file.path),
        index: compactArtifactIndex(entry.summary, entry.files),
      }
    }
    this.artifactsRootCache = root
    this.artifactsRootDirty = false
    return root
  }

  /** The `run` template root; absent while handoff is off or without a scratch directory. */
  private runRoot(): { readonly scratchDir: string } | undefined {
    const store = this.options.services.artifacts
    if (store.handoff === 'off' || store.scratchDir === undefined) return undefined
    return { scratchDir: store.scratchDir }
  }

  /** The frame identity written into node-start records. */
  private frameRecord(scope: GraphScope): XlJson {
    return scope.frame.iteration === undefined
      ? { id: scope.frame.id }
      : { id: scope.frame.id, loopId: scope.frame.loopId ?? '', iteration: scope.frame.iteration }
  }

  /** Append one durable record through the run's bound sink. */
  private async record(name: XlEventType, payload: XlRecordPayload): Promise<void> {
    // The sink owns the run's journal destination: a nested run's sink writes
    // its own child journal, so a parent journal never receives child records.
    await this.options.services.record(name, payload)
  }

  /** Top-level run entry; folds every failure into the returned summary. */
  async start(): Promise<RunSummary> {
    const startedAt = Date.now()
    const timer = setTimeout(() => {
      this.controller.abort(new Error(`run timeout after ${this.options.limits.runTimeoutMs}ms`))
    }, this.options.limits.runTimeoutMs)
    timer.unref()
    let outcome: RunOutcome = 'completed'
    try {
      // The store is initialized first so even a run that fails input resolution
      // still has a run directory for its journal.
      // The memory file is read once per run, before anything executes (§6.8).
      this.memory = this.options.services.readMemory(this.options.document.id)
      await this.options.services.artifacts.init(this.options.document)
      this.resolveInputs()
      if (this.options.resume !== undefined) {
        // A retry: seed from this run's own journal instead of starting fresh,
        // writing the run-retried segment boundary in place of run-start.
        await this.seedResume()
      } else {
        await this.record(XL_EVENTS.runStart, runStartRecord({
          runId: this.runId,
          workflowId: this.options.document.id,
          workflowHash: digestOf(JSON.stringify(this.options.document)),
          ...this.options.selfNodeId !== undefined ? { selfNodeId: this.options.selfNodeId } : {},
          ...this.options.services.runRootSessionId !== undefined ? { sessionId: this.options.services.runRootSessionId } : {},
          ...this.options.services.initiatorSessionId !== undefined ? { initiatorSessionId: this.options.services.initiatorSessionId } : {},
          ...this.memory !== '' ? { memoryBytes: Buffer.byteLength(this.memory, 'utf8') } : {},
          inputs: this.xlInputs(),
        }))
      }
      await this.runGraph(this.topScope())
      const settlement = settleRun(this.options.document, this.statuses)
      outcome = settlement.outcome ?? 'failed'
      if (outcome !== 'completed') this.collectFailures()
    } catch (error) {
      // Engine-level failure: nothing else can run, so the run ends here.
      outcome = this.controller.signal.aborted ? 'cancelled' : 'failed'
      this.failures.push({ nodeId: '<engine>', message: (error as Error).message })
    } finally {
      clearTimeout(timer)
    }
    try {
      await this.record(XL_EVENTS.runEnd, runEndRecord({
        runId: this.runId,
        outcome,
        totalDurationMs: Date.now() - startedAt,
        artifacts: [...this.artifacts],
      }))
    } catch {
      // Best-effort: a journal or session sink failure here must not reject the outcome promise.
    }
    // The run's draft area is reclaimed once the run settled; a nested run
    // cleans its own store's scratch directory through the same call.
    await this.options.services.artifacts.cleanupScratch()
    return {
      runId: this.runId,
      workflowId: this.options.document.id,
      outcome,
      totalDurationMs: Date.now() - startedAt,
      artifacts: [...this.artifacts],
      failures: [...this.failures],
      outputs: this.renderedOutputs(),
    }
  }

  /**
   * Seed a retry from this run's own journal: restore the completed nodes'
   * outputs, artifacts, and router selections; re-record each restored node's
   * settlement so the new segment's fold mirrors the full member list; replay
   * the edge transfers so downstream nodes receive their inbound payloads;
   * then let `runGraph` continue from the first node that never settled.
   * Answered ask rounds replay inside `relayAskRound`. The loader dropped
   * entries whose persisted output is missing or digest-mismatched, so every
   * entry here is reused with confidence; unknown node ids are skipped
   * defensively (the hash guard upstream already rejects changed documents).
   */
  private async seedResume(): Promise<void> {
    const seed: WorkflowResumeSeed = this.options.resume!
    const scope = this.topScope()
    const nodeById = new Map(this.options.document.nodes.map((node) => [node.id, node]))
    // Router selections restore first: branch gating must be answerable
    // before the scheduler looks at any branch sibling.
    for (const [routerId, target] of seed.selections) scope.selections.set(routerId, target)
    for (const [nodeId, entry] of seed.completed) {
      if (!nodeById.has(nodeId)) continue
      this.outputs.set(nodeId, entry.output)
      this.statuses.set(nodeId, 'completed')
      for (const artifact of entry.artifacts) {
        if (this.artifacts.some((existing) => existing.nodeId === artifact.nodeId && existing.id === artifact.id)) continue
        this.artifacts.push(artifact)
      }
    }
    const reusedIds = [...seed.completed.keys()].filter((nodeId) => nodeById.has(nodeId))
    await this.record(XL_EVENTS.runRetried, runRetriedRecord({
      runId: this.runId,
      workflowId: this.options.document.id,
      workflowHash: digestOf(JSON.stringify(this.options.document)),
      ...this.options.services.runRootSessionId !== undefined ? { sessionId: this.options.services.runRootSessionId } : {},
      ...this.options.services.initiatorSessionId !== undefined ? { initiatorSessionId: this.options.services.initiatorSessionId } : {},
      reusedNodeIds: reusedIds,
    }))
    for (const [nodeId, entry] of seed.completed) {
      const node = nodeById.get(nodeId)
      if (node === undefined) continue
      await this.record(XL_EVENTS.nodeStart, nodeStartRecord({
        runId: this.runId,
        nodeId,
        kind: node.kind,
        attempt: 1,
        // The original frame identity is not worth reconstructing: this
        // start/end pair marks a restored settlement, and `reused` says so.
        frame: { reused: true },
        startedAt: Date.now(),
      }))
      await this.record(XL_EVENTS.nodeEnd, nodeEndRecord({
        runId: this.runId,
        nodeId,
        status: 'completed',
        durationMs: 0,
        artifacts: [...entry.artifacts],
        output: entry.output ?? null,
        ...(entry.handoff !== undefined ? { handoff: entry.handoff } : {}),
        ...(entry.round !== undefined ? { round: entry.round } : {}),
        ...(entry.attempt !== undefined ? { attempt: entry.attempt } : {}),
      }))
      await this.rewriteRestoredManifest(node, entry)
      const preview = typeof entry.output === 'string' ? entry.output : JSON.stringify(entry.output) ?? 'null'
      await this.record(XL_EVENTS.nodeDelta, nodeDeltaRecord({
        runId: this.runId,
        nodeId,
        text: truncatePreview(preview, NODE_PREVIEW_BUDGET_BYTES).text,
      }))
      const selection = seed.selections.get(nodeId)
      await this.transferOut(scope, node, {
        output: entry.output,
        ...selection !== undefined ? { nextNode: selection } : {},
      })
    }
  }

  /**
   * Rewrite a reused node's handoff manifest from its restored journal
   * entries, without rescanning the workspace: the journal is the source of
   * truth and the manifest is its derived view, so a fresh engine instance —
   * whose in-memory views start empty — rebuilds them from the restored
   * settle. The store skips a disk write when the manifest already holds the
   * same settle. Nodes settled without handoff records contribute nothing.
   */
  private async rewriteRestoredManifest(node: WorkflowNode, entry: ResumedNode): Promise<void> {
    const store = this.options.services.artifacts
    if (store.handoff === 'off' || entry.handoff === undefined) return
    if (node.kind !== 'agent' && node.kind !== 'script' && node.kind !== 'subworkflow') return
    await store.writeNodeManifest({
      nodeId: node.id,
      round: entry.round ?? 1,
      attempt: entry.attempt ?? 1,
      ...(entry.summary !== undefined ? { summary: entry.summary } : {}),
      files: entry.handoff,
    })
    this.artifactsRootDirty = true
  }

  /** The run inputs as durable-record JSON; non-JSON values serialize to their JSON text. */
  private xlInputs(): Record<string, XlJson> {
    const out: Record<string, XlJson> = {}
    for (const [key, value] of Object.entries(this.inputs)) {
      out[key] = typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || value === null
        ? value
        : JSON.stringify(value) ?? 'null'
    }
    return out
  }

  private topScope(): GraphScope {
    return {
      document: this.options.document,
      frame: { id: 'root' },
      statuses: this.statuses,
      outputs: this.outputs,
      edgePayloads: this.edgePayloads,
      inbound: this.inbound,
      active: this.active,
      selections: new Map(),
    }
  }

  /** Validate the supplied inputs against every `input` node; throws when a required input is missing. */
  private resolveInputs(): void {
    const missing: string[] = []
    for (const node of this.options.document.nodes) {
      if (node.kind !== 'input') continue
      const resolved = resolveRunInputs(node.params, this.options.inputs)
      missing.push(...resolved.missing)
      this.inputs = { ...this.inputs, ...resolved.inputs }
    }
    if (missing.length > 0) {
      throw new Error(`missing required run inputs: ${missing.join(', ')}`)
    }
  }

  /** The run's rendered `outputs` mapping. */
  private renderedOutputs(): Record<string, string> {
    const frame = this.frameOf(this.topScope())
    const rendered: Record<string, string> = {}
    for (const [name, template] of Object.entries(this.options.document.outputs)) {
      rendered[name] = renderTemplate(template, frame)
    }
    return rendered
  }

  /** One scheduling loop over one scope; returns when the scope settled. */
  private async runGraph(scope: GraphScope): Promise<void> {
    this.markLoopBodiesSkipped(scope)
    for (;;) {
      if (this.controller.signal.aborted) {
        // A cancelled node is not a successful loop round. Drain activations
        // already running in this scope, then propagate the real abort reason
        // instead of planning another node, round, or failure route.
        await Promise.all([...scope.active.values()])
        throw this.cancellationError()
      }
      const step = planRunStep({
        document: scope.document,
        statuses: scope.statuses,
        active: [...scope.active.keys()],
        limit: this.options.limits.maxConcurrentNodes,
      })
      for (const [id, status] of step.statuses) scope.statuses.set(id, status)
      if (step.settlement.settled) return
      // Interrupt: while an ask node waits for the user, the run starts no
      // new nodes. Running activations finish; the graph holds until the
      // answers arrive. Only a scope with an active node can hold (the ask
      // itself is active), so this never spins without awaiting.
      const holding = this.pendingAsks > 0
        && this.options.limits.pauseWhileAsking !== false
        && scope.active.size > 0
      if (holding) {
        // Skip the start selection entirely; the settle check below is
        // unreachable here, so await the active ask (or siblings) directly.
        await Promise.race([...scope.active.values()])
        continue
      }
      if (this.stepsExecuted >= this.options.limits.maxSteps) {
        throw new Error(`run exceeded maxSteps (${this.options.limits.maxSteps})`)
      }
      const startIds: string[] = []
      let skippedBranch = false
      for (const id of step.start) {
        const node = nodeOf(scope.document, id)
        if (node.kind === 'join' && !this.joinDecided(scope, node)) continue
        const branch = this.branchSelection(scope, id)
        if (branch === 'wait') continue
        if (branch === 'skip') {
          // The router chose a sibling branch; this target and its exclusive
          // downstream settle as skipped on the next skip propagation.
          scope.statuses.set(id, 'skipped')
          skippedBranch = true
          continue
        }
        startIds.push(id)
      }
      if (startIds.length === 0 && scope.active.size === 0) {
        // A skipped branch may have consumed the only planned slot; re-plan so
        // the selected target still starts. Otherwise nothing can progress.
        if (skippedBranch) continue
        // Undecided joins with nothing running can never decide — fail loud instead of spinning.
        throw new Error('scheduler stalled: no node can start and no node is running')
      }
      for (const id of startIds) {
        scope.statuses.set(id, 'running')
        const node = nodeOf(scope.document, id)
        const execution = this.executeNode(scope, node).finally(() => {
          scope.active.delete(id)
        })
        scope.active.set(id, execution)
        this.stepsExecuted += 1
      }
      if (scope.active.size > 0) await Promise.race([...scope.active.values()])
    }
  }

  /** The engine-level cancellation that stops every enclosing graph and loop. */
  private cancellationError(): NodeExecutionError {
    const reason: unknown = this.controller.signal.reason
    const message = reason instanceof Error
      ? reason.message
      : typeof reason === 'string' && reason !== '' ? reason : 'run cancelled'
    return new NodeExecutionError('timeout', message)
  }

  /** Whether one join's strategy is satisfied by its current arrivals. */
  private joinDecided(scope: GraphScope, node: WorkflowNode & { kind: 'join' }): boolean {
    return this.mergeJoin(scope, node, this.arrivalsOf(scope, node.id)).decided
  }

  /**
   * Decide whether a node with incoming `branch` edges may run this tick.
   * @param scope - the scope whose router selections apply.
   * @param nodeId - the candidate node.
   * @returns `allow` when the node has no branch in-edges or was chosen,
   *   `skip` when a router chose a sibling, and `wait` while no selection exists.
   */
  private branchSelection(scope: GraphScope, nodeId: string): 'allow' | 'skip' | 'wait' {
    const branchEdges = scope.document.edges.filter((edge) => edge.to === nodeId && edge.kind === 'branch')
    if (branchEdges.length === 0) return 'allow'
    const selections = branchEdges
      .map((edge) => scope.selections.get(edge.from))
      .filter((selection): selection is string => selection !== undefined)
    if (selections.length === 0) return 'wait'
    return selections.includes(nodeId) ? 'allow' : 'skip'
  }

  /** The join merge for one node over the arrivals it has already consumed. */
  private mergeJoin(
    scope: GraphScope,
    node: WorkflowNode & { kind: 'join' },
    arrivals: readonly NodeInbound[],
  ) {
    const expected = upstreamIds(scope.document, node.id)
    return mergeJoinInputs(node, expected, arrivals.map((arrival) => ({
      nodeId: arrival.from,
      text: serializeEdgeValue(arrival.value, arrival.format),
    })))
  }

  /**
   * The inbound payloads a node's task consumes. A non-agent node receives every
   * arrival; an agent with `context: 'none'` drops them and `lastMessages` keeps
   * the newest few. The `node-input` record is composed from this same list, so
   * it never carries payloads the node's context drops.
   */
  private taskInbound(node: WorkflowNode, inbound: readonly NodeInbound[]): readonly NodeInbound[] {
    if (node.kind !== 'agent') return inbound
    if (node.context === 'none') return []
    if ('lastMessages' in node.context) return inbound.slice(-node.context.lastMessages)
    return inbound
  }

  /** Execute one node to settlement; every failure is folded into the scope's statuses. */
  private async executeNode(scope: GraphScope, node: WorkflowNode): Promise<void> {
    const startedAt = Date.now()
    const round = scope.frame.iteration ?? 1
    const frame = this.frameOf(scope)
    const inbound = this.takeInbound(scope, node.id)
    const composed = composeNodeInput(this.ownTextOf(node, frame), this.taskInbound(node, inbound))
    await this.record(XL_EVENTS.nodeStart, nodeStartRecord({
      runId: this.runId,
      nodeId: node.id,
      kind: node.kind,
      attempt: 1,
      frame: this.frameRecord(scope),
      startedAt,
    }))
    await this.record(XL_EVENTS.nodeInput, nodeInputRecord({
      runId: this.runId,
      nodeId: node.id,
      edges: composed.edges,
      text: composed.text,
    }))
    const cap = attemptCap(node.maxAttempts, this.options.document.defaults.maxAttempts)
    // Snapshot the declared patterns before any attempt runs: earlier attempts'
    // and earlier runs' leftovers must not be mistaken for this node's output.
    const baseline = await this.artifactBaseline(node, frame)
    // One sink per node: every attempt's and ask round's activations fold into
    // a single usage figure the node-end record carries.
    const usageSink = createNodeUsageSink()
    for (let attempt = 1; ; attempt += 1) {
      try {
        const outcome = await this.runKind(scope, node, frame, composed.text, inbound, usageSink)
        scope.outputs.set(node.id, outcome.output)
        scope.statuses.set(node.id, 'completed')
        // The node ran: resolve its declared files now, classify them for the
        // handoff manifest, and fold both the kind's own artifacts and the
        // scan into the run's artifact list. A subworkflow node contributes the
        // handoff entries its child run surfaced, merged ahead of its own scan.
        const scan = await this.declaredArtifactScan(node, frame, baseline)
        const handoff = [...(outcome.handoff ?? []), ...scan.handoff]
        const allArtifacts = [...outcome.artifacts, ...scan.refs]
        for (const artifact of allArtifacts) {
          // Loop rounds re-scan the same declarations; keep one reference per node and file.
          if (this.artifacts.some((existing) => existing.nodeId === artifact.nodeId && existing.id === artifact.id)) continue
          this.artifacts.push(artifact)
        }
        await this.recordSettlement(node, frame, handoff, round, attempt)
        const usage = usageSink.read()
        const models = usageSink.readModels()
        await this.record(XL_EVENTS.nodeEnd, nodeEndRecord({
          runId: this.runId,
          nodeId: node.id,
          status: 'completed',
          durationMs: Date.now() - startedAt,
          artifacts: [...allArtifacts],
          output: outcome.output ?? null,
          ...this.options.services.artifacts.handoff !== 'off' ? { handoff } : {},
          round,
          attempt,
          ...usage !== undefined ? { usage } : {},
          ...models.length > 0 ? { models } : {},
        }))
        // Persist the output payload so a later retry can restore it; a
        // failed write degrades that retry to re-execution, never this run.
        this.options.services.artifacts.saveNodeOutput(node.id, outcome.output)
        await this.transferOut(scope, node, outcome)
        return
      } catch (error) {
        const failure = error instanceof NodeExecutionError
          ? error
          : new NodeExecutionError('deterministic', (error as Error).message)
        // A cancelled run needs no retry decision: no attempt follows either way.
        const decision = this.controller.signal.aborted
          ? undefined
          : shouldRetry({ errorClass: failure.errorClass, attempt, maxAttempts: cap })
        await this.record(XL_EVENTS.nodeError, nodeErrorRecord({
          runId: this.runId,
          nodeId: node.id,
          class: failure.errorClass,
          message: failure.message,
          attempt,
          ...decision !== undefined && !decision.retry ? { refusal: decision.reason } : {},
        }))
        if (decision === undefined) {
          scope.statuses.set(node.id, 'cancelled')
          const usage = usageSink.read()
          const models = usageSink.readModels()
          await this.record(XL_EVENTS.nodeEnd, nodeEndRecord({
            runId: this.runId,
            nodeId: node.id,
            status: 'cancelled',
            durationMs: Date.now() - startedAt,
            artifacts: [],
            output: null,
            round,
            attempt,
            ...usage !== undefined ? { usage } : {},
            ...models.length > 0 ? { models } : {},
          }))
          return
        }
        if (!decision.retry) {
          scope.statuses.set(node.id, 'failed')
          scope.firstFailure ??= { errorClass: failure.errorClass, message: failure.message }
          const usage = usageSink.read()
          const models = usageSink.readModels()
          await this.record(XL_EVENTS.nodeEnd, nodeEndRecord({
            runId: this.runId,
            nodeId: node.id,
            status: 'failed',
            durationMs: Date.now() - startedAt,
            artifacts: [],
            output: null,
            round,
            attempt,
            ...usage !== undefined ? { usage } : {},
            ...models.length > 0 ? { models } : {},
          }))
          await this.transferError(scope, node, failure.message)
          return
        }
      }
    }
  }

  /** Dispatch one node kind to its executor. */
  private async runKind(
    scope: GraphScope,
    node: WorkflowNode,
    frame: TemplateFrame,
    composedText: string,
    inbound: readonly NodeInbound[],
    usageSink: NodeUsageSink,
  ): Promise<NodeKindOutcome> {
    switch (node.kind) {
      case 'input':
      case 'note': {
        const outcome = executeDeterministicNode(node, frame)
        if (outcome === undefined || outcome.status !== 'completed') {
          throw new NodeExecutionError('deterministic', `node "${node.id}" did not complete`)
        }
        return { output: outcome.output, artifacts: [] }
      }
      case 'output': {
        const outcome = executeDeterministicNode(node, frame)
        if (outcome === undefined || outcome.status !== 'completed') {
          throw new NodeExecutionError('deterministic', `node "${node.id}" did not complete`)
        }
        const artifact = typeof outcome.output === 'string' && outcome.output !== ''
          ? this.options.services.artifacts.writeArtifact(node.id, 'output.md', outcome.output)
          : undefined
        const artifacts = artifact === undefined ? [] : [artifact]
        return { output: outcome.output, artifacts }
      }
      case 'ask':
        return { output: await this.runAskNode(node, frame), artifacts: [] }
      case 'router': {
        const outcome = executeDeterministicNode(node, frame)
        if (outcome === undefined || outcome.status !== 'completed' || outcome.nextNode === undefined) {
          throw new NodeExecutionError('deterministic', `router "${node.id}" selected no branch`)
        }
        scope.selections.set(node.id, outcome.nextNode)
        // A router's value is the payload it forwards, so the branch edge carries it through.
        return { output: composedText, artifacts: [], nextNode: outcome.nextNode }
      }
      case 'agent':
        return { output: await this.runAgentNode(node, composedText, usageSink), artifacts: [] }
      case 'script':
        return { output: await this.runScriptNode(node, inbound, frame), artifacts: [] }
      case 'tool':
        return { output: await this.runToolNode(node, frame), artifacts: [] }
      case 'join':
        return { output: this.mergeJoin(scope, node, inbound).text, artifacts: [] }
      case 'loop':
        return { output: await this.runLoopNode(scope, node, composedText), artifacts: [] }
      case 'subworkflow':
        return await this.runSubworkflowNode(node, frame)
    }
  }

  /**
   * Snapshot what a node's declarations already match before it runs, so the
   * post-run scan can tell this node's writes from earlier runs' leftovers.
   * Only agent and script nodes declare artifacts; a failed snapshot degrades
   * to no baseline, in which case every match counts.
   */
  private async artifactBaseline(node: WorkflowNode, frame: TemplateFrame): Promise<ArtifactBaseline | undefined> {
    if (node.kind !== 'agent' && node.kind !== 'script') return undefined
    const patterns = renderedArtifactDeclarations(node, frame).map((decl) => decl.glob)
    if (patterns.length === 0) return undefined
    try {
      return await this.options.services.artifacts.snapshotArtifacts(patterns)
    } catch {
      return undefined
    }
  }

  /**
   * Resolve one node's declared artifacts after it ran: the clickable refs and
   * the handoff manifest. The cwd is shared with earlier runs, whose leftovers
   * match the same declarations without being this node's output, so the scan
   * keeps only files the node created or rewrote since the baseline. A failed
   * scan is a missing link, never a failed node: the declarations describe
   * files the node was asked to leave behind, and their absence is information.
   */
  private async declaredArtifactScan(
    node: WorkflowNode,
    frame: TemplateFrame,
    baseline: ArtifactBaseline | undefined,
  ): Promise<DeclaredArtifactScan> {
    const decls = renderedArtifactDeclarations(node, frame)
    if (decls.length === 0) return { refs: [], handoff: [] }
    try {
      return await this.options.services.artifacts.scanDeclared(node.id, decls, baseline)
    } catch {
      return { refs: [], handoff: [] }
    }
  }

  /**
   * Write the settled node's manifest and invalidate the artifact root, so the
   * next frame is rebuilt from the store's updated index. Off, and nodes that
   * cannot declare artifacts, write nothing. `files` is the node's merged
   * handoff list: its own declared scan plus any a nested run surfaced.
   */
  private async recordSettlement(
    node: WorkflowNode,
    frame: TemplateFrame,
    files: readonly HandoffFile[],
    round: number,
    attempt: number,
  ): Promise<void> {
    const store = this.options.services.artifacts
    if (store.handoff === 'off') return
    if (node.kind !== 'agent' && node.kind !== 'script' && node.kind !== 'subworkflow') return
    const summary = node.kind === 'agent' && node.summary !== undefined
      ? renderTemplate(node.summary, frame)
      : undefined
    await store.writeNodeManifest({
      nodeId: node.id,
      round,
      attempt,
      ...(summary !== undefined ? { summary } : {}),
      files,
    })
    this.artifactsRootDirty = true
  }

  /**
   * Run one agent node: activations plus interactive ask rounds. A structured
   * output that asks the user questions (see {@link agentAskQuestions}) or a
   * schema-less model's own xl-ask text block (see {@link textAskQuestions})
   * relays through the host ask port, and the activation re-runs with the answers
   * appended to its task, so the child treats them as settled facts. Hosts
   * without an ask port, exhausted rounds, and outputs that ask nothing all
   * settle on the pass-through behavior routers already split on.
   */
  private async runAgentNode(
    node: WorkflowNode & { kind: 'agent' },
    startTask: string,
    usageSink: NodeUsageSink,
  ): Promise<unknown> {
    // Workflow agents report through their final reply only; the convention
    // keeps them off the session's collaboration tools (see convention.ts).
    const spec = withAgentConvention(this.options.services.resolveAgent(node.agent))
    const selfNode = node.self === true || this.options.selfNodeId === node.id
    const askUser = this.options.services.askUser
    const maxAskRounds = this.options.limits.maxAskRounds ?? DEFAULT_MAX_ASK_ROUNDS
    let task = startTask
    // Schema-less agents get the text ask protocol: the model itself decides
    // when information is missing and asks through an xl-ask block (see
    // {@link textAskQuestions}). Agents with an output schema keep their
    // structured ask channel; teaching both would invite conflict.
    if (askUser !== undefined && spec.outputSchema === undefined) {
      task = task + '\n\n' + AGENT_ASK_PROTOCOL_TEXT
    }
    for (let round = 0; ; round += 1) {
      const output = await this.runAgentActivation(node, spec, selfNode, task, askUser !== undefined, usageSink)
      const textAsk = typeof output === 'string' ? textAskQuestions(output) : undefined
      const questions = askUser === undefined
        ? undefined
        : agentAskQuestions(output) ?? textAsk?.questions
      if (questions === undefined || round >= maxAskRounds) {
        // An exhausted or unrelayed text-ask block never settles downstream:
        // strip it and preview the block-free text — the activation final
        // still shows the waiting line when the round was relayed.
        if (textAsk === undefined) return output
        const budget = this.options.limits.previewBudgetBytes ?? NODE_PREVIEW_BUDGET_BYTES
        await this.record(XL_EVENTS.nodeDelta, nodeDeltaRecord({
          runId: this.runId,
          nodeId: node.id,
          text: finalPreviewText(textAsk.cleaned, budget),
        }))
        return textAsk.cleaned
      }
      // One interactive round: relay the questions, then re-run with the
      // answers appended so the child sees them as settled facts.
      const answers = await this.relayAskRound(node, round, questions)
      task = task + '\n\n' + [
        '用户已答复上一轮 ask 的提问，以下是逐题答复；请据此直接继续并填充结果，不要再次询问相同问题:',
        askAnswersText(questions, answers),
      ].join('\n')
    }
  }

  /**
   * Relay one ask round to the run initiator's user and await the answers.
   * The round opens with an ask-waiting record and closes with an
   * ask-settled one; both are mirrored into the initiating session, where
   * they keep the questions visible and answerable after the connection-bound
   * waterfall card is gone (chat reply or '/workflow answer', see the host
   * ask port). Relay failures become node errors: an aborted run times the
   * node out, a host with no answerer (headless) fails deterministic, and
   * anything else is transient so the document retry policy decides.
   */
  private async relayAskRound(
    node: WorkflowNode,
    round: number,
    questions: readonly AgentAskQuestion[],
  ): Promise<readonly AgentAskAnswer[]> {
    const seeded = this.options.resume?.askAnswers.get(`${node.id}:${round}`)
    if (seeded !== undefined) {
      // A retry already holds this round's answers: replay them without a
      // live relay, recording the round pair so the new segment's fold keeps
      // the questions and answers visible. The replay needs no askUser port —
      // no one is being asked.
      await this.record(XL_EVENTS.askWaiting, askWaitingRecord({
        runId: this.runId,
        nodeId: node.id,
        round,
        questions,
      }))
      await this.record(XL_EVENTS.askSettled, askSettledRecord({
        runId: this.runId,
        nodeId: node.id,
        round,
        outcome: 'answered',
        answers: seeded,
      }))
      return seeded
    }
    const askUser = this.options.services.askUser
    if (askUser === undefined) {
      throw new NodeExecutionError('deterministic', 'ask round relayed without an askUser port')
    }
    await this.record(XL_EVENTS.askWaiting, askWaitingRecord({
      runId: this.runId,
      nodeId: node.id,
      round,
      questions,
    }))
    // Every in-flight round counts: the scheduler holds new node starts while
    // any round waits for the user (interrupt semantics, see runGraph).
    this.pendingAsks += 1
    try {
      const answers = await askUser(
        { runId: this.runId, nodeId: node.id, round, questions },
        this.controller.signal,
      )
      await this.record(XL_EVENTS.askSettled, askSettledRecord({
        runId: this.runId,
        nodeId: node.id,
        round,
        outcome: 'answered',
        answers,
      }))
      return answers
    } catch (error) {
      // The run can no longer use an answer; close the waiting state so the
      // run card stops offering the round. Best-effort: the failure being
      // rethrown below is the real error.
      try {
        await this.record(XL_EVENTS.askSettled, askSettledRecord({
          runId: this.runId,
          nodeId: node.id,
          round,
          outcome: 'aborted',
        }))
      } catch {
        // Settlement is advisory.
      }
      const message = error instanceof Error ? error.message : String(error)
      if (this.controller.signal.aborted) {
        throw new NodeExecutionError('timeout', 'ask round aborted: ' + message)
      }
      const code = (error as { readonly code?: unknown }).code
      const relayBroken = code === 'NO_PROVIDER' || code === 'CALLER_NOT_LIVE' || code === 'DELEGATED_CALLER'
      throw new NodeExecutionError(
        relayBroken ? 'deterministic' : 'transient',
        'ask round failed: ' + message,
      )
    } finally {
      this.pendingAsks -= 1
    }
  }

  /** Run one agent activation, streaming live previews, and return its output. */
  private async runAgentActivation(
    node: WorkflowNode & { kind: 'agent' },
    spec: AgentSpec,
    selfNode: boolean,
    task: string,
    askCapable: boolean,
    usageSink: NodeUsageSink,
  ): Promise<unknown> {
    const outputTokenBudget = this.options.document.defaults.maxOutputTokens ?? spec.maxTokens
    // The hard ceiling covers the initial request too, including an agent that
    // otherwise inherits an unknown provider default larger than the budget.
    const activationSpec = outputTokenBudget === undefined
      ? spec
      : { ...spec, maxTokens: Math.min(spec.maxTokens ?? outputTokenBudget, outputTokenBudget) }
    let execution = await this.options.services.runner.start({
      spec: activationSpec,
      task,
      parent: selfNode ? this.options.services.initiatorParent : this.options.services.parent,
      signal: this.controller.signal,
      delivery: 'caller',
    })
    // An aborted run must not wait out a hung child: the caller signal only
    // covers activation startup, so a run that is stopped mid-flight
    // proactively disposes the activation. Its result then settles as
    // aborted even when the child itself never returns.
    const onAbort = (): void => { void execution.dispose() }
    this.controller.signal.addEventListener('abort', onAbort, { once: true })
    if (this.controller.signal.aborted) {
      // The run aborted while the activation was starting: an already-aborted
      // signal never fires the listener above, so dispose directly.
      onAbort()
    }
    // Live previews: every node-delta record funnels through one queue, so
    // a slow poll record can never overtake the final preview, and the final
    // never lands before an earlier poll. Previews are best-effort — a
    // failed record never fails the node.
    const readProgress = this.options.services.readNodeProgress
    const readUsage = this.options.services.readNodeUsage
    const readModel = this.options.services.readNodeModel
    const budget = this.options.limits.previewBudgetBytes ?? NODE_PREVIEW_BUDGET_BYTES
    let queue: Promise<void> = Promise.resolve()
    let lastSnapshot = ''
    let settled = false
    const emitSnapshot = (text: string, isFinal: boolean): void => {
      if (!isFinal && (settled || text === lastSnapshot)) return
      queue = queue.then(async () => {
        if (!isFinal && settled) return
        await this.record(XL_EVENTS.nodeDelta, nodeDeltaRecord({ runId: this.runId, nodeId: node.id, text }))
        lastSnapshot = text
      }).catch(() => {})
    }
    const timer = readProgress === undefined ? undefined : setInterval(() => {
      try {
        const snapshot = readProgress(execution.childId)
        if (snapshot !== undefined) emitSnapshot(progressPreviewText(snapshot), false)
      } catch {
        // Best-effort: one bad progress read never kills the host.
      }
    }, this.options.limits.progressIntervalMs ?? NODE_PROGRESS_INTERVAL_MS)
    timer?.unref()
    try {
      let executionForContinuation = execution
      let result = await executionForContinuation.result
      let continuations = 0
      let previousTruncatedText = ''
      const maxContinuations = this.options.document.defaults.maxOutputContinuations
      for (;;) {
        const resume = executionForContinuation.resume
        // Structured delivery has additional validation and cold-restore
        // requirements. Keep it, older hosts, and an explicit zero budget on
        // the established transient-retry path.
        if (
          result.stopReason !== 'max-tokens'
          || spec.outputSchema !== undefined
          || resume === undefined
          || maxContinuations === 0
          || outputTokenBudget === undefined
        ) break
        let outputTokens: number | undefined
        try {
          outputTokens = readUsage?.(executionForContinuation.childId)?.outputTokens
        } catch {
          // A missing usage projection must not turn into an unmetered continuation.
        }
        if (outputTokens === undefined) {
          throw new NodeExecutionError(
            'deterministic',
            `agent ${JSON.stringify(node.agent)} reached max-tokens but cumulative output usage is unavailable; refusing an unmetered continuation`,
          )
        }
        const remainingOutputTokens = outputTokenBudget - outputTokens
        if (remainingOutputTokens <= 0) {
          throw new NodeExecutionError(
            'deterministic',
            `agent ${JSON.stringify(node.agent)} exhausted its cumulative output-token budget (${outputTokens}/${outputTokenBudget})`,
          )
        }
        const truncatedText = textOfBlocks(result.output)
        const progress = executionForContinuation.progress
        const repeatedText = continuations > 0
          && truncatedText.length > 0
          && truncatedText === previousTruncatedText
        // A tool call is concrete evidence even when the final text repeats.
        // Without one, either an empty activation or the same truncated text
        // twice means another identical turn is unlikely to make progress.
        const noObservableProgress = (progress?.toolCalls ?? 0) === 0 && (
          repeatedText || (progress !== undefined && progress.assistantMessages === 0)
        )
        if (continuations >= maxContinuations) {
          throw new NodeExecutionError(
            'deterministic',
            `agent ${JSON.stringify(node.agent)} exhausted ${maxContinuations} same-session output-token continuation(s)`,
          )
        }
        if (noObservableProgress) {
          throw new NodeExecutionError(
            'deterministic',
            `agent ${JSON.stringify(node.agent)} reached max-tokens without observable progress; refusing an unproductive continuation`,
          )
        }
        const continuationMaxTokens = Math.min(activationSpec.maxTokens ?? remainingOutputTokens, remainingOutputTokens)
        const resumed = await resume([
          'The previous turn stopped at the model output-token limit.',
          'Continue the same task in this session and workspace. Review existing work, preserve useful changes, and do not repeat completed side effects or already confirmed checks.',
          'Resume from the furthest confirmed point, finish the remaining deliverables and required verification, then return the final result.',
        ].join(' '), { maxTokens: continuationMaxTokens })
        if (this.controller.signal.aborted) {
          await resumed.dispose()
          throw new NodeExecutionError('timeout', 'agent output-token continuation aborted')
        }
        executionForContinuation = resumed
        // The abort listener and progress/usage readers must follow the new
        // activation. Its child id is unchanged, so usage is still folded once.
        execution = resumed
        continuations += 1
        previousTruncatedText = truncatedText
        emitSnapshot(`Output token limit reached; continuing the same session (${continuations}/${maxContinuations}, ${remainingOutputTokens} output tokens remaining).`, false)
        result = await executionForContinuation.result
      }
      if (result.stopReason !== 'completed') {
        throw new NodeExecutionError(
          this.controller.signal.aborted ? 'timeout' : 'transient',
          result.diagnostic ?? `agent "${node.agent}" ended (${result.stopReason})`,
        )
      }
      const output = spec.outputSchema !== undefined && result.structured !== undefined
        ? result.structured
        : textOfBlocks(result.output)
      // An ask-capable host that received questions — structured or through
      // the model's own xl-ask text block — shows them while the round-trip
      // waits for the user; every other output previews itself.
      const questions = askCapable
        ? agentAskQuestions(output)
          ?? (typeof output === 'string' ? textAskQuestions(output)?.questions : undefined)
        : undefined
      // Stop polling before the final preview: no live snapshot may land
      // after it, and the final replaces the last stats snapshot so a
      // completed node shows its real output instead of a stale progress line.
      settled = true
      emitSnapshot(questions !== undefined ? askWaitingPreviewText(questions) : finalPreviewText(output, budget), true)
      await queue
      return output
    } finally {
      settled = true
      this.controller.signal.removeEventListener('abort', onAbort)
      if (timer !== undefined) clearInterval(timer)
      // Fold this activation's child usage whether it completed, failed, or
      // aborted: tokens the child burned are part of the node's consumption.
      // Best-effort, like the progress reads above it.
      if (readUsage !== undefined) {
        try {
          const usage = readUsage(execution.childId)
          if (usage !== undefined) usageSink.add(usage)
        } catch {
          // One bad usage read never fails the node.
        }
      }
      // The model route joins the same fold, so the record names what the
      // node's tokens were spent on. Best-effort, like the usage read.
      if (readModel !== undefined) {
        try {
          const model = readModel(execution.childId)
          if (model !== undefined) usageSink.addModel(model)
        } catch {
          // One bad model read never fails the node.
        }
      }
    }
  }

  /**
   * Run one ask node: put its questions to the run's initiating user and wait.
   *
   * The questions are templates rendered against the current frame, so an ask
   * can cite earlier node results ("针对 {{nodes.designer.facts.chiplet}} ...").
   * The relay itself is the shared ask round: it counts for the scheduler's
   * interrupt hold and maps relay failures to node errors. The node's output
   * carries the answers three ways — the raw list, a per-question label map
   * routers branch on, and one readable text block templates forward.
   */
  private async runAskNode(node: WorkflowNode & { kind: 'ask' }, frame: TemplateFrame): Promise<unknown> {
    // A retry that already holds this round's answers replays them without a
    // live relay, so it needs no askUser port; only a round that must ask does.
    const seeded = this.options.resume?.askAnswers.get(`${node.id}:0`)
    if (this.options.services.askUser === undefined && seeded === undefined) {
      throw new NodeExecutionError(
        'deterministic',
        'ask node "' + node.id + '" has no ask channel: this host exposes no user question service',
      )
    }
    const questions: AgentAskQuestion[] = node.questions.map((question, index) => ({
      id: question.id ?? 'q' + (index + 1),
      question: renderTemplate(question.question, frame),
      ...(question.header !== undefined ? { header: question.header } : {}),
      ...(question.options !== undefined
        ? {
            options: question.options.map((option) => ({
              label: option.label,
              ...(option.description !== undefined ? { description: option.description } : {}),
            })),
          }
        : {}),
    }))
    const budget = this.options.limits.previewBudgetBytes ?? NODE_PREVIEW_BUDGET_BYTES
    // Show what the panel holds while the round-trip waits for the user.
    await this.record(XL_EVENTS.nodeDelta, nodeDeltaRecord({
      runId: this.runId,
      nodeId: node.id,
      text: askWaitingPreviewText(questions),
    }))
    const answers = await this.relayAskRound(node, 0, questions)
    const text = askAnswersText(questions, answers)
    const selected: Record<string, string> = {}
    for (const answer of answers) {
      selected[answer.id] = answer.selected.join('；')
    }
    // The settled preview is the readable answer block, truncated like every
    // other final snapshot.
    await this.record(XL_EVENTS.nodeDelta, nodeDeltaRecord({
      runId: this.runId,
      nodeId: node.id,
      text: truncatePreview(text, budget).text,
    }))
    return { answers: [...answers], selected, text }
  }

  /** Run one script node through the script executor. */
  private async runScriptNode(
    node: WorkflowNode & { kind: 'script' },
    inbound: readonly NodeInbound[],
    frame: TemplateFrame,
  ): Promise<unknown> {
    if (!this.options.limits.allowedScriptRuntimes.includes(node.runtime)) {
      throw new NodeExecutionError(
        'deterministic',
        `script runtime "${node.runtime}" is not allowed (allowedScriptRuntimes: ${this.options.limits.allowedScriptRuntimes.join(', ')})`,
      )
    }
    const executor = this.options.services.runScript
    if (executor === undefined) {
      throw new NodeExecutionError('deterministic', 'script nodes need a script executor, which this host did not wire')
    }
    const stdin = node.stdin === 'edges'
      ? inbound.map((arrival) => serializeEdgeValue(arrival.value, arrival.format)).join('\n')
      : ''
    const env: Record<string, string> = {}
    for (const [key, value] of Object.entries(node.env)) env[key] = renderTemplate(value, frame)
    const result = await executor({
      node,
      stdin,
      env,
      timeoutMs: this.options.limits.scriptTimeoutMs,
      signal: this.controller.signal,
    })
    return result.stdout
  }

  /** Run one tool node through the tool executor. */
  private async runToolNode(
    node: WorkflowNode & { kind: 'tool' },
    frame: TemplateFrame,
  ): Promise<unknown> {
    const executor = this.options.services.runTool
    if (executor === undefined) {
      throw new NodeExecutionError('deterministic', 'tool nodes need a tool executor, which this host did not wire')
    }
    const args: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(node.args)) {
      args[key] = typeof value === 'string' ? renderTemplate(value, frame) : value
    }
    return await executor({ node, args, signal: this.controller.signal })
  }

  /**
   * Drive one loop node's body rounds inside their own frames.
   *
   * Each round's scope chains to the enclosing one, so the body reads the
   * nodes that settled before the loop. Successful values accumulate locally
   * in round order and fold back only when the loop settles, so a cancelled
   * later round cannot erase an earlier round's output.
   */
  private async runLoopNode(scope: GraphScope, node: WorkflowNode & { kind: 'loop' }, loopIn: string): Promise<unknown> {
    const document = scope.document
    const bodyIds = bodyClosure(document, node.body)
    const bodyNodes = document.nodes.filter((candidate) => bodyIds.has(candidate.id))
    // A loop-back edge ends at the loop node, outside the body, so it is kept in
    // the round document to record the payload the next round carries.
    const bodyEdges = document.edges.filter((edge) => bodyIds.has(edge.from) && (bodyIds.has(edge.to) || edge.kind === 'loop-back'))
    const carryIds = node.carry ?? bodyEdges.filter((edge) => edge.kind === 'loop-back').map((edge) => edge.id)
    const settledValues: Pick<GraphScope, 'outputs' | 'edgePayloads'> = {
      outputs: new Map(),
      edgePayloads: new Map(),
    }
    let carryTexts: string[] = []
    try {
      for (let iteration = 1; ; iteration += 1) {
        const roundIn = iteration === 1 ? loopIn : carryTexts.join('\n\n')
        const roundScope: GraphScope = {
          document: { ...document, nodes: bodyNodes, edges: bodyEdges },
          frame: { id: randomUUID(), loopId: node.id, iteration },
          parent: scope,
          statuses: new Map(),
          outputs: new Map(),
          edgePayloads: new Map(),
          inbound: new Map(),
          active: new Map(),
          selections: new Map(),
        }
        roundScope.inbound.set(node.body, [{
          edgeId: 'loop.in',
          from: node.id,
          to: node.body,
          format: 'text',
          value: roundIn,
          maxBytes: document.defaults.edgeMaxBytes,
        }])
        try {
          await this.runGraph(roundScope)
        } finally {
          // A cancelled graph throws after its active nodes settle; retain the
          // nodes from this round that did complete before the cancellation.
          this.mergeRoundValues(settledValues, roundScope)
        }
        if (roundScope.firstFailure !== undefined) {
          throw new NodeExecutionError(
            roundScope.firstFailure.errorClass,
            `loop "${node.id}" body failed: ${roundScope.firstFailure.message}`,
          )
        }
        carryTexts = carryIds.map((edgeId) => serializeEdgeValue(
          roundScope.edgePayloads.get(edgeId) ?? null,
          edgeIn(document, edgeId).format,
        ))
        const decision = decideLoopRound(node, iteration, this.frameOf(roundScope))
        if (decision.kind === 'fail') throw new NodeExecutionError('deterministic', decision.reason)
        // `onMaxIters: 'continue'` keeps the run going once the cap is reached;
        // the loop itself stops iterating and converges on its carry payload.
        if (decision.kind === 'stop' || (decision.kind === 'continue' && iteration >= node.maxIters)) {
          return node.emit !== undefined && node.emit.length > 0
            ? node.emit
              .map((edgeId) => {
                const payload = roundScope.edgePayloads.get(edgeId)
                return payload === undefined ? null : serializeEdgeValue(payload, edgeIn(document, edgeId).format)
              })
              .filter((text): text is string => text !== null)
              .join('\n\n')
            : carryTexts.join('\n\n')
        }
      }
    } finally {
      // Failure and cancellation also fold back every value that actually
      // completed. The parent never sees half-settled state between rounds.
      this.mergeRoundValues(scope, settledValues)
    }
  }

  /**
   * Fold one settled round's values into the scope that owns the loop.
   *
   * The body's outputs and edge payloads merge in iteration order, so the
   * latest successful value for each node wins. A node absent from a failed
   * or cancelled round keeps its earlier value. Statuses stay untouched —
   * the enclosing scope already booked the body as loop-local, and each round
   * is recorded under its own frame.
   */
  private mergeRoundValues(
    target: Pick<GraphScope, 'outputs' | 'edgePayloads'>,
    source: Pick<GraphScope, 'outputs' | 'edgePayloads'>,
  ): void {
    for (const [id, value] of source.outputs) target.outputs.set(id, value)
    for (const [id, value] of source.edgePayloads) target.edgePayloads.set(id, value)
  }

  /**
   * Run one child workflow and surface its outputs.
   *
   * With handoff on, the child gets its own store rooted at
   * `subworkflows/<nodeId>/<childRunId>/` and its own record sink, so the
   * child's journal, manifests, and copies never mix with the parent's; the
   * run-start still carries the parent's run-root and initiator session ids,
   * so the board and the initiator mirror keep folding the child's records.
   * With handoff off the legacy shared-store behavior is kept, which creates
   * no child directory.
   */
  private async runSubworkflowNode(
    node: WorkflowNode & { kind: 'subworkflow' },
    frame: TemplateFrame,
  ): Promise<NodeKindOutcome> {
    if (this.depth >= SUBWORKFLOW_MAX_DEPTH) {
      throw new NodeExecutionError('deterministic', `subworkflow nesting deeper than ${SUBWORKFLOW_MAX_DEPTH}`)
    }
    const child = this.options.services.loadSubworkflow(node.workflow)
    const inputs: Record<string, string> = {}
    for (const [key, value] of Object.entries(node.inputs)) {
      inputs[key] = renderTemplate(value, frame)
    }
    // The child run id is chosen here, before `start()`, so the directory name
    // and the child's own records agree on the same run identity.
    const childRunId = randomUUID()
    const handoffOn = this.options.services.artifacts.handoff !== 'off'
    const childSegments = [...this.artifactSegments, 'subworkflows', node.id, childRunId]
    let childServices: WorkflowRunServices<P> = this.options.services
    let childStore: RunArtifactStore | undefined
    if (handoffOn) {
      childStore = this.options.services.artifactsFor(childSegments)
      childServices = {
        ...this.options.services,
        artifacts: childStore,
        record: this.options.services.recordFor(childStore),
        // Deeper nesting builds from the same factory, so a grandchild roots
        // under its own parent's directory too.
        artifactsFor: this.options.services.artifactsFor,
      }
    }
    const childRun = new WorkflowRun<P>({
      document: child,
      inputs,
      runId: childRunId,
      limits: this.options.limits,
      services: childServices,
      signal: this.controller.signal,
      artifactSegments: childSegments,
    }, this.depth + 1)
    const summary = await childRun.start()
    if (summary.outcome !== 'completed') {
      throw new NodeExecutionError(
        this.controller.signal.aborted ? 'timeout' : 'deterministic',
        `subworkflow "${node.workflow}" ended ${summary.outcome}`,
      )
    }
    if (childStore === undefined) return { output: summary.outputs, artifacts: [], handoff: [] }
    return {
      output: summary.outputs,
      artifacts: [],
      handoff: this.childHandoff(childStore.artifactIndex(), node.id, childRunId),
    }
  }

  /**
   * Fold one child run's index into the parent node's handoff entries. Only the
   * child's `handoff` files travel; each keeps its origin-relative `path`, and
   * a child-stored copy is re-addressed relative to the parent run root. The
   * parent never copies the bytes again, so `copied` stays false.
   */
  private childHandoff(
    index: readonly NodeArtifactIndex[],
    nodeId: string,
    childRunId: string,
  ): readonly HandoffFile[] {
    const prefix = `subworkflows/${nodeId}/${childRunId}`
    const byPath = new Map<string, HandoffFile>()
    for (const entry of index) {
      for (const file of entry.files) {
        if (file.role !== 'handoff') continue
        byPath.set(file.path, {
          path: file.path,
          bytes: file.bytes,
          sha256: file.sha256,
          role: file.role,
          copied: false,
          ...(file.storedPath !== undefined ? { storedPath: `${prefix}/${file.storedPath}` } : {}),
          ...(file.title !== undefined ? { title: file.title } : {}),
          ...(file.summary !== undefined ? { summary: file.summary } : {}),
        })
      }
    }
    return [...byPath.values()]
  }

  /** Transfer one node's completed payload along its out-edges. */
  private async transferOut(
    scope: GraphScope,
    node: WorkflowNode,
    outcome: { readonly output: unknown, readonly nextNode?: string },
  ): Promise<void> {
    await this.transferEdges(scope, node, (edge) => {
      if (edge.kind === 'loop-back') {
        // Loop-back payloads are the next round's carry; they never gate readiness.
        return { record: true, arrive: false }
      }
      if (edge.kind === 'error') return { record: false, arrive: false }
      if (outcome.nextNode !== undefined && edge.to !== outcome.nextNode) {
        return { record: false, arrive: false }
      }
      return { record: true, arrive: true }
    }, outcome.output)
  }

  /** Transfer one node's failure message along its error edges. */
  private async transferError(scope: GraphScope, node: WorkflowNode, message: string): Promise<void> {
    await this.transferEdges(scope, node, (edge) => (edge.kind === 'error'
      ? { record: true, arrive: true }
      : { record: false, arrive: false }), message)
  }

  /** Apply the transfer policy edge by edge, recording and arriving per its decision. */
  private async transferEdges(
    scope: GraphScope,
    node: WorkflowNode,
    policy: (edge: WorkflowEdge) => { readonly record: boolean, readonly arrive: boolean },
    output: unknown,
  ): Promise<void> {
    const frame = this.frameOf(scope)
    for (const edge of scope.document.edges) {
      if (edge.from !== node.id) continue
      const decision = policy(edge)
      if (!decision.record && !decision.arrive) continue
      const payload = edge.template !== undefined ? renderTemplate(edge.template, frame) : output
      if (payload === undefined || payload === null) continue
      const text = serializeEdgeValue(payload, edge.format)
      scope.edgePayloads.set(edge.id, payload)
      if (decision.record) {
        await this.record(XL_EVENTS.edgeTransfer, edgeTransferRecord({
          runId: this.runId,
          edgeId: edge.id,
          from: edge.from,
          to: edge.to,
          kind: edge.kind,
          format: recordFormat(edge.format),
          bytes: Buffer.byteLength(text, 'utf8'),
        }))
      }
      if (decision.arrive) {
        const arrivals = scope.inbound.get(edge.to) ?? []
        arrivals.push({
          edgeId: edge.id,
          from: edge.from,
          to: edge.to,
          format: recordFormat(edge.format),
          value: payload,
          maxBytes: edge.maxBytes ?? this.options.document.defaults.edgeMaxBytes,
        })
        scope.inbound.set(edge.to, arrivals)
      }
    }
  }

  /** Consume one node's inbound arrivals in edge document order. */
  private takeInbound(scope: GraphScope, nodeId: string): NodeInbound[] {
    const arrivals = scope.inbound.get(nodeId) ?? []
    scope.inbound.delete(nodeId)
    const order = new Map(scope.document.edges.map((edge, index) => [edge.id, index]))
    return [...arrivals].sort((left, right) => (order.get(left.edgeId) ?? 0) - (order.get(right.edgeId) ?? 0))
  }

  private arrivalsOf(scope: GraphScope, nodeId: string): NodeInbound[] {
    return scope.inbound.get(nodeId) ?? []
  }

  /**
   * Mark every loop-owned node in one scope skipped before it schedules.
   *
   * A `loop -> body` flow edge makes the body reachable at the same level too,
   * so without this the body would run once more after the loop settled. Every
   * scope — the top level and each loop round — marks the body closure of the
   * loops it owns, so a nested loop's body is skipped in each outer round as
   * well. A loop node is never inside its own body closure, so it still
   * schedules.
   * @param scope - the document and status map to pre-mark.
   */
  private markLoopBodiesSkipped(scope: GraphScope): void {
    const { document, statuses } = scope
    for (const node of document.nodes) {
      if (node.kind !== 'loop') continue
      for (const id of bodyClosure(document, node.body)) {
        statuses.set(id, 'skipped')
      }
    }
  }

  /**
   * The agent node's own prompt text: the rendered task, plus the context preamble
   * (`from: 'memory'`) and run inputs (`from: 'run-input'`) the node declares, plus
   * the artifact indexes of every node in `inputs`. Shared by the activation and
   * the `node-input` record so the model reads what the log holds.
   */
  private agentOwnText(node: WorkflowNode & { kind: 'agent' }, frame: TemplateFrame): string {
    let task = renderTemplate(node.task, frame)
    if (node.context !== undefined && typeof node.context === 'object' && 'from' in node.context) {
      if (node.context.from === 'memory' && this.memory !== '') {
        task = `[workflow memory]\n${this.memory}\n\n${task}`
      }
      if (node.context.from === 'run-input') {
        task += `\n\nRun inputs: ${JSON.stringify(this.inputs)}`
      }
    }
    const indexes = this.inputArtifactIndex(node, frame)
    if (indexes !== '') task += `\n\n${indexes}`
    return task
  }

  /**
   * The handoff indexes of the nodes an agent node's `inputs` names, injected
   * into its task before the `node-input` record is composed. Each id appears
   * once; absent indexes (no settlement yet, or handoff off) contribute nothing.
   */
  private inputArtifactIndex(node: WorkflowNode & { kind: 'agent' }, frame: TemplateFrame): string {
    const seen = new Set<string>()
    const parts: string[] = []
    for (const id of node.inputs) {
      if (seen.has(id)) continue
      seen.add(id)
      const index = frame.artifacts?.[id]?.index
      if (index !== undefined && index !== '') parts.push(`[handoff artifacts from ${id}]\n${index}`)
    }
    return parts.join('\n\n')
  }

  /** The text a node itself declares, rendered against the frame. */
  private ownTextOf(node: WorkflowNode, frame: TemplateFrame): string {
    switch (node.kind) {
      case 'agent': return this.agentOwnText(node, frame)
      case 'script': return renderTemplate(node.command ?? node.script ?? '', frame)
      case 'tool': return node.tool
      default: return ''
    }
  }

  /** Collect the failed/cancelled node messages for the run summary. */
  private collectFailures(): void {
    for (const node of this.options.document.nodes) {
      const status = this.statuses.get(node.id)
      if (status === 'failed' || status === 'cancelled') {
        this.failures.push({ nodeId: node.id, message: `${node.kind} node "${node.id}" ${status}` })
      }
    }
  }
}
