// @vitest-environment jsdom
/** Independent run stop/delete controls, owner command routing, and confirmation failures. */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { zh, type XlBuildKey } from '../src/client/locales.ts'
import { RunDeleteControl } from '../src/client/panel/RunDeleteControl.tsx'
import { RunStopControl } from '../src/client/panel/RunStopControl.tsx'
import { WorkflowPanel } from '../src/client/panel/WorkflowPanel.tsx'
import type { WireSource, XlBuildView, XlBuildWire } from '../src/client/wire.ts'

const t = (key: XlBuildKey, params?: Record<string, string | number>): string => {
  const template = zh[key]
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (_, name: string) => String(params[name]))
}

/** One run with a node artifact, over a cataloged workflow. */
function runFixture(runId: string, artifactTitle: string, status: XlBuildView['runs'][number]['status'] = 'completed'): XlBuildView['runs'][number] {
  return {
    runId,
    workflowId: 'release',
    status,
    nodes: [{
      nodeId: 'done',
      kind: 'output',
      attempt: 1,
      status: status === 'running' ? 'running' : 'completed',
      startedAt: 1000,
      durationMs: 250,
      inputPreview: '',
      inputTruncated: false,
      outputPreview: '',
      outputTruncated: false,
      artifacts: [{ id: artifactTitle, kind: 'file', path: 'out/' + artifactTitle, bytes: 12, title: artifactTitle }],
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
  it('arms, cancels, and disarms the two-step confirmation', () => {
    const onDelete = vi.fn<() => Promise<void>>()
    render(<RunDeleteControl runId="run-1-aaaaaaaa" onDelete={onDelete} t={t} />)
    expect(screen.queryByRole('button', { name: zh.deleteRunConfirm })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: t('deleteRunAria', { id: 'run-1-aa' }) }))
    expect(screen.getByRole('button', { name: zh.deleteRunConfirm })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: zh.deleteRunCancel }))
    expect(screen.queryByRole('button', { name: zh.deleteRunConfirm })).toBeNull()
    expect(onDelete).not.toHaveBeenCalled()
  })

  it('surfaces a refusal as an inline alert', async () => {
    const onDelete = vi.fn<() => Promise<void>>().mockRejectedValue(new Error('record mirror failed'))
    render(<RunDeleteControl runId="run-1-aaaaaaaa" onDelete={onDelete} t={t} />)
    fireEvent.click(screen.getByRole('button', { name: t('deleteRunAria', { id: 'run-1-aa' }) }))
    fireEvent.click(screen.getByRole('button', { name: zh.deleteRunConfirm }))
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toBe(t('deleteRunFailed', { reason: 'record mirror failed' }))
    })
    expect(screen.getByRole('button', { name: zh.deleteRunConfirm })).toBeTruthy()
    expect(onDelete).toHaveBeenCalledWith('run-1-aaaaaaaa')
  })
})

describe('RunStopControl', () => {
  it('stops without a confirmation and surfaces command failures', async () => {
    const onStop = vi.fn<() => Promise<void>>().mockRejectedValue(new Error('stop unavailable'))
    render(<RunStopControl runId="run-1-aaaaaaaa" onStop={onStop} t={t} />)
    fireEvent.click(screen.getByRole('button', { name: t('stopRunAria', { id: 'run-1-aa' }) }))
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toBe(t('stopRunFailed', { reason: 'stop unavailable' }))
    })
    expect(onStop).toHaveBeenCalledWith('run-1-aaaaaaaa')
    expect(onStop).toHaveBeenCalledTimes(1)
  })
})

