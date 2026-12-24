// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readLogSelection } from '../src/client/panel/useLogSelection.ts'
import { SimPage } from '../src/client/panel/SimPage.tsx'
import type { SimulationController } from '../src/client/panel/useSimulation.ts'
import type { SimulationPanelRemote } from '../src/client/sim-remote.ts'
import { zh, type XlBuildKey } from '../src/client/locales.ts'

// Mirror the CodeBlock DOM the selection reader relies on: one `.line` span
// per log line, like the real component's plain and settled-shiki arms.
vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  CodeBlock: ({ code }: { code: string }) => (
    <pre><code>{code.split('\n').map((line, index) => <span key={index} className="line">{line}</span>)}</code></pre>
  ),
}))

const t = (key: XlBuildKey, params?: Record<string, string | number>): string => {
  const template = zh[key]
  return params === undefined ? template : template.replace(/\{(\w+)\}/g, (_, name: string) => String(params[name]))
}

/** Build a CodeBlock-shaped host: one `.line` span per log line. */
function hostWithLines(lines: readonly string[]): HTMLElement {
  const host = document.createElement('div')
  const code = document.createElement('code')
  for (const [index, line] of lines.entries()) {
    if (index > 0) code.append(document.createTextNode('\n'))
    const span = document.createElement('span')
    span.className = 'line'
    span.textContent = line
    code.append(span)
  }
  host.append(code)
  document.body.append(host)
  return host
}

function selectNode(node: Node, start = 0, end?: number): Selection {
  const range = document.createRange()
  range.setStart(node, start)
  range.setEnd(node, end ?? (node.textContent?.length ?? 0))
  const selection = window.getSelection()!
  selection.removeAllRanges()
  selection.addRange(range)
  return selection
}

afterEach(() => {
  cleanup()
  window.getSelection()?.removeAllRanges()
  document.body.innerHTML = ''
})

describe('readLogSelection', () => {
  it('maps the selected line span to its global line number', () => {
    const host = hostWithLines(['first line', 'second line', 'third line'])
    const line = host.querySelectorAll('.line')[1]!
    const selection = selectNode(line.firstChild!, 0, 6)
    const anchor = readLogSelection(host, selection, 10)
    expect(anchor).not.toBeNull()
    expect(anchor!.text).toBe('second')
    expect(anchor!.startLine).toBe(11)
    expect(anchor!.endLine).toBe(11)
  })

  it('spans multiple lines into a start/end range', () => {
    const host = hostWithLines(['alpha', 'beta', 'gamma'])
    const lines = host.querySelectorAll('.line')
    const range = document.createRange()
    range.setStart(lines[0]!.firstChild!, 0)
    range.setEnd(lines[2]!.firstChild!, 5)
    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)
    const anchor = readLogSelection(host, selection, 1)
    expect(anchor!.startLine).toBe(1)
    expect(anchor!.endLine).toBe(3)
  })

  it('returns null for a collapsed or outside selection', () => {
    const host = hostWithLines(['alpha'])
    const collapsed = window.getSelection()!
    collapsed.removeAllRanges()
    expect(readLogSelection(host, collapsed, 1)).toBeNull()
    const outside = document.createElement('span')
    outside.textContent = 'elsewhere'
    document.body.append(outside)
    const selection = selectNode(outside.firstChild!)
    expect(readLogSelection(host, selection, 1)).toBeNull()
  })
})

function simulationStub(): SimulationController {
  return {
    view: {
      projects: [{ projectId: 'p1', rootPath: '/p1', updatedAt: 1, manifest: { entries: [], settings: {} } }],
      jobs: [{
        jobId: 'j1', projectId: 'p1', tool: 'verilog', status: 'passed',
        phases: [], diagnostics: [], diagnosticsTruncated: false,
        artifacts: [{ path: 'sim.log', kind: 'log' }],
      }],
      checks: {},
    },
    loaded: true,
    loading: false,
    hasSnapshot: true,
    error: undefined,
    notice: undefined,
    pending: undefined,
    execute: vi.fn(),
    refresh: vi.fn(),
  } as unknown as SimulationController
}

