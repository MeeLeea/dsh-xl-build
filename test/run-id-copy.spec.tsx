// @vitest-environment jsdom
/** The run rows' id-copy icon: full-id clipboard copy, confirmation feedback, and no row-selection side effect. */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { zh, type XlBuildKey } from '../src/client/locales.ts'
import { WorkflowPanel } from '../src/client/panel/WorkflowPanel.tsx'
import type { WireSource, XlBuildView } from '../src/client/wire.ts'

const t = (key: XlBuildKey, params?: Record<string, string | number>): string => {
  const template = zh[key]
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (_, name: string) => String(params[name]))
}

/** One bare run over an uncataloged workflow; only the id matters here. */
function runFixture(runId: string, status: XlBuildView['runs'][number]['status']): XlBuildView['runs'][number] {
  return {
    runId,
    workflowId: 'release',
    workflowHash: 'hash-' + runId,
    status,
    nodes: [],
    edges: [],
    artifacts: [],
  }
}

/** Two runs whose full ids are longer than the 8-char head the cell shows. */
const VIEW: XlBuildView = {
  catalog: { agents: [], workflows: [] },
  runs: [runFixture('run-aaaaaaaa1111', 'completed'), runFixture('run-bbbbbbbb2222', 'failed')],
}

/** Snapshot object is stable so useSyncExternalStore never sees a fresh identity. */
function wireOf(view: XlBuildView | undefined): WireSource {
  const snapshot = { view }
  return { getSnapshot: () => snapshot, subscribe: () => () => undefined }
}

function stubClipboard(writeText: (text: string) => Promise<void>): void {
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
}

function restoreClipboard(): void {
  Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true })
}

afterEach(() => { cleanup() })

describe('run row id copy', () => {
  it('copies the full run id and leaves the row selection where it was', async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined)
    stubClipboard(writeText)
    try {
      render(<WorkflowPanel wire={wireOf(VIEW)} openArtifact={vi.fn()} archiveRunSession={vi.fn()} t={t} />)
      const firstRow = screen.getByRole('button', { name: t('runRowAria', { id: 'run-aaaa' }) })
      const secondRow = screen.getByRole('button', { name: t('runRowAria', { id: 'run-bbbb' }) })
      expect(firstRow.getAttribute('aria-current')).toBe('true')
      // The copy icon and the row button are siblings in the same row: no
      // button nests inside another, so the icon stays reachable by keyboard.
      const copy = screen.getByRole('button', { name: t('copyRunIdAria', { id: 'run-bbbbbbbb2222' }) })
      expect(firstRow.contains(copy)).toBe(false)
      expect(copy.closest('li')).toBe(secondRow.closest('li'))
      // Clicking the icon writes the FULL id, not the 8-char head.
      fireEvent.click(copy)
      await waitFor(() => expect(writeText).toHaveBeenCalledWith('run-bbbbbbbb2222'))
      // The copied confirmation swaps the icon's accessible name.
      expect(screen.getByRole('button', { name: t('copiedRunIdAria', { id: 'run-bbbbbbbb2222' }) })).toBeTruthy()
      // Copying must not select the copied row.
      expect(firstRow.getAttribute('aria-current')).toBe('true')
      expect(secondRow.getAttribute('aria-current')).toBeNull()
      // Clicking the row itself still selects through the overlay button.
      fireEvent.click(secondRow)
      expect(secondRow.getAttribute('aria-current')).toBe('true')
      expect(firstRow.getAttribute('aria-current')).toBeNull()
    } finally { restoreClipboard() }
  })

  it('resets the copied confirmation after the timeout', async () => {
    vi.useFakeTimers()
    stubClipboard(vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined))
    try {
      render(<WorkflowPanel wire={wireOf(VIEW)} openArtifact={vi.fn()} archiveRunSession={vi.fn()} t={t} />)
      fireEvent.click(screen.getByRole('button', { name: t('copyRunIdAria', { id: 'run-aaaaaaaa1111' }) }))
      await act(async () => { await Promise.resolve(); await Promise.resolve() })
      expect(screen.getByRole('button', { name: t('copiedRunIdAria', { id: 'run-aaaaaaaa1111' }) })).toBeTruthy()
      act(() => { vi.advanceTimersByTime(1500) })
      expect(screen.queryByRole('button', { name: t('copiedRunIdAria', { id: 'run-aaaaaaaa1111' }) })).toBeNull()
      expect(screen.getByRole('button', { name: t('copyRunIdAria', { id: 'run-aaaaaaaa1111' }) })).toBeTruthy()
    } finally {
      vi.useRealTimers()
      restoreClipboard()
    }
  })
})
