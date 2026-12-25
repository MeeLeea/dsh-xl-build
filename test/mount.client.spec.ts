/** The xl-build client surfaces — dictionaries, the `@` source, panel slots — follow plugin disposal. */
import { Context, Service } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import { submitAskText } from '../src/client/ask-submit.ts'
import { apply as mountClient, inject } from '../src/client/index.ts'
import { zh } from '../src/client/locales.ts'
import { XlBuildIcon } from '../src/client/XlBuildIcon.tsx'
import { XlBuildConversationSlotPanel } from '../src/client/panel/ConversationColumn.tsx'
import { WorkflowPanel, type XlBuildInjected } from '../src/client/panel/WorkflowPanel.tsx'
import { XlBuildRunCard } from '../src/client/run-card/XlBuildRunCard.tsx'
import { xlBuildRunDefinition } from '../src/client/run-card/definition.ts'

// The file viewer registers its own factories and has its own spec; the mount
// specs stub it and only assert that mounting the client reaches it.
vi.mock('../src/client/viewer/index.ts', () => ({ applyViewer: vi.fn() }))

/**
 * Resolve a possibly-thunked list label at read time — the same semantics the
 * ui-slots runtime applies to `options.label` (`resolveSlotLabel`); inlined
 * here because that value lives in the module-table `/client` runtime, which
 * a plain vitest import cannot load.
 */
function resolveSlotLabel(label: string | (() => string) | undefined): string | undefined {
  return typeof label === 'function' ? label() : label
}

// The npm primitives bundle pulls undeclared third-party deps that fail in
// node; the icon never renders here, so a stub suffices.
vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  IconPlanOutlineRegular: () => null,
  DisclosureRow: (props: Record<string, unknown>) => null,
  StateDot: (props: Record<string, unknown>) => null,
}))

type Dict = Record<string, string>

/** The projection value the fixture session publishes under `xlBuild`. */
const CATALOG = {
  catalog: {
    agents: [{ id: 'reviewer', name: 'Reviewer', description: 'Reviews a diff.', prompt: '## Role\nYou review diffs.' }],
    workflows: [],
  },
  runs: [],
}

/** Minimal locale service: stores dictionaries, resolves keys from zh, reports presence. */
class FakeLocale extends Service {
  private readonly dicts = new Map<string, { zh: Dict, en: Dict }>()

  constructor(ctx: Context) {
    super(ctx, 'locale')
  }

  register(ns: string, dict: { zh: Dict, en: Dict }): () => void {
    this.dicts.set(ns, dict)
    return () => { this.dicts.delete(ns) }
  }

  bind(ns: string): (key: string) => string {
    return (key) => this.dicts.get(ns)?.zh[key] ?? key
  }

  has(ns: string): boolean {
    return this.dicts.has(ns)
  }
}

/** Baseline session-list snapshot the wire source reads. */
const LIST_STATE = {
  ids: ['session-1'],
  byId: { 'session-1': { updatedAt: 1, blank: false } },
  phase: 'ready',
  projectionsBySession: {},
}

// A completed run session the client never opened: no retained binding,
// and its `xlBuild` values arrived via a list-carried cached block, so the
// per-session cell state stays 'idle' while the values are final-state data.
const CACHED_RUN = {
  catalog: { agents: [], workflows: [] },
  runs: [{
    runId: 'run-done',
    workflowId: 'wf',
    status: 'completed',
    nodes: [],
    edges: [],
    artifacts: [],
  }],
}
const LIST_WITH_CACHED_RUN = {
  ids: ['session-1', 'session-run'],
  byId: { 'session-1': { updatedAt: 1, blank: false }, 'session-run': { updatedAt: 2, blank: true } },
  phase: 'ready',
  projectionsBySession: {
    'session-run': { values: { xlBuild: CACHED_RUN }, state: 'idle', error: null },
  },
}

