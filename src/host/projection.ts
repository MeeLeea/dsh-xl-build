/**
 * `xlBuild` Session projection: folds the durable run records into the state
 * the run board reads, plus the wire view the client renders.
 *
 * The fold is pure: it never reads the clock and never touches global state
 * outside the configured view limits. Run and node state accumulates whole
 * records (the durable log is the audit trail); only the wire view applies the
 * `recentRuns` and `wirePreviewBytes` limits.
 */
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import { z } from 'zod'
import type { Config } from './config.ts'
import {
  ArtifactRefSchema,
  AskQuestionSchema,
  AskSettledRecordSchema,
  AskWaitingRecordSchema,
  CatalogAgentSchema,
  CatalogRecordSchema,
  CatalogWorkflowSchema,
  EdgeFormatSchema,
  EdgeTransferRecordSchema,
  NodeDeltaRecordSchema,
  NodeEndRecordSchema,
  NodeErrorClassSchema,
  NodeErrorRecordSchema,
  NodeInputRecordSchema,
  NodeModelSchema,
  NodeStartRecordSchema,
  NodeStatusSchema,
  NodeUsageSchema,
  RetryRefusalSchema,
  MemoryUpdatedRecordSchema,
  RunEndRecordSchema,
  RunRetriedRecordSchema,
  RunStartRecordSchema,
  SimArtifactSchema,
  SimCheckDoneRecordSchema,
  SimCheckStartRecordSchema,
  SimDiagnosticSchema,
  SimJobEndRecordSchema,
  SimJobStartRecordSchema,
  SimJobStatusSchema,
  SimJobsPrunedRecordSchema,
  SimPhaseNameSchema,
  SimPhaseRecordSchema,
  SimPhaseStateSchema,
  SimProjectSchema,
  SimProjectSettingsSchema,
  SimProjectRemovedRecordSchema,
  SimProjectUpdatedRecordSchema,
  SimToolSchema,
  XL_EVENTS,
  isXlEventType,
} from './events.ts'

/** Event fields the fold consumes; a Session event satisfies this shape. */
export interface XlBuildRecordEvent {
  readonly type: string
  readonly seq: number
  readonly data: unknown
}

const RunStatusSchema = z.enum(['running', 'completed', 'failed', 'cancelled'])

const NodeStateSchema = z.object({
  nodeId: z.string(),
  kind: z.string(),
  attempt: z.number().int().nonnegative(),
  status: NodeStatusSchema,
  startedAt: z.number(),
  inputText: z.string(),
  delta: z.string(),
  error: z.object({
    class: NodeErrorClassSchema,
    message: z.string(),
    attempt: z.number().int().nonnegative(),
    refusal: RetryRefusalSchema.optional(),
  }).optional(),
  durationMs: z.number().nonnegative().optional(),
  outputDigest: z.string().optional(),
  artifacts: z.array(ArtifactRefSchema),
  /** Token usage the node's activations consumed; absent on pre-upgrade records and usage-less hosts. */
  usage: NodeUsageSchema.optional(),
  /** Model routes the node's activations ran on; absent on pre-upgrade records and model-less nodes. */
  models: z.array(NodeModelSchema).optional(),
  /** Pending ask questions this node's activation relayed; present while an answer is awaited, cleared on settle. */
  askWaiting: z.object({
    round: z.number().int().nonnegative(),
    questions: z.array(AskQuestionSchema),
  }).optional(),
})
export type XlBuildNodeState = z.infer<typeof NodeStateSchema>

const EdgeStateSchema = z.object({
  edgeId: z.string(),
  from: z.string(),
  to: z.string(),
  kind: z.string(),
  format: EdgeFormatSchema,
  bytes: z.number().int().nonnegative(),
})

