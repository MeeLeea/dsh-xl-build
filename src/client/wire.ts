/**
 * Client-local mirror of the xl-build wire view. The client face cannot import
 * the host face, so this schema restates the projection contract of
 * src/host/projection.ts; a value that fails validation degrades to an absent
 * view instead of reaching the panel.
 */
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { z } from 'zod'

/** One artifact produced by a run, as the panel receives it. */
export type XlBuildArtifactView = z.infer<typeof ArtifactViewSchema>
/** One node execution, as the panel receives it. */
export type XlBuildNodeView = z.infer<typeof NodeViewSchema>
/** One run, as the panel receives it. */
export type XlBuildRunView = z.infer<typeof RunViewSchema>
/** One simulation diagnostic, normalized by the Host to a project-relative path. */
export type XlBuildSimDiagnosticView = z.infer<typeof SimDiagnosticViewSchema>
/** One imported simulation project and its editable manifest. */
export type XlBuildSimProjectView = z.infer<typeof SimProjectViewSchema>
/** One simulation artifact with viewer and workspace-files addresses. */
export type XlBuildSimArtifactView = z.infer<typeof SimArtifactViewSchema>
/** One simulation job, including its report and artifacts. */
export type XlBuildSimJobView = z.infer<typeof SimJobViewSchema>
/** The latest single-file syntax check for one normalized path. */
export type XlBuildSimCheckView = z.infer<typeof SimCheckViewSchema>
/** Simulation slice merged into the existing `xlBuild` projection. */
export type XlBuildSimView = z.infer<typeof XlBuildSimViewSchema>
/** Full projection value the host publishes under the \`xlBuild\` key. */
export type XlBuildView = z.infer<typeof XlBuildViewSchema>

const ArtifactViewSchema = z.object({
  id: z.string(),
  kind: z.string(),
  /** Host-generated `dsh-resource://file/…` address; the panel opens it as-is. */
  path: z.string(),
  bytes: z.number().int().nonnegative().optional(),
  title: z.string().optional(),
})

const NodeErrorViewSchema = z.object({
  class: z.enum(['transient', 'timeout', 'deterministic', 'auth']),
  message: z.string(),
  /** Present when the engine stopped after this failure: why no retry followed. */
  refusal: z.enum(['not-retryable-class', 'attempts-exhausted']).optional(),
})

/** One model route a node's agent activations ran on, as the panel receives it. */
export type XlBuildNodeModelView = z.infer<typeof NodeModelViewSchema>

const NodeModelViewSchema = z.object({
  /** The provider that served the requests. */
  provider: z.string(),
  /** The provider's model id. */
  model: z.string(),
  /** The reasoning effort the requests ran with, when the provider offers one. */
  reasoningEffort: z.string().optional(),
})

/** Token usage one node consumed, as the panel receives it. */
export type XlBuildNodeUsageView = z.infer<typeof NodeUsageViewSchema>

const NodeUsageViewSchema = z.object({
  /** Input tokens the provider billed outside its cache (uncached input). */
  uncachedInputTokens: z.number().int().nonnegative(),
  /** Input tokens served from the provider's prompt cache. */
  cacheReadTokens: z.number().int().nonnegative(),
  /** Input tokens written into the provider's prompt cache. */
  cacheWriteTokens: z.number().int().nonnegative(),
  /** Output tokens, reasoning included. */
  outputTokens: z.number().int().nonnegative(),
})

const AskOptionViewSchema = z.object({
  label: z.string(),
  description: z.string().optional(),
})

const AskQuestionViewSchema = z.object({
  id: z.string(),
  question: z.string(),
  header: z.string().optional(),
  options: z.array(AskOptionViewSchema).optional(),
})

const AskWaitingViewSchema = z.object({
  round: z.number().int().nonnegative(),
  questions: z.array(AskQuestionViewSchema),
})

const NodeViewSchema = z.object({
  nodeId: z.string(),
  kind: z.string(),
  attempt: z.number().int().nonnegative(),
  status: z.enum(['running', 'completed', 'failed', 'skipped', 'cancelled']),
  startedAt: z.number(),
  inputPreview: z.string(),
  inputTruncated: z.boolean(),
  outputPreview: z.string(),
  outputTruncated: z.boolean(),
  error: NodeErrorViewSchema.optional(),
  durationMs: z.number().nonnegative().optional(),
  artifacts: z.array(ArtifactViewSchema),
  /** Token usage the node's activations consumed; absent on pre-upgrade records and usage-less hosts. */
  usage: NodeUsageViewSchema.optional(),
  /** Model routes the node's activations ran on, deduplicated in first-use order; absent on pre-upgrade records and model-less nodes. */
  models: z.array(NodeModelViewSchema).optional(),
  /** Pending ask questions this node relayed; present while an answer is awaited. */
  askWaiting: AskWaitingViewSchema.optional(),
})