// A tagged run (run-start recorded its run-root session id) mirrored into the
// initiating session: two non-blank carriers, owner known only by the tag.
const TAGGED_RUN = {
  catalog: { agents: [], workflows: [] },
  runs: [{
    runId: 'run-done',
    workflowId: 'wf',
    sessionId: 'session-run-root',
    status: 'completed',
    nodes: [],
    edges: [],
    artifacts: [],
  }],
}
const LIST_WITH_TAGGED_MIRROR = {
  ids: ['session-mirror', 'session-cold'],
  byId: { 'session-mirror': { updatedAt: 3, blank: false }, 'session-cold': { updatedAt: 2, blank: false } },
  phase: 'ready',
  projectionsBySession: {
    'session-mirror': { values: { xlBuild: TAGGED_RUN }, state: 'idle', error: null },
    'session-cold': { values: { xlBuild: TAGGED_RUN }, state: 'idle', error: null },
  },
}

// An orphan-settled run: the run-root's fold settled to cancelled while the
// initiating session's mirrored copy is still folded on running — and that
// initiator is the more recently updated session, so a first-hit-wins dedupe
// would let the stale mirror win the merged view.
const SETTLED_RUN_ROOT_VIEW = {
  catalog: { agents: [], workflows: [] },
  runs: [{
    runId: 'run-stale',
    workflowId: 'wf',
    sessionId: 'session-run-root',
    status: 'cancelled',
    nodes: [],
    edges: [],
    artifacts: [],
    totalDurationMs: 1000,
  }],
}
const RUNNING_INITIATOR_VIEW = {
  catalog: { agents: [], workflows: [] },
  runs: [{
    runId: 'run-stale',
    workflowId: 'wf',
    sessionId: 'session-run-root',
    status: 'running',
    nodes: [],
    edges: [],
    artifacts: [],
  }],
}
const LIST_WITH_STALE_MIRROR = {
  ids: ['session-initiator', 'session-run-root'],
  byId: { 'session-initiator': { updatedAt: 3, blank: false }, 'session-run-root': { updatedAt: 2, blank: false } },
  phase: 'ready',
  projectionsBySession: {
    'session-initiator': { values: { xlBuild: RUNNING_INITIATOR_VIEW }, state: 'idle', error: null },
    'session-run-root': { values: { xlBuild: SETTLED_RUN_ROOT_VIEW }, state: 'idle', error: null },
  },
}
const TOMBSTONED_VIEW = {
  catalog: { agents: [], workflows: [] },
  runs: [],
  deletedRunIds: ['run-done'],
}
const LIST_WITH_DELETED_MIRROR = {
  ids: ['session-stale', 'session-tombstone'],
  byId: { 'session-stale': { updatedAt: 4, blank: false }, 'session-tombstone': { updatedAt: 3, blank: false } },
  phase: 'ready',
  projectionsBySession: {
    'session-stale': { values: { xlBuild: CACHED_RUN }, state: 'idle', error: null },
    'session-tombstone': { values: { xlBuild: TOMBSTONED_VIEW }, state: 'idle', error: null },
  },
}
type ListState = typeof LIST_STATE | typeof LIST_WITH_CACHED_RUN | typeof LIST_WITH_TAGGED_MIRROR | typeof LIST_WITH_STALE_MIRROR | typeof LIST_WITH_DELETED_MIRROR

/** Minimal session wire face: one retained session whose `xlBuild` projection is published. */
class FakeSessions extends Service {
  /** Live face subscription, recorded so the spec can tell reads from binding. */
  readonly faceSubscribe = vi.fn<() => () => void>(() => () => {})

  /** Command lines admitted through the session's command channel. */
  readonly commandCalls: string[] = []

  /** Whether the next command admission matches a registered command. */
  commandMatched = true

  /**
   * Chat prompts seen on the fake face: the ask submitter must never use
   * them (a chat prompt costs a full LLM turn), so specs assert emptiness.
   */
  readonly promptCalls: { parts: unknown, mode: string }[] = []

  constructor(ctx: Context) {
    super(ctx, 'sessions')
  }

