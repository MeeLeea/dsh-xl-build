// @vitest-environment jsdom
/**
 * The panel's embedded artifact column: an artifact link opens the file in the
 * standalone viewer beside the board, bound to the file's Session, instead of
 * leaving the board for the conversation.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { zh, type XlBuildKey } from '../src/client/locales.ts'
import { ArtifactColumn } from '../src/client/panel/ArtifactColumn.tsx'
import { WorkflowPanel } from '../src/client/panel/WorkflowPanel.tsx'
import type { WireSource, XlBuildView } from '../src/client/wire.ts'

const t = (key: XlBuildKey, params?: Record<string, string | number>): string => {
  const template = zh[key]
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (_, name: string) => String(params[name]))
}

/** One completed run with a node artifact, over a cataloged workflow. */
function runFixture(runId: string, artifactTitle: string): XlBuildView['runs'][number] {
  return {
    runId,
    workflowId: 'release',
    workflowHash: 'hash-' + runId,
    status: 'completed',
    nodes: [{
      nodeId: 'done',
      kind: 'output',
      attempt: 1,
      status: 'completed',
      startedAt: 1000,
      durationMs: 250,
      inputPreview: '',
      inputTruncated: false,
      outputPreview: '',
      outputTruncated: false,
          // On the wire an artifact's path is its full file address, naming the run's Session.
      artifacts: [{ id: artifactTitle, nodeId: 'done', kind: 'file', path: 'dsh-resource://file/session/session-1/out/' + artifactTitle, bytes: 12, title: artifactTitle }],
    }],
    edges: [],
    artifacts: [],
    totalDurationMs: 800,
  }
}

/** Snapshot object is stable so useSyncExternalStore never sees a fresh identity. */
function wireOf(view: XlBuildView): WireSource {
  const snapshot = { view, runOwners: undefined }
  return { getSnapshot: () => snapshot, subscribe: () => () => undefined }
}

/** A reference the retain fake hands back; its release flips `released`. */
interface FakeReference {
  readonly sessionId: string
  released: boolean
  release(): void
}

/** Retain fake in the shape of the sessions face: records targets and tracks releases. */
function fakeRetain() {
  const references: FakeReference[] = []
  const retain = vi.fn<(sessionId: string) => FakeReference>((sessionId) => {
    const reference: FakeReference = {
      sessionId,
      released: false,
      release: () => { reference.released = true },
    }
    references.push(reference)
    return reference
  })
  return { retain, references }
}

/* eslint-disable @typescript-eslint/no-explicit-any -- the renderer fake mirrors the host's erased signature */
/**
 * The host's factory renderer, narrowed to the one factory the column embeds:
 * it records every call and draws the address, or the fallback the column passed.
 */
function fakeRenderer(options: { readonly registered?: boolean } = {}) {
  const renderFactorySlot = vi.fn<any, any[]>((name: string, input: { address: string, onClose?: () => void }, opts?: { fallback?: ReactNode }) => (
    <div data-factory={name}>{options.registered === false ? opts?.fallback : input.address}</div>
  ))
  return renderFactorySlot
}

/** Host session-area component fake: it names the bound reference around its children. */
function fakeSessionProvider() {
  return ({ session, children }: { session: FakeReference, children?: ReactNode }) => (
    <div data-session={session.sessionId}>{children}</div>
  )
}

const ADDRESS = 'dsh-resource://file/session/session-1/out/one.md'

afterEach(() => { cleanup() })

