// @vitest-environment jsdom
/** Project-centric Files/Sim workbench: Remote snapshots, actions, and paged source reads. */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ComponentProps, ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { zh, type XlBuildKey } from '../src/client/locales.ts'
import { FilesPage } from '../src/client/panel/FilesPage.tsx'
import { SimPage } from '../src/client/panel/SimPage.tsx'
import { WorkflowPanel } from '../src/client/panel/WorkflowPanel.tsx'
import { DraftEditor } from '../src/client/viewer/draft-editor.ts'
import { useSimulation, type SimulationController } from '../src/client/panel/useSimulation.ts'
import type { SimulationPanelRemote } from '../src/client/sim-remote.ts'
import { XlBuildSimViewSchema, type WireSource, type XlBuildSimView, type XlBuildView } from '../src/client/wire.ts'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  CodeBlock: ({ code }: { code: string }) => <pre>{code}</pre>,
  languageForPath: (path: string) => path.split('.').at(-1) ?? 'text',
}))

vi.mock('@deepseek-ai/dsh-client-ui-primitives/client', () => ({
  Tooltip: ({ children }: { children: ReactNode }) => <>{children}</>,
  writeClipboard: vi.fn(async () => true),
  IconEditOutlineRegular: () => null,
  IconEyeOutlineRegular: () => null,
  IconSaveOutlineRegular: () => null,
  IconSearchOutlineRegular: () => null,
  IconCopyOutlineRegular: () => null,
  IconCheckOutlineRegular: () => null,
  IconPlusOutlineRegular: () => null,
}))

// The real CodeMirror editor needs DOM measurement APIs jsdom does not implement;
// FilesPage tests drive the same DraftEditor facade through a lightweight double.
vi.mock('../src/client/viewer/draft-editor.ts', () => ({
  DraftEditor: class {
    static instances: unknown[] = []
    options: { text: string, editable?: boolean }
    callbacks: { onChange(text: string): void, onSave(): void, onHighlightFailure(): void }
    editable: boolean
    destroyed = false
    scrolledTo: number[] = []
    constructor(_node: HTMLDivElement, options: { text: string, editable?: boolean }, callbacks: { onChange(text: string): void, onSave(): void, onHighlightFailure(): void }) {
      this.options = options
      this.callbacks = callbacks
      this.editable = options.editable ?? true
      DraftEditor.instances.push(this)
    }
    setCallbacks(callbacks: { onChange(text: string): void, onSave(): void, onHighlightFailure(): void }): void { this.callbacks = callbacks }
    setText(text: string): void { this.options.text = text }
    setEditable(editable: boolean): void { this.editable = editable }
    setLocale(): void {}
    setWrap(): void {}
    focus(): void {}
    openSearch(): void {}
    scrollToLine(line: number): void { this.scrolledTo.push(line) }
    destroy(): void { this.destroyed = true }
  },
}))

interface MockEditor {
  options: { text: string, editable?: boolean }
  callbacks: { onChange(text: string): void, onSave(): void, onHighlightFailure(): void }
  editable: boolean
  destroyed: boolean
  scrolledTo: number[]
}

function editors(): MockEditor[] {
  return (DraftEditor as unknown as { instances: MockEditor[] }).instances
}

Object.defineProperty(window, 'matchMedia', {
  writable: true,
  value: (query: string) => ({
    matches: false, media: query, onchange: null,
    addListener: () => {}, removeListener: () => {},
    addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false,
  }),
})

const t = (key: XlBuildKey, params?: Record<string, string | number>): string => {
  const template = zh[key]
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (_, name: string) => String(params[name]))
}
const directoryMenuName = (name: string): boolean => name.startsWith(`${zh.simDirectoryMenu} `)

const SESSION = 'session-1' as SessionId

function simFixture(): XlBuildSimView {
  return XlBuildSimViewSchema.parse({
    projects: [{
      projectId: 'project-1', rootPath: 'D:/work/a very long simulation project root', updatedAt: 1,
      manifest: {
        entries: [{ path: 'src/top.v', absolutePath: 'D:/work/sim/src/top.v', included: true, kind: 'verilog' }],
        settings: { top: 'top', files: ['src/top.v'], durationNs: 1000 },
      },
    }],
    jobs: [{
      jobId: 'job-1', projectId: 'project-1', tool: 'verilog', status: 'running',
      phase: { phase: 'compile', status: 'running', durationMs: 4 },
      phases: [{ phase: 'compile', status: 'running', durationMs: 4 }],
      startedAt: 1, durationMs: 4,
      diagnostics: [{ file: 'src/top.v', line: 2, column: 3, severity: 'error', message: 'Unknown module type: missing', messageTruncated: false, category: 'unknown-module' }],
      diagnosticsTruncated: true,
      artifacts: [
        { ref: { id: 'wave', kind: 'vcd', path: 'dsh-resource://file/project-1/wave.vcd', title: 'wave.vcd' }, path: 'D:/work/sim/wave.vcd', kind: 'vcd', bytes: 10 },
        { ref: { id: 'log', kind: 'log', path: 'dsh-resource://file/project-1/compile.log', title: 'compile.log' }, path: 'D:/work/sim/compile.log', kind: 'compile-log', bytes: 20 },
      ],
      summary: { assertions: 2 },
    }],
    checks: {
      'project-1:src/pending.v': { projectId: 'project-1', path: 'src/pending.v', tool: 'verilog', status: 'pending', diagnostics: [] },
    },
  })
}

function twoProjectFixture(): XlBuildSimView {
  const base = simFixture()
  const project = base.projects[0]!
  const job = base.jobs[0]!
  return {
    projects: [project, { ...project, projectId: 'project-2', rootPath: 'D:/work/other' }],
    jobs: [job, { ...job, jobId: 'job-2', projectId: 'project-2', logPreviewLines: 2 }],
    checks: base.checks,
  }
}

function viewFixture(runs: XlBuildView['runs'] = []): XlBuildView {
  return {
    catalog: { agents: [], workflows: [{ id: 'release', name: 'Release', mermaid: 'flowchart TD\n', nodes: [], edges: [] }] },
    runs,
    // Legacy projection data is intentionally irrelevant to Files/Sim now.
    sim: { projects: [], jobs: [], checks: {} },
  }
}

function remoteOf(options: { text?: string, snapshot?: XlBuildSimView } = {}): SimulationPanelRemote {
  const snapshot = options.snapshot ?? simFixture()
  return {
    xlBuildSimulation: {
      snapshot: vi.fn(async () => ({ ok: true as const, value: snapshot })),
      execute: vi.fn(async () => ({ ok: true as const, value: { ok: true, text: zh.simCommandAccepted } })),
      readSource: vi.fn(async () => ({ ok: true as const, value: options.text ?? 'source line' })),
      readSourceDocument: vi.fn(async () => ({
        ok: true as const,
        value: { ok: true as const, path: 'src/top.v', text: options.text ?? 'source line', version: 'v1', size: 11 },
      })),
      writeSourceDocument: vi.fn(async () => ({
        ok: true as const,
        value: { ok: true as const, path: 'src/top.v', version: 'v2', size: 12 },
      })),
      createSourceDocument: vi.fn(async (_projectId: string, path: string, text: string) => ({
        ok: true as const,
        value: { ok: true as const, path, version: 'v2', size: text.length },
      })),
    },
    directoryPicker: { pick: vi.fn(async () => ({ ok: true as const, value: null as string | null })) },
  }
}

