/**
 * Mount the xl-build panel surfaces on the Web client: the \`xl-build\` locale
 * namespace, the \`@\` trigger source that offers the agents the host published
 * into this session's \`xlBuild\` projection, the main run-board panel, and the
 * sidebar navigation row. The board embeds a retained session's native
 * conversation in a column beside the pages through the session-scoped
 \`xl-build.conversation\` child slot; the run card still hands a
 * session to the ws-side sidebar conversation: the shared action returns the
 * center column to the conversation view first, which the sidebar companion
 * needs.
 *
 * Artifact links open inside the board: the panel's artifact column retains
 * the Session the address names and embeds this plugin's own file viewer (the
 * `xl-build.file-view` Component Factory, mounted by applyViewer) beside the
 * pages, so the board keeps the center column.
 *
 * It also opens the ws-side optional-services scope from apply: the
 * workspace picker tab and the side conversations it opens in the right
 * sidebar. That scope waits for the resources and sidebarRightTabs services
 * on its own, so a host without them keeps the run board whole.
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { SessionReference } from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { XlBuildIcon } from './XlBuildIcon.tsx'
import { registerAskSubmitter, unregisterAskSubmitter } from './ask-submit.ts'
import { NS, en, zh, type XlBuildKey } from './locales.ts'
import { CATALOG_PROJECTION_KEY, catalogAgentsFromProjection, createMentionSource } from './mention.ts'
import type { WorkspacesFace } from './shared/workspaces.ts'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import { xlBuildRunDefinition } from './run-card/definition.ts'
import { XlBuildRunCard } from './run-card/XlBuildRunCard.tsx'
import { XlBuildConversationSlotPanel } from './panel/ConversationColumn.tsx'
import { deliverConversationQuote } from './panel/simQuote.ts'
import { WorkflowPanel, type XlBuildInjected } from './panel/WorkflowPanel.tsx'
import { parseXlBuildView, type WireSource, type XlBuildView, type XlBuildWire } from './wire.ts'
import { registerWsSide, WS_SIDE_INJECT } from './wsside/mount.ts'
import { applyViewer } from './viewer/index.ts'
import type { SimulationPanelRemote } from './sim-remote.ts'

/** The main-panel key the sidebar row navigates to. */
export const PANEL_ID = 'xl-build' as MainPanelId

declare module '@deepseek-ai/dsh-api-session-controller/client' {
  interface SessionReferenceSourceMap {
    /** Short-lived reference held while quoting a Sim log excerpt into a Session composer. */
    xlBuildSimQuote: unknown
  }
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** xl-build panel copy. */
    'xl-build': XlBuildKey
  }
}

/** Client services the xl-build UI injects. */
export const inject = ['locale', 'sessions', 'slots', 'inputTriggers', 'uiConversation', 'conversation', 'sidebarRight', 'workspaces', 'remote', 'remote.workspaceFiles', 'remote.directoryPicker', 'resources']

/** Sidebar row order: agent-multi occupies 30, builtins stay clear of both. */
const PANEL_ORDER = 40

/** List re-pull cadence: run records checkpoint on a write-behind, so a
 * session the client never opened needs a fresh list to surface its values. */
const LIST_REFRESH_INTERVAL_MS = 5000

/**
 * The panel's data source: the merged \`xlBuild\` views of every listed
 * session (a run's records live in that run's own session, which the
 * client usually has not opened): the newest catalog plus every run
 * keyed by runId, refreshed when the session list changes, a
 * contributing session's projection re-emits, or the list poll lands.
 * Unparsable or absent values degrade to no view.
 * @param ctx - browser services.
 * @param workspaces - the workspaces face, when the host provides one; it owns
 * the archive filter the wire applies and the session-archive command.
 * @returns an observable wire for the panel's useSyncExternalStore.
 */