describe('ArtifactColumn', () => {
  it('says the viewer is missing on a host without the session-area contract, and closes on request', () => {
    const { retain } = fakeRetain()
    const onClose = vi.fn()
    const { container } = render(<ArtifactColumn
      address={ADDRESS}
      sessionId="session-1"
      retainSession={retain}
      renderFactorySlot={fakeRenderer()}
      SessionProvider={undefined}
      width={560}
      onClose={onClose}
      t={t}
    />)

    expect(container.querySelector('.cm-editor')).toBeNull()
    expect(screen.getByText(zh.artifactViewerUnavailable)).toBeTruthy()
    // The header names the file, not the whole address.
    expect(screen.getByText('one.md')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: zh.artifactColumnClose }))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('embeds the viewer occurrence inside the bound Session and releases the reference on close', async () => {
    const { retain, references } = fakeRetain()
    const renderFactorySlot = fakeRenderer()
    const { container, unmount } = render(<ArtifactColumn
      address={ADDRESS}
      sessionId="session-1"
      retainSession={retain}
      renderFactorySlot={renderFactorySlot}
      SessionProvider={fakeSessionProvider() as any}
      width={560}
      onClose={vi.fn()}
      t={t}
    />)

    // Retention precedes the occurrence: nothing renders until the reference exists.
    await waitFor(() => { expect(container.querySelector('[data-factory="xl-build.file-view"]')).not.toBeNull() })
    expect(retain).toHaveBeenCalledExactlyOnceWith('session-1')
    expect(references[0]?.released).toBe(false)
    // The occurrence sits inside the Session binding of the retained reference.
    expect(container.querySelector('[data-session="session-1"] [data-factory="xl-build.file-view"]')?.textContent).toBe(ADDRESS)
    expect(renderFactorySlot).toHaveBeenCalledTimes(1)
    const [name, input] = renderFactorySlot.mock.calls[0]! as [string, { address: string, onClose?: () => void }]
    expect(name).toBe('xl-build.file-view')
    expect(input.address).toBe(ADDRESS)
    // The column header owns closing; the embedded viewer hides its own button.
    expect(input.onClose).toBeUndefined()

    unmount()
    expect(references[0]?.released).toBe(true)
  })

  it('shows the missing-viewer notice when no plugin registers the factory', async () => {
    const { retain } = fakeRetain()
    const { container } = render(<ArtifactColumn
      address={ADDRESS}
      sessionId="session-1"
      retainSession={retain}
      renderFactorySlot={fakeRenderer({ registered: false })}
      SessionProvider={fakeSessionProvider() as any}
      width={560}
      onClose={vi.fn()}
      t={t}
    />)

    // The host renders the fallback the column passed for an unregistered factory.
    await waitFor(() => { expect(screen.getByText(zh.artifactViewerUnavailable)).toBeTruthy() })
  })

  it('rebinds to another file Session: the old reference is released and the new one retained', async () => {
    const { retain, references } = fakeRetain()
    const { rerender } = render(<ArtifactColumn
      address={ADDRESS}
      sessionId="session-1"
      retainSession={retain}
      renderFactorySlot={fakeRenderer()}
      SessionProvider={fakeSessionProvider() as any}
      width={560}
      onClose={vi.fn()}
      t={t}
    />)
    await waitFor(() => { expect(references).toHaveLength(1) })

    rerender(<ArtifactColumn
      address="dsh-resource://file/session/session-2/out/two.md"
      sessionId="session-2"
      retainSession={retain}
      renderFactorySlot={fakeRenderer()}
      SessionProvider={fakeSessionProvider() as any}
      width={560}
      onClose={vi.fn()}
      t={t}
    />)

    await waitFor(() => { expect(references).toHaveLength(2) })
    expect(references[0]?.released).toBe(true)
    expect(references[1]?.released).toBe(false)
    expect(references[1]?.sessionId).toBe('session-2')
  })
})

describe('WorkflowPanel artifact wiring', () => {
  it('opens an artifact in the embedded column bound to its Session, and closes it from the header', async () => {
    const run = runFixture('run-1-aaaaaaaa', 'one.md')
    const view: XlBuildView = { catalog: { agents: [], workflows: [] }, runs: [run] }
    const { retain, references } = fakeRetain()
    const renderFactorySlot = fakeRenderer()
    const SessionProvider = fakeSessionProvider()
    const { container } = render(
      <WorkflowPanel
        wire={wireOf(view)}
        retainArtifactSession={retain}
        archiveRunSession={vi.fn()}
        renderFactorySlot={renderFactorySlot}
        SessionProvider={SessionProvider as any}
        t={t}
      />,
    )

    // Nothing is retained or rendered until an artifact link is followed.
    expect(container.querySelector('[data-xl-build-artifact]')).toBeNull()
    expect(retain).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('tab', { name: zh.tabArtifacts }))
    fireEvent.click(screen.getByRole('button', { name: 'one.md' }))

    const column = await waitFor(() => {
      const found = container.querySelector<HTMLElement>('[data-xl-build-artifact]')
      expect(found).not.toBeNull()
      return found!
    })
    // The board stays put: the artifacts page is still on screen beside the column.
    expect(screen.getByRole('tab', { name: zh.tabArtifacts }).getAttribute('aria-selected')).toBe('true')
    expect(retain).toHaveBeenCalledExactlyOnceWith('session-1')
    await waitFor(() => {
      expect(column.querySelector('[data-session="session-1"] [data-factory="xl-build.file-view"]')?.textContent).toBe(ADDRESS)
    })
    expect(references[0]?.released).toBe(false)

    fireEvent.click(within(column).getByRole('button', { name: zh.artifactColumnClose }))
    await waitFor(() => { expect(container.querySelector('[data-xl-build-artifact]')).toBeNull() })
    expect(references[0]?.released).toBe(true)
  })
})