function controllerOf(view: XlBuildSimView, overrides: Partial<SimulationController> = {}): SimulationController {
  return {
    view, loaded: true, hasSnapshot: true, loading: false, error: undefined, pending: undefined, notice: undefined,
    refresh: vi.fn(async () => undefined), execute: vi.fn(async () => true), ...overrides,
  }
}

function filesProps(overrides: Partial<ComponentProps<typeof FilesPage>> = {}): ComponentProps<typeof FilesPage> {
  const simulation = controllerOf(simFixture())
  return {
    simulation, t, remote: remoteOf({ text: 'line 201' }), renderFactorySlot: undefined,
    selectedProjectId: 'project-1', onSelectProject: vi.fn(),
    target: { projectId: 'project-1', path: 'src/top.v', line: 201 }, onOpenFile: vi.fn(),
    ...overrides,
  }
}

function simProps(overrides: Partial<ComponentProps<typeof SimPage>> = {}): ComponentProps<typeof SimPage> {
  return {
    simulation: controllerOf(simFixture()), t, remote: remoteOf({ text: 'compile log' }),
    selectedProjectId: 'project-1', onSelectProject: vi.fn(), onOpenFile: vi.fn(), onOpenFiles: vi.fn(),
    ...overrides,
  }
}

afterEach(() => {
  cleanup()
  editors().length = 0
})