function remoteStub(logText: string): SimulationPanelRemote {
  return {
    xlBuildSimulation: {
      snapshot: vi.fn(),
      execute: vi.fn(),
      readSource: vi.fn(async () => ({ ok: true as const, value: logText })),
    },
    directoryPicker: { pick: vi.fn() },
  } as unknown as SimulationPanelRemote
}

describe('SimPage log quoting', () => {
  it('quotes the selected log line into the conversation column with its line range', async () => {
    const onQuoteLog = vi.fn(() => 'ok' as const)
    render(<SimPage
      simulation={simulationStub()}
      t={t}
      remote={remoteStub('first line\nsecond line\nthird line')}
      selectedProjectId="p1"
      onSelectProject={vi.fn()}
      onOpenFile={vi.fn()}
      onOpenFiles={vi.fn()}
      onQuoteLog={onQuoteLog}
    />)
    await waitFor(() => {
      expect(document.querySelectorAll('.line').length).toBe(3)
    })
    const line = [...document.querySelectorAll('.line')].find((span) => span.textContent === 'second line')!
    act(() => {
      selectNode(line.firstChild!)
      document.dispatchEvent(new Event('selectionchange'))
    })
    const button = await screen.findByRole('button', { name: zh.simQuoteToChat })
    act(() => { button.click() })
    expect(onQuoteLog).toHaveBeenCalledTimes(1)
    const quote = onQuoteLog.mock.calls[0]![0]
    expect(quote.text).toBe('second line')
    expect(quote.submit).toBe(false)
    expect(quote.summary.label).toBe('sim.log:2-2')
    expect(quote.summary.title).toBe('sim.log')
    expect(screen.getByRole('status').textContent).toBe(zh.simQuoteDone)
  })

  it('submits automatically when the auto-send toggle is on', async () => {
    const onQuoteLog = vi.fn(() => 'sent' as const)
    render(<SimPage
      simulation={simulationStub()}
      t={t}
      remote={remoteStub('only line')}
      selectedProjectId="p1"
      onSelectProject={vi.fn()}
      onOpenFile={vi.fn()}
      onOpenFiles={vi.fn()}
      onQuoteLog={onQuoteLog}
    />)
    await waitFor(() => {
      expect(document.querySelectorAll('.line').length).toBe(1)
    })
    act(() => { screen.getByRole('checkbox', { name: zh.simQuoteAutoSend }).click() })
    const line = document.querySelector('.line')!
    act(() => {
      selectNode(line.firstChild!)
      document.dispatchEvent(new Event('selectionchange'))
    })
    const button = await screen.findByRole('button', { name: zh.simQuoteToChat })
    act(() => { button.click() })
    expect(onQuoteLog.mock.calls[0]![0].submit).toBe(true)
    expect(screen.getByRole('status').textContent).toBe(zh.simQuoteSent)
  })

  it('shows an alert instead of clearing the selection when delivery is blocked', async () => {
    const onQuoteLog = vi.fn(() => 'blocked' as const)
    render(<SimPage
      simulation={simulationStub()}
      t={t}
      remote={remoteStub('only line')}
      selectedProjectId="p1"
      onSelectProject={vi.fn()}
      onOpenFile={vi.fn()}
      onOpenFiles={vi.fn()}
      onQuoteLog={onQuoteLog}
    />)
    await waitFor(() => {
      expect(document.querySelectorAll('.line').length).toBe(1)
    })
    const line = document.querySelector('.line')!
    act(() => {
      selectNode(line.firstChild!)
      document.dispatchEvent(new Event('selectionchange'))
    })
    const button = await screen.findByRole('button', { name: zh.simQuoteToChat })
    act(() => { button.click() })
    expect(screen.getByRole('alert').textContent).toBe(zh.simQuoteBlocked)
  })
})
