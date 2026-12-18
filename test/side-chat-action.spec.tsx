// @vitest-environment jsdom
/** The runs page's side-chat entry: an icon action in the panel title row, gated by the selected run's owner session. */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { zh, type XlBuildKey } from '../src/client/locales.ts'
import { WorkflowPanel } from '../src/client/panel/WorkflowPanel.tsx'
import type { WireSource, XlBuildView } from '../src/client/wire.ts'

const t = (key: XlBuildKey, params?: Record<string, string | number>): string => {
  const template = zh[key]
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (_, name: string) => String(params[name]))
}

const OWNER = 'session-owner' as SessionId

/** One completed run over a cataloged workflow; only the ids matter to the title-row action. */
function runFixture(runId: string): XlBuildView {
  return {
    runs: [{
      runId,
      workflowId: 'release',
      workflowHash: 'hash-' + runId,
      status: 'completed',
      nodes: [],
      edges: [],
      artifacts: [],
      totalDurationMs: 800,
    }],
    catalog: {
      agents: [],
      workflows: [{ id: 'release', name: 'Release', mermaid: 'flowchart TD\n', nodes: [], edges: [] }],
    },
  } as XlBuildView
}

/** Snapshot object is stable so useSyncExternalStore never sees a fresh identity. */
function wireOf(view: XlBuildView, runOwners?: ReadonlyMap<string, SessionId>): WireSource {
  const snapshot = { view, runOwners }
  return { getSnapshot: () => snapshot, subscribe: () => () => undefined }
}

/** A session client fake: a ready list over no summaries plus recorded create/refresh. */
function sessionsFace(): ISessions {
  const state = { ids: [], byId: {}, phase: 'ready', projectionsBySession: {} }
  return {
    list: { getSnapshot: () => state, subscribe: () => () => undefined },
    create: vi.fn(async () => 'session-new' as SessionId),
    refresh: vi.fn(async () => undefined),
  } as unknown as ISessions
}

/** Retention fake: records the bound session and resolves ready immediately. */
function retainFace() {
  const retain = vi.fn((sessionId: SessionId) => ({ sessionId, binding: undefined, ready: Promise.resolve(undefined), release: vi.fn() }))
  return retain
}

function renderPanel(wire: WireSource, retainConversation = retainFace()) {
  return render(
    <WorkflowPanel
      wire={wire}
      openArtifact={vi.fn()}
      archiveRunSession={vi.fn(async () => undefined)}
      retainConversation={retainConversation}
      sessions={sessionsFace()}
      workspaces={undefined}
      renderSlot={undefined}
      SessionProvider={undefined}
      t={t}
    />,
  )
}

const chatAction = (): HTMLElement | null => screen.queryByRole('button', { name: zh.chatColumnAction })

afterEach(() => { cleanup() })

describe('Runs page side-chat action', () => {
  it('renders as an icon-only action in the title row, not in the run count caption', () => {
    const view = runFixture('run-1-aaaaaaaa')
    renderPanel(wireOf(view, new Map([['run-1-aaaaaaaa', OWNER]])))
    const action = chatAction()
    expect(action).not.toBeNull()
    expect(action?.title).toBe(zh.chatColumnHint)
    // Icon only: no text, one glyph.
    expect(action?.textContent).toBe('')
    expect(action?.querySelectorAll('svg')).toHaveLength(1)
    // It rides the title row beside the panel name, ahead of the tab strip.
    expect(action?.parentElement?.textContent).toContain(zh.panel)
    expect(action?.compareDocumentPosition(screen.getByRole('tablist')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    const caption = screen.getByText(t('runCountCaption', { count: 1 }))
    expect(caption.parentElement?.querySelector('button')).toBeNull()
  })

  it('hides when the selected run has no owner session', () => {
    renderPanel(wireOf(runFixture('run-1-aaaaaaaa')))
    expect(chatAction()).toBeNull()
    expect(screen.getByText(t('runCountCaption', { count: 1 }))).toBeTruthy()
  })

  it('shows on the runs page only', () => {
    renderPanel(wireOf(runFixture('run-1-aaaaaaaa'), new Map([['run-1-aaaaaaaa', OWNER]])))
    expect(chatAction()).not.toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: zh.tabArtifacts }))
    expect(chatAction()).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: zh.tabRuns }))
    expect(chatAction()).not.toBeNull()
  })

  it('embeds the owner session conversation in the column on click', async () => {
    const view = runFixture('run-1-aaaaaaaa')
    const retain = retainFace()
    renderPanel(wireOf(view, new Map([['run-1-aaaaaaaa', OWNER]])), retain)
    expect(screen.queryByText(zh.chatColumnUnsupported)).toBeNull()
    fireEvent.click(chatAction() as HTMLElement)
    expect(retain).toHaveBeenCalledTimes(1)
    expect(retain).toHaveBeenCalledWith(OWNER)
    expect(await screen.findByText(zh.chatColumnUnsupported)).toBeTruthy()
    // Re-clicking the bound run keeps the one column.
    fireEvent.click(chatAction() as HTMLElement)
    expect(retain).toHaveBeenCalledTimes(1)
  })
})