describe('FilesPage', () => {
  it('reads whole documents and sends project-scoped actions without a Session', async () => {
    const props = filesProps()
    const readSourceDocument = vi.mocked(props.remote.xlBuildSimulation.readSourceDocument)
    render(<FilesPage {...props} />)
    await waitFor(() => expect(editors()).toHaveLength(1))
    expect(readSourceDocument).toHaveBeenCalledWith('project-1', 'src/top.v', expect.any(AbortSignal))
    expect(props.remote.xlBuildSimulation.readSource).not.toHaveBeenCalled()
    expect(editors()[0]!.options.text).toBe('line 201')
    expect(editors()[0]!.editable).toBe(false)
    expect(editors()[0]!.scrolledTo).toEqual([201])
    fireEvent.click(screen.getByRole('button', { name: zh.simSetTop }))
    await waitFor(() => expect(props.simulation.execute).toHaveBeenCalledWith('top', 'top project-1 top'))
    fireEvent.click(screen.getByRole('button', { name: zh.simExclude }))
    await waitFor(() => expect(props.simulation.execute).toHaveBeenCalledWith('exclude', 'exclude project-1 src/top.v'))
    fireEvent.click(screen.getByRole('button', { name: zh.simCheck }))
    await waitFor(() => expect(props.simulation.execute).toHaveBeenCalledWith('check', 'check project-1 src/top.v'))
    expect(screen.queryByText(/session/i)).toBeNull()
  })

  it('falls back to paged read-only preview when the host lacks the document API', async () => {
    const remote = remoteOf({ text: 'line 201' })
    // A Client bundle can be newer than the Host that serves it (client HMR
    // without a Host restart): the document methods are then absent entirely.
    const simulation = remote.xlBuildSimulation as Partial<typeof remote.xlBuildSimulation>
    delete simulation.readSourceDocument
    delete simulation.writeSourceDocument
    const props = filesProps({ remote })
    render(<FilesPage {...props} />)
    expect(await screen.findByText(zh.simSourceUnsupported)).toBeTruthy()
    await waitFor(() => expect(remote.xlBuildSimulation.readSource).toHaveBeenCalled())
    expect(editors()).toHaveLength(0)
    expect(screen.queryByRole('button', { name: zh.simSourceEdit })).toBeNull()
  })

  it('enters edit mode and saves the buffer with the read version', async () => {
    const props = filesProps()
    render(<FilesPage {...props} />)
    await waitFor(() => expect(editors()).toHaveLength(1))
    const editor = editors()[0]!
    expect(screen.getByRole('button', { name: zh.simSourceEdit })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: zh.simSourceEdit }))
    await waitFor(() => expect(editor.editable).toBe(true))

    act(() => { editor.callbacks.onChange('line 201\nedited') })
    expect(screen.getByText(zh.simSourceUnsaved)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: zh.simSourceSave }))
    await waitFor(() => expect(props.remote.xlBuildSimulation.writeSourceDocument).toHaveBeenCalledWith(
      'project-1', 'src/top.v', 'line 201\nedited', 'v1',
    ))
    expect(await screen.findByText(zh.simSourceSaved)).toBeTruthy()
    expect(screen.queryByText(zh.simSourceUnsaved)).toBeNull()
  })

  it('reports a stale write and reloads the document from disk', async () => {
    const remote = remoteOf()
    vi.mocked(remote.xlBuildSimulation.writeSourceDocument).mockResolvedValue({
      ok: true, value: { ok: false, code: 'stale', message: 'changed on disk', version: 'v3' },
    })
    const props = filesProps({ remote })
    render(<FilesPage {...props} />)
    await waitFor(() => expect(editors()).toHaveLength(1))
    fireEvent.click(screen.getByRole('button', { name: zh.simSourceEdit }))
    act(() => { editors()[0]!.callbacks.onChange('conflicting edit') })
    fireEvent.click(screen.getByRole('button', { name: zh.simSourceSave }))
    expect(await screen.findByText(zh.simSourceStale)).toBeTruthy()
    expect(screen.getByRole('button', { name: zh.simSourceSave })).toHaveProperty('disabled', true)

    fireEvent.click(screen.getByRole('button', { name: zh.simSourceReload }))
    fireEvent.click(screen.getByRole('button', { name: zh.simSourceDiscardConfirm }))
    await waitFor(() => expect(remote.xlBuildSimulation.readSourceDocument).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.queryByText(zh.simSourceStale)).toBeNull())
  })

  it('moves new-file creation into the editor toolbar and saves path, format, and draft together', async () => {
    const simulation = controllerOf(simFixture())
    const props = filesProps({ simulation })
    render(<FilesPage {...props} />)
    await waitFor(() => expect(editors()).toHaveLength(1))
    expect(screen.queryByLabelText(zh.simNewFilePath)).toBeNull()
    const createButton = screen.getByRole('button', { name: zh.simNewFile })
    const editButton = screen.getByRole('button', { name: zh.simSourceEdit })
    expect(createButton.compareDocumentPosition(editButton) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    fireEvent.click(createButton)
    await waitFor(() => expect(editors()).toHaveLength(2))
    const draft = editors().at(-1)!
    expect(draft.editable).toBe(true)
    expect(screen.getByText(zh.simNewFileUntitled)).toBeTruthy()
    expect(screen.getByRole('button', { name: zh.simSourceSave })).toHaveProperty('disabled', false)
    act(() => { draft.callbacks.onChange('module created;\nendmodule\n') })
    fireEvent.click(screen.getByRole('button', { name: zh.simSourceSave }))
    const dialog = screen.getByRole('dialog', { name: zh.simNewFileDialogTitle })
    fireEvent.change(within(dialog).getByLabelText(zh.simNewFilePath), { target: { value: 'rtl/created' } })
    fireEvent.change(within(dialog).getByLabelText(zh.simNewFileFormat), { target: { value: '.sv' } })
    fireEvent.click(within(dialog).getByRole('button', { name: zh.simNewFileSave }))

    await waitFor(() => expect(props.remote.xlBuildSimulation.createSourceDocument).toHaveBeenCalledWith(
      'project-1', 'rtl/created.sv', 'module created;\nendmodule\n',
    ))
    await waitFor(() => expect(props.onOpenFile).toHaveBeenCalledWith({ projectId: 'project-1', path: 'rtl/created.sv', line: 1 }))
    expect(simulation.refresh).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(props.remote.xlBuildSimulation.writeSourceDocument).not.toHaveBeenCalled()
  })

  it('keeps the new draft and save dialog open when creation fails', async () => {
    const simulation = controllerOf(simFixture())
    const props = filesProps({ simulation })
    vi.mocked(props.remote.xlBuildSimulation.createSourceDocument).mockResolvedValue({
      ok: true, value: { ok: false, code: 'write_failed', message: 'file already exists' },
    })
    render(<FilesPage {...props} />)
    await waitFor(() => expect(editors()).toHaveLength(1))
    fireEvent.click(screen.getByRole('button', { name: zh.simNewFile }))
    await waitFor(() => expect(editors()).toHaveLength(2))
    act(() => { editors().at(-1)!.callbacks.onChange('preserve this draft') })
    fireEvent.click(screen.getByRole('button', { name: zh.simSourceSave }))
    const dialog = screen.getByRole('dialog', { name: zh.simNewFileDialogTitle })
    fireEvent.click(within(dialog).getByRole('button', { name: zh.simNewFileSave }))

    await waitFor(() => expect(props.remote.xlBuildSimulation.createSourceDocument).toHaveBeenCalledWith(
      'project-1', 'src/untitled.v', 'preserve this draft',
    ))
    expect(await within(dialog).findByText(t('simSourceSaveFailed', { reason: 'file already exists' }))).toBeTruthy()
    expect(editors().at(-1)!.options.text).toBe('preserve this draft')
    expect(simulation.refresh).not.toHaveBeenCalled()
    expect(props.onOpenFile).not.toHaveBeenCalled()
  })

  it('keeps the save modal busy until refresh finishes without exposing draft navigation', async () => {
    let releaseRefresh!: () => void
    const refresh = vi.fn(() => new Promise<void>((resolve) => { releaseRefresh = resolve }))
    const props = filesProps({ simulation: controllerOf(simFixture(), { refresh }) })
    render(<FilesPage {...props} />)
    await waitFor(() => expect(editors()).toHaveLength(1))
    fireEvent.click(screen.getByRole('button', { name: zh.simNewFile }))
    await waitFor(() => expect(editors()).toHaveLength(2))
    act(() => { editors().at(-1)!.callbacks.onChange('draft during refresh') })
    fireEvent.click(screen.getByRole('button', { name: zh.simSourceSave }))
    const dialog = screen.getByRole('dialog', { name: zh.simNewFileDialogTitle })
    const path = within(dialog).getByLabelText(zh.simNewFilePath)
    fireEvent.change(path, { target: { value: 'src/busy.v' } })
    fireEvent.click(within(dialog).getByRole('button', { name: zh.simNewFileSave }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(within(dialog).getByRole('button', { name: zh.simSourceSaving })).toHaveProperty('disabled', true)
    expect(path).toHaveProperty('disabled', true)

    fireEvent.keyDown(path, { key: 'Escape' })
    expect(fireEvent(dialog, new Event('cancel', { cancelable: true }))).toBe(false)
    expect(screen.getByRole('dialog', { name: zh.simNewFileDialogTitle })).toBe(dialog)
    expect(screen.queryByText(zh.simSourceDiscard)).toBeNull()
    expect(editors().at(-1)!.options.text).toBe('draft during refresh')

    await act(async () => { releaseRefresh() })
    await waitFor(() => expect(props.onOpenFile).toHaveBeenCalledWith({ projectId: 'project-1', path: 'src/busy.v', line: 1 }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('does not let a stale creation completion override a newer navigation', async () => {
    let releaseRefresh!: () => void
    const refresh = vi.fn(() => new Promise<void>((resolve) => { releaseRefresh = resolve }))
    const props = filesProps({ simulation: controllerOf(simFixture(), { refresh }) })
    const rendered = render(<FilesPage {...props} />)
    await waitFor(() => expect(editors()).toHaveLength(1))
    fireEvent.click(screen.getByRole('button', { name: zh.simNewFile }))
    await waitFor(() => expect(editors()).toHaveLength(2))
    act(() => { editors().at(-1)!.callbacks.onChange('created before navigation') })
    fireEvent.click(screen.getByRole('button', { name: zh.simSourceSave }))
    fireEvent.click(screen.getByRole('button', { name: zh.simNewFileSave }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))

    rendered.rerender(<FilesPage {...props} target={undefined} />)
    await act(async () => { releaseRefresh() })
    expect(props.onOpenFile).not.toHaveBeenCalled()
    expect(screen.queryByText(zh.simNewFileUntitled)).toBeNull()
  })

  it('closes the save dialog on Escape without leaving the new draft', async () => {
    const props = filesProps()
    render(<FilesPage {...props} />)
    await waitFor(() => expect(editors()).toHaveLength(1))
    fireEvent.click(screen.getByRole('button', { name: zh.simNewFile }))
    await waitFor(() => expect(editors()).toHaveLength(2))
    act(() => { editors().at(-1)!.callbacks.onChange('draft survives dialog cancel') })
    fireEvent.click(screen.getByRole('button', { name: zh.simSourceSave }))
    const dialog = screen.getByRole('dialog', { name: zh.simNewFileDialogTitle })
    fireEvent.keyDown(within(dialog).getByLabelText(zh.simNewFilePath), { key: 'Escape' })
    expect(screen.queryByText(zh.simSourceDiscard)).toBeNull()
    expect(fireEvent(dialog, new Event('cancel', { cancelable: true }))).toBe(true)
    fireEvent(dialog, new Event('close'))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(screen.getByText(new RegExp(zh.simNewFileUntitled))).toBeTruthy()
    expect(editors().at(-1)!.options.text).toBe('draft survives dialog cancel')

    fireEvent.click(screen.getByRole('button', { name: zh.simSourceSave }))
    fireEvent.click(screen.getByRole('button', { name: zh.simCancel }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(editors().at(-1)!.options.text).toBe('draft survives dialog cancel')
  })

  it('confirms before replacing a dirty existing draft with a new file', async () => {
    const props = filesProps()
    render(<FilesPage {...props} />)
    await waitFor(() => expect(editors()).toHaveLength(1))
    fireEvent.click(screen.getByRole('button', { name: zh.simSourceEdit }))
    act(() => { editors()[0]!.callbacks.onChange('unsaved existing draft') })
    fireEvent.click(screen.getByRole('button', { name: zh.simNewFile }))
    expect(screen.getByText(zh.simSourceDiscard)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: zh.simCancel }))
    expect(editors()[0]!.options.text).toBe('unsaved existing draft')
    expect(screen.queryByText(zh.simNewFileUntitled)).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: zh.simNewFile }))
    fireEvent.click(screen.getByRole('button', { name: zh.simSourceDiscardConfirm }))
    expect(await screen.findByText(zh.simNewFileUntitled)).toBeTruthy()
    expect(props.remote.xlBuildSimulation.createSourceDocument).not.toHaveBeenCalled()
  })

  it('confirms before Escape leaves edit mode with unsaved changes', async () => {
    const props = filesProps()
    render(<FilesPage {...props} />)
    await waitFor(() => expect(editors()).toHaveLength(1))
    const editor = editors()[0]!
    fireEvent.click(screen.getByRole('button', { name: zh.simSourceEdit }))
    act(() => { editor.callbacks.onChange('unsaved') })

    fireEvent.keyDown(screen.getByRole('button', { name: zh.simSourceExitEdit }), { key: 'Escape' })
    expect(screen.getByText(zh.simSourceDiscard)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: zh.simCancel }))
    expect(screen.queryByText(zh.simSourceDiscard)).toBeNull()
    expect(screen.getByText(zh.simSourceUnsaved)).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: zh.simSourceExitEdit }))
    fireEvent.click(screen.getByRole('button', { name: zh.simSourceDiscardConfirm }))
    await waitFor(() => expect(editor.editable).toBe(false))
    expect(screen.queryByText(zh.simSourceUnsaved)).toBeNull()
    expect(props.remote.xlBuildSimulation.writeSourceDocument).not.toHaveBeenCalled()
  })

  it('keeps a dirty new draft when the current project row is selected again', async () => {
    const props = filesProps()
    render(<FilesPage {...props} />)
    await waitFor(() => expect(editors()).toHaveLength(1))
    fireEvent.click(screen.getByRole('button', { name: zh.simNewFile }))
    await waitFor(() => expect(editors()).toHaveLength(2))
    act(() => { editors().at(-1)!.callbacks.onChange('keep current new draft') })
    fireEvent.click(screen.getByRole('button', { name: directoryMenuName }))
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'D:/work/a very long simulation project root' }))
    expect(screen.queryByText(zh.simSourceDiscard)).toBeNull()
    expect(editors().at(-1)!.options.text).toBe('keep current new draft')
    expect(screen.getByText(new RegExp(zh.simNewFileUntitled))).toBeTruthy()
    expect(props.onSelectProject).not.toHaveBeenCalled()
  })

  it('confirms before switching files with unsaved changes', async () => {
    const base = simFixture()
    const project = base.projects[0]!
    const view: XlBuildSimView = {
      ...base,
      projects: [{
        ...project,
        manifest: {
          ...project.manifest,
          entries: [...project.manifest.entries, { path: 'src/other.v', absolutePath: 'D:/work/sim/src/other.v', included: true, kind: 'verilog' }],
        },
      }],
    }
    const props = filesProps({ simulation: controllerOf(view) })
    render(<FilesPage {...props} />)
    await waitFor(() => expect(editors()).toHaveLength(1))
    fireEvent.click(screen.getByRole('button', { name: zh.simSourceEdit }))
    act(() => { editors()[0]!.callbacks.onChange('unsaved') })

    fireEvent.click(screen.getByRole('button', { name: 'other.v' }))
    expect(screen.getByText(zh.simSourceDiscard)).toBeTruthy()
    expect(props.onOpenFile).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: zh.simSourceDiscardConfirm }))
    await waitFor(() => expect(props.onOpenFile).toHaveBeenCalledWith({ projectId: 'project-1', path: 'src/other.v', line: 1 }))
    await waitFor(() => expect(editors()).toHaveLength(2))
    expect(editors()[0]!.destroyed).toBe(true)
  })

  it('falls back to paged read-only preview when the document is too large', async () => {
    const remote = remoteOf({ text: 'line 201' })
    vi.mocked(remote.xlBuildSimulation.readSource).mockResolvedValue({
      ok: true, value: Array.from({ length: 200 }, (_, index) => `line ${index + 1}`).join('\n'),
    })
    vi.mocked(remote.xlBuildSimulation.readSourceDocument).mockResolvedValue({
      ok: true, value: { ok: false, code: 'too_large', message: '8 MiB limit' },
    })
    const props = filesProps({ remote })
    render(<FilesPage {...props} />)
    await screen.findByText(zh.simSourceTooLarge)
    await waitFor(() => expect(remote.xlBuildSimulation.readSource).toHaveBeenCalledWith('project-1', 'src/top.v', { offset: 200, limit: 200 }, expect.any(AbortSignal)))
    expect(screen.queryByRole('button', { name: zh.simSourceEdit })).toBeNull()
    expect(editors()).toHaveLength(0)
    fireEvent.click(screen.getByRole('button', { name: zh.simNextPage }))
    await waitFor(() => expect(remote.xlBuildSimulation.readSource).toHaveBeenCalledWith('project-1', 'src/top.v', { offset: 400, limit: 200 }, expect.any(AbortSignal)))
  })

  it('opens a native-picked absolute directory through the Remote import', async () => {
    const remote = remoteOf()
    vi.mocked(remote.directoryPicker.pick).mockResolvedValue({ ok: true, value: 'D:/work/picked project' })
    const simulation = controllerOf({ projects: [], jobs: [], checks: {} })
    const props = filesProps({ simulation, remote, selectedProjectId: undefined, target: undefined })
    render(<FilesPage {...props} />)
    expect(screen.getByText(zh.simNoProjects)).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: directoryMenuName }))
    fireEvent.click(screen.getByRole('menuitem', { name: zh.simAddDirectory }))
    await waitFor(() => expect(simulation.execute).toHaveBeenCalledWith('import', `import 'D:/work/picked project'`))
    expect(remote.directoryPicker.pick).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: directoryMenuName })))
  })

  it('ignores a directory picker result that resolves after unmount', async () => {
    const remote = remoteOf()
    let resolvePick!: (result: { ok: true, value: string }) => void
    const picked = new Promise<{ ok: true, value: string }>((resolve) => { resolvePick = resolve })
    vi.mocked(remote.directoryPicker.pick).mockReturnValue(picked)
    const simulation = controllerOf({ projects: [], jobs: [], checks: {} })
    const props = filesProps({ simulation, remote, selectedProjectId: undefined, target: undefined })
    const { unmount } = render(<FilesPage {...props} />)
    fireEvent.click(screen.getByRole('button', { name: directoryMenuName }))
    fireEvent.click(screen.getByRole('menuitem', { name: zh.simAddDirectory }))
    unmount()

    await act(async () => {
      resolvePick({ ok: true, value: '/late/project' })
      await picked
    })
    expect(simulation.execute).not.toHaveBeenCalled()
  })

  it('groups project selection, directory actions, and the tree in a resizable sidebar', () => {
    const props = filesProps({ simulation: controllerOf(twoProjectFixture()) })
    render(<FilesPage {...props} />)
    const sidebar = screen.getByRole('complementary', { name: zh.simFilesSidebar })
    const projectGroup = within(sidebar).getByRole('region', { name: zh.simProject })
    const picker = within(projectGroup).getByRole('button', { name: directoryMenuName })
    fireEvent.click(picker)
    const menu = within(projectGroup).getByRole('menu', { name: zh.simDirectoryMenu })
    expect(within(menu).getAllByRole('menuitemradio')).toHaveLength(2)
    expect(within(menu).getByRole('menuitem', { name: zh.simAddDirectory })).toBeTruthy()
    expect(within(menu).getByText(zh.simRemoveDirectoryHint)).toBeTruthy()
    fireEvent.click(within(menu).getByRole('menuitemradio', { name: 'D:/work/other' }))
    expect(props.onSelectProject).toHaveBeenCalledWith('project-2')
    expect(within(projectGroup).queryByRole('menu')).toBeNull()
    expect(within(sidebar).getAllByRole('region')).toHaveLength(2)
    expect(within(sidebar).getByRole('region', { name: zh.simFilesTree })).toBeTruthy()
    expect(sidebar.contains(screen.getByRole('region', { name: zh.simSourceWindow }))).toBe(false)

    const seam = screen.getByRole('separator', { name: zh.simFilesSplitAria })
    expect(seam.getAttribute('aria-valuenow')).toBe('30')
    fireEvent.keyDown(seam, { key: 'ArrowRight' })
    expect(seam.getAttribute('aria-valuenow')).toBe('32')
    fireEvent.doubleClick(seam)
    expect(seam.getAttribute('aria-valuenow')).toBe('30')
  })

  it('offers the directory menu for one project and supports outside and Escape dismissal', () => {
    render(<FilesPage {...filesProps()} />)
    const projectGroup = screen.getByRole('region', { name: zh.simProject })
    const trigger = within(projectGroup).getByRole('button', { name: directoryMenuName })
    fireEvent.click(trigger)
    expect(within(projectGroup).getAllByRole('menuitemradio')).toHaveLength(1)
    fireEvent.mouseDown(document.body)
    expect(within(projectGroup).queryByRole('menu')).toBeNull()
    fireEvent.click(trigger)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(within(projectGroup).queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })

  it('removes a directory through /sim and selects the remaining current project', async () => {
    const simulation = controllerOf(twoProjectFixture())
    const props = filesProps({ simulation })
    render(<FilesPage {...props} />)
    fireEvent.click(screen.getByRole('button', { name: directoryMenuName }))
    fireEvent.click(screen.getByRole('menuitem', { name: t('simRemoveDirectory', { path: 'D:/work/a very long simulation project root' }) }))
    await waitFor(() => expect(simulation.execute).toHaveBeenCalledWith('remove', 'remove project-1'))
    await waitFor(() => expect(props.onSelectProject).toHaveBeenCalledWith('project-2'))
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('menuitemradio', { name: 'D:/work/other' })))
  })

  it('closes the directory menu after removing the only project', async () => {
    const simulation = controllerOf(simFixture())
    const props = filesProps({ simulation })
    render(<FilesPage {...props} />)
    fireEvent.click(screen.getByRole('button', { name: directoryMenuName }))
    fireEvent.click(screen.getByRole('menuitem', { name: t('simRemoveDirectory', { path: 'D:/work/a very long simulation project root' }) }))
    await waitFor(() => expect(simulation.execute).toHaveBeenCalledWith('remove', 'remove project-1'))
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
    expect(props.onSelectProject).not.toHaveBeenCalled()
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: directoryMenuName })))
  })

  it('confirms before discarding an unsaved draft for a project switch', async () => {
    const props = filesProps({ simulation: controllerOf(twoProjectFixture()) })
    render(<FilesPage {...props} />)
    await waitFor(() => expect(editors()).toHaveLength(1))
    act(() => { editors()[0]!.callbacks.onChange('unsaved project draft') })
    const trigger = screen.getByRole('button', { name: directoryMenuName })
    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'D:/work/other' }))
    expect(screen.getByText(zh.simSourceDiscard)).toBeTruthy()
    expect(props.onSelectProject).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: zh.simCancel }))
    expect(editors()[0]!.options.text).toBe('unsaved project draft')
    expect(screen.queryByText(zh.simSourceDiscard)).toBeNull()

    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'D:/work/other' }))
    fireEvent.click(screen.getByRole('button', { name: zh.simSourceDiscardConfirm }))
    expect(props.onSelectProject).toHaveBeenCalledWith('project-2')
  })

  it('keeps the current project draft when removal fails after confirmation', async () => {
    const simulation = controllerOf(simFixture(), { execute: vi.fn(async () => false) })
    const props = filesProps({ simulation })
    render(<FilesPage {...props} />)
    await waitFor(() => expect(editors()).toHaveLength(1))
    act(() => { editors()[0]!.callbacks.onChange('unsaved removal draft') })
    fireEvent.click(screen.getByRole('button', { name: directoryMenuName }))
    fireEvent.click(screen.getByRole('menuitem', { name: t('simRemoveDirectory', { path: 'D:/work/a very long simulation project root' }) }))
    expect(simulation.execute).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: zh.simSourceDiscardConfirm }))
    await waitFor(() => expect(simulation.execute).toHaveBeenCalledWith('remove', 'remove project-1'))
    expect(props.onSelectProject).not.toHaveBeenCalled()
    expect(editors()[0]!.options.text).toBe('unsaved removal draft')
  })

  it('supports roving keyboard focus and restores the trigger on Tab', () => {
    render(<FilesPage {...filesProps({ simulation: controllerOf(twoProjectFixture()) })} />)
    const trigger = screen.getByRole('button', { name: directoryMenuName })
    expect(trigger.getAttribute('aria-labelledby')).toContain('sim-project-directory-value')
    fireEvent.keyDown(trigger, { key: 'ArrowDown' })
    const menu = screen.getByRole('menu', { name: zh.simDirectoryMenu })
    expect(document.activeElement).toBe(within(menu).getByRole('menuitemradio', { name: 'D:/work/a very long simulation project root' }))
    fireEvent.keyDown(menu, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(within(menu).getByRole('menuitem', { name: t('simRemoveDirectory', { path: 'D:/work/a very long simulation project root' }) }))
    fireEvent.keyDown(menu, { key: 'End' })
    expect(document.activeElement).toBe(within(menu).getByRole('menuitem', { name: zh.simAddDirectory }))
    fireEvent.keyDown(menu, { key: 'Tab' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(trigger)
    fireEvent.keyDown(trigger, { key: 'ArrowUp' })
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: zh.simAddDirectory }))
  })

  it('uses the native file tree and merges newly snapshotted nested directories', async () => {
    const renderFactorySlot = vi.fn(() => <div>Native file tree</div>)
    const initial = simFixture()
    const simulation = controllerOf(initial)
    const props = filesProps({
      simulation,
      renderFactorySlot: renderFactorySlot as ComponentProps<typeof FilesPage>['renderFactorySlot'],
    })
    const { rerender } = render(<FilesPage {...props} />)
    expect(screen.getByText('Native file tree')).toBeTruthy()
    const [name, input] = vi.mocked(renderFactorySlot).mock.calls[0] as unknown as [string, { entries: { name: string, meta: { hidden: boolean } }[] }]
    expect(name).toBe('sidebar.files.tree')
    expect(input.entries[0]).toMatchObject({ name: '▲ top.v', meta: { hidden: false } })

    const project = initial.projects[0]!
    const next: XlBuildSimView = {
      ...initial,
      projects: [{
        ...project,
        manifest: {
          ...project.manifest,
          entries: [...project.manifest.entries, {
            path: 'src/nested/deep/new.sv', absolutePath: 'D:/work/sim/src/nested/deep/new.sv', included: true, kind: 'verilog',
          }],
        },
      }],
    }
    rerender(<FilesPage {...props} simulation={controllerOf(next)} />)
    await waitFor(() => {
      const last = vi.mocked(renderFactorySlot).mock.calls.at(-1)
      const value = last?.[1] as unknown as { expanded: readonly string[] }
      expect(value.expanded).toEqual(expect.arrayContaining(['src', 'src/nested', 'src/nested/deep']))
    })
  })

  it('shows raw check logs below the source and refreshes only for a new check', async () => {
    const key = 'project-1:src/top.v'
    const checked: XlBuildSimView['checks'][string] = {
      projectId: 'project-1', path: 'src/top.v', tool: 'verilog', status: 'done',
      startedAt: 1, finishedAt: 2, ok: true, diagnostics: [], diagnosticsTruncated: false,
      logPath: 'D:/work/sim/checks/top/logs/check.log',
    }
    const initial: XlBuildSimView = { ...simFixture(), checks: { [key]: checked } }
    const remote = remoteOf({ text: 'first compiler log' })
    const readSource = vi.mocked(remote.xlBuildSimulation.readSource)
    const { rerender } = render(<FilesPage {...filesProps({ remote, simulation: controllerOf(initial) })} />)
    expect(await screen.findByText('first compiler log')).toBeTruthy()
    let toggle = screen.getByRole('button', { name: new RegExp(zh.simCheckConsole) })
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(readSource).toHaveBeenCalledWith('project-1', checked.logPath, { offset: 0, limit: 500 }, expect.any(AbortSignal))

    fireEvent.click(toggle)
    expect(screen.queryByText('first compiler log')).toBeNull()
    const polled: XlBuildSimView = { ...initial, checks: { [key]: { ...checked, finishedAt: 3 } } }
    rerender(<FilesPage {...filesProps({ remote, simulation: controllerOf(polled) })} />)
    toggle = screen.getByRole('button', { name: new RegExp(zh.simCheckConsole) })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')

    readSource.mockResolvedValue({ ok: true, value: 'second compiler log' })
    const pending: XlBuildSimView = {
      ...initial,
      checks: { [key]: { ...checked, status: 'pending', startedAt: 10, finishedAt: undefined, ok: undefined } },
    }
    rerender(<FilesPage {...filesProps({ remote, simulation: controllerOf(pending) })} />)
    expect(await screen.findByText(/正在检查 src\/top\.v/)).toBeTruthy()
    expect(readSource).toHaveBeenCalledTimes(1)

    const rechecked: XlBuildSimView = { ...initial, checks: { [key]: { ...checked, startedAt: 10, finishedAt: 11, ok: false } } }
    rerender(<FilesPage {...filesProps({ remote, simulation: controllerOf(rechecked) })} />)
    expect(await screen.findByText('second compiler log')).toBeTruthy()
    toggle = screen.getByRole('button', { name: new RegExp(zh.simCheckConsole) })
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(readSource).toHaveBeenCalledTimes(2)
  })

  it('falls back to diagnostics for checks recorded before raw log paths existed', async () => {
    const key = 'project-1:src/top.v'
    const initial: XlBuildSimView = {
      ...simFixture(),
      checks: {
        [key]: {
          projectId: 'project-1', path: 'src/top.v', tool: 'verilog', status: 'done', ok: false,
          diagnostics: [{ file: 'legacy.v', line: 3, column: 4, severity: 'error', message: 'bad syntax', messageTruncated: false }],
          diagnosticsTruncated: false,
        },
      },
    }
    const remote = remoteOf()
    render(<FilesPage {...filesProps({ remote, simulation: controllerOf(initial) })} />)
    await waitFor(() => expect(editors()).toHaveLength(1))
    const toggle = screen.getByRole('button', { name: new RegExp(zh.simCheckConsole) })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(toggle)
    expect(await screen.findByText(/legacy\.v:3:4: error: bad syntax/)).toBeTruthy()
    expect(remote.xlBuildSimulation.readSource).not.toHaveBeenCalled()
  })

  it('keeps checker errors and truncated diagnostics visible when the raw log read fails', async () => {
    const key = 'project-1:src/top.v'
    const initial: XlBuildSimView = {
      ...simFixture(),
      checks: {
        [key]: {
          projectId: 'project-1', path: 'src/top.v', tool: 'verilog', status: 'done',
          startedAt: 1, finishedAt: 2, ok: false, error: 'checker timed out',
          logPath: 'D:/work/sim/checks/top/logs/check.log',
          diagnostics: [{ file: 'broken.v', line: 7, column: 2, severity: 'error', message: 'retained diagnostic', messageTruncated: true }],
          diagnosticsTruncated: true,
        },
      },
    }
    const remote = remoteOf()
    vi.mocked(remote.xlBuildSimulation.readSource).mockRejectedValue(new Error('log missing'))
    render(<FilesPage {...filesProps({ remote, simulation: controllerOf(initial) })} />)
    expect(await screen.findByText('checker timed out')).toBeTruthy()
    expect(await screen.findByText(/log missing/)).toBeTruthy()
    expect(screen.getByText(/broken\.v:7:2: error: retained diagnostic/)).toBeTruthy()
    expect(screen.getByText(zh.simCheckDiagnosticsTruncated)).toBeTruthy()
    expect(screen.getByText(zh.simCheckMessagesTruncated)).toBeTruthy()
  })

  it('renders an empty log page without a fictitious line range', async () => {
    const key = 'project-1:src/top.v'
    const initial: XlBuildSimView = {
      ...simFixture(),
      checks: {
        [key]: {
          projectId: 'project-1', path: 'src/top.v', tool: 'verilog', status: 'done',
          startedAt: 1, finishedAt: 2, ok: true, diagnostics: [], diagnosticsTruncated: false,
          logPath: 'D:/work/sim/checks/top/logs/check.log',
        },
      },
    }
    const remote = remoteOf({ text: '' })
    render(<FilesPage {...filesProps({ remote, simulation: controllerOf(initial) })} />)
    const consoleRegion = screen.getByRole('region', { name: zh.simCheckConsole })
    expect(await within(consoleRegion).findByText(zh.simCheckLogEmpty)).toBeTruthy()
    expect(within(consoleRegion).getByText('—')).toBeTruthy()
    expect(within(consoleRegion).getByRole('button', { name: zh.simPreviousPage })).toHaveProperty('disabled', true)
    expect(within(consoleRegion).getByRole('button', { name: zh.simNextPage })).toHaveProperty('disabled', true)
  })
})

