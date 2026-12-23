// @vitest-environment jsdom
/**
 * The agent prompt column's edit mode, rendered for real: the edit button opens
 * the definition editor over a stubbed CodeMirror draft editor, the draft saves
 * through the source route with its read stamp, and every outcome (saved,
 * built-in save, spec issues, stale file, load failure) shows its status line.
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { waitFor } from '@testing-library/react'
import type { ReactElement } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { zh, type XlBuildKey } from '../src/client/locales.ts'
import { AgentPromptColumn } from '../src/client/panel/AgentPromptColumn.tsx'
import type { XlBuildView } from '../src/client/wire.ts'

/** Callbacks and options the real DraftEditor would receive. */
interface StubCallbacks {
  onChange: (text: string) => void
  onSave: () => void
  onHighlightFailure: () => void
}
interface StubOptions {
  readonly text: string
  readonly path?: string
  readonly wrap?: boolean
  readonly label?: string
  readonly phrases?: Record<string, string>
}
interface StubInstance {
  readonly node: HTMLElement
  readonly options: StubOptions
  readonly callbacks: StubCallbacks
  destroyed: boolean
}

// The CodeMirror draft editor is stubbed: it records its options and callbacks
// for the assertions. The read-only prompt renderer depends on the DSH host
// runtime, so it is replaced by a plain preview stub as well.
vi.mock('../src/client/panel/AgentPromptEditor.tsx', () => ({
  AgentPromptEditor: (props: { text: string }): ReactElement => <pre data-testid="readonly-prompt">{props.text}</pre>,
}))
vi.mock('../src/client/viewer/draft-editor.ts', () => {
  const instances: StubInstance[] = []
  class DraftEditorStub {
    constructor(node: HTMLElement, options: StubOptions, callbacks: StubCallbacks) {
      instances.push({ node, options, callbacks, destroyed: false })
    }
    destroy(): void {
      const last = instances.at(-1)
      if (last !== undefined) last.destroyed = true
    }
  }
  return { DraftEditor: DraftEditorStub, instances }
})
import * as draftEditorModule from '../src/client/viewer/draft-editor.ts'

/** The stub instances the mocked draft editor module collected. */
const editorInstances = (): StubInstance[] => (draftEditorModule as unknown as { instances: StubInstance[] }).instances

/** The draft editor instance of the current use case, once the editor has mounted. */
const waitForEditor = async (): Promise<StubInstance> =>
  waitFor(() => {
    const instance = editorInstances().at(-1)
    if (instance === undefined) throw new Error('the definition editor has not mounted')
    return instance
  })

const t = (key: XlBuildKey, params?: Record<string, string | number>): string => {
  const template = zh[key]
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (_, name: string) => String(params[name]))
}

/** One agent entry as the catalog publishes it, with and without a definition file. */
type CatalogAgentView = XlBuildView['catalog']['agents'][number]
const READONLY_AGENT: CatalogAgentView = {
  id: 'reviewer', name: 'Reviewer', description: '审阅改动。', prompt: '## 审阅\n你审阅改动。',
}
const EDITABLE_AGENT: CatalogAgentView = {
  ...READONLY_AGENT, file: 'agents/reviewer.yml', origin: 'user' as const,
}

const DEFINITION = 'id: reviewer\nname: Reviewer\ndescription: 审阅改动。\nprompt: 你审阅改动。\n'
const SOURCE_GET = {
  file: 'agents/reviewer.yml', origin: 'user', text: DEFINITION, mtimeMs: 1_000, size: DEFINITION.length,
}
const jsonResponse = (status: number, body: unknown): { ok: boolean, status: number, json: () => Promise<unknown> } => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
})

type FetchMock = ReturnType<typeof vi.fn>
let fetchMock: FetchMock
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  editorInstances().length = 0
})

/** Render the column for one agent and clear the fetch log. */
function renderColumn(agent: CatalogAgentView): void {
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
  render(<AgentPromptColumn agent={agent} width={560} onClose={vi.fn()} t={t} />)
}

