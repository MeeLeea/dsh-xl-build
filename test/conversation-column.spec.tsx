// @vitest-environment jsdom
/** The conversation column header: picker scoping, create-in-workspace, rebinding, and inline notices. */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { ConversationColumn } from '../src/client/panel/ConversationColumn.tsx'
import type { WorkspacesFace } from '../src/client/shared/workspaces.ts'
import { zh, type XlBuildKey } from '../src/client/locales.ts'

const t = (key: XlBuildKey, params?: Record<string, string | number>): string => {
  const template = zh[key]
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (_, name: string) => String(params[name]))
}

const S1 = 'session-1' as SessionId
const S2 = 'session-2' as SessionId
const S3 = 'session-3' as SessionId
const NEW = 'session-new' as SessionId

/** Minimal session summaries: the column reads displayTitle and cwd and nothing else. */
const SUMMARIES: Record<string, { id: string, displayTitle: string, cwd?: string }> = {
  'session-1': { id: 'session-1', displayTitle: 'First session', cwd: 'D:/work/alpha' },
  'session-2': { id: 'session-2', displayTitle: 'Second session' },
  'session-3': { id: 'session-3', displayTitle: 'Third session' },
}

/** A session client fake: a list over the summaries plus recorded create/refresh. */
function sessionsFace(options: { created?: SessionId, createError?: Error } = {}) {
  const listeners = new Set<() => void>()
  const state = {
    ids: Object.keys(SUMMARIES),
    byId: SUMMARIES,
    phase: 'ready',
    projectionsBySession: {},
  }
  const create = vi.fn(async () => {
    if (options.createError !== undefined) throw options.createError
    return options.created ?? NEW
  })
  const refresh = vi.fn(async () => undefined)
  const face = {
    list: {
      getSnapshot: () => state,
      subscribe: (listener: () => void) => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    },
    create,
    refresh,
  } as unknown as ISessions
  return { face, create, refresh }
}

/** A workspaces face fake: the picker scopes through items and hides archived ids. */
function workspacesFace(
  items: { workspaceId: string, sessionIds: SessionId[] }[],
  archived: string[] = [],
): WorkspacesFace {
  const snapshot = { items, archivedSessionIds: archived }
  return { list: { getSnapshot: () => snapshot, subscribe: () => () => undefined } }
}

/** Retention fake: records bound targets and releases on the recorded reference. */
function retainFace() {
  const calls: { sessionId: SessionId, release: ReturnType<typeof vi.fn> }[] = []
  const retain = vi.fn((target: SessionId) => {
    const release = vi.fn()
    calls.push({ sessionId: target, release })
    return { sessionId: target, binding: undefined, ready: Promise.resolve(undefined), release }
  })
  return { retain, calls }
}

afterEach(() => { cleanup() })