describe('SimPage', () => {
  it('keeps all tasks in a labelled keyboard-accessible scroll list', () => {
    const base = simFixture()
    const current = base.jobs[0]!
    const jobs = Array.from({ length: 8 }, (_, index) => ({
      ...current,
      jobId: `job-${index}`,
      name: `Regression ${index}`,
      status: 'passed' as const,
    }))
    render(<SimPage {...simProps({ simulation: controllerOf({ ...base, jobs }) })} />)
    const card = screen.getByRole('region', { name: zh.simJobs })
    const list = within(card).getByRole('list', { name: zh.simJobs })
    expect(list.tabIndex).toBe(0)
    expect(within(list).getAllByRole('listitem')).toHaveLength(8)
  })

  it('runs, reruns, launches wave, and reads job logs through readSource', async () => {
    const base = simFixture()
    const current = base.jobs[0]!
    const createdAt = Date.UTC(2026, 11, 24, 8, 30, 0)
    const sim: XlBuildSimView = {
      ...base,
      jobs: [{
        ...current, name: 'ALU regression', status: 'passed', startedAt: createdAt, phase: { phase: 'compile', status: 'completed', durationMs: 4 },
        phases: [{ phase: 'compile', status: 'completed', durationMs: 4 }],
      }],
    }
    const props = simProps({ simulation: controllerOf(sim) })
    render(<SimPage {...props} />)
    await screen.findByText('compile log')
    expect(props.remote.xlBuildSimulation.readSource).toHaveBeenCalledWith(
      'project-1', 'D:/work/sim/compile.log', { offset: 0, limit: 500 }, expect.any(AbortSignal),
    )
    expect(screen.getByText('compile · completed · 4 ms')).toBeTruthy()
    expect(screen.getByText(zh.simUnknownModule)).toBeTruthy()
    expect(screen.getAllByText('ALU regression')).toHaveLength(2)
    const createdLabel = t('simJobCreatedAt', { time: new Date(createdAt).toLocaleString() })
    const createdElements = screen.getAllByText(createdLabel)
    expect(createdElements).toHaveLength(2)
    for (const element of createdElements) {
      expect(element.tagName).toBe('TIME')
      expect(element.getAttribute('datetime')).toBe(new Date(createdAt).toISOString())
    }

    fireEvent.click(screen.getByRole('button', { name: t('simRunTool', { tool: 'verilog' }) }))
    const dialog = screen.getByRole('dialog', { name: zh.simJobs })
    expect(props.simulation.execute).not.toHaveBeenCalledWith('run-verilog', expect.anything())
    expect(within(dialog).getByText(t('simRunToolSummary', { tool: 'verilog' }))).toBeTruthy()
    fireEvent.change(within(dialog).getByLabelText(zh.simTaskName), { target: { value: 'ALU smoke test' } })
    fireEvent.change(within(dialog).getByLabelText(zh.simDurationMsInput), { target: { value: '12.5' } })
    fireEvent.change(within(dialog).getByLabelText(zh.simTop), { target: { value: 'tb_top' } })
    fireEvent.click(within(dialog).getByRole('button', { name: zh.simStart }))
    await waitFor(() => expect(props.simulation.execute).toHaveBeenCalledWith(
      'run-verilog', "run project-1 verilog --name 'ALU smoke test' --duration-ns 12500000 --top tb_top",
    ))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    fireEvent.click(screen.getByRole('button', { name: zh.simRerun }))
    await waitFor(() => expect(props.simulation.execute).toHaveBeenCalledWith('rerun', 'rerun job-1'))
    fireEvent.click(screen.getByRole('button', { name: zh.simWave }))
    await waitFor(() => expect(props.simulation.execute).toHaveBeenCalledWith('wave', 'wave job-1 D:/work/sim/wave.vcd'))

    fireEvent.click(screen.getByRole('button', { name: /src\/top\.v:2:3/ }))
    expect(props.onOpenFile).toHaveBeenCalledWith({ projectId: 'project-1', path: 'src/top.v', line: 2 })
    expect(screen.getByText('D:/work/sim/wave.vcd')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /完整查看器|Full viewer/ })).toBeNull()
  })

  it('validates milliseconds and closes the run dialog without creating a job', async () => {
    const base = simFixture()
    const props = simProps({
      simulation: controllerOf({ ...base, jobs: base.jobs.map(job => ({ ...job, status: 'passed' as const })) }),
    })
    render(<SimPage {...props} />)
    fireEvent.click(screen.getByRole('button', { name: t('simRunTool', { tool: 'verilog' }) }))
    const dialog = screen.getByRole('dialog', { name: zh.simJobs })
    expect(within(dialog).getByLabelText(zh.simDurationMsInput)).toHaveProperty('value', '0.001')
    fireEvent.change(within(dialog).getByLabelText(zh.simDurationMsInput), { target: { value: '0' } })
    fireEvent.click(within(dialog).getByRole('button', { name: zh.simStart }))
    expect(await within(dialog).findByRole('alert')).toHaveProperty('textContent', zh.simRunInvalidDuration)
    expect(props.simulation.execute).not.toHaveBeenCalled()
    fireEvent(dialog, new Event('cancel', { cancelable: true }))
    expect(screen.queryByRole('dialog')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: t('simRunTool', { tool: 'cpp' }) }))
    expect(screen.queryByLabelText(zh.simTop)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: zh.simCancel }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(props.simulation.execute).not.toHaveBeenCalled()
  })

  it('turns running actions into cancel and marks the latest settled toolchain outcome', async () => {
    const base = simFixture()
    const running = base.jobs[0]!
    const outcome = { ...running, jobId: 'job-outcome', status: 'failed' as const, endedAt: 2 }
    const props = simProps({ simulation: controllerOf({ ...base, jobs: [running, outcome] }) })
    render(<SimPage {...props} />)
    const cancelButtons = screen.getAllByRole('button', { name: zh.simCancel })
    expect(cancelButtons).toHaveLength(2)
    fireEvent.click(cancelButtons[0]!)
    await waitFor(() => expect(props.simulation.execute).toHaveBeenCalledWith('cancel', 'cancel job-1'))
    expect(screen.getByRole('img', { name: `verilog: ${zh['simJobStatus.failed']}` })).toBeTruthy()
  })

  it('uses Host logPreviewLines and project-scoped paging', async () => {
    const base = twoProjectFixture()
    const remote = remoteOf({ text: 'one\ntwo', snapshot: base })
    const props = simProps({
      simulation: controllerOf({ ...base, jobs: base.jobs.map((job) => ({ ...job, status: 'passed' as const })) }),
      selectedProjectId: 'project-2', remote,
    })
    render(<SimPage {...props} />)
    await screen.findByText((_, element) => element?.tagName === 'PRE' && element.textContent === 'one\ntwo')
    expect(remote.xlBuildSimulation.readSource).toHaveBeenCalledWith(
      'project-2', 'D:/work/sim/compile.log', { offset: 0, limit: 2 }, expect.any(AbortSignal),
    )
    fireEvent.click(screen.getByRole('button', { name: zh.simNextPage }))
    await waitFor(() => expect(remote.xlBuildSimulation.readSource).toHaveBeenCalledWith(
      'project-2', 'D:/work/sim/compile.log', { offset: 2, limit: 2 }, expect.any(AbortSignal),
    ))
  })

  it('reports failed project checks that have no diagnostics', () => {
    const base = simFixture()
    const props = simProps({
      simulation: controllerOf({
        ...base, jobs: [], checks: {
          'project-1:src/a.v': { projectId: 'project-1', path: 'src/a.v', tool: 'verilog', status: 'done', ok: false, error: 'iverilog not found', diagnostics: [] },
          'project-1:src/b.v': { projectId: 'project-1', path: 'src/b.v', tool: 'verilog', status: 'done', ok: false, diagnostics: [] },
        },
      }),
    })
    render(<SimPage {...props} />)
    expect(screen.getByText('iverilog not found').getAttribute('role')).toBe('alert')
    expect(screen.getByText(t('simCheckFailed', { path: 'src/b.v' })).getAttribute('role')).toBe('alert')
  })

  it('retries a temporary initial snapshot failure instead of showing an empty project state', async () => {
    const remote = remoteOf()
    vi.mocked(remote.xlBuildSimulation.snapshot).mockRejectedValueOnce(new Error('temporary outage'))
    function Harness() {
      const simulation = useSimulation(remote, t)
      return <SimPage {...simProps({ simulation, remote })} />
    }
    render(<Harness />)
    await screen.findByText(/temporary outage/)
    expect(screen.queryByText(zh.simNoProjects)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: zh.simRetry }))
    expect(await screen.findByTitle('D:/work/a very long simulation project root')).toBeTruthy()
    expect(screen.queryByText(/temporary outage/)).toBeNull()
    expect(remote.xlBuildSimulation.snapshot).toHaveBeenCalledTimes(2)
  })
})