  binding(sessionId: string): {
    session: {
      projections: { faceOf: (key: string) => { getSnapshot: () => unknown, subscribe: () => () => void } }
      command: (line: string) => Promise<{ ok: boolean, value: { matched: boolean } }>
      prompt: (parts: unknown, mode: string) => Promise<{ ok: boolean }>
    }
  } | undefined {
    if (sessionId !== 'session-1') return undefined
    const subscribe = this.faceSubscribe
    const that = this
    return {
      session: {
        projections: {
          faceOf: (key: string) => ({
            getSnapshot: () => (key === 'xlBuild' ? CATALOG : undefined),
            subscribe,
          }),
        },
        command: async (line: string) => {
          that.commandCalls.push(line)
          return { ok: true, value: { matched: that.commandMatched } }
        },
        prompt: async (parts: unknown, mode: string) => {
          that.promptCalls.push({ parts, mode })
          return { ok: true }
        },
      },
    }
  }


  /** Retain calls the face saw, recorded so specs can assert sources and releases. */
  readonly retainCalls: { target: string, source: string, facets: Record<string, boolean> | undefined, released: boolean }[] = []

  /**
   * Retain a session reference: the panel's chat column goes through this to
   * keep its run-owner session live, so the fake records the source tag and
   * hands back a reference whose release flips the record.
   */
  retain(target: string, options: { source: string, facets?: Record<string, boolean> }): {
    sessionId: string
    binding: undefined
    ready: Promise<undefined>
    release: () => void
  } {
    const call = { target, source: options.source, facets: options.facets, released: false }
    this.retainCalls.push(call)
    return {
      sessionId: target,
      binding: undefined,
      ready: Promise.resolve(undefined),
      release: () => { call.released = true },
    }
  }

  /** The list snapshot the wire source reads; specs swap it to simulate list refreshes. */
  listState: ListState = LIST_STATE

  get list(): {
    getSnapshot(): ListState
    subscribe(listener: () => void): () => void
  } {
    const that = this
    return {
      getSnapshot: () => that.listState,
      subscribe: (listener: () => void) => {
        that.listeners.push(listener)
        return () => {
          const index = that.listeners.indexOf(listener)
          if (index >= 0) that.listeners.splice(index, 1)
        }
      },
    }
  }

  /** List listeners the spec can fire to simulate a list change. */
  readonly listeners: (() => void)[] = []

  /** Swap the list snapshot and notify, like a refreshList landing. */
  publishList(state: ListState): void {
    this.listState = state
    for (const listener of [...this.listeners]) listener()
  }
}

/** Minimal workspaces face: snapshot store over the archived set, plus the archive command. */
class FakeWorkspaces extends Service {
  /** Current snapshot; specs swap archivedSessionIds and notify to simulate a frame. */
  snapshot = { archivedSessionIds: [] as string[] }

  private readonly listeners: (() => void)[] = []

  constructor(ctx: Context) {
    super(ctx, 'workspaces')
  }

  get list(): { getSnapshot(): typeof this.snapshot, subscribe(listener: () => void): () => void } {
    const that = this
    return {
      getSnapshot: () => that.snapshot,
      subscribe: (listener: () => void) => {
        that.listeners.push(listener)
        return () => {
          const index = that.listeners.indexOf(listener)
          if (index >= 0) that.listeners.splice(index, 1)
        }
      },
    }
  }

  /** Archive command recorded for assertions. */
  readonly archiveCalls: { sessionId: string, options: { stopActivity: boolean } }[] = []

  archiveSession(sessionId: string, options: { stopActivity?: boolean }): Promise<void> {
    this.archiveCalls.push({ sessionId, options: { stopActivity: options?.stopActivity === true } })
    return Promise.resolve()
  }

  /** Swap the archived set and notify, like a workspace frame landing. */
  publishArchived(ids: string[]): void {
    this.snapshot = { archivedSessionIds: ids }
    for (const listener of [...this.listeners]) listener()
  }
}