describe('ConversationColumn session management', () => {
  it('scopes the picker to the bound session\'s workspace and hides archived sessions', () => {
    const retain = retainFace()
    const { face } = sessionsFace()
    const workspaces = workspacesFace([
      { workspaceId: 'ws-1', sessionIds: [S1, S2, S3] },
    ], ['session-2'])
    render(
      <ConversationColumn
        sessionId={S1}
        retainConversation={retain.retain}
        sessions={face}
        workspaces={workspaces}
        onBindSession={vi.fn()}
        title={undefined}
        width={440}
        onClose={vi.fn()}
        renderSlot={undefined}
        SessionProvider={undefined}
        t={t}
      />,
    )
    // Without the host contract the body falls back to the notice, but the
    // header still works; the title falls back to the summary display title.
    expect(screen.getByText(zh.chatColumnUnsupported)).toBeDefined()
    expect(screen.getByText('First session')).toBeDefined()
    fireEvent.click(screen.getByRole('button', { name: zh.chatColumnPickerLabel }))
    const options = screen.getAllByRole('option')
    expect(options.map((option) => option.textContent)).toEqual(['First session', 'Third session'])
    expect(
      screen.getByRole('option', { name: t('chatColumnSessionOption', { title: 'First session' }) })
        .getAttribute('aria-selected'),
    ).toBe('true')
  })

  it('falls back to the whole unarchived list when no workspaces face is provided', () => {
    const { face } = sessionsFace()
    render(
      <ConversationColumn
        sessionId={S1}
        retainConversation={retainFace().retain}
        sessions={face}
        workspaces={undefined}
        onBindSession={vi.fn()}
        title={undefined}
        width={440}
        onClose={vi.fn()}
        renderSlot={undefined}
        SessionProvider={undefined}
        t={t}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: zh.chatColumnPickerLabel }))
    expect(screen.getAllByRole('option')).toHaveLength(3)
  })

  it('rebinds the column to the picked session and closes the menu', () => {
    const { face } = sessionsFace()
    const onBindSession = vi.fn()
    render(
      <ConversationColumn
        sessionId={S1}
        retainConversation={retainFace().retain}
        sessions={face}
        workspaces={workspacesFace([{ workspaceId: 'ws-1', sessionIds: [S1, S3] }])
        }
        onBindSession={onBindSession}
        title={undefined}
        width={440}
        onClose={vi.fn()}
        renderSlot={undefined}
        SessionProvider={undefined}
        t={t}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: zh.chatColumnPickerLabel }))
    fireEvent.click(screen.getByRole('option', { name: t('chatColumnSessionOption', { title: 'Third session' }) }))
    expect(onBindSession).toHaveBeenCalledWith(S3)
    expect(screen.queryByRole('listbox')).toBeNull()
  })

  it('closes the menu on an outside pointer and on Escape', () => {
    const { face } = sessionsFace()
    render(
      <ConversationColumn
        sessionId={S1}
        retainConversation={retainFace().retain}
        sessions={face}
        workspaces={workspacesFace([{ workspaceId: 'ws-1', sessionIds: [S1, S3] }])
        }
        onBindSession={vi.fn()}
        title={undefined}
        width={440}
        onClose={vi.fn()}
        renderSlot={undefined}
        SessionProvider={undefined}
        t={t}
      />,
    )
    const label = screen.getByRole('button', { name: zh.chatColumnPickerLabel })
    fireEvent.click(label)
    expect(screen.getByRole('listbox')).toBeDefined()
    fireEvent.pointerDown(document.body)
    expect(screen.queryByRole('listbox')).toBeNull()
    fireEvent.click(label)
    fireEvent.keyDown(label, { key: 'Escape' })
    expect(screen.queryByRole('listbox')).toBeNull()
  })

  it('creates a session in the bound workspace, refreshes the catalogue, and rebinds', async () => {
    const { face, create, refresh } = sessionsFace()
    const onBindSession = vi.fn()
    render(
      <ConversationColumn
        sessionId={S1}
        retainConversation={retainFace().retain}
        sessions={face}
        workspaces={workspacesFace([{ workspaceId: 'ws-1', sessionIds: [S1] }])
        }
        onBindSession={onBindSession}
        title={undefined}
        width={440}
        onClose={vi.fn()}
        renderSlot={undefined}
        SessionProvider={undefined}
        t={t}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: zh.chatColumnNewSession }))
    expect(screen.getByRole('button', { name: zh.chatColumnCreatePending })).toBeDefined()
    await waitFor(() => { expect(onBindSession).toHaveBeenCalledWith(NEW) })
    expect(create).toHaveBeenCalledWith({ workspaceId: 'ws-1' })
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('creates at the bound session\'s cwd when no workspace resolves', async () => {
    const { face, create } = sessionsFace()
    const onBindSession = vi.fn()
    render(
      <ConversationColumn
        sessionId={S1}
        retainConversation={retainFace().retain}
        sessions={face}
        workspaces={undefined}
        onBindSession={onBindSession}
        title={undefined}
        width={440}
        onClose={vi.fn()}
        renderSlot={undefined}
        SessionProvider={undefined}
        t={t}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: zh.chatColumnNewSession }))
    await waitFor(() => { expect(onBindSession).toHaveBeenCalledWith(NEW) })
    expect(create).toHaveBeenCalledWith({ cwd: 'D:/work/alpha' })
  })

  it('reports inline when no workspace or cwd can home the new session', () => {
    const { face, create } = sessionsFace()
    render(
      <ConversationColumn
        sessionId={S2}
        retainConversation={retainFace().retain}
        sessions={face}
        workspaces={undefined}
        onBindSession={vi.fn()}
        title={undefined}
        width={440}
        onClose={vi.fn()}
        renderSlot={undefined}
        SessionProvider={undefined}
        t={t}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: zh.chatColumnNewSession }))
    expect(screen.getByRole('alert').textContent).toBe(zh.chatColumnCreateUnavailable)
    expect(create).not.toHaveBeenCalled()
  })

  it('reports a create failure inline with the reason', async () => {
    const { face, create } = sessionsFace({ createError: new Error('boom') })
    render(
      <ConversationColumn
        sessionId={S1}
        retainConversation={retainFace().retain}
        sessions={face}
        workspaces={workspacesFace([{ workspaceId: 'ws-1', sessionIds: [S1] }])
        }
        onBindSession={vi.fn()}
        title={undefined}
        width={440}
        onClose={vi.fn()}
        renderSlot={undefined}
        SessionProvider={undefined}
        t={t}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: zh.chatColumnNewSession }))
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe(t('chatColumnCreateFailed', { reason: 'boom' })) })
    expect(create).toHaveBeenCalledTimes(1)
  })

  it('releases the retained reference on rebind and unmount', () => {
    const retain = retainFace()
    const { face } = sessionsFace()
    const workspaces = workspacesFace([{ workspaceId: 'ws-1', sessionIds: [S1, S3] }])
    const view = render(
      <ConversationColumn
        sessionId={S1}
        retainConversation={retain.retain}
        sessions={face}
        workspaces={workspaces}
        onBindSession={vi.fn()}
        title={undefined}
        width={440}
        onClose={vi.fn()}
        renderSlot={undefined}
        SessionProvider={undefined}
        t={t}
      />,
    )
    expect(retain.retain).toHaveBeenCalledTimes(1)
    view.rerender(
      <ConversationColumn
        sessionId={S3}
        retainConversation={retain.retain}
        sessions={face}
        workspaces={workspaces}
        onBindSession={vi.fn()}
        title={undefined}
        width={440}
        onClose={vi.fn()}
        renderSlot={undefined}
        SessionProvider={undefined}
        t={t}
      />,
    )
    expect(retain.retain).toHaveBeenCalledTimes(2)
    expect(retain.calls[0]?.release).toHaveBeenCalledTimes(1)
    view.unmount()
    expect(retain.calls[1]?.release).toHaveBeenCalledTimes(1)
  })

  it('portals the open menu to the document body so no column clip can crop it', () => {
    const { face } = sessionsFace()
    render(
      <ConversationColumn
        sessionId={S1}
        retainConversation={retainFace().retain}
        sessions={face}
        workspaces={workspacesFace([{ workspaceId: 'ws-1', sessionIds: [S1, S2, S3] }])}
        onBindSession={vi.fn()}
        title={undefined}
        width={440}
        onClose={vi.fn()}
        renderSlot={undefined}
        SessionProvider={undefined}
        t={t}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: zh.chatColumnPickerLabel }))
    // A body portal leaves the fixed-position card outside every column
    // ancestor: no overflow clip can crop it and no transform can re-parent
    // it, while RTL queries (which search document.body) still find it.
    const menu = screen.getByRole('listbox')
    expect(menu.parentElement).toBe(document.body)
  })

  it('keeps the portaled menu open through a pointerdown on an option and selects on click', () => {
    const { face } = sessionsFace()
    const onBindSession = vi.fn()
    render(
      <ConversationColumn
        sessionId={S1}
        retainConversation={retainFace().retain}
        sessions={face}
        workspaces={workspacesFace([{ workspaceId: 'ws-1', sessionIds: [S1, S3] }])}
        onBindSession={onBindSession}
        title={undefined}
        width={440}
        onClose={vi.fn()}
        renderSlot={undefined}
        SessionProvider={undefined}
        t={t}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: zh.chatColumnPickerLabel }))
    const option = screen.getByRole('option', { name: t('chatColumnSessionOption', { title: 'Third session' }) })
    // A real pointer press on a portaled option lands outside the picker's
    // DOM subtree; only counting the menu's own portal node as "inside"
    // keeps the menu open so the following click can select the session.
    fireEvent.pointerDown(option)
    expect(screen.getByRole('listbox')).toBeDefined()
    fireEvent.click(option)
    expect(onBindSession).toHaveBeenCalledWith(S3)
    expect(screen.queryByRole('listbox')).toBeNull()
  })
})