const EdgeViewSchema = z.object({
  edgeId: z.string(),
  from: z.string(),
  to: z.string(),
  kind: z.string(),
  format: z.enum(['json', 'md', 'text']),
  bytes: z.number().int().nonnegative(),
})

const RunViewSchema = z.object({
  runId: z.string(),
  workflowId: z.string(),
  /** Run-root session id recorded at run start — the initiating session itself for current runs; absent on pre-upgrade records. */
  sessionId: z.string().optional(),
  /** Initiating session id recorded at run start; absent on pre-upgrade records. */
  initiatorSessionId: z.string().optional(),
  status: z.enum(['running', 'completed', 'failed', 'cancelled']),
  nodes: z.array(NodeViewSchema),
  edges: z.array(EdgeViewSchema),
  artifacts: z.array(ArtifactViewSchema),
  totalDurationMs: z.number().nonnegative().optional(),
  /** Bytes of workflow memory injected at run start (absent when memory is disabled). */
  memoryBytes: z.number().int().nonnegative().optional(),
  /** Curator verdict after run end; absent while the run is active or memory is disabled. */
  memoryUpdated: z.object({
    outcome: z.enum(['updated', 'kept']),
    bytes: z.number().int().nonnegative().optional(),
    reason: z.string().optional(),
  }).optional(),
})

const CatalogWorkflowViewSchema = z.object({
  id: z.string(),
  name: z.string(),
  mermaid: z.string(),
  /** Structural node list of the catalogued document; empty for catalogs persisted before it existed. */
  nodes: z.array(z.object({
    id: z.string(),
    kind: z.string(),
    body: z.string().optional(),
    /** Agent spec id; present on agent nodes only, rendered as the node's corner mark. */
    agent: z.string().optional(),
  })).default([]),
  /** Structural edge list of the catalogued document; empty for catalogs persisted before it existed. */
  edges: z.array(z.object({
    id: z.string(),
    from: z.string(),
    to: z.string(),
    kind: z.string(),
  })).default([]),
})

const CatalogSchema = z.object({
  agents: z.array(z.object({
    id: z.string(),
    name: z.string(),
    description: z.string(),
    /** Full system prompt shown on the catalog page; absent on pre-upgrade records. */
    prompt: z.string().optional(),
    /** Definition file name inside its agents directory; absent on pre-upgrade records. */
    file: z.string().optional(),
    /** Which agents directory holds the file; absent on pre-upgrade records. */
    origin: z.enum(['user', 'builtIn']).optional(),
  })),
  workflows: z.array(CatalogWorkflowViewSchema),
})

const SimDiagnosticViewSchema = z.object({
  file: z.string(),
  line: z.number().int().nonnegative(),
  column: z.number().int().nonnegative().default(0),
  severity: z.string(),
  message: z.string(),
  messageTruncated: z.boolean().default(false),
  category: z.literal('unknown-module').optional(),
})

// A bad diagnostic must not discard an otherwise useful job or syntax check.
const SimDiagnosticsViewSchema = z.array(z.unknown()).default([]).transform((rows) =>
  rows.flatMap((row) => {
    const result = SimDiagnosticViewSchema.safeParse(row)
    return result.success ? [result.data] : []
  }))

const SimSettingsViewSchema = z.object({
  top: z.string().optional(),
  files: z.array(z.string()).optional(),
  durationNs: z.union([z.string(), z.number()]).optional(),
})

const SimProjectViewSchema = z.object({
  projectId: z.string(),
  rootPath: z.string(),
  updatedAt: z.number().optional(),
  manifest: z.object({
    entries: z.array(z.object({
      /** Project-root-relative normalized key used by tree rows and diagnostics. */
      path: z.string(),
      /** Original-case project-relative path; Windows may normalize `path` to lowercase. */
      displayPath: z.string().optional(),
      /** Absolute job-local path accepted by project-scoped readSource/wave; ref.path is the resource address. */
      absolutePath: z.string(),
      included: z.boolean(),
      kind: z.string(),
    })),
    settings: SimSettingsViewSchema,
  }),
})

const SimPhaseViewSchema = z.object({
  phase: z.string(),
  status: z.enum(['running', 'completed', 'failed']),
  durationMs: z.number().nonnegative().optional(),
})

const SimArtifactViewSchema = z.object({
  ref: ArtifactViewSchema,
  /** Absolute filesystem path used by workspaceFiles; ref.path remains the openResource address. */
  path: z.string(),
  kind: z.string(),
  bytes: z.number().int().nonnegative().optional(),
})