interface SlotEntry {
  readonly options: Record<string, unknown>
  readonly component: unknown
  readonly locale: string | undefined
  readonly inject: (() => unknown) | undefined
}

/** Minimal slot registry: records inject callbacks and registrations for assertions. */
class FakeSlots extends Service {
  private readonly slots = new Map<string, SlotEntry[]>()

  constructor(ctx: Context) {
    super(ctx, 'slots')
  }

  inject(_name: string, callback: () => (() => void) | void): (() => void) | void {
    return this.ctx.effect(callback, 'fake slots.inject')
  }

  register(options: Record<string, unknown>, component: unknown): () => void {
    const name = String(options.name)
    const list = this.slots.get(name) ?? []
    list.push({
      options,
      component,
      locale: options.locale as string | undefined,
      inject: options.inject as (() => unknown) | undefined,
    })
    this.slots.set(name, list)
    return () => {
      const current = this.slots.get(name) ?? []
      const index = current.findIndex((entry) => entry.options === options)
      if (index >= 0) current.splice(index, 1)
    }
  }

  entries(name: string): readonly SlotEntry[] {
    return this.slots.get(name) ?? []
  }
}

/** The subset of a trigger source this spec asserts on. */
interface RegisteredSource {
  readonly trigger: string
  readonly name: string
  readonly order?: number
  candidates(
    session: { sessionId: string },
    req: { query: string, position: string, drilled: boolean, signal: AbortSignal },
  ): Promise<readonly { name: string, label?: string, description?: string, section?: string }[]>
}

/** Minimal trigger registry: stores sources by trigger+name and returns their remover. */
class FakeInputTriggers extends Service {
  private readonly sources = new Map<string, RegisteredSource>()

  constructor(ctx: Context) {
    super(ctx, 'inputTriggers')
  }

  registerSource(source: RegisteredSource): () => void {
    const key = source.trigger + source.name
    this.sources.set(key, source)
    return () => { this.sources.delete(key) }
  }

  find(key: string): RegisteredSource | undefined {
    return this.sources.get(key)
  }
}

/** Minimal right-Sidebar face: records resource addresses the panel asks to open. */
class FakeSidebarRight extends Service {
  readonly openResource = vi.fn<(address: string) => void>()

  constructor(ctx: Context) {
    super(ctx, 'sidebarRight')
  }
}

/**
 * The embedded file viewer (mocked above) reads the workspace-file Remote and the
 * resource service at registration; the mount declares both, so every host here
 * provides present-but-unused stubs. The gateway publishes every Remote namespace
 * as a service named `remote.<namespace>`, which is what the mount's inject entry
 * names, so the stub does the same.
 */
class FakeRemote extends Service {
  readonly readBytes = vi.fn<(...args: unknown[]) => Promise<unknown>>()

  constructor(ctx: Context) {
    super(ctx, 'remote')
    this.ctx.effect(() => ctx.provide('remote.workspaceFiles', { readBytes: this.readBytes }), 'fake remote.workspaceFiles')
  }

  get workspaceFiles(): { readBytes: typeof this.readBytes } {
    return { readBytes: this.readBytes }
  }
}

class FakeResources extends Service {
  constructor(ctx: Context) {
    super(ctx, 'resources')
  }
}

/** Minimal conversation registry: records registered event definitions. */
class FakeUiConversation extends Service {
  readonly registered: unknown[] = []

  constructor(ctx: Context) {
    super(ctx, 'uiConversation')
  }

  get events(): { register(definition: unknown): () => void } {
    const that = this
    return {
      register(definition: unknown): () => void {
        that.registered.push(definition)
        return () => {
          const index = that.registered.indexOf(definition)
          if (index >= 0) that.registered.splice(index, 1)
        }
      },
    }
  }
}