function createWireSource(ctx: ClientContext, workspaces: WorkspacesFace | undefined): WireSource {
  const listeners = new Set<() => void>()
  let stopList: (() => void) | undefined
  let stopArchived: (() => void) | undefined
  let stopFaces: (() => void)[] = []
  let boundIds: readonly SessionId[] = []
  let pollTimer: ReturnType<typeof setInterval> | undefined
  // Invalidates an in-flight list refresh when the last subscriber leaves;
  // a later subscription must never inherit that older async continuation.
  let generation = 0
  let cached: XlBuildWire = { view: undefined }
  // Per-session parse caches keep each contributing view ref-stable, which
  // the merged view's ref stability, and useSyncExternalStore, depend on.
  const viewCache = new Map<SessionId, { rawRef: unknown, view: XlBuildView | undefined }>()
  let mergeInputs: readonly XlBuildView[] | undefined
  let mergeArchived: ReadonlySet<string> | undefined
  let mergeWire: XlBuildWire | undefined
  // Owner-map memo inputs and result: recomputed only when the contributing
  // sessions, their views, or their blank flags actually change.
  let ownerInputs: { ids: readonly SessionId[], views: readonly XlBuildView[], blanks: readonly (boolean | undefined)[] } | undefined
  let ownerResult: ReadonlyMap<string, SessionId> | undefined
  // Archive-set memo: keyed on the snapshot array identity, which the client
  // model keeps stable between frames.
  let archivedRef: readonly string[] | undefined
  let archivedSet: ReadonlySet<string> | undefined

  /**
   * Map every run to the session that owns its journal. A run whose
   * run-start record carries a session id maps to it directly — mirror
   * copies in the initiating session keep the same tag, so every carrier
   * agrees on the owner. Untagged legacy runs fall back to attribution by
   * carriage: a unique carrier is the run-root (mirrors post-date those
   * records), and among several carriers the blank (dormant) one wins,
   * since mirrors sit in turn-bearing initiators. Runs with neither tag
   * nor resolvable carrier get no owner, and their delete control stays
   * hidden rather than deleting the wrong session.
   * @param ids - contributing session ids, aligned with the views.
   * @param views - parsed per-session views.
   * @param blanks - each session's list blank flag, aligned with the ids.
   * @returns run id to run-root session id; ref-stable across unchanged reads.
   */
  const ownersFor = (
    ids: readonly SessionId[],
    views: readonly XlBuildView[],
    blanks: readonly (boolean | undefined)[],
  ): ReadonlyMap<string, SessionId> => {
    if (ownerInputs !== undefined
      && ownerInputs.ids.length === ids.length
      && ownerInputs.ids.every((id, index) => id === ids[index])
      && ownerInputs.views.length === views.length
      && ownerInputs.views.every((view, index) => view === views[index])
      && ownerInputs.blanks.length === blanks.length
      && ownerInputs.blanks.every((blank, index) => blank === blanks[index])
      && ownerResult !== undefined) {
      return ownerResult
    }
    const owners = new Map<string, SessionId>()
    // Legacy runs (pre-tag records): run id to the carrier sessions.
    const carriers = new Map<string, SessionId[]>()
    for (let index = 0; index < ids.length; index += 1) {
      for (const run of views[index]?.runs ?? []) {
        if (run.sessionId !== undefined) {
          owners.set(run.runId, run.sessionId as SessionId)
          continue
        }
        const carrier = ids[index] as SessionId
        const list = carriers.get(run.runId)
        if (list === undefined) carriers.set(run.runId, [carrier])
        else if (!list.includes(carrier)) list.push(carrier)
      }
    }
    for (const [runId, list] of carriers) {
      const sole = list.length === 1 ? list[0] : undefined
      if (sole !== undefined) {
        owners.set(runId, sole)
        continue
      }
      // Several carriers without a tag: prefer the unique blank one — the
      // dormant run-root — and leave ambiguous cases unowned on purpose.
      const blank = list.filter((carrier) => blanks[ids.indexOf(carrier)] === true)
      const owner = blank.length === 1 ? blank[0] : undefined
      if (owner !== undefined) owners.set(runId, owner)
    }
    ownerInputs = { ids, views, blanks }
    ownerResult = owners
    return owners
  }

  /** Shared empty archive set: keeps the absent-face case ref-stable. */
  const EMPTY_ARCHIVED: ReadonlySet<string> = new Set<string>()

  /**
   * Current registry-global archive set as a lookup set; empty when the
   * workspaces face is absent or its snapshot has not landed an archive set.
   * @returns the archived session ids, ref-stable across unchanged reads.
   */
  const archivedFor = (): ReadonlySet<string> => {
    const ids = workspaces?.list.getSnapshot().archivedSessionIds
    if (ids === undefined) {
      archivedRef = undefined
      archivedSet = EMPTY_ARCHIVED
      return EMPTY_ARCHIVED
    }
    if (ids === archivedRef && archivedSet !== undefined) return archivedSet
    const set = new Set<string>(ids)
    archivedRef = ids
    archivedSet = set
    return set
  }

  const viewFor = (id: SessionId, raw: unknown): XlBuildView | undefined => {
    const entry = viewCache.get(id)
    if (entry !== undefined && entry.rawRef === raw) return entry.view
    const view = parseXlBuildView(raw)
    viewCache.set(id, { rawRef: raw, view })
    return view
  }

  /**
   * Merge the contributing views: the newest non-empty catalog plus every
   * run keyed by runId, dropping runs whose run-root owner session is
   * archived — deletion
   * is archiving, and the archived set covers owner and mirror copies alike
   * through the shared run-owner map.
   * @param views - parsed per-session views in recency order.
   * @param owners - run id to run-root session id.
   * @param archived - registry-global archived session ids.
   * @returns the merged wire; ref-stable across unchanged inputs.
   */
  const wireFor = (
    views: readonly XlBuildView[],
    owners: ReadonlyMap<string, SessionId>,
    archived: ReadonlySet<string>,
  ): XlBuildWire => {
    if (views.length === 0) return { view: undefined }
    if (mergeWire !== undefined && mergeInputs !== undefined && mergeArchived !== undefined
      && mergeInputs.length === views.length
      && mergeInputs.every((view, index) => view === views[index])
      && mergeWire.runOwners === owners
      && mergeArchived === archived) {
      return mergeWire
    }
    const seen = new Set<string>()
    const runs: XlBuildView['runs'] = []
    const indexOf = new Map<string, number>()
    for (const view of views) {
      for (const run of view.runs) {
        if (seen.has(run.runId)) {
          // Between copies of one run, a settled fold outranks a running one.
          // The engine mirrors the record stream to the initiating
          // conversation live, but a run settled by orphan recovery (the
          // engine died mid-run) leaves that mirror folded on 'running'
          // forever while the run-root's copy carries the settlement — and
          // the initiator is the more recently updated session, so a plain
          // first-hit-wins dedupe would let the stale mirror win the merged
          // view. Recency still decides between equal statuses.
          const index = indexOf.get(run.runId)
          const held = index === undefined ? undefined : runs[index]
          if (held !== undefined && held.status === 'running' && run.status !== 'running') {
            if (index !== undefined) runs[index] = run
          }
          continue
        }
        seen.add(run.runId)
        const owner = owners.get(run.runId)
        if (owner !== undefined && archived.has(owner)) continue
        indexOf.set(run.runId, runs.length)
        runs.push(run)
      }
    }
    // The catalog follows the newest view that actually carries one: the
    // GUI retains reusable blank sessions that always sit at the top of the
    // recency order, and every session seeds an empty xlBuild view at
    // creation — a blank winner must not blank out the real catalog.
    const withCatalog = views.find((view) =>
      view.catalog.agents.length + view.catalog.workflows.length > 0)
    const catalogSource = withCatalog ?? views[0]
    if (catalogSource === undefined) return { view: undefined }
    mergeInputs = views
    mergeArchived = archived
    // Simulation is a global Remote snapshot, never a per-session projection
    // merge. Keep the legacy wire slot empty so archive/session recency cannot
    // filter, mirror, or attach ownership to projects, jobs, or checks.
    mergeWire = { view: { catalog: catalogSource.catalog, runs, sim: { projects: [], jobs: [], checks: {} } }, runOwners: owners }
    return mergeWire
  }

  /** Latest session first; a retained binding's live face wins over the list baseline. */
  const read = (): { readonly wire: XlBuildWire, readonly sourceIds: readonly SessionId[] } => {
    const list = ctx.sessions.list.getSnapshot()
    const candidates = [...list.ids].sort((left, right) =>
      (list.byId[right]?.updatedAt ?? 0) - (list.byId[left]?.updatedAt ?? 0))
    const views: XlBuildView[] = []
    const sourceIds: SessionId[] = []
    for (const id of candidates) {
      const face = ctx.sessions.binding(id)?.session.projections.faceOf(CATALOG_PROJECTION_KEY)
      let view = face !== undefined ? viewFor(id, face.getSnapshot()) : undefined
      if (view === undefined) {
        const cell = list.projectionsBySession[id]
        // A list-carried projection block is legitimate final-state data:
        // the host writes a durable cache checkpoint when a run session
        // detaches, and the client lands it without ever flipping the
        // per-session load state away from idle. Accept any cell whose
        // values actually carry the key; absent values degrade as before.
        if (cell !== undefined
          && (cell.state === 'ready' || cell.values[CATALOG_PROJECTION_KEY] !== undefined)) {
          view = viewFor(id, cell.values[CATALOG_PROJECTION_KEY])
        }
      }
      if (view === undefined) continue
      views.push(view)
      sourceIds.push(id)
    }
    if (viewCache.size > candidates.length) {
      const listed = new Set<SessionId>(candidates)
      for (const id of viewCache.keys()) {
        if (!listed.has(id)) viewCache.delete(id)
      }
    }
    const blanks = sourceIds.map((id) => list.byId[id]?.blank)
    return { wire: wireFor(views, ownersFor(sourceIds, views, blanks), archivedFor()), sourceIds }
  }

  /** Point live projection faces at every session the wire now reads. */
  const bindFaces = (sourceIds: readonly SessionId[]): void => {
    if (sourceIds.length === boundIds.length && sourceIds.every((id, index) => id === boundIds[index])) return
    for (const stop of stopFaces) stop()
    stopFaces = []
    boundIds = sourceIds
    for (const id of sourceIds) {
      const face = ctx.sessions.binding(id)?.session.projections.faceOf(CATALOG_PROJECTION_KEY)
      const stop = face?.subscribe(() => applyNext(read(), true))
      if (stop !== undefined) stopFaces.push(stop)
    }
  }

  const applyNext = (next: { readonly wire: XlBuildWire, readonly sourceIds: readonly SessionId[] }, notify: boolean): void => {
    bindFaces(next.sourceIds)
    if (next.wire.view !== cached.view) {
      cached = next.wire
      if (notify) for (const listener of [...listeners]) listener()
    }
  }

  // Runs record into sessions the client never opens; their projection
  // rows surface only through a fresh list. The poll is advisory and
  // fire-and-catch: an offline or transient failure just waits one cycle.
  const refreshSessions = typeof ctx.sessions.refresh === 'function'
    ? async (): Promise<void> => {
        const ticket = generation
        try {
          await ctx.sessions.refresh()
          if (ticket !== generation || listeners.size === 0) return
          applyNext(read(), true)
        } catch {
          // offline or transient: the next poll retries
        }
      }
    : undefined

  return {
    getSnapshot: () => {
      // Pure read for useSyncExternalStore: no binding, subscription, or
      // notification; the cached object stays ref-stable while the view is.
      const next = read()
      if (next.wire.view !== cached.view) cached = next.wire
      return cached
    },
    subscribe: (listener) => {
      listeners.add(listener)
      if (listeners.size === 1) {
        generation += 1
        stopList = ctx.sessions.list.subscribe(() => applyNext(read(), true))
        // The archive set lives in the workspaces snapshot; a delete lands
        // there before any session-list row moves, so this subscription is
        // what drops the archived run from the merged wire.
        stopArchived = workspaces?.list.subscribe?.(() => applyNext(read(), true))
        if (refreshSessions !== undefined) {
          pollTimer = setInterval(() => { void refreshSessions() }, LIST_REFRESH_INTERVAL_MS)
        }
        applyNext(read(), false)
      }
      return () => {
        listeners.delete(listener)
        if (listeners.size === 0) {
          generation += 1
          stopList?.()
          stopList = undefined
          stopArchived?.()
          stopArchived = undefined
          if (pollTimer !== undefined) {
            clearInterval(pollTimer)
            pollTimer = undefined
          }
          for (const stop of stopFaces) stop()
          stopFaces = []
          boundIds = []
        }
      }
    },
  }
}