describe('WorkflowPanel project selection', () => {
  function renderWorkflowPanel(view: XlBuildView | undefined, remote: SimulationPanelRemote, runOwners?: ReadonlyMap<string, SessionId>) {
    const reference = { sessionId: SESSION, binding: undefined, ready: Promise.resolve(), release: vi.fn() }
    const sessionSnapshot = { ids: [], byId: {}, phase: 'ready', projectionsBySession: {} }
    const sessions = { list: { getSnapshot: () => sessionSnapshot, subscribe: () => () => undefined } }
    const element = (nextView: XlBuildView | undefined, nextRunOwners: ReadonlyMap<string, SessionId> | undefined) => {
      const snapshot = { view: nextView, runOwners: nextRunOwners }
      const wire: WireSource = { getSnapshot: () => snapshot, subscribe: () => () => undefined }
      return <WorkflowPanel
        wire={wire}
        archiveRunSession={vi.fn(async () => undefined)}
        retainConversation={vi.fn(() => reference)}
        retainArtifactSession={vi.fn(() => reference)}
        sessions={sessions as never}
        workspaces={undefined}
        renderSlot={undefined}
        renderFactorySlot={undefined}
        SessionProvider={undefined}
        remote={remote}
        openResource={vi.fn()}
        t={t}
      />
    }
    const rendered = render(element(view, runOwners))
    return { ...rendered, rerenderView: (nextView: XlBuildView | undefined, nextRunOwners?: ReadonlyMap<string, SessionId>) => rendered.rerender(element(nextView, nextRunOwners)) }
  }

  it('keeps project B and its target when Runs chat switches to run-owner A', async () => {
    const remote = remoteOf({ snapshot: twoProjectFixture() })
    const run = { runId: 'run-a', workflowId: 'release', status: 'completed' as const, nodes: [], edges: [], artifacts: [], totalDurationMs: 1 }
    renderWorkflowPanel(viewFixture([run]), remote, new Map([['run-a', SESSION]]))
    fireEvent.click(screen.getByRole('tab', { name: zh.tabFiles }))
    fireEvent.click(await screen.findByRole('button', { name: directoryMenuName }))
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'D:/work/other' }))
    expect(screen.getByRole('button', { name: directoryMenuName }).textContent).toContain('D:/work/other')
    fireEvent.click(await screen.findByRole('button', { name: '▲ top.v' }))
    await waitFor(() => expect(remote.xlBuildSimulation.readSourceDocument).toHaveBeenCalledWith(
      'project-2', 'src/top.v', expect.any(AbortSignal),
    ))

    fireEvent.click(screen.getByRole('tab', { name: zh.tabRuns }))
    fireEvent.click(screen.getByRole('button', { name: zh.chatColumnAction }))
    fireEvent.click(screen.getByRole('tab', { name: zh.tabFiles }))
    expect((await screen.findByRole('button', { name: directoryMenuName })).textContent).toContain('D:/work/other')
    await waitFor(() => expect(remote.xlBuildSimulation.readSourceDocument).toHaveBeenLastCalledWith(
      'project-2', 'src/top.v', expect.any(AbortSignal),
    ))
    expect(screen.queryByLabelText(/session/i)).toBeNull()
  })

  it('loads Files from Remote even when the legacy Session projection is absent', async () => {
    const remote = remoteOf()
    renderWorkflowPanel(undefined, remote)
    fireEvent.click(screen.getByRole('tab', { name: zh.tabFiles }))
    expect((await screen.findByRole('button', { name: directoryMenuName })).title).toBe('D:/work/a very long simulation project root')
    expect(remote.xlBuildSimulation.snapshot).toHaveBeenCalled()
    expect(screen.queryByText(zh.loadingProjection)).toBeNull()
  })

  it('keeps the global snapshot unchanged when archiving a run removes its legacy wire view', async () => {
    const remote = remoteOf({ snapshot: twoProjectFixture() })
    const run = { runId: 'run-a', workflowId: 'release', status: 'completed' as const, nodes: [], edges: [], artifacts: [], totalDurationMs: 1 }
    const legacyProject = { ...simFixture().projects[0]!, projectId: 'legacy', rootPath: '/legacy' }
    const legacy = { ...viewFixture([run]), sim: { ...simFixture(), projects: [legacyProject] } }
    const rendered = renderWorkflowPanel(legacy, remote, new Map([['run-a', SESSION]]))
    fireEvent.click(screen.getByRole('tab', { name: zh.tabFiles }))
    fireEvent.click(await screen.findByRole('button', { name: directoryMenuName }))
    expect(screen.getAllByRole('menuitemradio').map(item => item.textContent)).toEqual([
      expect.stringContaining('D:/work/a very long simulation project root'),
      expect.stringContaining('D:/work/other'),
    ])
    fireEvent.keyDown(document, { key: 'Escape' })
    const snapshotCalls = vi.mocked(remote.xlBuildSimulation.snapshot).mock.calls.length

    rendered.rerenderView({ ...viewFixture([]), sim: legacy.sim })
    expect(screen.getByRole('button', { name: directoryMenuName }).textContent).toContain('D:/work/a very long simulation project root')
    fireEvent.click(screen.getByRole('button', { name: directoryMenuName }))
    expect(screen.getAllByRole('menuitemradio').map(item => item.textContent)).toEqual([
      expect.stringContaining('D:/work/a very long simulation project root'),
      expect.stringContaining('D:/work/other'),
    ])
    expect(remote.xlBuildSimulation.snapshot).toHaveBeenCalledTimes(snapshotCalls)
  })

  it('retains existing and new drafts through missing and empty legacy projections', async () => {
    const remote = remoteOf()
    const rendered = renderWorkflowPanel(undefined, remote)
    fireEvent.click(screen.getByRole('tab', { name: zh.tabFiles }))
    fireEvent.click(await screen.findByRole('button', { name: '▲ top.v' }))
    await waitFor(() => expect(editors()).toHaveLength(1))
    fireEvent.click(screen.getByRole('button', { name: zh.simSourceEdit }))
    act(() => { editors()[0]!.callbacks.onChange('existing draft survives tabs') })

    fireEvent.click(screen.getByRole('tab', { name: zh.tabCatalog }))
    expect(screen.getByRole('status').textContent).toBe(zh.loadingProjection)
    fireEvent.click(screen.getByRole('tab', { name: zh.tabFiles }))
    expect(editors()).toHaveLength(1)
    expect(editors()[0]!.options.text).toBe('existing draft survives tabs')
    expect(screen.getByText(zh.simSourceUnsaved)).toBeTruthy()

    rendered.rerenderView({ ...viewFixture([]), catalog: { agents: [], workflows: [] } })
    fireEvent.click(screen.getByRole('tab', { name: zh.tabCatalog }))
    expect(screen.getByText(zh.emptyNoWorkflows)).toBeTruthy()
    fireEvent.click(screen.getByRole('tab', { name: zh.tabFiles }))
    expect(editors()[0]!.options.text).toBe('existing draft survives tabs')
    expect(remote.xlBuildSimulation.readSourceDocument).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: zh.simSourceExitEdit }))
    fireEvent.click(screen.getByRole('button', { name: zh.simSourceDiscardConfirm }))
    fireEvent.click(screen.getByRole('button', { name: zh.simNewFile }))
    await waitFor(() => expect(editors()).toHaveLength(2))
    act(() => { editors().at(-1)!.callbacks.onChange('new draft survives tabs') })
    fireEvent.click(screen.getByRole('tab', { name: zh.tabCatalog }))
    fireEvent.click(screen.getByRole('tab', { name: zh.tabFiles }))
    expect(editors()).toHaveLength(2)
    expect(editors().at(-1)!.options.text).toBe('new draft survives tabs')
    expect(screen.getByText(new RegExp(zh.simNewFileUntitled))).toBeTruthy()
    expect(screen.getByText(zh.simSourceUnsaved)).toBeTruthy()
  })
})