it('registers the dictionaries and the @ source, and withdraws both on disposal', async () => {
  const ctx = new Context()
  const locale = new FakeLocale(ctx)
  new FakeSessions(ctx)
  new FakeWorkspaces(ctx)
  new FakeSlots(ctx)
  const triggers = new FakeInputTriggers(ctx)
  new FakeUiConversation(ctx)
  new FakeSidebarRight(ctx)
  new FakeRemote(ctx)
  new FakeResources(ctx)
  const fiber = ctx.plugin({ inject: [...inject], apply: (pluginCtx) => mountClient(pluginCtx) })
  await fiber
  try {
    const { applyViewer } = await import('../src/client/viewer/index.ts')
    expect(vi.mocked(applyViewer)).toHaveBeenCalledOnce()
    expect(locale.bind('xl-build')('panel')).toBe(zh.panel)
    expect(locale.bind('xl-build')('mentionSection')).toBe(zh.mentionSection)

    const source = triggers.find('@xl-agent')
    expect(source).toBeDefined()
    expect(source?.order).toBe(20)
    const candidates = await source?.candidates(
      { sessionId: 'session-1' },
      { query: '', position: 'inline', drilled: false, signal: new AbortController().signal },
    )
    expect(candidates).toEqual([{
      name: 'reviewer',
      label: 'Reviewer',
      description: 'Reviews a diff.',
      section: zh.mentionSection,
    }])
  } finally {
    await fiber.dispose()
  }

  expect(locale.has('xl-build')).toBe(false)
  expect(triggers.find('@xl-agent')).toBeUndefined()
  await ctx.fiber.dispose()
})

it('registers the main panel and the sidebar row, and withdraws both on disposal', async () => {
  const ctx = new Context()
  new FakeLocale(ctx)
  const sessions = new FakeSessions(ctx)
  const workspaces = new FakeWorkspaces(ctx)
  const slots = new FakeSlots(ctx)
  new FakeInputTriggers(ctx)
  const conversation = new FakeUiConversation(ctx)
  new FakeSidebarRight(ctx)
  new FakeRemote(ctx)
  new FakeResources(ctx)
  const fiber = ctx.plugin({ inject: [...inject], apply: (pluginCtx) => mountClient(pluginCtx) })
  await fiber
  try {
    const panel = slots.entries('main').find((entry) => entry.component === WorkflowPanel)
    expect(panel?.options).toMatchObject({ key: 'xl-build' })
    expect(panel?.locale).toBe('xl-build')
    const face = panel?.inject?.() as XlBuildInjected
    // getSnapshot is a pure read: it must not bind or subscribe the projection face.
    const wire = face.wire.getSnapshot()
    expect(wire.view).toEqual(CATALOG)
    expect(sessions.faceSubscribe).not.toHaveBeenCalled()
    const unsubscribe = face.wire.subscribe(() => {})
    expect(sessions.faceSubscribe).toHaveBeenCalledTimes(1)
    unsubscribe()
    // The artifact column retains the file's Session without a facet: the
    // embedded viewer only needs a live scope to resolve the path against,
    // and the column releases the reference when it closes.
    const retained = face.retainArtifactSession('session-1')
    expect(sessions.retainCalls.at(-1)).toMatchObject({ target: 'session-1', source: 'xlBuildArtifact', facets: undefined })
    retained.release()
    expect(sessions.retainCalls.at(-1)?.released).toBe(true)
    await face.runCommand('session-1', '/workflow stop run-1')
    expect(sessions.commandCalls).toContain('/workflow stop run-1')
    sessions.commandMatched = false
    await expect(face.runCommand('session-1', '/workflow delete run-1')).rejects.toThrow('did not match a host handler')
    sessions.commandMatched = true
    // The chat column's retention goes straight through the sessions face,
    // tagged with the xl-build conversation source and holding the conversation
    // facet (without it the client never folds the session's history into the
    // embedded view); the returned reference releases without touching the
    // rest of the face.
    const reference = face.retainConversation('session-1')
    expect(sessions.retainCalls.at(-1)).toEqual({ target: 'session-1', source: 'xlBuildConversation', facets: { conversation: true }, released: false })
    reference.release()
    expect(sessions.retainCalls.at(-1)?.released).toBe(true)

    // The column's session management rides the same faces: the session
    // client backs the picker's list/create/refresh, and the workspaces
    // face scopes the picker to the bound session's workspace. Cordis hands
    // out traceable proxies, so identity is asserted through the underlying
    // fake state the proxies forward to.
    expect(face.sessions.list.getSnapshot()).toBe(sessions.listState)
    expect(face.workspaces?.list.getSnapshot()).toBe(workspaces.snapshot)

    // The board declares the session-scoped conversation child the column
    // renders through, and the child registration lands under that name.
    expect(panel?.options.children).toEqual({ 'xl-build.conversation': { kind: 'single', scope: 'session' } })
    const conversationSlot = slots.entries('xl-build.conversation').find(
      (entry) => entry.component === XlBuildConversationSlotPanel,
    )
    expect(conversationSlot?.options).toMatchObject({ name: 'xl-build.conversation' })

    const row = slots.entries('sidebar.panellist').find((entry) => entry.component === XlBuildIcon)
    expect(row?.options).toMatchObject({ id: 'xl-build', order: 40 })
    expect(resolveSlotLabel(row?.options.label as () => string)).toBe(zh.panel)

    const card = slots.entries('conversation.chat.node').find((entry) => entry.component === XlBuildRunCard)
    expect(card?.options).toMatchObject({ key: 'xl-build-run' })
    expect(card?.locale).toBe('xl-build')
    expect(conversation.registered).toContain(xlBuildRunDefinition)
  } finally {
    await fiber.dispose()
  }

  expect(slots.entries('main')).toEqual([])
  expect(slots.entries('xl-build.conversation')).toEqual([])
  expect(slots.entries('sidebar.panellist')).toEqual([])
  expect(slots.entries('conversation.chat.node')).toEqual([])
  expect(conversation.registered).toEqual([])
  await ctx.fiber.dispose()
});

