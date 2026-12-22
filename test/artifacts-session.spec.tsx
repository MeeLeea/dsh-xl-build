// @vitest-environment jsdom
/** Artifacts page session mode: owner-backed delete (archive), two-step confirm, failure alerts, and the shared selection. */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { zh, type XlBuildKey } from '../src/client/locales.ts'
import { ArtifactsPage } from '../src/client/panel/ArtifactsPage.tsx'
import { RunDeleteControl } from '../src/client/panel/RunDeleteControl.tsx'
import { WorkflowPanel } from '../src/client/panel/WorkflowPanel.tsx'
import type { WireSource, XlBuildView, XlBuildWire } from '../src/client/wire.ts'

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
      artifacts: [{ id: artifactTitle, nodeId: 'done', kind: 'file', path: 'out/' + artifactTitle, bytes: 12, title: artifactTitle }],
    }],
    edges: [],
    artifacts: [],
    totalDurationMs: 800,
  }
}

/** Snapshot object is stable so useSyncExternalStore never sees a fresh identity. */
function wireOf(view: XlBuildView | undefined, runOwners?: XlBuildWire['runOwners']): WireSource {
  const snapshot: XlBuildWire = { view, runOwners }
  return { getSnapshot: () => snapshot, subscribe: () => () => undefined }
}

/** A wire whose snapshot the spec can swap, notifying the panel like a real source. */
function mutableWire(initial: XlBuildWire): { source: WireSource, set(next: XlBuildWire): void } {
  let snapshot = initial
  const listeners = new Set<() => void>()
  return {
    source: {
      getSnapshot: () => snapshot,
      subscribe: (listener: () => void) => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    },
    set: (next: XlBuildWire): void => {
      snapshot = next
      for (const listener of [...listeners]) listener()
    },
  }
}

afterEach(() => { cleanup() })

describe('RunDeleteControl', () => {
  it('renders nothing without an owner session', () => {
    const { container } = render(<RunDeleteControl runId="run-1" ownerSessionId={undefined} onArchive={vi.fn()} t={t} />)
    expect(container.querySelector('button')).toBeNull()
  })

  it('arms, cancels, and disarms the two-step confirmation', () => {
    const onArchive = vi.fn<() => Promise<void>>()
    render(<RunDeleteControl runId="run-1-aaaaaaaa" ownerSessionId="session-run" onArchive={onArchive} t={t} />)
    expect(screen.queryByRole('button', { name: zh.deleteRunConfirm })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: t('deleteRunAria', { id: 'run-1-aa' }) }))
    expect(screen.getByRole('button', { name: zh.deleteRunConfirm })).toBeTruthy()
    expect(screen.getByRole('button', { name: zh.deleteRunCancel })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: zh.deleteRunCancel }))
    expect(screen.queryByRole('button', { name: zh.deleteRunConfirm })).toBeNull()
    expect(onArchive).not.toHaveBeenCalled()
  })

  it('surfaces a refusal as an inline alert', async () => {
    const onArchive = vi.fn<() => Promise<void>>().mockRejectedValue(new Error('workspace/session-active: run still active'))
    render(<RunDeleteControl runId="run-1-aaaaaaaa" ownerSessionId="session-run" onArchive={onArchive} t={t} />)
    fireEvent.click(screen.getByRole('button', { name: t('deleteRunAria', { id: 'run-1-aa' }) }))
    fireEvent.click(screen.getByRole('button', { name: zh.deleteRunConfirm }))
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toBe(t('deleteRunFailed', { reason: 'workspace/session-active: run still active' }))
    })
    // The confirmation pair stays for a retry.
    expect(screen.getByRole('button', { name: zh.deleteRunConfirm })).toBeTruthy()
    expect(onArchive).toHaveBeenCalledWith('run-1-aaaaaaaa')
  })
})

describe('ArtifactsPage session mode', () => {
  it('hides the delete control for runs the wire cannot attribute', () => {
    const view: XlBuildView = {
      catalog: { agents: [], workflows: [] },
      runs: [runFixture('run-1-aaaaaaaa', 'a.md')],
    }
    render(<ArtifactsPage
      view={view}
      run={view.runs[0] as XlBuildView['runs'][number]}
      onSelectRun={vi.fn()}
      runOwners={new Map([['other-run', 'session-other']])}
      onDeleteRun={vi.fn()}
      t={t}
      onOpen={vi.fn()}
    />)
    expect(screen.getByRole('button', { name: t('sessionRowAria', { id: 'run-1-aa' }) })).toBeTruthy()
    expect(screen.queryByRole('button', { name: zh.deleteRun })).toBeNull()
  })

  it('hides the delete control for a run rooted in its own conversation', () => {
    // Conversation-rooted runs name the initiating session as both their
    // run root and their initiator; a legacy run keeps a separate run-root.
    const rooted = { ...runFixture('run-1-aaaaaaaa', 'a.md'), sessionId: 'session-conversation', initiatorSessionId: 'session-conversation' }
    const legacy = { ...runFixture('run-2-aaaaaaaa', 'b.md'), sessionId: 'session-run-root', initiatorSessionId: 'session-conversation' }
    const view: XlBuildView = {
      catalog: { agents: [], workflows: [] },
      runs: [rooted, legacy],
    }
    render(<ArtifactsPage
      view={view}
      run={rooted}
      onSelectRun={vi.fn()}
      runOwners={new Map([['run-1-aaaaaaaa', 'session-conversation'], ['run-2-aaaaaaaa', 'session-run-root']])}
      onDeleteRun={vi.fn()}
      t={t}
      onOpen={vi.fn()}
    />)
    // Archiving the owner of a conversation-rooted run would archive the
    // conversation the user started it from, so its row offers no delete.
    expect(screen.queryByRole('button', { name: t('deleteRunAria', { id: 'run-1-aa' }) })).toBeNull()
    expect(screen.getByRole('button', { name: t('deleteRunAria', { id: 'run-2-aa' }) })).toBeTruthy()
  })
})