const RunStateSchema = z.object({
  runId: z.string(),
  workflowId: z.string(),
  workflowHash: z.string(),
  selfNodeId: z.string().optional(),
  /** Run-root session id recorded at run start; absent on pre-upgrade records. */
  sessionId: z.string().optional(),
  /** Initiating session id recorded at run start; absent on pre-upgrade records. */
  initiatorSessionId: z.string().optional(),
  status: RunStatusSchema,
  nodes: z.record(z.string(), NodeStateSchema),
  edges: z.record(z.string(), EdgeStateSchema),
  artifacts: z.array(ArtifactRefSchema),
  totalDurationMs: z.number().nonnegative().optional(),
  /** Seq of the `run-end` record; orders settled runs without reading the clock. */
  settledSeq: z.number().int().optional(),
  /** Present once a `run-retried` record re-opened this run: the nodes whose outputs were reused. */
  retried: z.object({
    reusedNodeIds: z.array(z.string()),
    retriedAt: z.number().int().nonnegative(),
  }).optional(),
  /** Bytes of workflow memory injected at run start (absent when memory is disabled). */
  memoryBytes: z.number().int().nonnegative().optional(),
  /** Curator verdict after run end; absent while the run is active or memory is disabled. */
  memoryUpdated: z.object({
    outcome: z.enum(['updated', 'kept']),
    bytes: z.number().int().nonnegative().optional(),
    reason: z.string().optional(),
  }).optional(),
})
export type XlBuildRunState = z.infer<typeof RunStateSchema>

const CatalogStateSchema = z.object({
  agents: z.array(CatalogAgentSchema),
  workflows: z.array(CatalogWorkflowSchema),
})

const CatalogViewSchema = CatalogStateSchema.extend({
  workflows: z.array(CatalogWorkflowSchema.omit({ description: true })),
})

export const XlBuildProjectionStateSchema = z.object({
  runs: z.array(RunStateSchema),
  catalog: CatalogStateSchema,
  sim: z.object({
    projects: z.array(SimProjectSchema),
    jobs: z.array(z.object({
      jobId: z.string(),
      name: z.string().min(1).optional(),
      projectId: z.string(),
      tool: SimToolSchema,
      rootPath: z.string(),
      settings: SimProjectSettingsSchema,
      status: SimJobStatusSchema,
      phase: SimPhaseNameSchema.optional(),
      phases: z.array(SimPhaseStateSchema),
      startedAt: z.number().int().nonnegative(),
      endedAt: z.number().int().nonnegative().optional(),
      durationMs: z.number().nonnegative().optional(),
      error: z.string().optional(),
      summary: z.record(z.string(), z.unknown()).optional(),
      diagnostics: z.array(SimDiagnosticSchema),
      diagnosticsTruncated: z.boolean(),
      artifacts: z.array(SimArtifactSchema),
      settledSeq: z.number().int().optional(),
    })),
    checks: z.record(z.string(), z.object({
      projectId: z.string(),
      path: z.string(),
      logPath: z.string().optional(),
      tool: z.enum(['verilog', 'cpp']),
      status: z.enum(['pending', 'done']),
      startedAt: z.number().int().nonnegative(),
      finishedAt: z.number().int().nonnegative().optional(),
      ok: z.boolean().optional(),
      error: z.string().optional(),
      diagnostics: z.array(SimDiagnosticSchema),
      diagnosticsTruncated: z.boolean(),
    })),
  }),
})
export type XlBuildProjectionState = z.infer<typeof XlBuildProjectionStateSchema>
export type XlBuildSimJobState = XlBuildProjectionState['sim']['jobs'][number]
export type XlBuildSimCheckState = XlBuildProjectionState['sim']['checks'][string]

const NodeViewSchema = z.object({
  nodeId: z.string(),
  kind: z.string(),
  attempt: z.number().int().nonnegative(),
  status: NodeStatusSchema,
  startedAt: z.number(),
  inputPreview: z.string(),
  inputTruncated: z.boolean(),
  outputPreview: z.string(),
  outputTruncated: z.boolean(),
  error: z.object({
    class: NodeErrorClassSchema,
    message: z.string(),
    refusal: RetryRefusalSchema.optional(),
  }).optional(),
  durationMs: z.number().nonnegative().optional(),
  artifacts: z.array(ArtifactRefSchema.omit({ nodeId: true })),
  /** Token usage the node's activations consumed; absent on pre-upgrade records and usage-less hosts. */
  usage: NodeUsageSchema.optional(),
  /** Model routes the node's activations ran on; absent on pre-upgrade records and model-less nodes. */
  models: z.array(NodeModelSchema).optional(),
  /** Pending ask questions this node's activation relayed; present while an answer is awaited. */
  askWaiting: z.object({
    round: z.number().int().nonnegative(),
    questions: z.array(AskQuestionSchema),
  }).optional(),
})
export type XlBuildNodeView = z.infer<typeof NodeViewSchema>