it('retains a completed run whose cached projection values arrive with the list, state idle', async () => {
  const ctx = new Context()
  new FakeLocale(ctx)
  const sessions = new FakeSessions(ctx)
  new FakeWorkspaces(ctx)
  const slots = new FakeSlots(ctx)
  new FakeInputTriggers(ctx)
  new FakeUiConversation(ctx)
  new FakeSidebarRight(ctx)
  new FakeRemote(ctx)
  new FakeResources(ctx)
  const fiber = ctx.plugin({ inject: [...inject], apply: (pluginCtx) => mountClient(pluginCtx) })
  await fiber
  try {
    const panel = slots.entries('main').find((entry) => entry.component === WorkflowPanel)
    expect(panel?.options).toMatchObject({ key: 'xl-build' })
    const face = panel?.inject?.() as XlBuildInjected

    // Before the list lands the cached block, the wire shows only the retained session catalog.
    const initial = face.wire.getSnapshot()
    expect(initial.view).toEqual(CATALOG)

    // A refreshList lands the completed run as a cold row: values present, cell state idle.
    sessions.publishList(LIST_WITH_CACHED_RUN)
    const merged = face.wire.getSnapshot()
    expect(merged.view).toBeDefined()
    expect(merged.view?.runs.map((run) => run.runId)).toEqual(['run-done'])
    // The catalog follows the newest view that carries one: the blank run
    // session (updatedAt 2) has an empty seeded catalog and must not blank
    // out the retained session's catalog the way the newest-view rule did.
    expect(merged.view?.catalog).toEqual(CATALOG.catalog)
    // The run session is the run's only carrier, so it owns the run in the
    // wire (legacy attribution for records without a session tag).
    expect([...(merged.runOwners ?? [])]).toEqual([['run-done', 'session-run']])
  } finally {
    await fiber.dispose()
  }
  await ctx.fiber.dispose()
})