/**
 * Read one session's \`xlBuild\` projection value, when its scope is retained.
 * @param ctx - browser services.
 * @param sessionId - the session owning the composer.
 * @returns the raw projection value, or undefined while the scope or key is absent.
 */
function readCatalog(ctx: ClientContext, sessionId: SessionId): unknown {
  const binding = ctx.sessions.binding(sessionId)
  return binding?.session.projections.faceOf(CATALOG_PROJECTION_KEY).getSnapshot()
}

/**
 * Register the run card's ask-answer submitter: one slash-command admission
 * into the session whose conversation shows the card (usually the initiating
 * session, which also carries the mirrored records). The composed
 * `/workflow answer` line runs through the command channel, not the chat
 * pipeline, so answering an ask never starts an LLM turn: the host executes
 * the command and the engine resolves the pending round directly. The retained
 * binding exists exactly while that session is live in the client, so a
 * detached session resolves false and the card falls back to its command
 * hint. An unmatched line (a host without the command registered) also
 * resolves false for the same fallback.
 * @param ctx - browser services.
 */
function registerAskSubmit(ctx: ClientContext): void {
  const submit = async (sessionId: SessionId, text: string): Promise<boolean> => {
    const binding = ctx.sessions.binding(sessionId)
    if (binding === undefined) return false
    const result = await binding.session.command(text)
    return result.ok && result.value.matched
  }
  registerAskSubmitter(submit)
  ctx.effect(() => () => unregisterAskSubmitter(submit), 'client-ui-xl-build: ask submitter')
}

