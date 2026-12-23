/** The ws-side client surfaces: addresses, the retain protocol, and the registry wiring, all following plugin disposal. */
import { Context, Service } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import {
  WS_SIDE_ADDRESS,
  parseWssideChatAddress,
  wssideChatAddress,
} from '../src/client/wsside/address.ts'
import {
  WS_SIDE_INJECT,
  WS_SIDE_PICKER_TAB_ID,
  WS_SIDE_TAB_ID,
  registerWsSide,
  wssideChatResourceProvider,
} from '../src/client/wsside/mount.ts'
import { ChatTab, WsSideConversationSlotPanel } from '../src/client/wsside/chat/ChatTab.tsx'
import { PickerTab } from '../src/client/wsside/chat/PickerTab.tsx'
import { zh } from '../src/client/wsside/locales.ts'

type Dict = Record<string, string>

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

/** Recorded retain calls and the references they handed out. */
interface RetainCall {
  readonly target: string
  readonly options: { source: string, facets: Record<string, boolean> | undefined, signal: AbortSignal | undefined }
  readonly reference: { sessionId: string, release: () => void }
}

/** Minimal sessions face: retain/release plus the list snapshot the tab title reads. */
class FakeSessions extends Service {
  readonly retainCalls: RetainCall[] = []

  constructor(ctx: Context) {
    super(ctx, 'sessions')
  }

  retain(target: string, options: { source: string, facets?: Record<string, boolean>, signal?: AbortSignal }): RetainCall['reference'] {
    const reference = {
      sessionId: target,
      release: vi.fn(),
    }
    this.retainCalls.push({ target, options: { source: options.source, facets: options.facets, signal: options.signal }, reference })
    return reference as unknown as RetainCall['reference']
  }

  /** Session summaries the chat tab title resolves. */
  listState = {
    ids: ['session-9'],
    byId: { 'session-9': { displayTitle: '构建看板' } },
    phase: 'ready',
  }

  get list(): { getSnapshot(): typeof this.listState } {
    const that = this
    return { getSnapshot: () => that.listState }
  }
}

/** Minimal resources service: records providers, hands back their remover. */
class FakeResources extends Service {
  readonly providers: { protocol: string, open: unknown }[] = []

  constructor(ctx: Context) {
    super(ctx, 'resources')
  }

  register(provider: { protocol: string, open: unknown }): () => void {
    this.providers.push(provider)
    return () => {
      const index = this.providers.indexOf(provider)
      if (index >= 0) this.providers.splice(index, 1)
    }
  }
}

/** Minimal sidebar-right tab registry: records tab types, hands back their remover. */
class FakeSidebarRightTabs extends Service {
  readonly defs: Record<string, unknown>[] = []

  constructor(ctx: Context) {
    super(ctx, 'sidebarRightTabs')
  }

  register(def: Record<string, unknown>): () => void {
    this.defs.push(def)
    return () => {
      const index = this.defs.indexOf(def)
      if (index >= 0) this.defs.splice(index, 1)
    }
  }
}

interface SlotEntry {
  readonly options: Record<string, unknown>
  readonly component: unknown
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
    list.push({ options, component, inject: options.inject as (() => unknown) | undefined })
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

/** Minimal workspaces service: the list snapshot the picker reads. */
class FakeWorkspaces extends Service {
  snapshot = {
    items: [{ workspaceId: 'ws-1', title: '主工作区', path: 'D:/work', sessionIds: [] }],
    state: 'idle' as const,
  }

  constructor(ctx: Context) {
    super(ctx, 'workspaces')
  }