const EdgeViewSchema = z.object({
  edgeId: z.string(),
  from: z.string(),
  to: z.string(),
  kind: z.string(),
  format: EdgeFormatSchema,
  bytes: z.number().int().nonnegative(),
})

const RunViewSchema = z.object({
  runId: z.string(),
  workflowId: z.string(),
  /** Run-root session id recorded at run start; absent on pre-upgrade records. */
  sessionId: z.string().optional(),
  /** Initiating session id recorded at run start; absent on pre-upgrade records. */
  initiatorSessionId: z.string().optional(),
  status: RunStatusSchema,
  nodes: z.array(NodeViewSchema),
  edges: z.array(EdgeViewSchema),
  artifacts: z.array(ArtifactRefSchema.omit({ nodeId: true })),
  totalDurationMs: z.number().nonnegative().optional(),
  /** Present once a `run-retried` record re-opened this run: the nodes whose outputs were reused. */
  retried: z.object({
    reusedNodeIds: z.array(z.string()),
    retriedAt: z.number().int().nonnegative(),
  }).optional(),
  /** Bytes of workflow memory injected at run start (absent when memory is disabled). */
  memoryBytes: z.number().int().nonnegative().optional(),
  /** Curator verdict after run end; absent while the run is active or memory is disabled. */
  memoryUpdated: z.object({
    outcome: z.enum(['updated', 'kept']),
    bytes: z.number().int().nonnegative().optional(),
    reason: z.string().optional(),
  }).optional(),
})
export type XlBuildRunView = z.infer<typeof RunViewSchema>

export const XlBuildProjectionViewSchema = z.object({
  catalog: CatalogViewSchema,
  runs: z.array(RunViewSchema),
  sim: z.object({
    projects: z.array(SimProjectSchema),
    jobs: z.array(XlBuildProjectionStateSchema.shape.sim.shape.jobs.element.extend({
      /** Additive UI pagination hint; old cached views retain the config default. */
      logPreviewLines: z.number().int().positive().default(500),
    })),
    checks: XlBuildProjectionStateSchema.shape.sim.shape.checks,
  }).optional().default({ projects: [], jobs: [], checks: {} }),
})
export type XlBuildProjectionView = z.infer<typeof XlBuildProjectionViewSchema>

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    xlBuild: XlBuildProjectionView
  }
}

/** The view limits this projection honours; both are plugin configuration. */
export type XlBuildProjectionOptions = Pick<Config,
  | 'recentRuns'
  | 'wirePreviewBytes'
  | 'simRecentJobs'
  | 'simMaxChecks'
  | 'simMaxProjects'
  | 'simDiagnosticsMax'
  | 'simLogPreviewLines'
>

/** Empty projection state for a Session with no xl-build records. */
export function emptyXlBuildProjection(): XlBuildProjectionState {
  return { runs: [], catalog: { agents: [], workflows: [] }, sim: { projects: [], jobs: [], checks: {} } }
}

/** Create the state for one node attempt. */
function newNode(payload: z.infer<typeof NodeStartRecordSchema>): XlBuildNodeState {
  return {
    nodeId: payload.nodeId,
    kind: payload.kind,
    attempt: payload.attempt,
    status: 'running',
    startedAt: payload.startedAt,
    inputText: '',
    delta: '',
    artifacts: [],
  }
}

/** Replace one run, keeping array order and the old state when nothing changed. */
function withRun(
  state: XlBuildProjectionState,
  runId: string,
  update: (run: XlBuildRunState) => XlBuildRunState,
): XlBuildProjectionState {
  let changed = false
  const runs = state.runs.map((run) => {
    if (run.runId !== runId) return run
    const next = update(run)
    if (next !== run) changed = true
    return next
  })
  return changed ? { ...state, runs } : state
}

/** Replace one node of a run; an absent node leaves the run unchanged. */
function withNode(
  run: XlBuildRunState,
  nodeId: string,
  update: (node: XlBuildNodeState) => XlBuildNodeState,
): XlBuildRunState {
  const node = run.nodes[nodeId]
  if (node === undefined) return run
  const next = update(node)
  return next === node ? run : { ...run, nodes: { ...run.nodes, [nodeId]: next } }
}

