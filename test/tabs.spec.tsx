// @vitest-environment jsdom
/** The in-panel tab strip: default page per data, page switching, roving-tabindex keys, shared run selection, and the runs page's side cards. */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { zh, type XlBuildKey } from '../src/client/locales.ts'
import { WorkflowPanel } from '../src/client/panel/WorkflowPanel.tsx'
import type { WireSource, XlBuildView } from '../src/client/wire.ts'

// Tab navigation is isolated from the Remote-bound workbench pages here;
// their own spec supplies real projection, Session, and workspace-files fakes.
vi.mock('../src/client/panel/FilesPage.tsx', () => ({ FilesPage: () => <div>Files workbench</div> }))
vi.mock('../src/client/panel/SimPage.tsx', () => ({ SimPage: () => <div>Simulation workbench</div> }))

const t = (key: XlBuildKey, params?: Record<string, string | number>): string => {
  const template = zh[key]
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (_, name: string) => String(params[name]))
}

const MERMAID = 'flowchart TD\n  start(["input"])\n'

/** Catalog fixture: one agent with a full prompt, one two-node workflow with a flow edge. */
function catalogFixture(): XlBuildView['catalog'] {
  return {
    agents: [{
      id: 'reviewer',
      name: 'Reviewer',
      description: 'Reviews a diff.',
      prompt: '## Role\nYou review diffs.\n- Inspect every hunk.',
    }],
    workflows: [{
      id: 'release',
      name: 'Release',
      mermaid: MERMAID,
      nodes: [
        { id: 'start', kind: 'input' },
        { id: 'done', kind: 'output' },
      ],
      edges: [{ id: 'e1', from: 'start', to: 'done', kind: 'flow' }],
    }],
  }
}

/** One completed run over the fixture workflow, with two timed nodes and one artifact. */
function runFixture(runId: string, workflowId: string): XlBuildView['runs'][number] {
  return {
    runId,
    workflowId,
    status: 'completed',
    nodes: [
      {
        nodeId: 'start',
        kind: 'input',
        attempt: 1,
        status: 'completed',
        startedAt: 1000,
        durationMs: 500,
        inputPreview: '',
        inputTruncated: false,
        outputPreview: 'hello',
        outputTruncated: false,
        artifacts: [],
        // Settled token usage: the wire still carries it, but the timeline no
        // longer plots token figures.
        usage: { uncachedInputTokens: 1200, cacheReadTokens: 340, cacheWriteTokens: 0, outputTokens: 560 },
      },
      {
        nodeId: 'done',
        kind: 'output',
        attempt: 1,
        status: 'completed',
        startedAt: 1500,
        durationMs: 250,
        inputPreview: '',
        inputTruncated: false,
        outputPreview: '',
        outputTruncated: false,
        artifacts: [{ id: 'a1', kind: 'file', path: 'output.md', bytes: 12, title: 'output.md' }],
      },
    ],
    edges: [{ edgeId: 'e1', from: 'start', to: 'done', kind: 'flow', format: 'text', bytes: 13 }],
    artifacts: [],
    totalDurationMs: 800,
    memoryBytes: 88,
  }
}

/** A bare second run over an uncataloged workflow. */
function otherRunFixture(): XlBuildView['runs'][number] {
  return {
    runId: 'run-2-aaaaaaaa',
    workflowId: 'other',
    status: 'failed',
    nodes: [],
    edges: [],
    artifacts: [],
  }
}

/** Snapshot object is stable so useSyncExternalStore never sees a fresh identity. */
function wireOf(view: XlBuildView | undefined): WireSource {
  const snapshot = { view }
  return { getSnapshot: () => snapshot, subscribe: () => () => undefined }
}

afterEach(() => { cleanup() })