  get list(): { getSnapshot(): typeof this.snapshot } {
    const that = this
    return { getSnapshot: () => that.snapshot }
  }
}

it('round-trips session ids through ws-side resource addresses', () => {
  expect(wssideChatAddress('session-9')).toBe(`${WS_SIDE_ADDRESS}session-9`)
  expect(parseWssideChatAddress(`${WS_SIDE_ADDRESS}session-9`)).toBe('session-9')

  // Ids carrying reserved characters survive the encodeURIComponent round-trip.
  expect(parseWssideChatAddress(wssideChatAddress('team/launch 2026'))).toBe('team/launch 2026')

  expect(parseWssideChatAddress(`${WS_SIDE_ADDRESS}session-9/extra`)).toBeUndefined()
  expect(parseWssideChatAddress('dsh-resource://wsside/other/session-9')).toBeUndefined()
  expect(parseWssideChatAddress('dsh-resource://subagentchat/session/session-9')).toBeUndefined()
  expect(parseWssideChatAddress('not a url')).toBeUndefined()
  expect(parseWssideChatAddress('dsh-resource://wsside/session/%zz')).toBeUndefined()
})

it('retains the session while the resource is open and releases it on abort', async () => {
  const sessions = new FakeSessions(new Context())
  const provider = wssideChatResourceProvider(sessions as never)
  expect(provider.protocol).toBe('wsside')

  const controller = new AbortController()
  const iterator = provider.open(wssideChatAddress('session-9'), { signal: controller.signal })
  const first = await iterator.next()
  expect(first.done).toBe(false)
  expect(first.value).toEqual({
    ok: true,
    value: { sessionId: 'session-9', reference: sessions.retainCalls[0]!.reference },
  })
  expect(sessions.retainCalls).toEqual([{
    target: 'session-9',
    options: { source: 'wssideConversation', facets: { conversation: true }, signal: controller.signal },
    reference: sessions.retainCalls[0]!.reference,
  }])

  controller.abort()
  expect((await iterator.next()).done).toBe(true)
  expect(sessions.retainCalls[0]!.reference.release).toHaveBeenCalledTimes(1)
})

it('throws on an invalid address and never retains for an already aborted signal', async () => {
  const sessions = new FakeSessions(new Context())
  const provider = wssideChatResourceProvider(sessions as never)

  const bad = provider.open('dsh-resource://wsside/other/session-9', { signal: new AbortController().signal })
  await expect(bad.next()).rejects.toThrow('ws-side: invalid chat resource address')
  expect(sessions.retainCalls).toEqual([])

  const controller = new AbortController()
  controller.abort()
  const aborted = provider.open(wssideChatAddress('session-9'), { signal: controller.signal })
  expect((await aborted.next()).done).toBe(true)
  expect(sessions.retainCalls).toEqual([])
})

it('registers the locale, resource, tab types, and slots, and withdraws all on disposal', async () => {
  const ctx = new Context()
  const locale = new FakeLocale(ctx)
  const sessions = new FakeSessions(ctx)
  const resources = new FakeResources(ctx)
  const tabs = new FakeSidebarRightTabs(ctx)
  const slots = new FakeSlots(ctx)
  new FakeWorkspaces(ctx)
  const fiber = ctx.plugin({ inject: [...WS_SIDE_INJECT], apply: (pluginCtx) => registerWsSide(pluginCtx) })
  await fiber
  try {
    expect(locale.has('ws-side')).toBe(true)
    expect(locale.bind('ws-side')('picker.heading')).toBe(zh['picker.heading'])
    expect(locale.bind('ws-side')('chat.tabTitle')).toBe(zh['chat.tabTitle'])

    expect(resources.providers.map((provider) => provider.protocol)).toEqual(['wsside'])

    const chatDef = tabs.defs.find((def) => def.id === WS_SIDE_TAB_ID) as Record<string, unknown>
    expect(chatDef?.kind).toBe('wsside')
    expect(chatDef?.patterns).toEqual([`${WS_SIDE_ADDRESS}**`])
    expect(chatDef?.keepMounted).toBe(true)
    const canOpen = chatDef.canOpen as (address: string) => boolean
    expect(canOpen(wssideChatAddress('session-9'))).toBe(true)
    expect(canOpen('dsh-resource://file/session/s1/notes.md')).toBe(false)
    const title = chatDef.title as (address: string) => string
    expect(title(wssideChatAddress('session-9'))).toBe('构建看板')
    expect(title(wssideChatAddress('session-x'))).toBe(zh['chat.tabTitle'])

    const pickerDef = tabs.defs.find((def) => def.id === WS_SIDE_PICKER_TAB_ID) as Record<string, unknown>
    expect(pickerDef?.kind).toBe('wsside-picker')
    expect(pickerDef.patterns).toBeUndefined()
    expect((pickerDef.title as () => string)()).toBe(zh['picker.heading'])
    const guide = (pickerDef.guide as { id: string, order: number, title: () => string, description: () => string }[])[0]
    expect(guide?.id).toBe('ws-side-picker')
    expect(guide?.order).toBe(50)
    expect(guide?.title()).toBe(zh['guide.title'])
    expect(guide?.description()).toBe(zh['guide.description'])

    const chatBody = slots.entries('sidebar.right.pane.tab').find((entry) => entry.options.key === WS_SIDE_TAB_ID)
    expect(chatBody?.component).toBe(ChatTab)
    expect(chatBody?.options.children).toEqual({ 'ws-side.conversation': { kind: 'single', scope: 'session' } })

    const pickerBody = slots.entries('sidebar.right.pane.tab').find((entry) => entry.options.key === WS_SIDE_PICKER_TAB_ID)
    expect(pickerBody?.component).toBe(PickerTab)
    const injected = pickerBody?.inject?.() as {
      sessions: { list: { getSnapshot(): FakeSessions['listState'] } }, workspaces: { list: { getSnapshot(): unknown } }, t: (key: string) => string
    }
    // cordis hands contexts a service wrapper, not the raw Service instance: assert data flow, not identity.
    expect(injected.sessions.list.getSnapshot()).toEqual(sessions.listState)
    const workspacesSnapshot = injected.workspaces.list.getSnapshot() as { state: string }
    expect(workspacesSnapshot.state).toBe('idle')
    expect(injected.t('picker.heading')).toBe(zh['picker.heading'])

    const panel = slots.entries('ws-side.conversation').find((entry) => entry.component === WsSideConversationSlotPanel)
    expect(panel?.options.name).toBe('ws-side.conversation')
  } finally {
    await fiber.dispose()
  }

  expect(locale.has('ws-side')).toBe(false)
  expect(resources.providers).toEqual([])
  expect(tabs.defs).toEqual([])
  expect(slots.entries('sidebar.right.pane.tab')).toEqual([])
  expect(slots.entries('ws-side.conversation')).toEqual([])
  await ctx.fiber.dispose()
})
