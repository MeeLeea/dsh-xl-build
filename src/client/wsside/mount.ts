/**
 * Mount the ws-side client surfaces on the Web client: the `ws-side` locale
 * namespace, the `wsside` conversation resource protocol that retains a
 * session without navigating the main panel, and the two right-sidebar tab
 * types — the workspace picker page and the conversation tab it opens.
 *
 * The pattern is ui-subagent's sidebar-chat: creating a session only
 * catalogues it under its workspace; the conversation itself renders through
 * the shared `conversation.content` factory slot embedded in the sidebar.
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { WorkspaceSelectedHandler } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ResourceProvider } from '@deepseek-ai/dsh-client-resources/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import { type WsSideChatResource, WS_SIDE_ADDRESS, parseWssideChatAddress } from './address.ts'
import { ChatTab, WsSideConversationSlotPanel } from './chat/ChatTab.tsx'
import { PickerTab } from './chat/PickerTab.tsx'
import { type WsSideKey, NS, en, zh } from './locales.ts'
import { type WsSideWorkspacesFace } from './workspaces.ts'

declare module '@deepseek-ai/dsh-api-session-controller/client' {
  interface SessionReferenceSourceMap {
    /** Reference held by a workspace side-conversation tab. */
    wssideConversation: unknown
  }
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface ResourceProtocolMap {
    /** Live content of one workspace side conversation. */
    wsside: WsSideChatResource
  }
  interface SlotMap {
    'ws-side.conversation': {
      kind: 'single'
      scope: 'session'
      owner: { onWorkspaceSelected: WorkspaceSelectedHandler }
    }
  }
  interface LocaleNamespaceMap {
    'ws-side': WsSideKey
  }
}

/** Tab-type identity of the conversation tab; the body slot keys on it. */
export const WS_SIDE_TAB_ID = 'dsh-ws-side'

/** Tab-type identity of the workspace picker page. */
export const WS_SIDE_PICKER_TAB_ID = 'dsh-ws-side-picker'

/** Client services the ws-side surfaces wait for before mounting. They sit
 * on their own inject scope, so a host without the resources or
 * sidebarRightTabs services degrades to no side conversations while the
 * run board keeps working. */
export const WS_SIDE_INJECT = ['locale', 'sessions', 'resources', 'slots', 'sidebarRightTabs']

/** Resolve when the signal aborts; never rejects. */
function waitForAbort(signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    if (signal === undefined || signal.aborted) return resolve()
    signal.addEventListener('abort', () => resolve(), { once: true })
  })
}

/** Whether the signal already aborted. */
function isAbortRequested(signal: AbortSignal | undefined): boolean {
  return signal?.aborted ?? false
}

/**
 * The `wsside` resource protocol: retain the addressed session for as long
 * as the resource is open, so the sidebar tab owns exactly one reference and
 * releases it the moment the tab closes.
 * @param sessions - the session-controller client service.
 * @returns the provider registered under the `wsside` protocol.
 */
export function wssideChatResourceProvider(sessions: ISessions): ResourceProvider<'wsside'> {
  return {
    protocol: 'wsside',
    async *open(resourceAddress: string, options: { signal?: AbortSignal }) {
      const sessionId = parseWssideChatAddress(resourceAddress)
      if (sessionId === undefined) {
        throw new Error(`ws-side: invalid chat resource address "${resourceAddress}"`)
      }
      if (isAbortRequested(options.signal)) return
      const reference = sessions.retain(sessionId, {
        source: 'wssideConversation',
        // The conversation facet makes the client fold this session's history
        // for the tab; the reference alone only keeps the session open.
        facets: { conversation: true },
        signal: options.signal,
      })
      try {
        yield { ok: true, value: { sessionId, reference } }
        await waitForAbort(options.signal)
      } finally {
        reference.release()
      }
    },
  }
}

/**
 * Register every ws-side client surface; disposal follows the scope.
 * @param ctx - browser services.
 */
export function registerWsSide(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'ws-side: locale')
  const t = ctx.locale.bind(NS)
  const workspaces = ctx.get('workspaces') as WsSideWorkspacesFace | undefined
  ctx.effect(() => ctx.resources.register(wssideChatResourceProvider(ctx.sessions)), 'ws-side: chat resources')
  ctx.effect(() => ctx.sidebarRightTabs.register({
    id: WS_SIDE_TAB_ID,
    kind: 'wsside',
    patterns: [`${WS_SIDE_ADDRESS}**`],
    priority: 'extension',
    keepMounted: true,
    canOpen: (address) => parseWssideChatAddress(address) !== undefined,
    title: (address) => {
      const sessionId = parseWssideChatAddress(address)
      const summary = sessionId === undefined ? undefined : ctx.sessions.list.getSnapshot().byId[sessionId]
      return summary?.displayTitle ?? t('chat.tabTitle')
    },
  }), 'ws-side: chat tab type')
  ctx.effect(() => ctx.sidebarRightTabs.register({
    id: WS_SIDE_PICKER_TAB_ID,
    kind: 'wsside-picker',
    priority: 'extension',
    title: () => t('picker.heading'),
    guide: [{
      id: 'ws-side-picker',
      order: 50,
      title: () => t('guide.title'),
      description: () => t('guide.description'),
    }],
  }), 'ws-side: picker tab type')
  ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab',
    key: WS_SIDE_TAB_ID,
    children: { 'ws-side.conversation': { kind: 'single', scope: 'session' } },
    inject: () => ({ sessions: ctx.sessions }),
  }, ChatTab)), 'ws-side: chat tab body')
  ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
    name: 'sidebar.right.pane.tab',
    key: WS_SIDE_PICKER_TAB_ID,
    inject: () => ({ sessions: ctx.sessions, workspaces, t }),
  }, PickerTab)), 'ws-side: picker tab body')
  ctx.effect(() => ctx.slots.inject('ws-side.conversation', () => ctx.slots.register({
    name: 'ws-side.conversation',
  }, WsSideConversationSlotPanel)), 'ws-side: conversation panel')
}