const SimJobViewSchema = z.object({
  jobId: z.string(),
  name: z.string().min(1).optional(),
  projectId: z.string(),
  tool: z.string(),
  status: z.enum(['running', 'passed', 'failed', 'error', 'aborted']),
  phase: z.union([z.string(), SimPhaseViewSchema]).optional(),
  phases: z.array(SimPhaseViewSchema).default([]),
  startedAt: z.number().optional(),
  endedAt: z.number().optional(),
  durationMs: z.number().nonnegative().optional(),
  error: z.string().optional(),
  summary: z.record(z.string(), z.unknown()).optional(),
  diagnostics: SimDiagnosticsViewSchema,
  diagnosticsTruncated: z.boolean().default(false),
  artifacts: z.array(SimArtifactViewSchema).default([]),
  /** Host-configured page size; the Client falls back to 500 for older projections. */
  logPreviewLines: z.number().int().positive().optional(),
})

const SimCheckViewSchema = z.object({
  projectId: z.string(),
  path: z.string().optional(),
  logPath: z.string().optional(),
  tool: z.string(),
  status: z.enum(['pending', 'done']).optional(),
  startedAt: z.number().int().nonnegative().optional(),
  finishedAt: z.number().int().nonnegative().optional(),
  ok: z.boolean().optional(),
  error: z.string().optional(),
  diagnostics: SimDiagnosticsViewSchema,
  diagnosticsTruncated: z.boolean().default(false),
})

const EMPTY_SIM: XlBuildSimView = { projects: [], jobs: [], checks: {} }

export const XlBuildSimViewSchema = z.object({
  projects: z.array(SimProjectViewSchema).default([]),
  jobs: z.array(SimJobViewSchema).default([]),
  checks: z.record(z.string(), SimCheckViewSchema).default({}),
})

const EMPTY_CATALOG: XlBuildView['catalog'] = { agents: [], workflows: [] }

export const XlBuildViewSchema = z.object({
  catalog: CatalogSchema,
  runs: z.array(RunViewSchema),
  /** Optional on old checkpoints; the parser supplies an empty simulation slice. */
  sim: XlBuildSimViewSchema.optional().default(EMPTY_SIM),
})

/**
 * Parse one raw projection value into the view the panel reads. Degradation is
 * per part: a malformed catalog falls back to an empty catalog and a malformed
 * run is dropped, so one bad item never blanks the whole panel.
 * @param value - raw projection snapshot; may be absent or foreign.
 * @returns the parsed view, or undefined when the value is not an object or carries neither `catalog` nor `runs`.
 */
export function parseXlBuildView(value: unknown): XlBuildView | undefined {
  if (!isRecord(value)) return undefined
  if (!('catalog' in value) && !('runs' in value) && !('sim' in value)) return undefined
  const catalogResult = CatalogSchema.safeParse(value.catalog)
  const runs: XlBuildRunView[] = []
  const rawRuns: unknown = value.runs
  if (Array.isArray(rawRuns)) {
    for (const raw of rawRuns) {
      const result = RunViewSchema.safeParse(raw)
      if (result.success) runs.push(result.data)
    }
  }
  return {
    catalog: catalogResult.success ? catalogResult.data : EMPTY_CATALOG,
    runs,
    sim: parseSim(value.sim),
  }
}

/** Parse simulation records independently so one stale/malformed row cannot blank the workbench. */
function parseSim(value: unknown): XlBuildSimView {
  if (!isRecord(value)) return EMPTY_SIM
  const projects: XlBuildSimView['projects'] = []
  if (Array.isArray(value.projects)) {
    for (const row of value.projects) {
      const result = SimProjectViewSchema.safeParse(row)
      if (result.success) projects.push(result.data)
    }
  }
  const jobs: XlBuildSimView['jobs'] = []
  if (Array.isArray(value.jobs)) {
    for (const row of value.jobs) {
      const result = SimJobViewSchema.safeParse(row)
      if (result.success) jobs.push(result.data)
    }
  }
  const checks: XlBuildSimView['checks'] = {}
  if (isRecord(value.checks)) {
    for (const [path, row] of Object.entries(value.checks)) {
      const result = SimCheckViewSchema.safeParse(row)
      if (result.success) checks[path] = result.data
    }
  }
  return { projects, jobs, checks }
}

/**
 * Narrow a wire value to a non-null object before reading its members.
 * @param value - candidate value.
 * @returns whether the value is a non-null object.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/** The slice of the projection the panel consumes. */
export interface XlBuildWire {
  /** Parsed view of the most recently active session, or undefined while none publishes a valid view. */
  readonly view: XlBuildView | undefined
  /**
   * Run id to the run-root session that owns the run's journal. Runs whose
   * run-start record carries a session id map to it directly (mirror copies
   * keep the same tag); untagged legacy runs map to their unique carrier
   * session. Runs whose owner is archived are already filtered out of
   * `view`, so deleting (archiving) the owner hides every copy at once.
   */
  readonly runOwners?: ReadonlyMap<string, SessionId>
}

/** Observable face of one wire; structurally the client store's snapshot contract. */
export interface WireSource {
  getSnapshot(): XlBuildWire
  subscribe(listener: () => void): () => void
}
