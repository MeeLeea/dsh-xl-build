// @vitest-environment jsdom
/**
 * The catalog page agent grid inside the panel: tile order, the prompt side
 * column the shell mounts beside the pages, and the empty catalog note.
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ReactElement, ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { zh, type XlBuildKey } from '../src/client/locales.ts'
import { WorkflowPanel } from '../src/client/panel/WorkflowPanel.tsx'
import type { WireSource, XlBuildView } from '../src/client/wire.ts'

// The prompt column is the panel's lazy side window; the stub prints the
// agent it binds so the tests never load the CodeMirror editor chunk.
vi.mock('../src/client/panel/AgentPromptColumn.tsx', () => ({
  AgentPromptColumn: (props: {
    agent: { name: string, prompt?: string }
    onClose: () => void
  }): ReactNode => (
    <div data-xl-build-prompt="">
      <span data-testid="prompt-agent-name">{props.agent.name}</span>
      <pre data-testid="agent-prompt">{props.agent.prompt ?? 'NO-PROMPT'}</pre>
      <button type="button" aria-label="关闭" onClick={props.onClose}>×</button>
    </div>
  ),
}))

const t = (key: XlBuildKey, params?: Record<string, string | number>): string => {
  const template = zh[key]
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (_, name: string) => String(params[name]))
}

/** Catalog fixture: four agents, three with prompts, one without; one minimal workflow keeps the catalog page alive. */
const MERMAID = 'flowchart TD\n  start(["input"])\n'

const VIEW: XlBuildView = {
  catalog: {
    agents: [
      { id: 'worker', name: 'Worker', description: '按范围实现一处修改。', prompt: '## 职责\n按任务说明实现。\n- 只改工作区文件。' },
      { id: 'cmodel-builder', name: 'CModel Builder', description: '构建并运行 CModel。', prompt: '## 构建\nclean 再 build。\n1. 清理 build 目录。' },
      { id: 'architect', name: 'Architect', description: '输出架构方案。', prompt: '## 输出\n写规格文档。' },
      { id: 'reviewer', name: 'Reviewer', description: '审阅改动。' },
    ],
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
  },
  runs: [],
}

/** Snapshot object is stable so useSyncExternalStore never sees a fresh identity. */
function wireOf(view: XlBuildView | undefined): WireSource {
  const snapshot = { view }
  return { getSnapshot: () => snapshot, subscribe: () => () => undefined }
}

/** Harness: no runs, so the panel opens on the catalog page. */
function Harness(props: { view: XlBuildView }): ReactElement {
  return <WorkflowPanel wire={wireOf(props.view)} openArtifact={vi.fn()} archiveRunSession={vi.fn()} t={t} />
}

/** The grid tile of one agent. */
const tile = (name: string): HTMLElement => screen.getByRole('button', { name: t('agentCardAria', { name }) })

afterEach(() => { cleanup() })

describe('CatalogPage agent grid and prompt column', () => {
  it('tiles every agent CModel-first then alphabetical and opens no column by default', () => {
    const { container } = render(<Harness view={VIEW} />)
    // The panel opens on the catalog page when no runs exist.
    expect(screen.getByRole('tab', { name: zh.tabCatalog }).getAttribute('aria-selected')).toBe('true')
    // Grid order: the CModel family leads, the rest follow alphabetically.
    const grid = screen.getByRole('list', { name: zh.agentGridAria })
    const names = [...grid.querySelectorAll('button')].map((button) => button.textContent)
    expect(names).toEqual([
      expect.stringContaining('CModel Builder'),
      expect.stringContaining('Architect'),
      expect.stringContaining('Reviewer'),
      expect.stringContaining('Worker'),
    ])
    // The tiles toggle the column; none is expanded yet.
    expect(tile('CModel Builder').getAttribute('aria-expanded')).toBe('false')
    expect(tile('Worker').getAttribute('aria-expanded')).toBe('false')
    // The side column is not mounted before a tile is activated.
    expect(container.querySelector('[data-xl-build-prompt]')).toBeNull()
  })

  it('opens the prompt column beside the pages when a tile is clicked', async () => {
    render(<Harness view={VIEW} />)
    fireEvent.click(tile('Worker'))
    // The lazy column resolves: it binds the activated agent's prompt.
    expect((await screen.findByTestId('prompt-agent-name')).textContent).toBe('Worker')
    expect(screen.getByTestId('agent-prompt').textContent).toContain('## 职责')
    expect(screen.getByTestId('agent-prompt').textContent).toContain('- 只改工作区文件。')
    // The opened tile stays expanded; the others do not.
    expect(tile('Worker').getAttribute('aria-expanded')).toBe('true')
    expect(tile('CModel Builder').getAttribute('aria-expanded')).toBe('false')
  })

  it('binds the fallback note when the activated agent published no prompt', async () => {
    render(<Harness view={VIEW} />)
    fireEvent.click(tile('Reviewer'))
    expect((await screen.findByTestId('prompt-agent-name')).textContent).toBe('Reviewer')
    expect(screen.getByTestId('agent-prompt').textContent).toBe('NO-PROMPT')
  })

  it('closes the column from its close button', async () => {
    const { container } = render(<Harness view={VIEW} />)
    fireEvent.click(tile('Architect'))
    expect((await screen.findByTestId('prompt-agent-name')).textContent).toBe('Architect')
    fireEvent.click(screen.getByRole('button', { name: '关闭' }))
    expect(container.querySelector('[data-xl-build-prompt]')).toBeNull()
    // The tile collapses with the column.
    expect(tile('Architect').getAttribute('aria-expanded')).toBe('false')
  })

  it('renders the empty note when the catalog has no agents', () => {
    const { container } = render(<Harness view={{ catalog: { agents: [], workflows: VIEW.catalog.workflows }, runs: [] }} />)
    expect(screen.getByText(zh.emptyNoAgents)).toBeTruthy()
    expect(screen.queryByRole('list', { name: zh.agentGridAria })).toBeNull()
    expect(container.querySelector('[data-xl-build-prompt]')).toBeNull()
  })
})
