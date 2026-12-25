/**
 * Host entry of the xl-build plugin: declarative sub-agent definitions,
 * workflow topology, and the durable run engine.
 */
import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-loop'
import * as subagentTool from '@deepseek-ai/dsh-tool-subagent'
import type { Context } from '@deepseek-ai/cordis'
import { createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import { RUN_CODE_NAME } from '@deepseek-ai/dsh-tools'
import { SessionId, type Session } from '@deepseek-ai/dsh-session'
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import type { ReadonlySessionData } from '@deepseek-ai/dsh-session-data'
import type {} from '@deepseek-ai/dsh-session-projection'
import type { ShellExecRequest } from '@deepseek-ai/dsh-shell'
import { createActivationGate } from './agents/gate.ts'
import { createMentionStepHandler } from './agents/mention-step.ts'
import { createPresetReconciler } from './agents/presets.ts'
import { createAgentProgressTracker } from './agents/progress.ts'
import { createAgentRegistry, resolveBuiltInAgentsDir, type AgentRegistry } from './agents/registry.ts'
import { createAgentRunner, type AgentRunner } from './agents/run.ts'
import { createAgentListTool, createAgentRunTool } from './agents/tool.ts'
import type { AgentSpec } from './agents/spec.ts'
import { createCatalogPublisher, createCatalogSeeder, type CatalogPublisher } from './catalog.ts'
import { createWorkflowCommand } from './commands/workflow.ts'
import { Config } from './config.ts'
import { registerWriteRoute } from './file-view-write-route.ts'
import { registerAgentYmlRoutes } from './agent-yml-route.ts'
import { NodeModelSchema, NodeUsageSchema, XL_EVENTS, type NodeEndPayload, type NodeErrorPayload, type NodeModel, type NodeUsage } from './events.ts'
import { isPathInside } from './paths.ts'
import { createXlBuildProjection } from './projection.ts'
import { titleRunRootSession, type SessionTitleFace } from './run-root-title.ts'
import { createRunArtifactStore } from './workflow/artifact-store.ts'
import type { AgentAskAnswer } from './workflow/ask-protocol.ts'
import { missingAskAnswerIds, parseAskAnswers, parseAskReplyText } from './workflow/ask-protocol.ts'
import { createBuiltInWorkflowCatalog, loadMergedWorkflowCatalog, resolveBuiltInWorkflowsDir, type BuiltInWorkflowCatalog } from './workflow/builtins.ts'
import { deleteRunRecord } from './workflow/deletion.ts'
import type { WorkflowDocument } from './workflow/domain.ts'
import type { AskRoundRequest, RunArtifactStore, WorkflowAnswerResult, WorkflowRecordSink, WorkflowRunHandle, WorkflowRunLimits, WorkflowRetryResult, WorkflowResumeSeed, WorkflowRunRuntime, WorkflowRunServices, WorkflowStopResult } from './workflow/contracts.ts'
import { NodeExecutionError } from './workflow/contracts.ts'
import { digestOf } from './workflow/journal.ts'
import { createMemoryCurator, readMemory, runDigestText, type MemoryCurator } from './workflow/memory.ts'
import { loadRetryPlan } from './workflow/retry-loader.ts'
import { runNoticeText, runStartNoticeText } from './workflow/notice.ts'
import { mirrorToSession, recoverOrphanedRuns as settleAllOrphanedRuns, scanOrphanedRuns, settleOrphanedRun } from './workflow/recovery.ts'
import type { OrphanedRun, ProjectionCacheFace, SessionPersistenceFace } from './workflow/recovery.ts'
import { startWorkflowRun } from './workflow/run.ts'
import { createShellScriptExecutor } from './workflow/script-exec.ts'
import { classifyToolFailure } from './workflow/tool-failure.ts'
import { toolNodeIssues } from './workflow/tool-readiness.ts'
import type { ToolReadinessIssue } from './workflow/tool-readiness.ts'

export { Config }

/** Host plugin name registered with the Cordis loader. */
export const name = 'dsh-xl-build'

/** Host services this plugin requires before it may load. */
export const inject = ['tools', 'commands', 'sessions', 'sessionProjections', 'subagents', 'agentLoop', 'agents', 'llm', 'shell', 'agentPresets']

/**
 * Structural listener registration for the workspace's session-stop event,
 * dispatched when a session is archived (deleted) with its work. The plugin
 * does not depend on the workspace package, so the event name is typed here
 * only for this subscription.
 */
type SessionStopEvents = {
  on(event: 'workspace/session-stop', listener: (payload: { readonly sessionId: string }) => void): () => void
}

/** One live ask round waiting for its run initiator's user, as the host ask port registers it. */
interface PendingAskEntry {
  /** The round as the engine relayed it. */
  readonly round: AskRoundRequest
  /** The initiating session the round's late answers must come from. */
  readonly initiatorSessionId: string
  /** Hands the answers to the waiting engine; the losing relay is aborted. */
  readonly resolve: (answers: readonly AgentAskAnswer[]) => void
}

/** Structural read of the host `sessionStats` unit's state; absent or malformed figures skip the preview. */
function sessionStatsProgress(view: ReadonlySessionData): { steps: number, llmMs: number } | undefined {
  const value = view.getState('sessionStats')?.value
  if (typeof value !== 'object' || value === null) return undefined
  const { steps, llmMs } = value as { steps?: unknown, llmMs?: unknown }
  if (typeof steps !== 'number' || typeof llmMs !== 'number') return undefined
  return { steps, llmMs }
}

/** Structural read of the host `turnOutline` unit's drafting tail; absent or malformed reads skip the preview. */
function turnOutlineDraft(view: ReadonlySessionData): { draft: string } | undefined {
  const value = view.getState('turnOutline')?.value
  if (typeof value !== 'object' || value === null) return undefined
  const { draft } = value as { draft?: unknown }
  if (typeof draft !== 'string') return undefined
  return { draft }
}

/**
 * Structural read of the host `tokenUsage` unit's state, which keeps the
 * buckets under `totals` (only its client wire view is the bare buckets); a
 * bare-bucket state reads too. Absent or malformed figures read undefined.
 */
export function nodeTokenUsage(view: ReadonlySessionData): NodeUsage | undefined {
  const value = view.getState('tokenUsage')?.value
  if (typeof value !== 'object' || value === null) return undefined
  const { totals } = value as { totals?: unknown }
  const parsed = NodeUsageSchema.safeParse(totals ?? value)
  return parsed.success ? parsed.data : undefined
}

/**
 * Structural read of the host `modelSelection` unit's state: the route the
 * child's latest model request used. A child that reached no model request,
 * an absent unit, or a malformed route reads undefined.
 */
export function nodeModelSelection(view: ReadonlySessionData): NodeModel | undefined {
  const value = view.getState('modelSelection')?.value
  if (typeof value !== 'object' || value === null) return undefined
  const { lastUsed } = value as { lastUsed?: unknown }
  if (typeof lastUsed !== 'object' || lastUsed === null) return undefined
  const parsed = NodeModelSchema.safeParse(lastUsed)
  return parsed.success ? parsed.data : undefined
}

/** Whether a Session's log already carries an agent or workflow catalog, as a fork or a reopened Session does. */
function carriesCatalog(session: Session): boolean {
  const value = session.readonlyView().getState('xlBuild')?.value
  if (typeof value !== 'object' || value === null) return false
  const { catalog } = value as { catalog?: { agents?: unknown, workflows?: unknown } }
  return (Array.isArray(catalog?.agents) && catalog.agents.length > 0)
    || (Array.isArray(catalog?.workflows) && catalog.workflows.length > 0)
}

/**
 * Publish the catalog into every Session that enters the store. The first
 * model step republishes it when the agent or workflow sources change (see
 * the step handler in `apply`); this is what keeps a brand-new conversation's
 * `@` popup and run board from staying empty until its first message.
 * @param ctx - The plugin scope that owns the listener.
 * @param catalog - The per-Session catalog publisher shared with the step handler.
 */
export function seedCatalogForNewSessions(ctx: Context, catalog: Pick<CatalogPublisher, 'ensure'>): void {
  ctx.on('session/created', createCatalogSeeder<Session>({
    publisher: catalog,
    sessions: ctx.sessions,
    append: (session, payload) => { appendPluginRecord(session, XL_EVENTS.catalog, payload) },
    carried: carriesCatalog,
    sessionId: (session) => session.id,
    warn: (message) => { ctx.logger.warn(message) },
  }))
}

/** Inputs the workflow run runtime needs from the host wiring. */
interface WorkflowRunRuntimeInputs {
  readonly ctx: Context
  readonly config: Config
  readonly registry: AgentRegistry
  readonly runner: AgentRunner<Agent>
  readonly workflowsDir: string
  readonly builtInWorkflows?: BuiltInWorkflowCatalog
  readonly runsDir: string
  readonly memoryDir: string
  readonly curator: MemoryCurator<Agent>
  readonly catalog: CatalogPublisher
}

/**
 * The `/workflow run` executor: the initiating session is the run root — it
 * parents every workflow agent and carries the run records in its own
 * journal — and the run reports its outcome back to it as a notice.
 * @param inputs - host services and resolved configuration.
 * @returns the runtime the workflow command hands run requests to.
 */
function createWorkflowRunRuntime(inputs: WorkflowRunRuntimeInputs): WorkflowRunRuntime {
  const { ctx, config, registry, runner, workflowsDir, builtInWorkflows, runsDir, memoryDir, curator, catalog } = inputs
  const limits: WorkflowRunLimits = {
    maxConcurrentNodes: config.maxConcurrentNodes,
    maxSteps: config.maxSteps,
    runTimeoutMs: config.runTimeoutMs,
    scriptTimeoutMs: config.scriptTimeoutMs,
    allowedScriptRuntimes: config.allowedScriptRuntimes,
    // While an ask waits for the user, the run holds all new node starts.
    pauseWhileAsking: config.pauseWhileAsking,
    // The engine truncates preview snapshots to the same budget the wire
    // view applies, so journal and session records never grow past it.
    previewBudgetBytes: config.wirePreviewBytes,
  }
  const describe = (error: unknown): string => error instanceof Error ? error.message : String(error)
  /**
   * Tool nodes the initiating session cannot execute. Checked before a run
   * starts so a misconfigured graph never leaves run records, a journal, or
   * an artifact directory behind only to fail at its first tool node.
   */
  const toolReadinessIssues = (document: WorkflowDocument, initiator: Agent): ToolReadinessIssue[] => toolNodeIssues(document, {
    allowedTools: config.allowedTools,
    visible: (name) => ctx.tools.get(name, initiator) !== undefined,
    // A PTC-presenting scope carries the reserved `run_code` transport, and a
    // direct call to any other tool is rejected there before policy runs.
    ptcOnly: ctx.tools.get(RUN_CODE_NAME, initiator) !== undefined,
  })
  // Live-run registry: run ids to the handles that can abort them. The
  // settle continuation removes each entry, so a settled run never blocks
  // later orphan recovery, and a host restart starts the registry empty —
  // recovery then owns whatever the previous process left behind.
  const liveRuns = new Map<string, { readonly handle: WorkflowRunHandle, readonly runRootSessionId: string }>()
  // Retry and deletion both change one run's durable identity. Serialize
  // them so a retry cannot re-open a run between deletion's live check and rm.
  let mutationTail: Promise<void> = Promise.resolve()
  const serializeMutation = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = mutationTail.then(operation, operation)
    mutationTail = result.then(() => undefined, () => undefined)
    return result
  }
  // Pending-ask registry: one entry per live ask round currently waiting for
  // the run initiator's user. The ask port below registers each round while
  // the user-questions waterfall card waits, so a chat reply in the
  // initiating session (notifyUserMessage) or '/workflow answer' (answerAsk)
  // can resolve the round after the connection-bound card is gone — the
  // ask-waiting record the engine mirrors keeps the round discoverable for
  // as long as it waits.
  const pendingAsks = new Map<string, PendingAskEntry[]>()
  // Structural discovery of the optional host services the recovery pass
  // needs; both are absent in unit tests and in hosts without persistence.
  const sessionPersistence = ctx.get('sessionPersistence') as SessionPersistenceFace | undefined
  const projectionCache = ctx.get('sessionProjectionCache') as ProjectionCacheFace | undefined
  const isLive = (runId: string): boolean => liveRuns.has(runId)
  const warn = (message: string): void => { ctx.logger.warn(message) }
  /**
   * Resolve a stop target: an exact live-run id, then an exact orphaned
   * journal id, then a unique prefix across both. Live and orphaned ids
   * overlap only while a restart's orphans await recovery, so an ambiguous
   * prefix is reported rather than guessed.
   */
  const resolveStopTarget = async (runId: string): Promise<
    | { readonly kind: 'live', readonly runId: string, readonly handle: WorkflowRunHandle }
    | { readonly kind: 'orphan', readonly orphan: OrphanedRun }
    | { readonly kind: 'ambiguous', readonly candidates: readonly string[] }
    | { readonly kind: 'missing' }
  > => {
    const live = liveRuns.get(runId)
    if (live !== undefined) return { kind: 'live', runId, handle: live.handle }
    const orphans = await scanOrphanedRuns(runsDir, { isLive })
    const exact = orphans.find((orphan) => orphan.runId === runId)
    if (exact !== undefined) return { kind: 'orphan', orphan: exact }
    const candidates = [...liveRuns.keys(), ...orphans.map((orphan) => orphan.runId)]
      .filter((id) => id.startsWith(runId))
    if (candidates.length > 1) return { kind: 'ambiguous', candidates }
    if (candidates.length === 1) {
      const id = candidates[0]
      if (id !== undefined) {
        const entry = liveRuns.get(id)
        if (entry !== undefined) return { kind: 'live', runId: id, handle: entry.handle }
        const orphan = orphans.find((candidate) => candidate.runId === id)
        if (orphan !== undefined) return { kind: 'orphan', orphan }
      }
    }
    return { kind: 'missing' }
  }
  /**
   * Launch one engine run under a fresh or re-opened run identity: wire the
   * services, start the engine, and own the post-run continuation. The
   * initiating session is the run root, so every workflow agent is a
   * continuable child of the conversation that started the run. `/workflow
   * run` starts fresh; `/workflow retry` re-enters here with the
   * journal-loaded seed under the same run id, so the engine re-uses the run
   * directory and continues the same journal.
   */
  const launchRun = async (
    initiator: Agent,
    request: {
      readonly document: WorkflowDocument
      readonly inputs: Record<string, string>
      readonly selfNodeId?: string
      readonly runId: string
      readonly resume?: WorkflowResumeSeed
    },
  ): Promise<{ readonly runId: string }> => {
    const runId = request.runId
    const nodeEvents: string[] = []
    // The initiating session is the delegation parent of every workflow
    // child, and children inherit its current model route. It must
    // therefore carry a real LLM route — provider AND model — or each
    // child fails its first step with "has no provider/model". Config
    // overrides win when set and are applied per activation below.
    const currentRoute = initiator.model.current()
    const route = {
      provider: config.runRootProvider ?? currentRoute?.provider ?? initiator.options.provider,
      model: config.runRootModel ?? currentRoute?.model ?? initiator.options.model,
    }
    if (route.provider === undefined || route.provider === '' || route.model === undefined || route.model === '') {
      throw new Error(
        'xl-build: workflow agents have no LLM route. Set the plugin config '
        + 'runRootProvider and runRootModel, or start the run from a session '
        + 'that has a provider/model route.',
      )
    }
    // Fail before writing any record: an unknown adapter id surfaces here
    // as one readable run error instead of one opaque `ended (error)` per
    // workflow node.
    await ctx.llm.resolveModelInfo(route.provider, route.model)
    // The run root is the initiating session itself: no second session is
    // created, so every workflow agent is a continuable child of the very
    // conversation that started the run — its header catalog lists the
    // agents and opens them natively — and the run records live in that
    // conversation's own journal.
    const runRoot = initiator
    // Agents and scripts work in the initiating session's cwd (the process
    // cwd as the fallback).
    const runRootCwd = await realpath(initiator.session.header.cwd ?? process.cwd()).catch(() => process.cwd())
    // The ask relay is structural: this plugin does not depend on the
    // user-questions package, so the service is discovered by name and the
    // ask port is only bound when the host actually provides one. A host
    // without it keeps the legacy pass-through ask behavior.
    const askService = ctx.get('userQuestions') as {
      ask(request: {
        readonly questions: readonly {
          readonly id: string
          readonly question: string
          readonly header?: string
          readonly options?: readonly { readonly label: string, readonly description?: string }[]
        }[]
        readonly agent: unknown
        readonly signal?: AbortSignal
      }): Promise<{ readonly answers: readonly { readonly id: string, readonly selected: readonly string[], readonly custom?: string }[] }>
    } | undefined
    // Script nodes run through `ctx.shell`, whose policy otherwise resolves
    // without a session: deployment-default mode under the host process
    // cwd, which denies writes to the workspace the run targets. Resolve
    // the initiating session's policy once per run — the same precedent
    // the workflow-ptc host follows — so script commands are confined
    // exactly like the session that launched them. Discovery is structural
    // for the same reason as the ask relay: this plugin carries no
    // dependency on the sandbox-policy package.
    const sandboxPolicyService = ctx.get('sandboxPolicy') as {
      resolve(request: { readonly session: unknown }): ShellExecRequest['sandboxPolicy']
    } | undefined
    const scriptSandboxPolicy = sandboxPolicyService?.resolve({ session: initiator.session })
    // Bring the initiating session's catalog up to date, best-effort.
    // Its `xlBuild` fold only sees records appended while the session is
    // live, and the creation seed already gave this session one; this
    // ensure publishes a new record when the registry or the workflow
    // directory changed since, so the composer's `@` popup and the run
    // board's agent list match the run that is about to start instead of
    // waiting for its next model step. Going through `catalog.ensure` keys
    // the publisher's per-session fingerprint, so a later pre-step ensure
    // for the same session cannot append a duplicate.
    try {
      catalog.ensure(initiator.session, (payload) => {
        appendPluginRecord(initiator.session, XL_EVENTS.catalog, payload)
      })
      await ctx.sessions.flush(initiator.session)
    } catch (error) {
      ctx.logger.warn(`xl-build run ${runId}: initiator catalog seed failed: ${describe(error)}`)
    }
    // A configured route (runRootProvider / runRootModel) replaces the one
    // children would otherwise inherit from the initiating session. The
    // agent spec's own model still wins over the override, exactly as it
    // did when a dedicated run-root carried the route.
    const routeOverride = config.runRootProvider !== undefined || config.runRootModel !== undefined
      ? { provider: route.provider, model: route.model }
      : undefined
    const engineRunner: AgentRunner<Agent> = routeOverride === undefined ? runner : {
      start: (input) => runner.start({ ...input, route: routeOverride }),
      disposeAll: () => runner.disposeAll(),
    }
      // Run-scoped store options shared by the parent run and every nested run:
      // only the directory and the run identity differ per run.
      const storeBase = {
        runsDir,
        persistRuns: config.persistRuns,
        sessionId: runRoot.id,
        // Agents and scripts write into the run root's cwd; declared artifact
        // patterns resolve against the same directory.
        cwd: runRootCwd,
        handoff: config.artifactHandoff,
        artifactMaxBytes: config.artifactMaxBytes,
        artifactMaxTotalBytes: config.artifactMaxTotalBytes,
        artifactAttemptHistory: config.artifactAttemptHistory,
        indexMaxBytes: config.artifactIndexMaxBytes,
        keepScratch: config.keepScratch,
      }
      // The draft area templates address as {{run.scratchDir}}. When the runs
      // directory sits outside the run working directory the sandbox would
      // reject writes there, so the root is disabled (one warning) and the
      // template renders empty instead.
      const scratchPath = join(runsDir, runId, 'scratch')
      const scratchInsideOrigin = isPathInside(runRootCwd, scratchPath)
      if (!scratchInsideOrigin) {
        ctx.logger.warn(
          `xl-build run ${runId}: runs directory "${runsDir}" is outside the run working directory "${runRootCwd}"; {{run.scratchDir}} is disabled because the sandbox rejects writes there`,
        )
      }
      const artifacts: RunArtifactStore = createRunArtifactStore({
        ...storeBase,
        runId,
        ...(scratchInsideOrigin ? { scratchDir: scratchPath } : {}),
      })
      // A nested run roots under this run's directory; `segments` is its path
      // relative to the top-level run root and composes per nesting level.
      const artifactsFor = (segments: readonly string[]): RunArtifactStore => {
        const childDir = join(runsDir, runId, ...segments)
        const childScratch = join(childDir, 'scratch')
        return createRunArtifactStore({
          ...storeBase,
          runId: segments.at(-1) ?? runId,
          directory: childDir,
          ...(scratchInsideOrigin ? { scratchDir: childScratch } : {}),
        })
      }
      // The durable-record sink is bound to one run's store: the journal is
      // the only destination that differs per run; the initiating session
      // write stays shared, so the board and the conversation card fold a
      // nested run's records exactly like the parent's.
      const recordFor = (store: RunArtifactStore): WorkflowRecordSink => async (recordName, payload) => {
        if (recordName === XL_EVENTS.nodeEnd) {
          const ended = payload as NodeEndPayload
          nodeEvents.push(`[node ${ended.nodeId}] ${ended.status}`)
        } else if (recordName === XL_EVENTS.nodeError) {
          const failed = payload as NodeErrorPayload
          nodeEvents.push(`[node ${failed.nodeId}] ${failed.class}: ${failed.message}`)
        }
        await store.appendJournal(recordName, payload)
        // The journal is written first, so the run's own durable record
        // never depends on the initiating session's health: a disposed or
        // evicted initiator only costs the live view, never the record.
        try {
          appendPluginRecord(runRoot.session, recordName, payload)
          await ctx.sessions.flush(runRoot.session)
        } catch (error) {
          ctx.logger.warn(`xl-build run ${runId}: initiating session record failed: ${describe(error)}`)
        }
      }
      // Freeze the merged workflow catalog for this run: nested workflow
      // documents resolve from this snapshot, so an edit made while the run
      // executes cannot swap a subworkflow under already-started work.
      builtInWorkflows?.refresh()
      const frozenWorkflows = new Map<string, WorkflowDocument>(
        loadMergedWorkflowCatalog(workflowsDir, builtInWorkflows).entries.flatMap(
          (entry) => entry.status === 'valid' ? [[entry.document.id, entry.document] as const] : [],
        ),
      )
      const services: WorkflowRunServices<Agent> = {
        runner: engineRunner,
        // The initiating session is both the run root and the initiator:
        // workflow agents are its continuable children, so the conversation's
        // header catalog lists them and the chat UI opens them natively.
        parent: runRoot,
        initiatorParent: initiator,
        // Tagged onto the run-start record: the panel maps runId -> this
        // session, both to hide the run once the conversation is archived
        // and to tell a conversation-rooted run from a legacy run-root.
        runRootSessionId: runRoot.session.id,
        // Also tagged onto the run-start record: orphan recovery settles a
        // run in every journal it can read, and this id is the only clue the
        // journal carries (it equals the run-root id for conversation-rooted
        // runs).
        initiatorSessionId: initiator.session.id,
        resolveAgent: (id) => {
          const spec = registry.resolveAgent(id)
          if (spec === undefined) throw new Error(`unknown agent "${id}"`)
          return spec
        },
        record: recordFor(artifacts),
        // The run's journal, manifests, and copies root at <runsDir>/<runId>;
        // nested runs get their own store and sink through these factories.
        artifacts,
        artifactsFor,
        recordFor,
        loadSubworkflow: (id) => {
          const document = frozenWorkflows.get(id)
          if (document === undefined) throw new Error(`workflow "${id}" is not saved in ${workflowsDir}`)
          return document
        },
        runScript: createShellScriptExecutor(ctx.shell, runRootCwd, scriptSandboxPolicy),
        // Tool nodes dispatch through the full registry pipeline, so the
        // initiating agent's scope restrictions, approval policy, and the
        // tool's own timeout wrapper apply exactly as for a model-issued call.
        runTool: async ({ node, args, signal }) => {
          if (!config.allowedTools.includes(node.tool)) {
            const allowed = config.allowedTools.length === 0 ? 'empty' : config.allowedTools.join(', ')
            throw new NodeExecutionError(
              'deterministic',
              `tool "${node.tool}" is not allowed (allowedTools: ${allowed})`,
            )
          }
          const batch = await ctx.tools.execute({
            calls: [{
              type: 'tool-call',
              id: ToolCallId(`xl-tool-${runId}-${node.id}-${randomUUID()}`),
              name: node.tool,
              arguments: JSON.stringify(args),
            }],
            agent: initiator,
            signal,
          })
          const call = batch.results[0]
          if (call === undefined) {
            throw new NodeExecutionError('deterministic', `tool "${node.tool}" returned no result`)
          }
          if (call.result.isError) {
            const failure = classifyToolFailure({
              message: call.result.error.message,
              code: call.result.error.info?.code,
              retryableToolErrors: config.retryableToolErrors,
            })
            throw new NodeExecutionError(failure.errorClass, failure.message)
          }
          return call.result.value
        },
        readMemory: (workflowId) => readMemory(workflowId, {
          memoryDir,
          memoryEnabled: config.memoryEnabled,
          memoryMaxBytes: config.memoryMaxBytes,
        }),
        // Live progress for one agent child, from the sessionStats and
        // turnOutline units the host registers. A host without either unit
        // (or a disposed child) reads undefined and the engine skips live
        // previews for that node. States read through the session-data State
        // Map: the draft lives only in the turnOutline unit's state, never in
        // its client wire view.
        readNodeProgress: (childId) => {
          try {
            const child = ctx.sessions.get(SessionId(childId))
            if (child === undefined) return undefined
            const view = child.readonlyView()
            const stats = sessionStatsProgress(view)
            const outline = turnOutlineDraft(view)
            if (stats === undefined && outline === undefined) return undefined
            return {
              steps: stats?.steps ?? 0,
              llmMs: stats?.llmMs ?? 0,
              draft: outline?.draft ?? '',
            }
          } catch {
            // Best-effort: one bad projection read disables one preview tick.
            return undefined
          }
        },
        // Settled token usage for one agent child, from the tokenUsage unit
        // the host token-meter registers. A host without the unit (or a
        // disposed child) reads undefined and the node-end record simply
        // omits usage for that node.
        readNodeUsage: (childId) => {
          try {
            const child = ctx.sessions.get(SessionId(childId))
            if (child === undefined) return undefined
            return nodeTokenUsage(child.readonlyView())
          } catch {
            // Best-effort: one bad projection read skips this child's usage.
            return undefined
          }
        },
        // The model route one agent child's latest request used, from the
        // modelSelection unit the agent loop registers. A host without the
        // unit (or a child that never reached a model request) reads
        // undefined and the node-end record omits models for that node.
        readNodeModel: (childId) => {
          try {
            const child = ctx.sessions.get(SessionId(childId))
            return child === undefined ? undefined : nodeModelSelection(child.readonlyView())
          } catch {
            // Best-effort: one bad projection read skips this child's model.
            return undefined
          }
        },
        // Interactive ask rounds: an agent node whose structured output asks
        // questions relays them to the initiating session's composer card,
        // waits for the user's answers, and the engine re-runs the node with
        // the answers appended. The initiator is the live root that accepted
        // the /workflow command, which is exactly the agent ask() scopes to.
        // Two channels race while the round waits: the live waterfall card
        // (connection-bound — it disappears once the user switches sessions)
        // and the late-answer channel registered in the pending-ask registry,
        // resolved by a chat reply in the initiating session or
        // '/workflow answer'. Whichever settles first wins; the loser is
        // aborted.
        ...(askService !== undefined ? {
          askUser: (round: AskRoundRequest, signal: AbortSignal): Promise<readonly AgentAskAnswer[]> => {
            let resolveLate!: (answers: readonly AgentAskAnswer[]) => void
            const lateAnswers = new Promise<readonly AgentAskAnswer[]>((resolve) => { resolveLate = resolve })
            const relay = new AbortController()
            const forwardAbort = (): void => { relay.abort(signal.reason) }
            if (signal.aborted) forwardAbort()
            else signal.addEventListener('abort', forwardAbort, { once: true })
            const entries = pendingAsks.get(round.runId) ?? []
            const entry: PendingAskEntry = {
              round,
              initiatorSessionId: initiator.session.id,
              resolve: (answers) => {
                relay.abort(new Error('ask round answered through a late channel'))
                resolveLate(answers)
              },
            }
            entries.push(entry)
            pendingAsks.set(round.runId, entries)
            const removeEntry = (): void => {
              const current = pendingAsks.get(round.runId)
              if (current === undefined) return
              const index = current.indexOf(entry)
              if (index >= 0) current.splice(index, 1)
              if (current.length === 0) pendingAsks.delete(round.runId)
            }
            const relayed = askService.ask({
              questions: round.questions.map((question) => ({
                id: question.id,
                question: question.question,
                ...(question.header !== undefined ? { header: question.header } : {}),
                ...(question.options !== undefined ? { options: [...question.options] } : {}),
              })),
              agent: initiator,
              signal: relay.signal,
            }).then((answer) => answer.answers)
            return Promise.race([relayed, lateAnswers]).finally(() => {
              removeEntry()
              signal.removeEventListener('abort', forwardAbort)
            })
          },
        } : {}),
      }
      const handle = startWorkflowRun<Agent>({
        document: request.document,
        inputs: request.inputs,
        runId,
        ...(request.selfNodeId !== undefined ? { selfNodeId: request.selfNodeId } : {}),
        ...(request.resume !== undefined ? { resume: request.resume } : {}),
        limits,
        services,
      })
      liveRuns.set(runId, { handle, runRootSessionId: runRoot.session.id })
      // The run root is the session the user returns to, so an untitled one
      // takes the workflow's name and the run's short id; a title already
      // there, the user's or an earlier run's, stays.
      titleRunRootSession(
        ctx.get('sessionTitle') as SessionTitleFace | undefined,
        runRoot.session,
        request.document.name,
        runId,
        (message) => ctx.logger.warn(message),
      )
      // The start notice wakes a turn in the initiating session on purpose.
      // DSH treats a session as a blank placeholder until its first turn: the
      // placeholder's title is hidden behind the "new session" label and the
      // next "new session" action reuses it. One cheap turn makes the session
      // visibly occupied by this run; the text asks the model for no reply.
      try {
        initiator.followup(createUserMessage({
          content: [{ type: 'text', text: runStartNoticeText(request.document.id, runId, request.resume !== undefined) }],
          source: { kind: 'xl-build', form: 'notice', summary: `xl-build run ${runId} started` },
        }))
      } catch (error) {
        // A failed notice must not fail the launch: the run is already live.
        ctx.logger.warn(`xl-build run ${runId}: start notice failed: ${describe(error)}`)
      }
      // One contained continuation owns notice delivery and curation.
      // `Agent.followup` is synchronous and can throw on a disposed session
      // and `handle.outcome` can reject: each is contained here so nothing
      // becomes an unhandled rejection.
      const settle = async (): Promise<void> => {
        try {
          const summary = await handle.outcome
          try {
            initiator.followup(createUserMessage({
              content: [{ type: 'text', text: runNoticeText(summary, runsDir) }],
              source: { kind: 'xl-build', form: 'notice', summary: `xl-build run ${summary.outcome}` },
            }))
          } catch (error) {
            // A failed notice must not skip curation.
            ctx.logger.warn(`xl-build run ${summary.runId}: completion notice failed: ${describe(error)}`)
          }
          // Curation is a post-run maintenance pass: it must not change the
          // settled result, and it never rejects by contract.
          await curator.curate({
            runId: summary.runId,
            workflowId: summary.workflowId,
            runDigest: runDigestText(summary, nodeEvents),
            parent: runRoot,
            record: async (payload) => {
              appendPluginRecord(runRoot.session, XL_EVENTS.memoryUpdated, payload)
              await ctx.sessions.flush(runRoot.session)
            },
            resolveCurator: () => registry.resolveAgent(config.memoryCurator),
          })
        } catch (error) {
          ctx.logger.error(`xl-build run post-run continuation failed: ${describe(error)}`)
        } finally {
          liveRuns.delete(runId)
        }
      }
      void settle()
      return { runId: handle.runId }
  }
  return {
    startRun: async ({ document, inputs: runInputs, selfNodeId }, initiator) => {
      const issues = toolReadinessIssues(document, initiator)
      const blocking = issues.filter((issue) => issue.severity === 'error')
      if (blocking.length > 0) {
        throw new Error(`workflow "${document.id}" cannot run: ${blocking.map((issue) => issue.message).join('; ')}`)
      }
      return launchRun(initiator, {
        document,
        inputs: runInputs,
        ...(selfNodeId !== undefined ? { selfNodeId } : {}),
        runId: randomUUID(),
      })
    },
    retryRun: ({ runId }, initiator) => serializeMutation(async (): Promise<WorkflowRetryResult> => {
      /** Resolve the addressed run: exact id, then a unique prefix across every journaled run. */
      const resolveRun = (): { readonly kind: 'resolved', readonly runId: string }
        | { readonly kind: 'ambiguous', readonly candidates: readonly string[] }
        | { readonly kind: 'missing' } => {
        const journaled = (id: string): boolean => existsSync(join(runsDir, id, 'journal.jsonl'))
        if (liveRuns.has(runId) || journaled(runId)) return { kind: 'resolved', runId }
        let dirs: readonly string[] = []
        try {
          dirs = readdirSync(runsDir)
        } catch {
          return { kind: 'missing' }
        }
        const candidates = dirs.filter((dir) => dir.startsWith(runId) && journaled(dir))
        if (candidates.length === 0) return { kind: 'missing' }
        if (candidates.length > 1) return { kind: 'ambiguous', candidates }
        return { kind: 'resolved', runId: candidates[0]! }
      }
      const resolved = resolveRun()
      if (resolved.kind === 'ambiguous') return { kind: 'ambiguous', candidates: resolved.candidates }
      if (resolved.kind === 'missing') return { kind: 'missing' }
      if (liveRuns.has(resolved.runId)) {
        return { kind: 'rejected', reason: `run "${resolved.runId}" is still live; stop it before retrying` }
      }
      const loaded = loadRetryPlan({ runsDir, runId: resolved.runId })
      if (loaded.kind === 'missing') return { kind: 'missing' }
      if (loaded.kind === 'rejected') return { kind: 'rejected', reason: loaded.reason }
      const plan = loaded.plan
      // The saved catalog must still hold the workflow the run executed, byte
      // for byte: a changed definition cannot merge with restored state.
      // Refresh the shipped snapshot first so a recently edited built-in
      // definition is compared in its current form.
      builtInWorkflows?.refresh()
      const { entries } = loadMergedWorkflowCatalog(workflowsDir, builtInWorkflows)
      const found = entries.find(
        (candidate) => candidate.status === 'valid' && candidate.document.id === plan.workflowId,
      )
      if (found?.status !== 'valid') {
        return { kind: 'rejected', reason: `workflow "${plan.workflowId}" is not saved in ${workflowsDir}` }
      }
      const document = found.document
      if (digestOf(JSON.stringify(document)) !== plan.workflowHash) {
        return { kind: 'rejected', reason: `workflow "${plan.workflowId}" changed since run "${resolved.runId}"; start a fresh run instead` }
      }
      const toolIssues = toolReadinessIssues(document, initiator)
      const blocking = toolIssues.filter((issue) => issue.severity === 'error')
      if (blocking.length > 0) {
        return { kind: 'rejected', reason: blocking.map((issue) => issue.message).join('; ') }
      }
      const launched = await launchRun(initiator, {
        document,
        inputs: plan.inputs,
        runId: resolved.runId,
        resume: plan.seed,
      })
      return { kind: 'retried', runId: launched.runId, reusedNodeIds: [...plan.seed.completed.keys()] }
    }),
    stopRun: ({ runId }): Promise<WorkflowStopResult> => serializeMutation(async (): Promise<WorkflowStopResult> => {
      const target = await resolveStopTarget(runId)
      if (target.kind === 'live') {
        target.handle.abort(new Error('run stopped through /workflow stop'))
        return { kind: 'aborted', runId: target.runId }
      }
      if (target.kind === 'orphan') {
        const settled = await settleOrphanedRun(target.orphan, { isLive, sessions: sessionPersistence, projections: projectionCache, warn })
        return settled === undefined ? { kind: 'missing' } : { kind: 'recovered', runId: settled }
      }
      if (target.kind === 'ambiguous') return { kind: 'ambiguous', candidates: target.candidates }
      return { kind: 'missing' }
    }),
    deleteRun: ({ runId }, initiator) => serializeMutation(() => deleteRunRecord({
      runsDir,
      runId,
      initiatorSessionId: initiator.session.id,
      isLive,
      mirror: async (sessionId, resolvedRunId) => {
        const payload = { version: 1 as const, runId: resolvedRunId }
        const live = ctx.sessions.get(SessionId(sessionId))
        if (live !== undefined) {
          appendPluginRecord(live, XL_EVENTS.runDelete, payload)
          await ctx.sessions.flush(live)
          return
        }
        if (sessionPersistence === undefined) throw new Error(`session ${sessionId} is neither live nor available through persistence`)
        try {
          await mirrorToSession(
            sessionId,
            [{ name: XL_EVENTS.runDelete, payload }],
            sessionPersistence,
            projectionCache,
          )
        } catch (error) {
          // A session already erased by the user has no projection left to
          // resurrect. Other failures keep the directory for a safe retry.
          if (error instanceof Error && error.name === 'SessionPersistenceNotFoundError') return
          throw error
        }
      },
    })),
    stopSessionRuns: (sessionId: string): readonly string[] => {
      const aborted: string[] = []
      for (const [runId, entry] of liveRuns) {
        if (entry.runRootSessionId === sessionId) {
          entry.handle.abort(new Error('run stopped because its run-root session (the initiating conversation) was stopped'))
          aborted.push(runId)
        }
      }
      return aborted
    },
    answerAsk: ({ runId, answers }): WorkflowAnswerResult => {
      // Resolve like '/workflow stop': an exact pending id first, then a
      // unique prefix across pending rounds.
      const exact = pendingAsks.get(runId)
      const matches = exact !== undefined ? [runId]
        : [...pendingAsks.keys()].filter((candidate) => candidate.startsWith(runId))
      if (matches.length === 0) return { kind: 'missing' }
      if (matches.length > 1) return { kind: 'ambiguous', candidates: matches }
      const entries = pendingAsks.get(matches[0]!)!
      // Rounds answer in order: with concurrent asks in one run, the first
      // pending round consumes the tokens.
      const entry = entries[0]!
      const parsed = parseAskAnswers(entry.round.questions, answers)
      const missing = missingAskAnswerIds(entry.round.questions, parsed)
      if (missing.length > 0) return { kind: 'incomplete', runId: matches[0]!, missing }
      entry.resolve(parsed)
      return { kind: 'answered', runId: matches[0]! }
    },
    notifyUserMessage: ({ sessionId, text }): readonly string[] => {
      const answered: string[] = []
      // Snapshots: resolving an entry mutates the registry mid-loop.
      for (const [runId, entries] of [...pendingAsks]) {
        for (const entry of [...entries]) {
          if (entry.initiatorSessionId !== sessionId) continue
          const parsed = parseAskReplyText(entry.round.questions, text)
          if (parsed.length > 0 && missingAskAnswerIds(entry.round.questions, parsed).length === 0) {
            entry.resolve(parsed)
            answered.push(runId)
          }
        }
      }
      return answered
    },
    recoverOrphanedRuns: (): Promise<readonly string[]> => serializeMutation(async (): Promise<readonly string[]> => {
      const settled = await settleAllOrphanedRuns(runsDir, { isLive, sessions: sessionPersistence, projections: projectionCache, warn })
      if (settled.length > 0) {
        ctx.logger.warn(`xl-build recovery: settled ${settled.length} orphaned run(s) as cancelled: ${settled.join(', ')}`)
      }
      return settled
    }),
  }
}