/** Create a running job from its durable start record. */
function newSimJob(payload: z.infer<typeof SimJobStartRecordSchema>): XlBuildSimJobState {
  return {
    jobId: payload.jobId,
    ...payload.name !== undefined ? { name: payload.name } : {},
    projectId: payload.projectId,
    tool: payload.tool,
    rootPath: payload.rootPath,
    settings: payload.settings,
    status: 'running',
    phases: [],
    startedAt: payload.startedAt,
    diagnostics: [],
    diagnosticsTruncated: false,
    artifacts: [],
  }
}

/** Replace one job while preserving its array position. */
function withSimJob(
  state: XlBuildProjectionState,
  jobId: string,
  update: (job: XlBuildSimJobState) => XlBuildSimJobState,
): XlBuildProjectionState {
  let changed = false
  const jobs = state.sim.jobs.map((job) => {
    if (job.jobId !== jobId) return job
    const next = update(job)
    if (next !== job) changed = true
    return next
  })
  return changed ? { ...state, sim: { ...state.sim, jobs } } : state
}

/** Apply one run record to the projection state. */
function applyRunRecord(state: XlBuildProjectionState, type: string, event: XlBuildRecordEvent): XlBuildProjectionState {
  switch (type) {
    case XL_EVENTS.catalog: {
      const parsed = CatalogRecordSchema.safeParse(event.data)
      return parsed.success ? { ...state, catalog: { agents: parsed.data.agents, workflows: parsed.data.workflows } } : state
    }
    case XL_EVENTS.runStart: {
      const parsed = RunStartRecordSchema.safeParse(event.data)
      if (!parsed.success) return state
      const run: XlBuildRunState = {
        runId: parsed.data.runId,
        workflowId: parsed.data.workflowId,
        workflowHash: parsed.data.workflowHash,
        status: 'running',
        nodes: {},
        edges: {},
        artifacts: [],
        ...parsed.data.selfNodeId !== undefined ? { selfNodeId: parsed.data.selfNodeId } : {},
        ...parsed.data.sessionId !== undefined ? { sessionId: parsed.data.sessionId } : {},
        ...parsed.data.initiatorSessionId !== undefined ? { initiatorSessionId: parsed.data.initiatorSessionId } : {},
        ...parsed.data.memoryBytes !== undefined ? { memoryBytes: parsed.data.memoryBytes } : {},
      }
      const existing = state.runs.findIndex((candidate) => candidate.runId === run.runId)
      if (existing < 0) return { ...state, runs: [...state.runs, run] }
      const runs = state.runs.slice()
      runs[existing] = run
      return { ...state, runs }
    }
    case XL_EVENTS.runRetried: {
      const parsed = RunRetriedRecordSchema.safeParse(event.data)
      if (!parsed.success) return state
      const retry: Pick<XlBuildRunState, 'status' | 'nodes' | 'edges' | 'artifacts' | 'retried'> = {
        status: 'running',
        retried: { reusedNodeIds: parsed.data.reusedNodeIds, retriedAt: parsed.data.retriedAt },
        nodes: {},
        edges: {},
        artifacts: [],
      }
      // The retried run-root session starts from this record (no run-start of
      // its own), so an absent run is created here; a run known from the
      // original attempt is re-opened with its settled marks cleared.
      const existing = state.runs.findIndex((candidate) => candidate.runId === parsed.data.runId)
      if (existing < 0) {
        const run: XlBuildRunState = {
          runId: parsed.data.runId,
          workflowId: parsed.data.workflowId,
          workflowHash: parsed.data.workflowHash,
          ...retry,
          ...parsed.data.sessionId !== undefined ? { sessionId: parsed.data.sessionId } : {},
          ...parsed.data.initiatorSessionId !== undefined ? { initiatorSessionId: parsed.data.initiatorSessionId } : {},
        }
        return { ...state, runs: [...state.runs, run] }
      }
      const runs = state.runs.slice()
      const prior = runs[existing] as XlBuildRunState
      // Rebuild rather than spread: the settled attempt's duration, settle
      // order, and curator verdict belong to the attempt that just ended.
      runs[existing] = {
        runId: prior.runId,
        workflowId: parsed.data.workflowId,
        workflowHash: parsed.data.workflowHash,
        ...retry,
        ...prior.selfNodeId !== undefined ? { selfNodeId: prior.selfNodeId } : {},
        ...prior.memoryBytes !== undefined ? { memoryBytes: prior.memoryBytes } : {},
        ...parsed.data.sessionId !== undefined ? { sessionId: parsed.data.sessionId } : {},
        ...parsed.data.initiatorSessionId !== undefined ? { initiatorSessionId: parsed.data.initiatorSessionId } : {},
      }
      return { ...state, runs }
    }
    case XL_EVENTS.nodeStart: {
      const parsed = NodeStartRecordSchema.safeParse(event.data)
      if (!parsed.success) return state
      const node = newNode(parsed.data)
      return withRun(state, parsed.data.runId, (run) => ({
        ...run,
        nodes: { ...run.nodes, [node.nodeId]: node },
      }))
    }
    case XL_EVENTS.nodeInput: {
      const parsed = NodeInputRecordSchema.safeParse(event.data)
      if (!parsed.success) return state
      return withRun(state, parsed.data.runId, (run) => withNode(run, parsed.data.nodeId, (node) => (
        node.inputText === parsed.data.text ? node : { ...node, inputText: parsed.data.text }
      )))
    }
    case XL_EVENTS.nodeDelta: {
      const parsed = NodeDeltaRecordSchema.safeParse(event.data)
      if (!parsed.success) return state
      // A delta record is a full snapshot, not an append chunk: the preview
      // always mirrors the node's newest state (live stats while running,
      // final output once completed).
      return withRun(state, parsed.data.runId, (run) => withNode(run, parsed.data.nodeId, (node) => (
        node.delta === parsed.data.text ? node : { ...node, delta: parsed.data.text }
      )))
    }
    case XL_EVENTS.edgeTransfer: {
      const parsed = EdgeTransferRecordSchema.safeParse(event.data)
      if (!parsed.success) return state
      const edge = {
        edgeId: parsed.data.edgeId,
        from: parsed.data.from,
        to: parsed.data.to,
        kind: parsed.data.kind,
        format: parsed.data.format,
        bytes: parsed.data.bytes,
      }
      return withRun(state, parsed.data.runId, (run) => ({ ...run, edges: { ...run.edges, [edge.edgeId]: edge } }))
    }
    case XL_EVENTS.nodeEnd: {
      const parsed = NodeEndRecordSchema.safeParse(event.data)
      if (!parsed.success) return state
      return withRun(state, parsed.data.runId, (run) => withNode(run, parsed.data.nodeId, (node) => ({
        ...node,
        status: parsed.data.status,
        durationMs: parsed.data.durationMs,
        artifacts: parsed.data.artifacts,
        outputDigest: parsed.data.outputDigest,
        ...parsed.data.usage !== undefined ? { usage: parsed.data.usage } : {},
        ...parsed.data.models !== undefined ? { models: parsed.data.models } : {},
      })))
    }
    case XL_EVENTS.nodeError: {
      const parsed = NodeErrorRecordSchema.safeParse(event.data)
      if (!parsed.success) return state
      return withRun(state, parsed.data.runId, (run) => withNode(run, parsed.data.nodeId, (node) => ({
        ...node,
        status: 'failed',
        error: {
          class: parsed.data.class,
          message: parsed.data.message,
          attempt: parsed.data.attempt,
          ...parsed.data.refusal !== undefined ? { refusal: parsed.data.refusal } : {},
        },
      })))
    }
    case XL_EVENTS.askWaiting: {
      const parsed = AskWaitingRecordSchema.safeParse(event.data)
      if (!parsed.success) return state
      return withRun(state, parsed.data.runId, (run) => withNode(run, parsed.data.nodeId, (node) => ({
        ...node,
        askWaiting: { round: parsed.data.round, questions: parsed.data.questions },
      })))
    }
    case XL_EVENTS.askSettled: {
      const parsed = AskSettledRecordSchema.safeParse(event.data)
      if (!parsed.success) return state
      return withRun(state, parsed.data.runId, (run) => withNode(run, parsed.data.nodeId, (node) => (
        node.askWaiting !== undefined && node.askWaiting.round === parsed.data.round
          ? { ...node, askWaiting: undefined }
          : node
      )))
    }
    case XL_EVENTS.runEnd: {
      const parsed = RunEndRecordSchema.safeParse(event.data)
      if (!parsed.success) return state
      return withRun(state, parsed.data.runId, (run) => ({
        ...run,
        status: parsed.data.outcome,
        totalDurationMs: parsed.data.totalDurationMs,
        artifacts: parsed.data.artifacts,
        settledSeq: event.seq,
      }))
    }
    case XL_EVENTS.memoryUpdated: {
      const parsed = MemoryUpdatedRecordSchema.safeParse(event.data)
      if (!parsed.success) return state
      const memoryUpdated = {
        outcome: parsed.data.outcome,
        ...parsed.data.bytes !== undefined ? { bytes: parsed.data.bytes } : {},
        ...parsed.data.reason !== undefined ? { reason: parsed.data.reason } : {},
      }
      return withRun(state, parsed.data.runId, (run) => ({ ...run, memoryUpdated }))
    }
    case XL_EVENTS.simProjectUpdated: {
      const parsed = SimProjectUpdatedRecordSchema.safeParse(event.data)
      if (!parsed.success) return state
      const project = {
        projectId: parsed.data.projectId,
        rootPath: parsed.data.rootPath,
        manifest: parsed.data.manifest,
        updatedAt: parsed.data.updatedAt,
      }
      const index = state.sim.projects.findIndex(candidate => candidate.projectId === project.projectId)
      const projects = state.sim.projects.slice()
      if (index < 0) projects.push(project)
      else projects[index] = project
      return { ...state, sim: { ...state.sim, projects } }
    }
    case XL_EVENTS.simProjectRemoved: {
      const parsed = SimProjectRemovedRecordSchema.safeParse(event.data)
      if (!parsed.success) return state
      const projects = state.sim.projects.filter(project => project.projectId !== parsed.data.projectId)
      return { ...state, sim: { ...state.sim, projects } }
    }
    case XL_EVENTS.simJobStart: {
      const parsed = SimJobStartRecordSchema.safeParse(event.data)
      if (!parsed.success) return state
      const job = newSimJob(parsed.data)
      const index = state.sim.jobs.findIndex(candidate => candidate.jobId === job.jobId)
      const jobs = state.sim.jobs.slice()
      if (index < 0) jobs.push(job)
      else jobs[index] = job
      return { ...state, sim: { ...state.sim, jobs } }
    }
    case XL_EVENTS.simPhase: {
      const parsed = SimPhaseRecordSchema.safeParse(event.data)
      if (!parsed.success) return state
      return withSimJob(state, parsed.data.jobId, job => {
        const phase = {
          phase: parsed.data.phase,
          status: parsed.data.status,
          ...parsed.data.durationMs !== undefined ? { durationMs: parsed.data.durationMs } : {},
        }
        const index = job.phases.findIndex(candidate => candidate.phase === phase.phase)
        const phases = job.phases.slice()
        if (index < 0) phases.push(phase)
        else phases[index] = phase
        return { ...job, phase: phase.phase, phases }
      })
    }
    case XL_EVENTS.simJobEnd: {
      const parsed = SimJobEndRecordSchema.safeParse(event.data)
      if (!parsed.success) return state
      const existing = state.sim.jobs.find(candidate => candidate.jobId === parsed.data.jobId)
      const ended: XlBuildSimJobState = {
        jobId: parsed.data.jobId,
        projectId: parsed.data.projectId,
        ...existing?.name !== undefined ? { name: existing.name } : {},
        tool: parsed.data.tool,
        rootPath: parsed.data.rootPath,
        settings: parsed.data.settings,
        status: parsed.data.status,
        phase: parsed.data.phases.at(-1)?.phase,
        phases: parsed.data.phases,
        startedAt: parsed.data.startedAt,
        endedAt: parsed.data.endedAt,
        durationMs: parsed.data.durationMs,
        ...parsed.data.error !== undefined ? { error: parsed.data.error } : {},
        ...parsed.data.summary !== undefined ? { summary: parsed.data.summary } : {},
        diagnostics: parsed.data.diagnostics,
        diagnosticsTruncated: parsed.data.truncated,
        artifacts: parsed.data.artifacts,
        settledSeq: event.seq,
      }
      const index = state.sim.jobs.findIndex(candidate => candidate.jobId === ended.jobId)
      const jobs = state.sim.jobs.slice()
      if (index < 0) jobs.push(ended)
      else jobs[index] = ended
      return { ...state, sim: { ...state.sim, jobs } }
    }
    case XL_EVENTS.simCheckStart: {
      const parsed = SimCheckStartRecordSchema.safeParse(event.data)
      if (!parsed.success) return state
      const check: XlBuildSimCheckState = {
        projectId: parsed.data.projectId,
        path: parsed.data.path,
        logPath: parsed.data.logPath,
        tool: parsed.data.tool,
        status: 'pending',
        startedAt: parsed.data.startedAt,
        diagnostics: [],
        diagnosticsTruncated: false,
      }
      return { ...state, sim: { ...state.sim, checks: { ...state.sim.checks, [`${check.projectId}:${check.path}`]: check } } }
    }
    case XL_EVENTS.simCheckDone: {
      const parsed = SimCheckDoneRecordSchema.safeParse(event.data)
      if (!parsed.success) return state
      const check: XlBuildSimCheckState = {
        projectId: parsed.data.projectId,
        path: parsed.data.path,
        logPath: parsed.data.logPath,
        tool: parsed.data.tool,
        status: 'done',
        startedAt: parsed.data.startedAt,
        finishedAt: parsed.data.finishedAt,
        ok: parsed.data.ok,
        ...parsed.data.error !== undefined ? { error: parsed.data.error } : {},
        diagnostics: parsed.data.diagnostics,
        diagnosticsTruncated: parsed.data.truncated,
      }
      return { ...state, sim: { ...state.sim, checks: { ...state.sim.checks, [`${check.projectId}:${check.path}`]: check } } }
    }
    case XL_EVENTS.simJobsPruned: {
      const parsed = SimJobsPrunedRecordSchema.safeParse(event.data)
      if (!parsed.success) return state
      const removed = new Set(parsed.data.jobIds)
      return { ...state, sim: { ...state.sim, jobs: state.sim.jobs.filter(job => !removed.has(job.jobId)) } }
    }
    default:
      return state
  }
}