describe('WorkflowPanel delete wiring', () => {
  it('archives the run-root session through the injected command and drops the run from the wire', async () => {
    const first = runFixture('run-1-aaaaaaaa', 'one.md')
    const second = runFixture('run-2-aaaaaaaa', 'two.md')
    const owners = new Map([['run-1-aaaaaaaa', 'session-run-1'], ['run-2-aaaaaaaa', 'session-run-2']])
    const view: XlBuildView = { catalog: { agents: [], workflows: [] }, runs: [first, second] }
    const wire = mutableWire({ view, runOwners: owners })
    const archiveRunSession = vi.fn<(sessionId: string) => Promise<void>>().mockResolvedValue(undefined)
    render(<WorkflowPanel wire={wire.source} retainArtifactSession={vi.fn()} archiveRunSession={archiveRunSession} t={t} />)

    fireEvent.click(screen.getByRole('tab', { name: zh.tabArtifacts }))
    // The sliding window counts every run it holds, before and after the drop.
    expect(screen.getByText(t('runCountCaption', { count: 2 }))).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: t('deleteRunAria', { id: 'run-2-aa' }) }))
    fireEvent.click(screen.getByRole('button', { name: zh.deleteRunConfirm }))
    await waitFor(() => {
      expect(archiveRunSession).toHaveBeenCalledTimes(1)
    })
    expect(archiveRunSession).toHaveBeenCalledWith('session-run-2')

    // The archived set lands in the wire: the run disappears everywhere.
    wire.set({ view: { catalog: view.catalog, runs: [first] }, runOwners: owners })
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: t('sessionRowAria', { id: 'run-2-aa' }) })).toBeNull()
    })
    expect(screen.getByText(t('runCountCaption', { count: 1 }))).toBeTruthy()
    // The remaining run is still selectable and its board still opens artifacts.
    expect(screen.getByRole('button', { name: t('sessionRowAria', { id: 'run-1-aa' }) })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'one.md' })).toBeTruthy()
  })

  it('resolves the owner through the wire and refuses cleanly when none is known', async () => {
    const run = runFixture('run-1-aaaaaaaa', 'one.md')
    const view: XlBuildView = { catalog: { agents: [], workflows: [] }, runs: [run] }
    const archiveRunSession = vi.fn<(sessionId: string) => Promise<void>>()
    render(<WorkflowPanel wire={wireOf(view)} retainArtifactSession={vi.fn()} archiveRunSession={archiveRunSession} t={t} />)
    fireEvent.click(screen.getByRole('tab', { name: zh.tabArtifacts }))
    // No owner mapping: the delete control does not render, so the command is unreachable.
    expect(screen.queryByRole('button', { name: zh.deleteRun })).toBeNull()
    expect(archiveRunSession).not.toHaveBeenCalled()
  })
})

describe('ArtifactsPage run window', () => {
  it('keeps every row in the sliding window — the cap is visual, never a truncation', () => {
    const runs = Array.from({ length: 12 }, (_, i) => runFixture(String(i).padStart(8, '0') + 'aaaaaaaa', `w${i}.md`))
    const view: XlBuildView = { catalog: { agents: [], workflows: [] }, runs }
    render(<ArtifactsPage
      view={view}
      run={runs[0] as XlBuildView['runs'][number]}
      onSelectRun={vi.fn()}
      runOwners={undefined}
      onDeleteRun={vi.fn()}
      t={t}
      onOpen={vi.fn()}
    />)
    // All rows render — the window scrolls internally instead of dropping rows.
    for (const candidate of runs) {
      expect(screen.getByRole('button', { name: t('sessionRowAria', { id: candidate.runId.slice(0, 8) }) })).toBeTruthy()
    }
    expect(screen.getByText(t('runCountCaption', { count: 12 }))).toBeTruthy()
    // The selected run's board still renders below the window.
    expect(screen.getByRole('button', { name: 'w0.md' })).toBeTruthy()
  })
})