describe('WorkflowPanel run commands', () => {
  it('deletes private records through the initiating session, never the session archive API', async () => {
    const rooted = { ...runFixture('run-1-aaaaaaaa', 'a.md'), sessionId: 'session-conversation', initiatorSessionId: 'session-conversation' }
    const legacy = { ...runFixture('run-2-aaaaaaaa', 'b.md'), sessionId: 'session-run-root', initiatorSessionId: 'session-conversation' }
    const view: XlBuildView = { catalog: { agents: [], workflows: [] }, runs: [rooted, legacy] }
    const runCommand = vi.fn<(sessionId: string, line: string) => Promise<void>>().mockResolvedValue(undefined)
    render(<WorkflowPanel
      wire={wireOf(view, new Map([['run-1-aaaaaaaa', 'session-conversation'], ['run-2-aaaaaaaa', 'session-run-root']]))}
      runCommand={runCommand}
      t={t}
    />)
    fireEvent.click(screen.getByRole('button', { name: t('deleteRunAria', { id: 'run-1-aa' }) }))
    fireEvent.click(screen.getByRole('button', { name: zh.deleteRunConfirm }))
    await waitFor(() => {
      expect(runCommand).toHaveBeenCalledWith('session-conversation', '/workflow delete run-1-aaaaaaaa')
    })
    expect(runCommand).toHaveBeenCalledTimes(1)
  })

  it('drops a deleted run only after the wire projection changes', async () => {
    const first = runFixture('run-1-aaaaaaaa', 'one.md')
    const second = runFixture('run-2-aaaaaaaa', 'two.md')
    const owners = new Map([['run-1-aaaaaaaa', 'session-run-1'], ['run-2-aaaaaaaa', 'session-run-2']])
    const view: XlBuildView = { catalog: { agents: [], workflows: [] }, runs: [first, second] }
    const wire = mutableWire({ view, runOwners: owners })
    const runCommand = vi.fn<(sessionId: string, line: string) => Promise<void>>().mockResolvedValue(undefined)
    render(<WorkflowPanel wire={wire.source} retainArtifactSession={vi.fn()} runCommand={runCommand} t={t} />)
    expect(screen.getByText(t('runCountCaption', { count: 2 }))).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: t('deleteRunAria', { id: 'run-2-aa' }) }))
    fireEvent.click(screen.getByRole('button', { name: zh.deleteRunConfirm }))
    await waitFor(() => { expect(runCommand).toHaveBeenCalledWith('session-run-2', '/workflow delete run-2-aaaaaaaa') })
    wire.set({ view: { catalog: view.catalog, runs: [first], deletedRunIds: ['run-2-aaaaaaaa'] }, runOwners: owners })
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: t('runRowAria', { id: 'run-2-aa' }) })).toBeNull()
    })
    expect(screen.getByText(t('runCountCaption', { count: 1 }))).toBeTruthy()
    expect(screen.getByRole('button', { name: 'one.md' })).toBeTruthy()
  })

  it('keeps delete visible without an owner but refuses instead of choosing a session', async () => {
    const run = runFixture('run-1-aaaaaaaa', 'one.md')
    const view: XlBuildView = { catalog: { agents: [], workflows: [] }, runs: [run] }
    const runCommand = vi.fn<(sessionId: string, line: string) => Promise<void>>()
    render(<WorkflowPanel wire={wireOf(view)} retainArtifactSession={vi.fn()} runCommand={runCommand} t={t} />)
    fireEvent.click(screen.getByRole('button', { name: t('deleteRunAria', { id: 'run-1-aa' }) }))
    fireEvent.click(screen.getByRole('button', { name: zh.deleteRunConfirm }))
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toBe(t('deleteRunFailed', { reason: zh.runCommandNoOwner }))
    })
    expect(runCommand).not.toHaveBeenCalled()
  })

  it('shows only stop for an active run and sends the independent stop command', async () => {
    const run = runFixture('run-1-aaaaaaaa', 'one.md', 'running')
    const view: XlBuildView = { catalog: { agents: [], workflows: [] }, runs: [run] }
    const runCommand = vi.fn<(sessionId: string, line: string) => Promise<void>>().mockResolvedValue(undefined)
    render(<WorkflowPanel
      wire={wireOf(view, new Map([['run-1-aaaaaaaa', 'session-run-1']]))}
      runCommand={runCommand}
      t={t}
    />)
    expect(screen.queryByRole('button', { name: zh.deleteRun })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: t('stopRunAria', { id: 'run-1-aa' }) }))
    await waitFor(() => { expect(runCommand).toHaveBeenCalledWith('session-run-1', '/workflow stop run-1-aaaaaaaa') })
    expect(runCommand).toHaveBeenCalledTimes(1)
  })
})

describe('Runs page sliding window', () => {
  it('keeps every row in the sliding window — the cap is visual, never a truncation', () => {
    const runs = Array.from({ length: 12 }, (_, i) => runFixture(String(i).padStart(8, '0') + 'aaaaaaaa', `w${i}.md`))
    const view: XlBuildView = { catalog: { agents: [], workflows: [] }, runs }
    render(<WorkflowPanel wire={wireOf(view)} runCommand={vi.fn()} t={t} />)
    for (const candidate of runs) {
      expect(screen.getByRole('button', { name: t('runRowAria', { id: candidate.runId.slice(0, 8) }) })).toBeTruthy()
    }
    expect(screen.getByText(t('runCountCaption', { count: 12 }))).toBeTruthy()
    expect(screen.getByRole('button', { name: 'w0.md' })).toBeTruthy()
  })
})