/**
 * Fold one committed record into the projection state.
 * @param state - state covering every earlier event.
 * @param event - the next committed event; foreign events return `state`.
 * @returns the next state, or the same reference when nothing changed.
 */
export function applyXlBuildRecord(state: XlBuildProjectionState, event: XlBuildRecordEvent): XlBuildProjectionState {
  return isXlEventType(event.type) ? applyRunRecord(state, event.type, event) : state
}

/** Truncate one preview to a UTF-8 byte budget without splitting a code point. */
export function truncatePreview(text: string, maxBytes: number): { text: string, truncated: boolean } {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return { text, truncated: false }
  let bytes = 0
  let kept = ''
  for (const codePoint of text) {
    const size = Buffer.byteLength(codePoint, 'utf8')
    if (bytes + size > maxBytes) break
    bytes += size
    kept += codePoint
  }
  return { text: kept, truncated: true }
}

/** Strip run/node ownership from an artifact for the client view. */
function toArtifactView(artifact: z.infer<typeof ArtifactRefSchema>) {
  return {
    id: artifact.id,
    kind: artifact.kind,
    path: artifact.path,
    ...artifact.bytes !== undefined ? { bytes: artifact.bytes } : {},
    ...artifact.title !== undefined ? { title: artifact.title } : {},
  }
}

