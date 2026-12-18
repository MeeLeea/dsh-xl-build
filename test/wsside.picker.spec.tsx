// @vitest-environment jsdom
/** The ws-side picker tab: listing workspaces, creating a session, and opening the conversation tab; the chat tab's resource binding. */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseWssideChatAddress, wssideChatAddress } from '../src/client/wsside/address.ts'
import { ChatTab, type WsSideChatTabProps } from '../src/client/wsside/chat/ChatTab.tsx'
import { PickerTab, type WsSidePickerTabProps } from '../src/client/wsside/chat/PickerTab.tsx'
import { zh, type WsSideKey } from '../src/client/wsside/locales.ts'
import type { WsSideWorkspacesFace, WsSideWorkspaceSnapshot } from '../src/client/wsside/workspaces.ts'

/** Interpolating zh translator, like the real locale service's bound t. */
const t = (key: WsSideKey, params?: Record<string, string | number>): string => {
  const template = zh[key]
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (_, name: string) => String(params[name]))
}

const WORKSPACES: WsSideWorkspaceSnapshot = {
  items: [
    { workspaceId: 'ws-1', title: '主工作区', path: 'D:/work/main', sessionIds: ['session-1', 'session-2'] },
    { workspaceId: 'ws-2', title: '发布区', path: 'D:/work/release', sessionIds: [] },
  ],
  state: 'idle',
}

const faceOf = (snapshot: WsSideWorkspaceSnapshot): WsSideWorkspacesFace => ({
  list: { getSnapshot: () => snapshot, subscribe: () => () => {} },
})

afterEach(cleanup)

describe('PickerTab', () => {
  const mount = (props: Partial<WsSidePickerTabProps>): WsSidePickerTabProps =>
    ({ useTabInfo: () => ({}), sessions: {} as never, workspaces: undefined, t, ...props } as WsSidePickerTabProps)

  it('lists the workspaces with their session counts and paths', () => {
    const openResource = vi.fn()
    render(<PickerTab {...mount({
      useTabInfo: () => ({ tab: { actions: { openResource } } }) as never,
      sessions: { create: vi.fn(), refresh: vi.fn() } as never,
      workspaces: faceOf(WORKSPACES),
    })} />)
    expect(screen.getByText('主工作区')).toBeTruthy()
    expect(screen.getByText('发布区')).toBeTruthy()
    expect(screen.getByText(t('picker.sessionCount', { count: 2 }))).toBeTruthy()
    expect(screen.getByText('D:/work/main')).toBeTruthy()
    expect(screen.queryByText(t('picker.empty'))).toBeNull()
  })

  it('creates the session and opens the conversation address, revealing the tab', async () => {
    let resolveCreate: (sessionId: string) => void = () => {}
    const create = vi.fn(() => new Promise<string>((resolve) => { resolveCreate = resolve }))
    const refresh = vi.fn(async () => undefined)
    const openResource = vi.fn()
    render(<PickerTab {...mount({
      useTabInfo: () => ({ tab: { actions: { openResource } } }) as never,
      sessions: { create, refresh } as never,
      workspaces: faceOf(WORKSPACES),
    })} />)

    fireEvent.click(screen.getByText('主工作区'))
    // While the create is in flight the row reports progress and other rows lock.
    expect(create).toHaveBeenCalledWith({ workspaceId: 'ws-1' })
    expect(screen.getByText(t('picker.creating'))).toBeTruthy()
    expect((screen.getByText('发布区').closest('button') as HTMLButtonElement).disabled).toBe(true)

    resolveCreate('session-new')
    await waitFor(() => {
      expect(openResource).toHaveBeenCalledWith(wssideChatAddress('session-new'), { revealIfOpened: true })
    })
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(parseWssideChatAddress(openResource.mock.calls[0]![0]!)).toBe('session-new')
  })

  it('reports a create failure without opening anything', async () => {
    const create = vi.fn(async () => { throw new Error('workspace gone') })
    const openResource = vi.fn()
    render(<PickerTab {...mount({
      useTabInfo: () => ({ tab: { actions: { openResource } } }) as never,
      sessions: { create, refresh: vi.fn(async () => undefined) } as never,
      workspaces: faceOf(WORKSPACES),
    })} />)

    fireEvent.click(screen.getByText('发布区'))
    await waitFor(() => {
      expect(screen.getByText(t('picker.createFailed', { reason: 'workspace gone' }))).toBeTruthy()
    })
    expect(openResource).not.toHaveBeenCalled()
    // The failure unlocks the list again.
    expect((screen.getByText('主工作区').closest('button') as HTMLButtonElement).disabled).toBe(false)
  })

  it('degrades to the unavailable status without a workspaces service', () => {
    render(<PickerTab {...mount({ workspaces: undefined, sessions: { create: vi.fn() } as never })} />)
    expect(screen.getByText(zh['picker.unavailable'])).toBeTruthy()
    expect(screen.queryByText('主工作区')).toBeNull()
  })

  it('shows the empty status when the list carries no workspaces', () => {
    render(<PickerTab {...mount({
      sessions: { create: vi.fn() } as never,
      workspaces: faceOf({ items: [], state: 'idle' }),
    })} />)
    expect(screen.getByText(zh['picker.empty'])).toBeTruthy()
  })
})

describe('ChatTab', () => {
  const reference = { sessionId: 'session-9', binding: Promise.resolve({}), release: vi.fn() }

  const mount = (props: Partial<WsSideChatTabProps>): WsSideChatTabProps =>
    ({ useTabInfo: () => ({}), renderSlot: () => null, ...props } as WsSideChatTabProps)

  it('binds the retained reference through the SessionProvider around the conversation slot', () => {
    const renderSlot = vi.fn(() => <div data-testid="conversation" />)
    const SessionProvider = vi.fn(({ children }: { children: unknown }) => <>{children}</>)
    render(<ChatTab {...mount({
      useTabInfo: () => ({ tab: { contentId: wssideChatAddress('session-9') } }) as never,
      useResource: () => ({ value: { sessionId: 'session-9', reference } }) as never,
      SessionProvider: SessionProvider as never,
      renderSlot: renderSlot as never,
    })} />)

    expect(SessionProvider).toHaveBeenCalledTimes(1)
    expect(SessionProvider.mock.calls[0]![0]).toMatchObject({ session: reference })
    expect(renderSlot).toHaveBeenCalledWith('ws-side.conversation', {
      onWorkspaceSelected: expect.any(Function),
    })
    expect(screen.getByTestId('conversation')).toBeTruthy()
  })

  it('renders an empty shell while the resource has no value yet', () => {
    render(<ChatTab {...mount({
      useTabInfo: () => ({ tab: { contentId: wssideChatAddress('session-9') } }) as never,
      useResource: () => ({ value: undefined }) as never,
      SessionProvider: vi.fn(() => null) as never,
      renderSlot: vi.fn(() => <div data-testid="never" />) as never,
    })} />)
    expect(screen.queryByTestId('never')).toBeNull()
  })
})