describe('AgentPromptColumn edit mode', () => {
  it('keeps the read-only prompt and hides the edit button when no file is published', () => {
    renderColumn(READONLY_AGENT)
    expect(screen.getByTestId('readonly-prompt').textContent).toContain('## 审阅')
    expect(screen.queryByRole('button', { name: zh.agentPromptEdit })).toBeNull()
  })

  it('opens the definition editor through the source route', async () => {
    renderColumn(EDITABLE_AGENT)
    fetchMock.mockResolvedValueOnce(jsonResponse(200, SOURCE_GET))
    fireEvent.click(screen.getByRole('button', { name: zh.agentPromptEdit }))
    const instance = await waitForEditor()
    expect(instance?.options.text).toBe(DEFINITION)
    expect(instance?.options.path).toBe('agents/reviewer.yml')
    expect(instance?.options.label).toBe(zh.agentPromptYmlLabel)
    const [url] = fetchMock.mock.calls[0] as [string]
    expect(url).toBe('/api/xl-build/agents/source?agentId=reviewer')
    // The toolbar names the definition file; the read-only prompt is gone.
    expect(screen.getByText((_, element) => element?.textContent === 'agents/reviewer.yml · 智能体定义')).toBeTruthy()
    expect(screen.queryByTestId('readonly-prompt')).toBeNull()
  })

  it('saves an edited draft with its stamp and returns to the read-only prompt', async () => {
    renderColumn(EDITABLE_AGENT)
    fetchMock.mockResolvedValueOnce(jsonResponse(200, SOURCE_GET))
    fireEvent.click(screen.getByRole('button', { name: zh.agentPromptEdit }))
    const instance = await waitForEditor()
    instance?.callbacks.onChange(`${DEFINITION}extra: line\n`)
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { origin: 'user', file: 'agents/reviewer.yml', mtimeMs: 2_000, size: 99 }))
    fireEvent.click(screen.getByRole('button', { name: zh.agentPromptSave }))
    expect(await screen.findByText(zh.agentPromptSavedUser)).toBeTruthy()
    const [url, request] = fetchMock.mock.calls[1] as [string, { method: string, body: string }]
    expect(url).toBe('/api/xl-build/agents/source')
    expect(request.method).toBe('POST')
    expect(JSON.parse(request.body)).toEqual({ agentId: 'reviewer', text: `${DEFINITION}extra: line\n`, mtimeMs: 1_000, size: DEFINITION.length })
    fireEvent.click(screen.getByRole('button', { name: zh.agentPromptDone }))
    expect((await screen.findByTestId('readonly-prompt')).textContent).toContain('## 审阅')
  })

  it('reports a built-in save with the restart hint', async () => {
    renderColumn({ ...EDITABLE_AGENT, origin: 'builtIn' as const })
    fetchMock.mockResolvedValueOnce(jsonResponse(200, SOURCE_GET))
    fireEvent.click(screen.getByRole('button', { name: zh.agentPromptEdit }))
    await waitForEditor()
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { origin: 'builtIn', file: 'agents/reviewer.yml', mtimeMs: 2_000, size: 99 }))
    fireEvent.click(screen.getByRole('button', { name: zh.agentPromptSave }))
    expect(await screen.findByText(zh.agentPromptSavedBuiltIn)).toBeTruthy()
  })

  it('shows the spec issues next to the saved notice', async () => {
    renderColumn(EDITABLE_AGENT)
    fetchMock.mockResolvedValueOnce(jsonResponse(200, SOURCE_GET))
    fireEvent.click(screen.getByRole('button', { name: zh.agentPromptEdit }))
    await waitForEditor()
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { origin: 'user', file: 'agents/reviewer.yml', mtimeMs: 2_000, size: 99, issues: 'agents/reviewer.yml: id 不匹配' }))
    fireEvent.click(screen.getByRole('button', { name: zh.agentPromptSave }))
    const statusLine = await screen.findByTestId('agent-yml-status')
    expect(statusLine.textContent).toContain(zh.agentPromptSavedUser)
    expect(statusLine.textContent).toContain(zh.agentPromptInvalidNotice)
    expect(statusLine.textContent).toContain('agents/reviewer.yml: id 不匹配')
  })

  it('reports a stale file instead of saving', async () => {
    renderColumn(EDITABLE_AGENT)
    fetchMock.mockResolvedValueOnce(jsonResponse(200, SOURCE_GET))
    fireEvent.click(screen.getByRole('button', { name: zh.agentPromptEdit }))
    await waitForEditor()
    fetchMock.mockResolvedValueOnce(jsonResponse(409, { code: 'stale-version', message: 'changed' }))
    fireEvent.click(screen.getByRole('button', { name: zh.agentPromptSave }))
    expect((await screen.findByTestId('agent-yml-status')).textContent).toBe(zh.agentPromptStaleNotice)
  })

  it('reports a failed load with the message', async () => {
    renderColumn(EDITABLE_AGENT)
    fetchMock.mockResolvedValueOnce(jsonResponse(404, { code: 'not-found', message: 'no file' }))
    fireEvent.click(screen.getByRole('button', { name: zh.agentPromptEdit }))
    const statusLine = await screen.findByTestId('agent-yml-status')
    expect(statusLine.textContent).toContain(zh.agentPromptLoadFailed)
    expect(statusLine.textContent).toContain('no file')
  })

  it('exposes the shared search phrases to the draft editor', async () => {
    renderColumn(EDITABLE_AGENT)
    fetchMock.mockResolvedValueOnce(jsonResponse(200, SOURCE_GET))
    fireEvent.click(screen.getByRole('button', { name: zh.agentPromptEdit }))
    const phrases = (await waitForEditor()).options.phrases
    expect(phrases?.Find).toBe(zh.agentPromptFind)
    expect(phrases?.close).toBe(zh.agentPromptCloseSearch)
    expect(phrases?.['by word']).toBe(zh.agentPromptWholeWord)
  })
})
