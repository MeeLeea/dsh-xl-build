import { useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, FormEvent, ReactNode } from 'react'
import type { PropsLocale, PropsRenderFactories } from '@deepseek-ai/dsh-client-ui-slots'
import { CodeBlock, languageForPath } from '@deepseek-ai/dsh-client-ui-primitives'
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
  const [newFilePath, setNewFilePath] = useState('')
  const [picking, setPicking] = useState(false)
  const [pickerError, setPickerError] = useState<string | undefined>(undefined)
  const [expanded, setExpanded] = useState<readonly string[]>(() => directoriesOf(project?.manifest.entries ?? []))
  const [offset, setOffset] = useState(1)
  // Unsaved edits gate every file switch. shownTarget lags the target prop while
  // a confirmation is pending; external switches come from the parent (diagnostics).
  const [pendingOpen, setPendingOpen] = useState<{ next: SimFileTarget, external: boolean } | undefined>(undefined)
  const [shownTarget, setShownTarget] = useState(target)
  const [seenTarget, setSeenTarget] = useState(target)
  const { pending, notice, execute } = simulation
  const contentRef = useRef<HTMLDivElement>(null)
  const mounted = useRef(true)
  const pickerGeneration = useRef(0)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      pickerGeneration.current += 1
    }
  }, [])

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
  if (target !== seenTarget) {
    setSeenTarget(target)
    if (target !== undefined && sourceDocument.dirty && (target.path !== seenTarget?.path || target.projectId !== seenTarget?.projectId)) {
      setPendingOpen({ next: target, external: true })
    } else {
      setShownTarget(target)
      setPendingOpen(undefined)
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
    if (sourceDocument.dirty && (shownTarget?.path !== item.path || shownTarget?.projectId !== next.projectId)) {
      setPendingOpen({ next, external: false })
      return
    }
    setPendingOpen(undefined)
    setShownTarget(next)
    onOpenFile(next)
  }

  const confirmPendingOpen = (): void => {
    if (pendingOpen === undefined) return
    const { next, external } = pendingOpen
    setPendingOpen(undefined)
    setShownTarget(next)
    sourceDocument.discard()
    if (!external) onOpenFile(next)
  }
  const cancelPendingOpen = (): void => {
    if (pendingOpen === undefined) return
    // The parent already moved to the incoming target; cancel moves it back.
    if (pendingOpen.external && shownTarget !== undefined) {
      onOpenFile(shownTarget)
    }
    setPendingOpen(undefined)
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
      if (mounted.current && generation === pickerGeneration.current) setPicking(false)
    }
  }
  const createFile = (event: FormEvent): void => {
    event.preventDefault()
    if (project === undefined || newFilePath.trim() === '') return
    void execute('newfile', simCommand('newfile', [project.projectId, newFilePath.trim()])).then((ok) => {
      if (ok) setNewFilePath('')
    })
  }
  const runEntryAction = (action: 'top' | 'include' | 'exclude' | 'check'): void => {
    if (project === undefined || entry === undefined) return
    void execute(action, simCommand(action, [project.projectId, action === 'top' ? simTopForEntry(entry) : entry.path]))
  }
  const selectProject = (projectId: string): void => {
    onSelectProject(projectId)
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

  // This package deliberately takes no runtime dependency on ui-sidebar-files;
  // the renderer's registered Factory is the integration boundary (G.7).
  const renderTree = renderFactorySlot as RenderFileTree | undefined
  const tree = renderTree === undefined || project === undefined ? null : renderTree('sidebar.files.tree', {
    root: '',
    entries,
    expanded,
    current: entry?.path,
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
                {projects.length > 1 && project !== undefined ? (
                  <label className={css.projectPicker}>
                    <span>{t('simProject')}</span>
                    <select aria-label={t('simProject')} value={project.projectId} onChange={(event) => { selectProject(event.target.value) }}>
                      {projects.map((item) => <option key={item.projectId} value={item.projectId}>{item.rootPath}</option>)}
                    </select>
                  </label>
                ) : <strong>{t('simProject')}</strong>}
                <button type="button" aria-live="polite" disabled={pending !== undefined || picking} onClick={() => { void chooseDirectory() }}>
                  {picking ? t('simChoosingDirectory') : t('simChooseDirectory')}
                </button>
              </div>
            </section>
            <section className={css.treePane} aria-label={t('simFilesTree')}>
              <div className={css.paneHead}>
                <strong title={project?.rootPath}>{project?.rootPath ?? t('simFilesTree')}</strong>
                {project !== undefined ? (
                  <form className={css.inlineForm} onSubmit={createFile}>
                    <input
                      aria-label={t('simNewFilePath')}
                      value={newFilePath}
                      onChange={(event) => { setNewFilePath(event.target.value) }}
                      placeholder={t('simNewFilePlaceholder')}
                    />
                    <button type="submit" disabled={pending !== undefined || newFilePath.trim() === ''}>{t('simNewFile')}</button>
                  </form>
                ) : null}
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
            key={entry?.absolutePath ?? 'no-file'}
            label={t('simSourceRenderFailed')}
            retryLabel={t('simRetry')}
          >
            <section className={css.sourcePane} aria-label={t('simSourceWindow')}>
              {entry === undefined ? (
                <>
                  <div className={css.sourceToolbar}>
                    <span className={css.fileTitle}>{t('simSelectFile')}</span>
                  </div>
                  <EmptyState>{t('simSelectFile')}</EmptyState>
                </>
              ) : pagedFallback ? (
                <>
                  <div className={css.sourceToolbar}>
                    <span className={css.fileTitle} title={entry.absolutePath}>{entry.path}</span>
                    <div className={css.actionRow}>{fileActions}</div>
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
                  t={t}
                />
              )}
              {pendingOpen !== undefined ? (
                <p className={documentCss.notice} role="alert">
                  <span>{t('simSourceDiscard')}</span>
                  <button type="button" onClick={confirmPendingOpen}>{t('simSourceDiscardConfirm')}</button>
                  <button type="button" onClick={cancelPendingOpen}>{t('simCancel')}</button>
                </p>
              ) : null}
            </section>
          </PanelErrorBoundary>
        )}
      />
    </div>
  )
}