/** Apply the configured diagnostic cap at the wire boundary, never in the fold. */
function diagnosticsView<State extends { diagnostics: readonly z.infer<typeof SimDiagnosticSchema>[], diagnosticsTruncated: boolean }>(
  state: State,
  maximum: number,
): State {
  const diagnostics = state.diagnostics.slice(0, maximum)
  return {
    ...state,
    diagnostics,
    diagnosticsTruncated: state.diagnosticsTruncated || diagnostics.length < state.diagnostics.length,
  }
}

/** Build the client view over a state snapshot. */
export function buildXlBuildView(
  state: XlBuildProjectionState,
  options: XlBuildProjectionOptions,
): XlBuildProjectionView {
  const active = state.runs.filter((run) => run.status === 'running')
  const settled = state.runs
    .filter((run) => run.status !== 'running')
    .sort((left, right) => (right.settledSeq ?? -1) - (left.settledSeq ?? -1))
    .slice(0, options.recentRuns)
  const activeSimJobs = state.sim.jobs.filter(job => job.status === 'running')
  const settledSimJobs = state.sim.jobs
    .filter(job => job.status !== 'running')
    .sort((left, right) => (right.settledSeq ?? -1) - (left.settledSeq ?? -1))
    .slice(0, options.simRecentJobs)
  const checks = [...Object.values(state.sim.checks)]
    .sort((left, right) => left.startedAt - right.startedAt)
    .slice(Math.max(0, Object.keys(state.sim.checks).length - options.simMaxChecks))
  return {
    catalog: {
      agents: state.catalog.agents,
      workflows: state.catalog.workflows.map((workflow) => ({
        id: workflow.id,
        name: workflow.name,
        mermaid: workflow.mermaid,
        nodes: workflow.nodes,
        edges: workflow.edges,
      })),
    },
    runs: [...active, ...settled].map((run) => ({
      runId: run.runId,
      workflowId: run.workflowId,
      status: run.status,
      nodes: Object.values(run.nodes).map((node) => {
        const input = truncatePreview(node.inputText, options.wirePreviewBytes)
        const output = truncatePreview(node.delta, options.wirePreviewBytes)
        return {
          nodeId: node.nodeId,
          kind: node.kind,
          attempt: node.attempt,
          status: node.status,
          startedAt: node.startedAt,
          inputPreview: input.text,
          inputTruncated: input.truncated,
          outputPreview: output.text,
          outputTruncated: output.truncated,
          artifacts: node.artifacts.map(toArtifactView),
          ...node.error !== undefined ? {
            error: {
              class: node.error.class,
              message: node.error.message,
              ...node.error.refusal !== undefined ? { refusal: node.error.refusal } : {},
            },
          } : {},
          ...node.durationMs !== undefined ? { durationMs: node.durationMs } : {},
          ...node.usage !== undefined ? { usage: node.usage } : {},
          ...node.models !== undefined ? { models: node.models } : {},
          ...node.askWaiting !== undefined ? { askWaiting: node.askWaiting } : {},
        }
      }),
      edges: Object.values(run.edges),
      artifacts: run.artifacts.map(toArtifactView),
      ...run.retried !== undefined ? { retried: run.retried } : {},
      ...run.sessionId !== undefined ? { sessionId: run.sessionId } : {},
      ...run.initiatorSessionId !== undefined ? { initiatorSessionId: run.initiatorSessionId } : {},
      ...run.totalDurationMs !== undefined ? { totalDurationMs: run.totalDurationMs } : {},
      ...run.memoryBytes !== undefined ? { memoryBytes: run.memoryBytes } : {},
      ...run.memoryUpdated !== undefined ? { memoryUpdated: run.memoryUpdated } : {},
    })),
    sim: {
      projects: state.sim.projects.slice(Math.max(0, state.sim.projects.length - options.simMaxProjects)),
      jobs: [...activeSimJobs, ...settledSimJobs].map(job => ({
        ...diagnosticsView(job, options.simDiagnosticsMax),
        logPreviewLines: options.simLogPreviewLines,
      })),
      checks: Object.fromEntries(checks.map(check => [
        `${check.projectId}:${check.path}`,
        diagnosticsView(check, options.simDiagnosticsMax),
      ])),
    },
  }
}

/**
 * Create the `xlBuild` projection unit.
 * @param options - view limits sourced from plugin configuration.
 * @returns the projection definition registered on `ctx.sessionProjections`.
 */
export function createXlBuildProjection(
  options: XlBuildProjectionOptions,
): ProjectionDefinition<'xlBuild', XlBuildProjectionState> & {
  wire: NonNullable<ProjectionDefinition<'xlBuild', XlBuildProjectionState>['wire']>
} {
  // The registry compares consecutive view results by reference; reusing the
  // cached view for an unchanged state suppresses those publications.
  let cachedState: XlBuildProjectionState | undefined
  let cachedView: XlBuildProjectionView | undefined
  return {
    key: 'xlBuild',
    stateVersion: 4,
    stateSchema: XlBuildProjectionStateSchema,
    init: () => emptyXlBuildProjection(),
    apply: (state, event) => applyXlBuildRecord(state, event),
    wire: {
      viewSchema: XlBuildProjectionViewSchema,
      view: (state) => {
        if (cachedState === state && cachedView !== undefined) return cachedView
        cachedState = state
        cachedView = buildXlBuildView(state, options)
        return cachedView
      },
    },
  }
}