/**
 * Register the xl-build host surface: the agent registry, the shared agent
 * runner with its two tools, the `xlBuild` Session projection, and the
 * workflow command backed by the run runtime.
 * @param ctx - host plugin context.
 * @param config - validated plugin configuration.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const builtInAgentsDir = resolveBuiltInAgentsDir()
  const registry = createAgentRegistry(
    ctx,
    config,
    builtInAgentsDir !== undefined ? { dir: builtInAgentsDir } : undefined,
    (message) => ctx.logger.error(message),
  )
  const progress = createAgentProgressTracker()
  ctx.on('subagent/start', progress.onSubagentStart)
  ctx.on('subagent/end', progress.onSubagentEnd)
  ctx.on('session/event', progress.onSessionEvent)
  const runner = createAgentRunner<Agent>(
    ctx.subagents,
    createActivationGate(config.maxConcurrentAgentTools),
    { progressFor: progress.forChild },
  )
  const workflowsDir = resolve(process.cwd(), config.workflowsDir)
  // The shipped workflow directory is a packaging surface: one broken file
  // fails the initial load here instead of silently vanishing from the
  // catalog. Later edits are watched and keep the previous snapshot on error.
  const builtInWorkflowsDir = resolveBuiltInWorkflowsDir()
  const builtInWorkflows = builtInWorkflowsDir === undefined
    ? undefined
    : createBuiltInWorkflowCatalog(builtInWorkflowsDir, {
      onError: (message) => { ctx.logger.warn(message) },
    })
  if (builtInWorkflows !== undefined) {
    ctx.effect(() => () => { builtInWorkflows.dispose() })
  }
  const runsDir = resolve(process.cwd(), config.runsDir)
  const memoryDir = resolve(process.cwd(), config.memoryDir)
  const catalog = createCatalogPublisher({ registry, workflowsDir, ...(builtInWorkflows !== undefined ? { builtInWorkflows } : {}) })
  const curator = createMemoryCurator<Agent>({
    runner,
    curatorId: config.memoryCurator,
    memoryDir,
    memoryEnabled: config.memoryEnabled,
    memoryMaxBytes: config.memoryMaxBytes,
  })
  const runtime = createWorkflowRunRuntime({
    ctx, config, registry, runner, workflowsDir, runsDir, memoryDir, curator, catalog,
    ...(builtInWorkflows !== undefined ? { builtInWorkflows } : {}),
  })
  // A previous host process may have died mid-run: those journals carry a
  // run-start but no run-end, and no engine exists to write one, so the
  // panel and the owning conversations would show them as running forever.
  // Settle them durably as cancelled now; live runs of this process are
  // re-checked at settle time and never touched.
  void runtime.recoverOrphanedRuns().catch((error) => {
    ctx.logger.warn(`xl-build orphan recovery failed: ${error instanceof Error ? error.message : String(error)}`)
  })
  // Stopping or archiving a conversation stops the runs rooted in it: the
  // workspace dispatches 'workspace/session-stop' after writing the archive
  // set, and every live run rooted in that session aborts here so it cannot
  // outlive its own journal owner. The event is not part of this plugin's
  // type scope, so the subscription is structural, like the registry lookup.
  ctx.effect(() => (ctx as unknown as SessionStopEvents).on('workspace/session-stop', ({ sessionId }) => {
    runtime.stopSessionRuns(sessionId)
  }))

  // A user-authored message in a session with pending xl-build asks is
  // offered to every pending round as a late answer: a reply that names a
  // complete option selection resolves the round (see notifyUserMessage),
  // while ordinary conversation never matches. Machine-authored user
  // messages — run notices, question-reply steers — carry other source
  // kinds and are skipped.
  ctx.effect(() => ctx.on('session/event', (session, event) => {
    if (event.type !== 'user/message') return
    const { source, content } = event.data
    if (source.kind !== 'user') return
    const text = typeof content === 'string' ? content
      : content.filter((block): block is { readonly type: 'text', readonly text: string } => block.type === 'text')
        .map((block) => block.text).join('\n')
    if (text === '') return
    runtime.notifyUserMessage({ sessionId: session.id, text })
  }))

  // Specs minus the memory curator: every remaining definition is also
  // registered as a dsh agent preset, so the model can select the role
  // directly through the delegation tool's `agent_preset` parameter.
  const promotableSpecs = (): AgentSpec[] => registry.listAgents().flatMap((entry) => entry.status === 'valid' && entry.spec.id !== config.memoryCurator
    ? [entry.spec]
    : [])
  const presetReconciler = createPresetReconciler({
    registrar: ctx.agentPresets,
    prefix: config.presetIdPrefix,
    logError: (message) => ctx.logger.error(message),
    logWarn: (message) => ctx.logger.warn(message),
    mountDelegationTool: (presetIds) => {
      const fiber = ctx.plugin(subagentTool, {
        provider: 'spawn',
        toolName: 'xl_subagent',
        allowedAgentPresets: [...presetIds],
      })
      return () => fiber.dispose()
    },
  })
  presetReconciler.reconcile(promotableSpecs())
  ctx.effect(() => registry.onChange(() => presetReconciler.reconcile(promotableSpecs())))
  ctx.effect(() => () => presetReconciler.dispose())
  ctx.effect(() => () => curator.dispose())

  // Awaiting the registration is the modern pattern every in-repo plugin
  // uses: the loader holds the plugin's readiness on it, and the owning
  // fiber releases the unit when the plugin unloads.
  await ctx.sessionProjections.register(createXlBuildProjection(config))
  // The creation seed and the step handler below share one publisher, so the
  // first step adds no duplicate record for a catalog that has not changed.
  seedCatalogForNewSessions(ctx, catalog)
  ctx.effect(() => {
    const dispose = ctx.tools.register(createAgentListTool(registry))
    return () => dispose()
  })
  ctx.effect(() => {
    const dispose = ctx.tools.register(createAgentRunTool({ registry, runner }))
    return () => dispose()
  })
  ctx.effect(() => ctx.commands.register(createWorkflowCommand({
    workflowsDir, runtime, allowedTools: config.allowedTools, artifactHandoff: config.artifactHandoff,
    ...(builtInWorkflows !== undefined ? { builtInWorkflows } : {}),
  })))
  ctx.effect(() => ctx.on('agent/pre-step', createMentionStepHandler<Agent>({
    mentionAgents: () => registry.listAgents().flatMap((entry) => entry.status === 'valid'
      ? [{ id: entry.spec.id, name: entry.spec.name }]
      : []),
    onStep: ({ agent }) => {
      catalog.ensure(agent.session, (payload) => {
        appendPluginRecord(agent.session, XL_EVENTS.catalog, payload)
      })
    },
    recorder: ({ agent }) => ({
      sessionKey: agent.session,
      resolved: (payload) => { appendPluginRecord(agent.session, XL_EVENTS.mentionResolved, payload) },
      unresolved: (payload) => { appendPluginRecord(agent.session, XL_EVENTS.mentionUnresolved, payload) },
    }),
  })))
  ctx.effect(() => () => runner.disposeAll())

  // The file viewer's edit mode saves through one version-guarded Host route.
  // It needs the filesystem, sandbox policy and web server services, which only
  // a Host that serves the web client provides, so the wiring is optional.
  ctx.inject(['fs', 'webServer', 'sandboxPolicy'], (scope) => {
    scope.effect(() => registerWriteRoute(scope, { maxBytes: config.fileViewWriteMaxBytes }), 'xl-build: file-view write route')
    // The catalog page's agent editor reads and writes the definition files
    // the registry loaded; the paths never come from the client.
    scope.effect(() => registerAgentYmlRoutes(ctx, { registry }), 'xl-build: agent yml routes')
  })
}