it('attributes legacy runs to their unique carrier session and drops them once archived', async () => {
  const ctx = new Context()
  new FakeLocale(ctx)
  const sessions = new FakeSessions(ctx)
  const slots = new FakeSlots(ctx)
  new FakeInputTriggers(ctx)
  new FakeUiConversation(ctx)
  new FakeSidebarRight(ctx)
  new FakeRemote(ctx)
  new FakeResources(ctx)
  const workspaces = new FakeWorkspaces(ctx)
  const fiber = ctx.plugin({ inject: [...inject], apply: (pluginCtx) => mountClient(pluginCtx) })
  await fiber
  try {
    const panel = slots.entries('main').find((entry) => entry.component === WorkflowPanel)
    const face = panel?.inject?.() as XlBuildInjected

    // Before the list lands the cached block, no run (and no owner) is known.
    expect(face.wire.getSnapshot().view).toEqual(CATALOG)
    expect([...(face.wire.getSnapshot().runOwners ?? [])]).toEqual([])

    // The run session contributes the completed legacy run; as its only
    // carrier it owns it.
    sessions.publishList(LIST_WITH_CACHED_RUN)
    expect(face.wire.getSnapshot().view?.runs.map((run) => run.runId)).toEqual(['run-done'])
    expect([...(face.wire.getSnapshot().runOwners ?? [])]).toEqual([['run-done', 'session-run']])

    // Archiving the owner session drops the run from the merged view everywhere.
    workspaces.publishArchived(['session-run'])
    expect(face.wire.getSnapshot().view?.runs).toEqual([])
    expect([...(face.wire.getSnapshot().runOwners ?? [])]).toEqual([['run-done', 'session-run']])

    // Permanent deletion is a workflow command; it does not archive a session.
    await face.runCommand('session-1', '/workflow delete run-done')
    expect(sessions.commandCalls).toContain('/workflow delete run-done')
    expect(workspaces.archiveCalls).toEqual([])
  } finally {
    await fiber.dispose()
  }
  await ctx.fiber.dispose()
})

it('prefers the settled copy of a run over a more recent running mirror', async () => {
  const ctx = new Context()
  new FakeLocale(ctx)
  const sessions = new FakeSessions(ctx)
  // The wire source reads the workspace archive set when merging session views.
  new FakeWorkspaces(ctx)
  const slots = new FakeSlots(ctx)
  new FakeInputTriggers(ctx)
  new FakeUiConversation(ctx)
  new FakeSidebarRight(ctx)
  new FakeRemote(ctx)
  new FakeResources(ctx)
  const fiber = ctx.plugin({ inject: [...inject], apply: (pluginCtx) => mountClient(pluginCtx) })
  await fiber
  try {
    const panel = slots.entries('main').find((entry) => entry.component === WorkflowPanel)
    const face = panel?.inject?.() as XlBuildInjected

    // The initiating session (updatedAt 3) mirrors a run folded on running;
    // the run-root session (updatedAt 2) folds the same run settled to
    // cancelled. The merged view must carry the settlement, not the stale
    // running copy the recency order would pick.
    sessions.publishList(LIST_WITH_STALE_MIRROR)
    const merged = face.wire.getSnapshot()
    expect(merged.view?.runs).toHaveLength(1)
    expect(merged.view?.runs[0]?.runId).toBe('run-stale')
    expect(merged.view?.runs[0]?.status).toBe('cancelled')
    expect(merged.view?.runs[0]?.totalDurationMs).toBe(1000)
    // The recorded tag, not recency, still names the owner.
    expect([...(merged.runOwners ?? [])]).toEqual([['run-stale', 'session-run-root']])
  } finally {
    await fiber.dispose()
  }
  await ctx.fiber.dispose()
})

