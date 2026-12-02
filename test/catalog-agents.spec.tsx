// @vitest-environment jsdom
/** The catalog page agent browser: rail order, card selection, and the prompt code panel. */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ReactElement } from 'react'
import { useState } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import { zh, type XlBuildKey } from '../src/client/locales.ts'
import { CatalogPage } from '../src/client/panel/CatalogPage.tsx'
import css from '../src/client/panel/panel.module.css'
import type { XlBuildView } from '../src/client/wire.ts'

const t = (key: XlBuildKey, params?: Record<string, string | number>): string => {
  const template = zh[key]
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (_, name: string) => String(params[name]))
}

/** Catalog fixture: four agents, three with prompts, one without. */
const VIEW: XlBuildView = {
  catalog: {
    agents: [
      { id: 'worker', name: 'Worker', description: '按范围实现一处修改。', prompt: '## 职责\n按任务说明实现。\n- 只改工作区文件。' },
      { id: 'cmodel-builder', name: 'CModel Builder', description: '构建并运行 CModel。', prompt: '## 构建\nclean 再 build。\n1. 清理 build 目录。' },
      { id: 'architect', name: 'Architect', description: '输出架构方案。', prompt: '## 输出\n写规格文档。' },
      { id: 'reviewer', name: 'Reviewer', description: '审阅改动。' },
    ],
    workflows: [],
  },
  runs: [],
}

/** Stateful harness: the shell owns the agent selection, like WorkflowPanel. */
function Harness(props: { view: XlBuildView, initialAgentId?: string }): ReactElement {
  const [selectedAgentId, setSelectedAgentId] = useState<string | undefined>(props.initialAgentId)
  return (
    <CatalogPage
      view={props.view}
      t={t}
      selectedAgentId={selectedAgentId}
      onSelectAgent={setSelectedAgentId}
      selectedWorkflowId={undefined}
      onSelectWorkflow={() => undefined}
      graphHeight={240}
      onGraphHeightChange={() => undefined}
      graphMinHeight={120}
      graphMaxHeight={480}
    />
  )
}

afterEach(() => { cleanup() })

describe('CatalogPage agent browser', () => {
  it('orders the rail CModel-first then alphabetical and opens the first agent', () => {
    const { container } = render(<Harness view={VIEW} />)
    // Rail order: the CModel family leads, the rest follow alphabetically.
    const rail = screen.getByRole('list', { name: zh.agentRailAria })
    const names = [...rail.querySelectorAll('button')].map((button) => button.textContent)
    expect(names).toEqual([
      expect.stringContaining('CModel Builder'),
      expect.stringContaining('Architect'),
      expect.stringContaining('Reviewer'),
      expect.stringContaining('Worker'),
    ])
    // The first card is selected; the others are not.
    expect(screen.getByRole('button', { name: t('agentCardAria', { name: 'CModel Builder' }) }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByRole('button', { name: t('agentCardAria', { name: 'Worker' }) }).getAttribute('aria-pressed')).toBe('false')
    // The prompt panel shows the title, the line count, and every line verbatim.
    expect(screen.getByText('系统提示词 · cmodel-builder')).toBeTruthy()
    expect(screen.getByText(t('agentPromptMeta', { count: 3 }))).toBeTruthy()
    expect(screen.getByText('## 构建')).toBeTruthy()
    expect(screen.getByText('clean 再 build。')).toBeTruthy()
    expect(screen.getByText('1. 清理 build 目录。')).toBeTruthy()
    // Line classification: headings, directives, and plain prose each carry their class.
    expect(container.querySelector('.' + css.agentPromptHeadingLine)?.textContent).toBe('## 构建')
    expect(container.querySelector('.' + css.agentPromptDirective)?.textContent).toBe('1. 清理 build 目录。')
    expect(container.querySelector('.' + css.agentPromptText)?.textContent).toBe('clean 再 build。')
  })

  it('switches the prompt panel when a card is clicked', () => {
    render(<Harness view={VIEW} />)
    fireEvent.click(screen.getByRole('button', { name: t('agentCardAria', { name: 'Worker' }) }))
    expect(screen.getByText('系统提示词 · worker')).toBeTruthy()
    expect(screen.getByText('## 职责')).toBeTruthy()
    expect(screen.getByText('- 只改工作区文件。')).toBeTruthy()
    expect(screen.getByRole('button', { name: t('agentCardAria', { name: 'Worker' }) }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByRole('button', { name: t('agentCardAria', { name: 'CModel Builder' }) }).getAttribute('aria-pressed')).toBe('false')
  })

  it('shows the fallback note when the selected agent published no prompt', () => {
    render(<Harness view={VIEW} />)
    fireEvent.click(screen.getByRole('button', { name: t('agentCardAria', { name: 'Reviewer' }) }))
    expect(screen.getByText('系统提示词 · reviewer')).toBeTruthy()
    expect(screen.getByText(zh.agentPromptEmpty)).toBeTruthy()
    expect(screen.queryByText(/^\d+ 行$/)).toBeNull()
  })

  it('falls back to the first agent when the selection points at a missing id', () => {
    render(<Harness view={VIEW} initialAgentId="vanished" />)
    expect(screen.getByText('系统提示词 · cmodel-builder')).toBeTruthy()
    expect(screen.getByRole('button', { name: t('agentCardAria', { name: 'CModel Builder' }) }).getAttribute('aria-pressed')).toBe('true')
  })

  it('renders the empty note when the catalog has no agents', () => {
    render(<Harness view={{ catalog: { agents: [], workflows: [] }, runs: [] }} />)
    expect(screen.getByText(zh.emptyNoAgents)).toBeTruthy()
    expect(screen.queryByRole('list', { name: zh.agentRailAria })).toBeNull()
    expect(screen.queryByText(zh.agentPromptEmpty)).toBeNull()
  })
})