describe('WorkflowPanel tab strip', () => {
  it('opens on the runs page when runs exist', () => {
    const view: XlBuildView = { catalog: catalogFixture(), runs: [runFixture('run-1', 'release')] }
    render(<WorkflowPanel wire={wireOf(view)} openArtifact={vi.fn()} archiveRunSession={vi.fn()} t={t} />)
    expect(screen.getByRole('tab', { name: zh.tabRuns }).getAttribute('aria-selected')).toBe('true')
    expect(screen.getAllByRole('tabpanel')).toHaveLength(1)
    // The runs page carries the run table; the Mermaid export rides the
    // catalog page's structure preview, not here.
    expect(screen.getByRole('button', { name: t('runRowAria', { id: 'run-1' }) })).toBeTruthy()
    expect(screen.getByText('800 ms')).toBeTruthy()
    expect(screen.getByText('1 个产出')).toBeTruthy()
    // The sliding window announces how many runs it holds.
    expect(screen.getByText(t('runCountCaption', { count: 1 }))).toBeTruthy()
    expect(screen.queryByRole('button', { name: zh.downloadMermaid })).toBeNull()
    // The timeline rides the runs page now: the side card under the run table.
    expect(screen.queryByText(zh.mentionSection)).toBeNull()
  })

  it('opens on the catalog page when no runs exist, and the runs page shows its empty state', () => {
    const view: XlBuildView = { catalog: catalogFixture(), runs: [] }
    render(<WorkflowPanel wire={wireOf(view)} openArtifact={vi.fn()} archiveRunSession={vi.fn()} t={t} />)
    expect(screen.getByRole('tab', { name: zh.tabCatalog }).getAttribute('aria-selected')).toBe('true')
    expect(screen.getByText('Reviewer')).toBeTruthy()
    // The agent tiles open no prompt column until one is activated.
    expect(document.querySelector('[data-xl-build-prompt]')).toBeNull()
    expect(screen.getByText(zh.catalogStructureHeading)).toBeTruthy()
    expect(document.querySelector('svg[role="group"]')).toBeTruthy()
    expect(screen.queryByText(zh.emptyNoRuns)).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: zh.tabRuns }))
    expect(screen.getByText(zh.emptyNoRuns)).toBeTruthy()
  })

  it('switches pages through the tab buttons', () => {
    const view: XlBuildView = { catalog: catalogFixture(), runs: [runFixture('run-1', 'release')] }
    const { container } = render(<WorkflowPanel wire={wireOf(view)} openArtifact={vi.fn()} archiveRunSession={vi.fn()} t={t} />)
    fireEvent.click(screen.getByRole('tab', { name: zh.tabCatalog }))
    // The title's decorative glyph is an svg too; the topology graph is the one with role=group.
    expect(document.querySelector('svg[role="group"]')).toBeTruthy()
    expect((screen.getByRole('button', { name: t('catalogWorkflowAria', { name: 'Release' }) }) as HTMLButtonElement).getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(screen.getByRole('tab', { name: zh.tabRuns }))
    // The runs page keeps its topology and mounts the artifact board card.
    expect(container.querySelector('svg[role="group"]')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'output.md' })).toBeTruthy()
  })

  it('moves activation and focus with the arrow keys', () => {
    const view: XlBuildView = { catalog: catalogFixture(), runs: [runFixture('run-1', 'release')] }
    render(<WorkflowPanel wire={wireOf(view)} openArtifact={vi.fn()} archiveRunSession={vi.fn()} t={t} />)
    const tablist = screen.getByRole('tablist')
    // Four tabs: runs (last) -> ArrowRight wraps to files (first).
    fireEvent.keyDown(tablist, { key: 'ArrowRight' })
    const files = screen.getByRole('tab', { name: zh.tabFiles })
    expect(files.getAttribute('aria-selected')).toBe('true')
    expect(document.activeElement).toBe(files)
    expect(document.activeElement?.id).toBe('xl-build-tab-files')
    // ArrowLeft wraps back to runs.
    fireEvent.keyDown(tablist, { key: 'ArrowLeft' })
    expect(screen.getByRole('tab', { name: zh.tabRuns }).getAttribute('aria-selected')).toBe('true')
    // Home jumps to files; End jumps to runs.
    fireEvent.keyDown(tablist, { key: 'Home' })
    expect(files.getAttribute('aria-selected')).toBe('true')
    expect(files.tabIndex).toBe(0)
    expect(screen.getByRole('tab', { name: zh.tabRuns }).tabIndex).toBe(-1)
    expect(document.getElementById('xl-build-panel-files')).toBeTruthy()
    fireEvent.keyDown(tablist, { key: 'End' })
    expect(screen.getByRole('tab', { name: zh.tabRuns }).getAttribute('aria-selected')).toBe('true')
  })

  it('selecting a run row updates the shared run selection', () => {
    const view: XlBuildView = { catalog: catalogFixture(), runs: [runFixture('run-1', 'release'), otherRunFixture()] }
    render(<WorkflowPanel wire={wireOf(view)} openArtifact={vi.fn()} archiveRunSession={vi.fn()} t={t} />)
    const firstRow = screen.getByRole('button', { name: t('runRowAria', { id: 'run-1' }) })
    expect(firstRow.getAttribute('aria-current')).toBe('true')
    fireEvent.click(screen.getByRole('button', { name: t('runRowAria', { id: 'run-2-aa' }) }))
    const secondRow = screen.getByRole('button', { name: t('runRowAria', { id: 'run-2-aa' }) })
    expect(secondRow.getAttribute('aria-current')).toBe('true')
    expect(firstRow.getAttribute('aria-current')).toBeNull()
  })

  it("shows the selected run's timeline in a side card on the runs page", () => {
    const view: XlBuildView = { catalog: catalogFixture(), runs: [runFixture('run-1', 'release')] }
    render(<WorkflowPanel wire={wireOf(view)} openArtifact={vi.fn()} archiveRunSession={vi.fn()} t={t} />)
    // The timeline has no tab of its own: it rides the runs page beside the artifact board.
    expect(screen.queryByRole('tab', { name: zh.timelineHeading })).toBeNull()
    // Two separate cards ride one frameless window: the artifact card and
    // the timeline card share the window's single resize strip.
    expect(screen.getByText(zh.timelineHeading)).toBeTruthy()
    expect(screen.getAllByText(zh.artifactsHeading).length).toBeGreaterThan(0)
    expect(screen.getByRole('separator', { name: t('resizeBlock', { name: zh.runsCardsHeading }) })).toBeTruthy()
    // The seam between the two cards drags their width split; its row holds
    // the artifact card, the seam, and the timeline card.
    const seam = screen.getByRole('separator', { name: t('runsCardsSplitAria') })
    const row = seam.parentElement as HTMLElement
    expect(row.children.length).toBe(3)
    expect((row.children[0] as HTMLElement).textContent).toContain(zh.artifactsHeading)
    expect((row.children[2] as HTMLElement).textContent).toContain(zh.timelineHeading)
  })

  it('plots the selected run\'s nodes as bars on a shared horizontal time axis', () => {
    const view: XlBuildView = { catalog: catalogFixture(), runs: [runFixture('run-1', 'release')] }
    render(<WorkflowPanel wire={wireOf(view)} openArtifact={vi.fn()} archiveRunSession={vi.fn()} t={t} />)
    // The offset column leads each row: origin at zero, then the run's starts.
    expect(screen.getByText('+0.0s')).toBeTruthy()
    expect(screen.getByText('+0.5s')).toBeTruthy()
    const doneRow = screen.getByRole('listitem', { name: t('tlBarAria', { id: 'done', start: '+0.5s', ms: 250 }) })
    const bar = doneRow.querySelector('span[style]') as HTMLElement | null
    expect(bar).toBeTruthy()
    // 500 ms into a 750 ms span offsets the bar to two thirds; 250 ms is a third of it.
    expect(bar?.style.left).toContain('66.66')
    expect(bar?.style.width).toContain('33.33')
    expect(screen.getByText(zh['runStatus.completed'] + ' · 250 ms')).toBeTruthy()
  })

  it('keeps token figures out of the timeline', () => {
    const view: XlBuildView = { catalog: catalogFixture(), runs: [runFixture('run-1', 'release')] }
    render(<WorkflowPanel wire={wireOf(view)} openArtifact={vi.fn()} archiveRunSession={vi.fn()} t={t} />)
    // The fixture's start node carries settled usage (2100 tokens); its row still
    // names only the offset, the status, and the duration.
    expect(screen.getByText(zh['runStatus.completed'] + ' · 500 ms')).toBeTruthy()
    expect(screen.queryByText(/\d[\d.]*[kM]? tok/)).toBeNull()
  })

  it('names the model each node ran on at the end of its timeline row', () => {
    const base = runFixture('run-1', 'release')
    const [start, done] = base.nodes
    const view: XlBuildView = {
      catalog: catalogFixture(),
      runs: [{
        ...base,
        nodes: [
          { ...start!, models: [{ provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' }] },
          { ...done!, models: [{ provider: 'openai', model: 'gpt-x' }] },
        ],
      }],
    }
    render(<WorkflowPanel wire={wireOf(view)} openArtifact={vi.fn()} archiveRunSession={vi.fn()} t={t} />)
    // The meta line ends with the model id; its tooltip names the provider, the
    // model, and the reasoning effort when the route has one.
    const startMeta = screen.getByText(zh['runStatus.completed'] + ' · 500 ms · deepseek-chat')
    expect(startMeta.getAttribute('title')).toBe('deepseek / deepseek-chat · high')
    const doneMeta = screen.getByText(zh['runStatus.completed'] + ' · 250 ms · gpt-x')
    expect(doneMeta.getAttribute('title')).toBe('openai / gpt-x')
  })

  it("swaps the timeline card to the run whose row is clicked", () => {
    const view: XlBuildView = { catalog: catalogFixture(), runs: [runFixture('run-1', 'release'), otherRunFixture()] }
    render(<WorkflowPanel wire={wireOf(view)} openArtifact={vi.fn()} archiveRunSession={vi.fn()} t={t} />)
    // The window head counts every run the wire carries; the card plots the selected one.
    expect(screen.getAllByRole('listitem', { name: t('tlBarAria', { id: 'done', start: '+0.5s', ms: 250 }) })).toHaveLength(1)
    expect(screen.queryByText(zh.tlEmpty)).toBeNull()
    // Clicking the node-less run's row swaps the card to that run's timeline.
    fireEvent.click(screen.getByRole('button', { name: t('runRowAria', { id: 'run-2-aa' }) }))
    expect(screen.queryByRole('listitem', { name: t('tlBarAria', { id: 'done', start: '+0.5s', ms: 250 }) })).toBeNull()
    expect(screen.getByText(zh.tlEmpty)).toBeTruthy()
  })

  it('shows the selected run\'s artifact board beside the timeline and swaps it with the row selection', () => {
    const emptyRun: XlBuildView['runs'][number] = {
      runId: 'run-3-aaaaaaaa',
      workflowId: 'other',
      status: 'cancelled',
      nodes: [],
      edges: [],
      artifacts: [],
    }
    const view: XlBuildView = { catalog: catalogFixture(), runs: [runFixture('run-1', 'release'), emptyRun] }
    render(<WorkflowPanel wire={wireOf(view)} openArtifact={vi.fn()} archiveRunSession={vi.fn()} t={t} />)
    // The first run is selected and its board is the one shown.
    expect(screen.getByRole('button', { name: t('runRowAria', { id: 'run-1' }) }).getAttribute('aria-current')).toBe('true')
    expect(screen.getByRole('button', { name: 'output.md' })).toBeTruthy()
    expect(screen.queryByText(zh.noArtifacts)).toBeNull()
    // Selecting the empty run swaps the board and the row selection.
    fireEvent.click(screen.getByRole('button', { name: t('runRowAria', { id: 'run-3-aa' }) }))
    expect(screen.getByRole('button', { name: t('runRowAria', { id: 'run-3-aa' }) }).getAttribute('aria-current')).toBe('true')
    expect(screen.queryByRole('button', { name: 'output.md' })).toBeNull()
    expect(screen.getByText(zh.noArtifacts)).toBeTruthy()
  })
})

/** The board svg (role="group"), failing loudly when absent. */
function topologySvg(): Element {
  const svg = document.querySelector('svg[role="group"]')
  if (svg === null) throw new Error('missing topology svg')
  return svg
}

/** Wheel the graph scroll container the way the browser delivers the gesture. */
function wheelOnGraph(deltaY: number, ctrlKey: boolean): void {
  const scroll = topologySvg().parentElement
  if (scroll === null) throw new Error('missing graph scroll container')
  fireEvent.wheel(scroll, { ctrlKey, deltaY, clientX: 8, clientY: 8 })
}

describe('WorkflowPanel graph zoom', () => {
  it('zooms the catalog preview on Ctrl+wheel and carries the scale across pages', () => {
    const view: XlBuildView = { catalog: catalogFixture(), runs: [runFixture('run-1', 'release')] }
    render(<WorkflowPanel wire={wireOf(view)} openArtifact={vi.fn()} archiveRunSession={vi.fn()} t={t} />)
    fireEvent.click(screen.getByRole('tab', { name: zh.tabCatalog }))
    const base = Number(topologySvg().getAttribute('width'))
    wheelOnGraph(-40, true)
    const zoomed = Number(topologySvg().getAttribute('width'))
    expect(zoomed).toBeCloseTo(base * Math.exp(0.4), 6)
    // Plain wheel keeps the page scrolling and the scale alone.
    wheelOnGraph(-40, false)
    expect(Number(topologySvg().getAttribute('width'))).toBeCloseTo(zoomed, 6)
    // The same scale drives the runs topology and survives the round trip.
    fireEvent.click(screen.getByRole('tab', { name: zh.tabRuns }))
    expect(Number(topologySvg().getAttribute('width'))).toBeCloseTo(zoomed, 6)
    fireEvent.click(screen.getByRole('tab', { name: zh.tabCatalog }))
    expect(Number(topologySvg().getAttribute('width'))).toBeCloseTo(zoomed, 6)
  })

  it('keeps the board interactive while zoomed: nodes still select', () => {
    const view: XlBuildView = { catalog: catalogFixture(), runs: [runFixture('run-1', 'release')] }
    render(<WorkflowPanel wire={wireOf(view)} openArtifact={vi.fn()} archiveRunSession={vi.fn()} t={t} />)
    fireEvent.click(screen.getByRole('tab', { name: zh.tabRuns }))
    wheelOnGraph(40, true)
    const node = document.querySelector('[data-node-id="start"]')
    if (node === null) throw new Error('missing start node')
    fireEvent.click(node)
    expect(node.getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByText(zh.detailHeading)).toBeTruthy()
  })
})

describe('Runs page dropdown window', () => {
  it('collapses the table behind the header toggle and restores it', () => {
    const view: XlBuildView = { catalog: catalogFixture(), runs: [runFixture('run-1', 'release'), otherRunFixture()] }
    render(<WorkflowPanel wire={wireOf(view)} openArtifact={vi.fn()} archiveRunSession={vi.fn()} t={t} />)
    // The window opens expanded: the head owns the count, the body the rows.
    const head = screen.getByText(zh.runsListAria).closest('button') as HTMLButtonElement
    expect(head.getAttribute('aria-expanded')).toBe('true')
    const bodyId = head.getAttribute('aria-controls')
    expect(bodyId).toBeTruthy()
    expect(document.getElementById(bodyId as string)).toBeTruthy()
    fireEvent.click(head)
    // Collapsed drops the scroll body and every row; the count rides the head.
    expect(head.getAttribute('aria-expanded')).toBe('false')
    expect(document.getElementById(bodyId as string)).toBeNull()
    expect(screen.queryByRole('button', { name: t('runRowAria', { id: 'run-1' }) })).toBeNull()
    expect(screen.getByText(t('runCountCaption', { count: 2 }))).toBeTruthy()
    // The boards below stay reachable while the window is collapsed.
    expect(screen.getByText(zh.topologyHeading)).toBeTruthy()
    fireEvent.click(head)
    expect(screen.getByRole('button', { name: t('runRowAria', { id: 'run-1' }) })).toBeTruthy()
  })
})

describe('Runs page column filters', () => {
  it('filters the rows through the workflow and status head dropdowns', () => {
    const view: XlBuildView = { catalog: catalogFixture(), runs: [runFixture('run-1', 'release'), otherRunFixture()] }
    render(<WorkflowPanel wire={wireOf(view)} openArtifact={vi.fn()} archiveRunSession={vi.fn()} t={t} />)
    const workflowFilter = screen.getByRole('combobox', { name: zh.runFilterWorkflowAria }) as HTMLSelectElement
    const statusFilter = screen.getByRole('combobox', { name: zh.runFilterStatusAria }) as HTMLSelectElement
    // Default: every run shows and the head counts the total.
    expect(screen.getByRole('button', { name: t('runRowAria', { id: 'run-1' }) })).toBeTruthy()
    expect(screen.getByRole('button', { name: t('runRowAria', { id: 'run-2-aa' }) })).toBeTruthy()
    expect(workflowFilter.value).toBe('all')
    expect(statusFilter.value).toBe('all')
    // The workflow head keeps only its runs; the count turns relative.
    fireEvent.change(workflowFilter, { target: { value: 'release' } })
    expect(screen.queryByRole('button', { name: t('runRowAria', { id: 'run-2-aa' }) })).toBeNull()
    expect(screen.getByText(t('runCountFilteredCaption', { count: 1, total: 2 }))).toBeTruthy()
    // The column-name option is the reset: every run returns.
    fireEvent.change(workflowFilter, { target: { value: 'all' } })
    expect(screen.getByRole('button', { name: t('runRowAria', { id: 'run-2-aa' }) })).toBeTruthy()
    expect(screen.getByText(t('runCountCaption', { count: 2 }))).toBeTruthy()
    // The status head filters the same way, stacking on the workflow filter.
    fireEvent.change(statusFilter, { target: { value: 'failed' } })
    expect(screen.queryByRole('button', { name: t('runRowAria', { id: 'run-1' }) })).toBeNull()
    expect(screen.getByRole('button', { name: t('runRowAria', { id: 'run-2-aa' }) })).toBeTruthy()
    fireEvent.change(workflowFilter, { target: { value: 'release' } })
    // Crossed filters leave nothing: the window says so instead of a bare head.
    expect(screen.getByText(zh.runFilterEmpty)).toBeTruthy()
    expect(screen.getByText(t('runCountFilteredCaption', { count: 0, total: 2 }))).toBeTruthy()
    expect(screen.queryByRole('button', { name: t('runRowAria', { id: 'run-2-aa' }) })).toBeNull()
  })
})