it('answers asks through the session command channel, never the chat prompt', async () => {
  const ctx = new Context()
  new FakeLocale(ctx)
  const sessions = new FakeSessions(ctx)
  new FakeWorkspaces(ctx)
  new FakeSlots(ctx)
  new FakeInputTriggers(ctx)
  new FakeUiConversation(ctx)
  new FakeSidebarRight(ctx)
  new FakeRemote(ctx)
  new FakeResources(ctx)
  const fiber = ctx.plugin({ inject: [...inject], apply: (pluginCtx) => mountClient(pluginCtx) })
  await fiber
  try {
    const line = '/workflow answer run-1 "q1=方案A"'
    // The mounted submitter admits the composed line through the session's
    // command channel: pure admission semantics, no LLM turn.
    expect(await submitAskText('session-1', line)).toBe(true)
    expect(sessions.commandCalls).toEqual([line])
    expect(sessions.promptCalls).toEqual([])

    // An unmatched line (a host without the command registered) resolves
    // false so the card falls back to its copyable command hint.
    sessions.commandMatched = false
    expect(await submitAskText('session-1', line)).toBe(false)
    expect(sessions.promptCalls).toEqual([])

    // A detached session has no live binding to carry the admission.
    expect(await submitAskText('session-other', line)).toBe(false)
  } finally {
    await fiber.dispose()
  }

  // Disposal withdraws the submitter: no transport remains.
  expect(await submitAskText('session-1', '/workflow answer run-1 "q1=方案A"')).toBe(false)
  await ctx.fiber.dispose()
})

it('maps tagged runs by their recorded session id and drops them once that session is archived', async () => {
  const ctx = new Context()
  new FakeLocale(ctx)
  const sessions = new FakeSessions(ctx)
  const slots = new FakeSlots(ctx)
  new FakeInputTriggers(ctx)
  new FakeUiConversation(ctx)
  new FakeSidebarRight(ctx)
  new FakeRemote(ctx)
  new FakeResources(ctx)
  const workspaces = new FakeWorkspaces(ctx)
  const fiber = ctx.plugin({ inject: [...inject], apply: (pluginCtx) => mountClient(pluginCtx) })
  await fiber
  try {
    const panel = slots.entries('main').find((entry) => entry.component === WorkflowPanel)
    const face = panel?.inject?.() as XlBuildInjected

    // The run-start record tagged the run with its run-root session id, and
    // the initiating session mirrors the record stream: two carriers, neither
    // blank, so only the tag can name the owner.
    sessions.publishList(LIST_WITH_TAGGED_MIRROR)
    expect(face.wire.getSnapshot().view?.runs.map((run) => run.runId)).toEqual(['run-done'])
    expect([...(face.wire.getSnapshot().runOwners ?? [])]).toEqual([['run-done', 'session-run-root']])

    // Archiving the tagged owner hides the run even though both carriers stay live.
    workspaces.publishArchived(['session-run-root'])
    expect(face.wire.getSnapshot().view?.runs).toEqual([])
  } finally {
    await fiber.dispose()
  }
  await ctx.fiber.dispose()
})

it('unions deletion tombstones before filtering stale mirrors from other sessions', async () => {
  const ctx = new Context()
  new FakeLocale(ctx)
  const sessions = new FakeSessions(ctx)
  new FakeWorkspaces(ctx)
  const slots = new FakeSlots(ctx)
  new FakeInputTriggers(ctx)
  new FakeUiConversation(ctx)
  new FakeSidebarRight(ctx)
  new FakeRemote(ctx)
  new FakeResources(ctx)
  const fiber = ctx.plugin({ inject: [...inject], apply: (pluginCtx) => mountClient(pluginCtx) })
  await fiber
  try {
    const panel = slots.entries('main').find((entry) => entry.component === WorkflowPanel)
    const face = panel?.inject?.() as XlBuildInjected
    sessions.publishList(LIST_WITH_DELETED_MIRROR)
    expect(face.wire.getSnapshot().view?.runs).toEqual([])
    expect(face.wire.getSnapshot().view?.deletedRunIds).toEqual(['run-done'])
  } finally {
    await fiber.dispose()
  }
  await ctx.fiber.dispose()
})