/**
 * Register the localized xl-build surfaces.
 * @param ctx - browser services.
 */
function registerUi(ctx: ClientContext): void {
  // Generated Typert namespaces live in a sibling fiber below the API
  // gateway. Resolve the composed key through reflection; ancestor-only
  // injection of `remote.xlBuildSimulation` would never see this mount.
  const xlBuildSimulation = ctx.reflect.get('remote.xlBuildSimulation') as
    | SimulationPanelRemote['xlBuildSimulation']
    | undefined
  if (xlBuildSimulation === undefined) {
    throw new Error('remote.xlBuildSimulation namespace is not mounted')
  }
  registerAskSubmit(ctx)
  applyViewer(ctx)
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'client-ui-xl-build: dictionaries')
  const t = ctx.locale.bind(NS)
  ctx.effect(() => ctx.inputTriggers.registerSource(createMentionSource({
    agentsFor: (sessionId) => catalogAgentsFromProjection(readCatalog(ctx, sessionId)),
    section: () => t('mentionSection'),
  })), 'client-ui-xl-build: @ source')
  const workspaces = ctx.get('workspaces') as WorkspacesFace | undefined
  const wire = createWireSource(ctx, workspaces)
  // The artifact column retains the file's Session the same way, without a
  // facet: the embedded viewer reads through the workspace-files Remote, which
  // resolves the path against the Session's workspace, so a live scope is all
  // it needs.
  const retainArtifactSession = (sessionId: SessionId): SessionReference =>
    ctx.sessions.retain(sessionId, { source: 'xlBuildArtifact' })
  // The panel's chat column retains its bound run-owner session directly in
  // the client: the column owns exactly one reference for as long as it is
  // mounted, so the embedded conversation keeps streaming while the board
  // holds the center column, and the session settles back down on close.
  // The conversation facet is what makes the client fold the session's event
  // window into a conversation at all: a reference without it only opens the
  // history, so the embedded view would render an empty timeline.
  const retainConversation = (sessionId: SessionId): SessionReference =>
    ctx.sessions.retain(sessionId, { source: 'xlBuildConversation', facets: { conversation: true } })
  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: PANEL_ID,
    locale: NS,
    children: { 'xl-build.conversation': { kind: 'single', scope: 'session' } },
    inject: () => ({
      wire,
      retainArtifactSession,
      retainConversation,
      // The column's session management: the session client backs the
      // picker's list, create, and catalogue refresh; the workspaces face
      // scopes the picker to the bound session's workspace.
      sessions: ctx.sessions,
      workspaces,
      // Runs/artifacts keep their existing Session clients above. Files/Sim
      // use only the project-scoped simulation and directory-picker Remotes.
      remote: {
        xlBuildSimulation,
        directoryPicker: ctx.remote.directoryPicker,
      } satisfies SimulationPanelRemote,
      openResource: (address, line) => {
        ctx.sidebarRight.openResource(address, line === undefined ? undefined : { params: { line } })
      },
      // Sim log quoting rides the host's own composer channel: a short-lived
      // retained binding resolves the target Session's input facade, the quote
      // inserts through insertQuote (the native quote path), and the reference
      // releases immediately — the conversation column holds the live one.
      quoteConversation: (request) => {
        const reference = ctx.sessions.retain(request.sessionId, {
          source: 'xlBuildSimQuote',
          facets: { conversation: true },
        })
        try {
          return deliverConversationQuote({ input: ctx.conversation.input.for(reference.binding.ctx) }, request)
        } finally {
          reference.release()
        }
      },
      // Deletion is archiving: the durable archive set hides the run's owner
      // session (and the run itself through the wire's owner filter) while
      // stopping any work it still has in flight — the owner is a legacy
      // run's separate run-root or the conversation that roots the run.
      archiveRunSession: (sessionId: SessionId) => {
        if (workspaces?.archiveSession === undefined) {
          return Promise.reject(new Error('xl-build: workspaces service is unavailable'))
        }
        return workspaces.archiveSession(sessionId, { stopActivity: true })
      },
    }) satisfies XlBuildInjected,
  }, WorkflowPanel))
  // The session-scoped child the board declares above: the host hands its
  // standard session props plus the render factories, and the panel pins the
  // Conversation to its embedded variant with the chat view fixed.
  ctx.effect(() => ctx.slots.inject('xl-build.conversation', () => ctx.slots.register({
    name: 'xl-build.conversation',
  }, XlBuildConversationSlotPanel)), 'client-ui-xl-build: conversation slot')
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist',
    id: PANEL_ID,
    order: PANEL_ORDER,
    locale: NS,
    label: () => t('panel'),
  }, XlBuildIcon))
  ctx.effect(() => ctx.uiConversation.events.register(xlBuildRunDefinition), 'client-ui-xl-build: run card definition')
  ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({
    name: 'conversation.chat.node',
    key: 'xl-build-run',
    locale: NS,
  }, XlBuildRunCard))
}

/**
 * Mount the xl-build client UI.
 * @param ctx - browser services.
 * @returns disposer withdrawing every surface this mount registered.
 */
export async function apply(ctx: ClientContext): Promise<() => Promise<void>> {
  // The ws-side surfaces sit on their own optional-services scope: it waits
  // for the resources and sidebarRightTabs services without holding this
  // mount back, and a host without them degrades to no side conversations
  // while the run board keeps working. The nested fiber is never awaited
  // here; it is disposed with this plugin's fiber, like ui-subagent's scope.
  ctx.inject(WS_SIDE_INJECT, (wsCtx) => registerWsSide(wsCtx))
  const ui = await ctx.inject(inject, (uiCtx) => registerUi(uiCtx))
  return () => ui.dispose()
}
