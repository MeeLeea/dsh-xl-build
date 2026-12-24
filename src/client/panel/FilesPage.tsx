import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react'
import type { PropsLocale, PropsRenderFactories } from '@deepseek-ai/dsh-client-ui-slots'
import { CodeBlock, languageForPath } from '@deepseek-ai/dsh-client-ui-primitives'
import { IconPlusOutlineRegular, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { XlBuildSimProjectView } from '../wire.ts'
import type { SimulationPanelRemote } from '../sim-remote.ts'
import { messageOf } from '../shared/message.ts'
import { EmptyState } from './EmptyState.tsx'
import { CardSplit } from './CardSplit.tsx'
import { simCommand, simEntryName, simProjectFor, simTopForEntry, type SimProjectEntry } from './sim-shared.ts'
import type { SimulationController } from './useSimulation.ts'
import { useSimulationSource } from './useSimulationSource.ts'
import { useSimulationDocument } from './useSimulationDocument.ts'
import { SourceDocumentEditor } from './SourceDocumentEditor.tsx'
import { SyntaxCheckConsole } from './SyntaxCheckConsole.tsx'
import { PanelErrorBoundary } from './PanelErrorBoundary.tsx'
import css from './sim.module.css'
import documentCss from './source-document.module.css'

const FILE_PAGE_LINES = 200

export interface SimFileTarget {
  readonly projectId: string
  readonly path: string
  readonly line: number
}

interface TreeEntry {
  readonly path: string
  readonly name: string
  readonly meta: { readonly kind: 'file', readonly hidden: boolean }
}

interface FileTreeInput {
  readonly root: ''
  readonly entries: readonly TreeEntry[]
  readonly expanded: readonly string[]
  readonly current: string | undefined
  readonly onToggle: (entry: TreeEntry, open: boolean) => void
  readonly onOpen: (entry: TreeEntry) => void
}

type RenderFileTree = (name: 'sidebar.files.tree', input: FileTreeInput) => ReactNode

function directoriesOf(entries: readonly SimProjectEntry[]): string[] {
  const directories = new Set<string>()
  for (const entry of entries) {
    const parts = entry.path.split('/')
    parts.pop()
    let path = ''
    for (const part of parts) {
      path = path === '' ? part : `${path}/${part}`
      directories.add(path)
    }
  }
  return [...directories]
}

/** Vivado-like project page: manifest tree, file actions, and a paged source window. */
export function FilesPage({ simulation, t, remote, renderFactorySlot, selectedProjectId, onSelectProject, target, onOpenFile }: {
  readonly simulation: SimulationController
  readonly t: PropsLocale<'xl-build'>['t']
  readonly remote: SimulationPanelRemote
  readonly renderFactorySlot: PropsRenderFactories['renderFactorySlot'] | undefined
  readonly selectedProjectId: string | undefined
  readonly onSelectProject: (projectId: string) => void
  readonly target: SimFileTarget | undefined
  readonly onOpenFile: (target: SimFileTarget) => void
}): ReactNode {
  const projects = simulation.view?.projects ?? []
  const project = simProjectFor(simulation.view, selectedProjectId)
  const [picking, setPicking] = useState(false)
  const [directoryOpen, setDirectoryOpen] = useState(false)
  const [directoryFocusKey, setDirectoryFocusKey] = useState('add')
  const [directoryMenuStyle, setDirectoryMenuStyle] = useState<CSSProperties>({})
  const [pickerError, setPickerError] = useState<string | undefined>(undefined)
  const [expanded, setExpanded] = useState<readonly string[]>(() => directoriesOf(project?.manifest.entries ?? []))
  const [offset, setOffset] = useState(1)
  // Unsaved edits gate every file switch. shownTarget lags the target prop while
  // a confirmation is pending; external switches come from the parent (diagnostics).
  const [pendingAction, setPendingAction] = useState<
    | { kind: 'open', next: SimFileTarget, external: boolean }
    | { kind: 'select' | 'remove', projectId: string }
    | { kind: 'new' }
    | undefined
  >(undefined)
  const [shownTarget, setShownTarget] = useState(target)
  const [seenTarget, setSeenTarget] = useState(target)
  const { pending, notice, execute } = simulation
  const contentRef = useRef<HTMLDivElement>(null)
  const directoryRef = useRef<HTMLDivElement>(null)
  const directoryTriggerRef = useRef<HTMLButtonElement>(null)
  const mounted = useRef(true)
  const pickerGeneration = useRef(0)
  const positionDirectoryMenu = useCallback((): void => {
    const rect = directoryTriggerRef.current?.getBoundingClientRect()
    if (rect === undefined) return
    const below = Math.max(0, window.innerHeight - rect.bottom - 8)
    const above = Math.max(0, rect.top - 8)
    const upwards = below < 220 && above > below
    const available = upwards ? above : below
    setDirectoryMenuStyle({
      top: upwards ? 'auto' : 'calc(100% + 4px)',
      bottom: upwards ? 'calc(100% + 4px)' : 'auto',
      maxHeight: Math.min(360, available),
    })
  }, [])
  const openDirectoryMenu = useCallback((focusLast = false): void => {
    positionDirectoryMenu()
    const selectedId = project?.projectId ?? projects[0]?.projectId
    setDirectoryFocusKey(focusLast || selectedId === undefined ? 'add' : `select:${selectedId}`)
    setDirectoryOpen(true)
  }, [positionDirectoryMenu, project?.projectId, projects])
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      pickerGeneration.current += 1
    }
  }, [])

  useEffect(() => {
    if (!directoryOpen) return
    positionDirectoryMenu()
    window.addEventListener('resize', positionDirectoryMenu)
    const closeOutside = (event: MouseEvent): void => {
      if (directoryRef.current?.contains(event.target as Node) !== true) setDirectoryOpen(false)
    }
    const closeEscape = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      setDirectoryOpen(false)
      directoryTriggerRef.current?.focus()
    }
    document.addEventListener('mousedown', closeOutside)
    document.addEventListener('keydown', closeEscape)
    return () => {
      window.removeEventListener('resize', positionDirectoryMenu)
      document.removeEventListener('mousedown', closeOutside)
      document.removeEventListener('keydown', closeEscape)
    }
  }, [directoryOpen, positionDirectoryMenu])

  useEffect(() => {
    setExpanded(directoriesOf(project?.manifest.entries ?? []))
  }, [project?.projectId])

  useEffect(() => {
    const directories = directoriesOf(project?.manifest.entries ?? [])
    setExpanded((current) => [...new Set([...current, ...directories])])
  }, [project?.projectId, project?.manifest.entries])

  useEffect(() => {
    if (shownTarget === undefined) return
    setOffset(Math.floor((Math.max(1, shownTarget.line) - 1) / FILE_PAGE_LINES) * FILE_PAGE_LINES + 1)
  }, [shownTarget])

  const entry = project?.manifest.entries.find((candidate) => candidate.path === shownTarget?.path)
  const sourceDocument = useSimulationDocument({ remote, projectId: project?.projectId, path: entry?.path })
  const check = sourceDocument.isNew || project === undefined || entry === undefined ? undefined : simulation.view?.checks[`${project.projectId}:${entry.path}`]
  if (target !== seenTarget) {
    setSeenTarget(target)
    if (target !== undefined && sourceDocument.dirty && (target.path !== seenTarget?.path || target.projectId !== seenTarget?.projectId)) {
      setPendingAction({ kind: 'open', next: target, external: true })
    } else {
      if (sourceDocument.isNew) sourceDocument.discard()
      setShownTarget(target)
      setPendingAction(undefined)
    }
  }
  // Oversized files, and Hosts too old to expose the document API, keep the
  // paged read-only fallback instead of a whole-file editor.
  const pagedFallback = sourceDocument.status === 'too_large' || sourceDocument.status === 'unsupported'
  const paged = useSimulationSource({
    remote,
    projectId: project?.projectId,
    path: pagedFallback ? entry?.path : undefined,
    offset,
    limit: FILE_PAGE_LINES,
  })
  const targetLine = shownTarget?.line ?? 1
  useEffect(() => {
    const page = paged.page
    if (page === undefined || targetLine < page.offset || targetLine >= page.offset + page.lines) return
    const row = contentRef.current?.querySelectorAll('.line').item(targetLine - page.offset)
    if (row === undefined || row === null) return
    row.setAttribute('data-active-line', 'true')
    row.scrollIntoView?.({ block: 'center' })
    return () => { row.removeAttribute('data-active-line') }
  }, [paged.page, targetLine])

  const entries = useMemo<readonly TreeEntry[]>(() => (project?.manifest.entries ?? []).map((item) => ({
    path: item.path,
    name: simEntryName(project as XlBuildSimProjectView, item),
    meta: { kind: 'file', hidden: !item.included },
  })), [project])

  const openEntry = (item: SimProjectEntry): void => {
    if (project === undefined) return
    const next = { projectId: project.projectId, path: item.path, line: 1 }
    // Switching files drops the draft, so unsaved edits need an explicit confirmation.
    if (sourceDocument.dirty && (sourceDocument.isNew || shownTarget?.path !== item.path || shownTarget?.projectId !== next.projectId)) {
      setPendingAction({ kind: 'open', next, external: false })
      return
    }
    if (sourceDocument.isNew) sourceDocument.discard()
    setPendingAction(undefined)
    setShownTarget(next)
    onOpenFile(next)
  }

  const beginNewFile = (): void => {
    if (project === undefined || pending !== undefined) return
    if (sourceDocument.dirty) {
      setPendingAction({ kind: 'new' })
      return
    }
    sourceDocument.startNew()
  }

  const finishCreate = async (path: string): Promise<void> => {
    if (project === undefined) return
    const projectId = project.projectId
    const creation = sourceDocument.creationId
    // The Host already created the file; even a failed snapshot refresh must
    // not strand the saved draft in creation mode.
    await simulation.refresh().catch(() => undefined)
    if (!mounted.current || !sourceDocument.completeCreate(path, creation)) return
    const next = { projectId, path, line: 1 }
    setShownTarget(next)
    setSeenTarget(next)
    onOpenFile(next)
  }

  const confirmPendingAction = (): void => {
    if (pendingAction === undefined) return
    setPendingAction(undefined)
    if (pendingAction.kind === 'open') {
      const { next, external } = pendingAction
      setShownTarget(next)
      sourceDocument.discard()
      if (!external) onOpenFile(next)
    } else if (pendingAction.kind === 'new') {
      sourceDocument.startNew()
    } else if (pendingAction.kind === 'select') {
      sourceDocument.discard()
      onSelectProject(pendingAction.projectId)
      directoryTriggerRef.current?.focus()
    } else {
      void performRemoveProject(pendingAction.projectId)
    }
  }
  const cancelPendingAction = (): void => {
    if (pendingAction === undefined) return
    // The parent already moved to the incoming target; cancel moves it back.
    if (pendingAction.kind === 'open' && pendingAction.external && shownTarget !== undefined) {
      onOpenFile(shownTarget)
    }
    setPendingAction(undefined)
    if (pendingAction.kind === 'select' || pendingAction.kind === 'remove') directoryTriggerRef.current?.focus()
  }

  const chooseDirectory = async (): Promise<void> => {
    if (!mounted.current) return
    const generation = ++pickerGeneration.current
    setPicking(true)
    setPickerError(undefined)
    try {
      const result = await remote.directoryPicker.pick()
      if (!mounted.current || generation !== pickerGeneration.current) return
      if (!result.ok) throw new Error(result.error.message)
      if (result.value !== null) await execute('import', simCommand('import', [result.value]))
    } catch (error) {
      if (mounted.current && generation === pickerGeneration.current) setPickerError(t('simCommandFailed', { reason: messageOf(error) }))
    } finally {
      if (mounted.current && generation === pickerGeneration.current) {
        setPicking(false)
        focusDirectoryTrigger()
      }
    }
  }
  const runEntryAction = (action: 'top' | 'include' | 'exclude' | 'check'): void => {
    if (project === undefined || entry === undefined) return
    void execute(action, simCommand(action, [project.projectId, action === 'top' ? simTopForEntry(entry) : entry.path]))
  }
  const selectProject = (projectId: string): void => {
    setDirectoryOpen(false)
    if (sourceDocument.isNew && project?.projectId === projectId) {
      directoryTriggerRef.current?.focus()
      return
    }
    if (sourceDocument.dirty && project?.projectId !== projectId) {
      setPendingAction({ kind: 'select', projectId })
      directoryTriggerRef.current?.focus()
      return
    }
    if (sourceDocument.isNew) sourceDocument.discard()
    onSelectProject(projectId)
    directoryTriggerRef.current?.focus()
  }

  const focusDirectoryTrigger = (): void => {
    window.setTimeout(() => {
      if (mounted.current) directoryTriggerRef.current?.focus()
    }, 0)
  }
  const focusDirectoryItem = (key: string): void => {
    setDirectoryFocusKey(key)
    window.setTimeout(() => {
      if (mounted.current) directoryRef.current?.querySelector<HTMLButtonElement>(`[data-directory-key="${key}"]`)?.focus()
    }, 0)
  }
  const performRemoveProject = async (projectId: string): Promise<void> => {
    const menuWasOpen = directoryOpen
    const removedIndex = projects.findIndex(item => item.projectId === projectId)
    const remaining = projects.filter(item => item.projectId !== projectId)
    const ok = await execute('remove', simCommand('remove', [projectId]))
    if (!ok) {
      if (menuWasOpen) focusDirectoryItem(`remove:${projectId}`)
      else focusDirectoryTrigger()
      return
    }
    if (project?.projectId === projectId) sourceDocument.discard()
    if (remaining.length === 0) setDirectoryOpen(false)
    if (project?.projectId === projectId && remaining[0] !== undefined) onSelectProject(remaining[0].projectId)
    if (menuWasOpen && remaining.length > 0) {
      focusDirectoryItem(`select:${remaining[Math.min(Math.max(0, removedIndex), remaining.length - 1)]!.projectId}`)
    } else {
      focusDirectoryTrigger()
    }
  }
  const removeProject = async (projectId: string): Promise<void> => {
    if (sourceDocument.dirty && project?.projectId === projectId) {
      setDirectoryOpen(false)
      setPendingAction({ kind: 'remove', projectId })
      directoryTriggerRef.current?.focus()
      return
    }
    await performRemoveProject(projectId)
  }

  const navigateDirectoryMenu = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Tab') {
      // Move focus back to the trigger before the browser computes the next Tab stop.
      directoryTriggerRef.current?.focus()
      setDirectoryOpen(false)
      return
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button[role^="menuitem"]:not(:disabled)'))
    const current = items.indexOf(document.activeElement as HTMLButtonElement)
    const next = event.key === 'Home' ? 0
      : event.key === 'End' ? items.length - 1
      : event.key === 'ArrowDown' ? (current + 1 + items.length) % items.length
      : (current - 1 + items.length) % items.length
    items[next]?.focus()
  }

  const fileActions = (
    <>
      <button type="button" disabled={entry === undefined || pending !== undefined} onClick={() => { runEntryAction('top') }}>{t('simSetTop')}</button>
      <button type="button" disabled={entry === undefined || pending !== undefined} onClick={() => { runEntryAction(entry?.included === true ? 'exclude' : 'include') }}>
        {entry?.included === false ? t('simInclude') : t('simExclude')}
      </button>
      <button type="button" disabled={entry === undefined || pending !== undefined} onClick={() => { runEntryAction('check') }}>{t('simCheck')}</button>
    </>
  )

  const newFileButton = (
    <Tooltip label={t('simNewFile')} side="bottom" portal>
      <button
        type="button"
        aria-label={t('simNewFile')}
        data-source-tool="new"
        disabled={project === undefined || pending !== undefined}
        onClick={beginNewFile}
      >
        <IconPlusOutlineRegular size={18} />
      </button>
    </Tooltip>
  )

  // This package deliberately takes no runtime dependency on ui-sidebar-files;
  // the renderer's registered Factory is the integration boundary (G.7).
  const renderTree = renderFactorySlot as RenderFileTree | undefined
  const tree = renderTree === undefined || project === undefined ? null : renderTree('sidebar.files.tree', {
    root: '',
    entries,
    expanded,
    current: sourceDocument.isNew ? undefined : entry?.path,
    onToggle: (row: { readonly path: string }, open: boolean) => {
      setExpanded((current) => open ? [...new Set([...current, row.path])] : current.filter((path) => path !== row.path))
    },
    onOpen: (row: { readonly path: string }) => {
      const item = project.manifest.entries.find((candidate) => candidate.path === row.path)
      if (item !== undefined) openEntry(item)
    },
  })

  return (
    <div className={`${css.page} ${css.filesPage}`}>
      {!simulation.loaded && simulation.loading ? <p role="status">{t('simLoadingSnapshot')}</p> : null}
      {simulation.error !== undefined ? <p className={css.error} role="alert">{t('simSnapshotFailed', { reason: simulation.error })} <button type="button" disabled={simulation.loading} onClick={() => { void simulation.refresh() }}>{t('simRetry')}</button></p> : null}
      {pickerError !== undefined ? <p className={css.error} role="alert">{pickerError}</p> : null}
      {notice !== undefined ? <p className={css[notice.kind]} role={notice.kind === 'error' ? 'alert' : 'status'}>{notice.text}</p> : null}
      <CardSplit
        id="files.sidebar.split"
        className={css.filesSplit}
        ariaLabel={t('simFilesSplitAria')}
        hint={t('simFilesSplitHint')}
        defaultSplit={30}
        left={(
          <aside className={css.filesSidebar} aria-label={t('simFilesSidebar')}>
            <section className={css.sidebarProject} aria-label={t('simProject')}>
              <div className={css.projectBar}>
                <span className={css.projectLabel}>{t('simProject')}</span>
                <div className={css.projectDirectory} ref={directoryRef}>
                  <span id="sim-project-directory-trigger-label" hidden>{t('simDirectoryMenu')}</span>
                  <button
                    ref={directoryTriggerRef}
                    type="button"
                    className={css.projectDirectoryTrigger}
                    aria-labelledby="sim-project-directory-trigger-label sim-project-directory-value"
                    aria-haspopup="menu"
                    aria-expanded={directoryOpen}
                    aria-controls="sim-project-directory-menu"
                    title={project?.rootPath}
                    disabled={pending !== undefined || picking}
                    onKeyDown={(event) => {
                      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
                      event.preventDefault()
                      openDirectoryMenu(event.key === 'ArrowUp')
                    }}
                    onClick={() => { if (directoryOpen) setDirectoryOpen(false); else openDirectoryMenu() }}
                  >
                    <span id="sim-project-directory-value" className={css.projectDirectoryValue}>{picking ? t('simChoosingDirectory') : project?.rootPath ?? t('simChooseDirectory')}</span>
                    <span aria-hidden="true">▾</span>
                  </button>
                  {directoryOpen ? (
                    <div
                      id="sim-project-directory-menu"
                      className={css.projectDirectoryMenu}
                      style={directoryMenuStyle}
                      role="menu"
                      aria-label={t('simDirectoryMenu')}
                      aria-describedby="sim-project-directory-remove-hint"
                      onKeyDown={navigateDirectoryMenu}
                    >
                      <p id="sim-project-directory-remove-hint" className={css.projectDirectoryHint}>{t('simRemoveDirectoryHint')}</p>
                      <div className={css.projectDirectoryList}>
                        {projects.map((item) => (
                          <div className={css.projectDirectoryRow} key={item.projectId}>
                            <button
                              type="button"
                              role="menuitemradio"
                              aria-checked={project?.projectId === item.projectId}
                              className={css.projectDirectorySelect}
                              title={item.rootPath}
                              data-directory-key={`select:${item.projectId}`}
                              tabIndex={directoryFocusKey === `select:${item.projectId}` ? 0 : -1}
                              onFocus={() => { setDirectoryFocusKey(`select:${item.projectId}`) }}
                              autoFocus={directoryFocusKey === `select:${item.projectId}`}
                              disabled={pending !== undefined}
                              onClick={() => { selectProject(item.projectId) }}
                            >
                              <span className={css.projectDirectoryCheck} aria-hidden="true">{project?.projectId === item.projectId ? '✓' : ''}</span>
                              <span className={css.projectDirectoryPath}>{item.rootPath}</span>
                            </button>
                            <button
                              type="button"
                              role="menuitem"
                              className={css.projectDirectoryRemove}
                              aria-label={t('simRemoveDirectory', { path: item.rootPath })}
                              title={t('simRemoveDirectory', { path: item.rootPath })}
                              data-directory-key={`remove:${item.projectId}`}
                              tabIndex={directoryFocusKey === `remove:${item.projectId}` ? 0 : -1}
                              onFocus={() => { setDirectoryFocusKey(`remove:${item.projectId}`) }}
                              autoFocus={directoryFocusKey === `remove:${item.projectId}`}
                              disabled={pending !== undefined}
                              onClick={() => { void removeProject(item.projectId) }}
                            >
                              <span aria-hidden="true">×</span>
                            </button>
                          </div>
                        ))}
                      </div>
                      <div className={css.projectDirectoryFooter}>
                        <button
                          type="button"
                          role="menuitem"
                          className={css.projectDirectoryAdd}
                          data-directory-key="add"
                          tabIndex={directoryFocusKey === 'add' ? 0 : -1}
                          onFocus={() => { setDirectoryFocusKey('add') }}
                          autoFocus={directoryFocusKey === 'add'}
                          disabled={pending !== undefined}
                          onClick={() => {
                            setDirectoryOpen(false)
                            void chooseDirectory()
                          }}
                        >
                          <span aria-hidden="true">+</span>
                          <span>{t('simAddDirectory')}</span>
                        </button>
                      </div>
                    </div>
                  ) : null}
                </div>
              </div>
            </section>
            <section className={css.treePane} aria-label={t('simFilesTree')}>
              <div className={css.paneHead}>
                <strong title={project?.rootPath}>{project?.rootPath ?? t('simFilesTree')}</strong>
              </div>
              <div className={css.treeBody}>
                {project === undefined ? (simulation.loaded && simulation.hasSnapshot ? <EmptyState>{t('simNoProjects')}</EmptyState> : null) : tree ?? (
                  <ul className={css.fallbackTree}>
                    {project.manifest.entries.map((item) => (
                      <li key={item.path}>
                        <button type="button" onClick={() => { openEntry(item) }}>{simEntryName(project, item)}</button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </section>
          </aside>
        )}
        right={(
          <PanelErrorBoundary
            key={sourceDocument.isNew ? 'new-file' : entry?.absolutePath ?? 'no-file'}
            label={t('simSourceRenderFailed')}
            retryLabel={t('simRetry')}
          >
            <section className={css.sourcePane} aria-label={t('simSourceWindow')}>
              {sourceDocument.isNew ? (
                <SourceDocumentEditor
                  key="new-file"
                  document={sourceDocument}
                  path={t('simNewFileUntitled')}
                  absolutePath={undefined}
                  targetLine={1}
                  actions={null}
                  onNewFile={beginNewFile}
                  onCancelNew={sourceDocument.discard}
                  onCreated={finishCreate}
                  t={t}
                />
              ) : entry === undefined ? (
                <>
                  <div className={css.sourceToolbar}>
                    <span className={css.fileTitle}>{t('simSelectFile')}</span>
                    <div className={css.actionRow}>{newFileButton}</div>
                  </div>
                  <EmptyState>{t('simSelectFile')}</EmptyState>
                </>
              ) : pagedFallback ? (
                <>
                  <div className={css.sourceToolbar}>
                    <span className={css.fileTitle} title={entry.absolutePath}>{entry.path}</span>
                    <div className={css.actionRow}>{fileActions}{newFileButton}</div>
                  </div>
                  <p className={css.truncated} role="status">
                    {t(sourceDocument.status === 'unsupported' ? 'simSourceUnsupported' : 'simSourceTooLarge')}
                  </p>
                  <div className={css.pageBar}>
                    <button type="button" disabled={offset <= 1 || paged.loading} onClick={() => { setOffset(Math.max(1, offset - FILE_PAGE_LINES)) }}>{t('simPreviousPage')}</button>
                    <span>{t('simLineRange', { start: paged.page?.offset ?? offset, end: (paged.page?.offset ?? offset) + Math.max(0, (paged.page?.lines ?? 0) - 1) })}</span>
                    <button type="button" disabled={paged.loading || paged.page?.eof !== false} onClick={() => { setOffset(offset + FILE_PAGE_LINES) }}>{t('simNextPage')}</button>
                    <button type="button" disabled={paged.loading} onClick={paged.reload}>{t('simReload')}</button>
                  </div>
                  {paged.error !== undefined ? <p className={css.error} role="alert">{t('simReadFailed', { reason: paged.error })}</p> : null}
                  {paged.loading ? <p role="status">{t('simLoadingFile')}</p> : null}
                  {paged.page !== undefined ? (
                    <div
                      className={css.sourceContent}
                      style={{ '--xl-source-line-start': paged.page.offset - 1 } as CSSProperties}
                    >
                      <CodeBlock
                        code={paged.page.text}
                        lang={languageForPath(entry.path)}
                        lineNumbers
                        showHeader={false}
                        contentRef={contentRef}
                        className={css.sourceCode}
                        copyLabel={t('simCopy')}
                        copiedLabel={t('simCopied')}
                      />
                    </div>
                  ) : null}
                  {paged.page?.eof === false ? <p className={css.truncated}>{t('simPagedOnly')}</p> : null}
                </>
              ) : (
                <SourceDocumentEditor
                  key={entry.absolutePath}
                  document={sourceDocument}
                  path={entry.path}
                  absolutePath={entry.absolutePath}
                  targetLine={targetLine}
                  actions={fileActions}
                  onNewFile={beginNewFile}
                  onCancelNew={sourceDocument.discard}
                  onCreated={finishCreate}
                  t={t}
                />
              )}
              {sourceDocument.isNew ? null : <SyntaxCheckConsole
                key={`${project?.projectId ?? ''}:${entry?.path ?? ''}:${check?.startedAt ?? 'idle'}`}
                remote={remote}
                projectId={project?.projectId}
                path={entry?.path}
                check={check}
                t={t}
              />}
              {pendingAction !== undefined ? (
                <p className={documentCss.notice} role="alert">
                  <span>{t('simSourceDiscard')}</span>
                  <button type="button" onClick={confirmPendingAction}>{t('simSourceDiscardConfirm')}</button>
                  <button type="button" onClick={cancelPendingAction}>{t('simCancel')}</button>
                </p>
              ) : null}
            </section>
          </PanelErrorBoundary>
        )}
      />
    </div>
  )
}
