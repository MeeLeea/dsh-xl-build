/** Whole-file CodeMirror source preview with opt-in editing and version-guarded saves. */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { FormEvent, KeyboardEvent, ReactNode } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import {
  IconCheckOutlineRegular,
  IconCopyOutlineRegular,
  IconEditOutlineRegular,
  IconEyeOutlineRegular,
  IconPlusOutlineRegular,
  IconSaveOutlineRegular,
  IconSearchOutlineRegular,
  Tooltip,
  writeClipboard,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { DraftEditorCallbacks } from '../viewer/draft-editor.ts'
import sourceCss from '../viewer/source/SourceBody.module.css'
import type { SimulationDocumentController } from './useSimulationDocument.ts'
import { messageOf } from '../shared/message.ts'
import simCss from './sim.module.css'
import css from './source-document.module.css'

type DraftEditorModule = typeof import('../viewer/draft-editor.ts')
type DraftEditorInstance = InstanceType<DraftEditorModule['DraftEditor']>

let draftEditorModule: Promise<DraftEditorModule> | undefined

/** The CodeMirror runtime is a lazy chunk, loaded when the first document is shown. */
function loadDraftEditor(): Promise<DraftEditorModule> {
  draftEditorModule ??= import('../viewer/draft-editor.ts')
  return draftEditorModule
}

/** A destructive step waiting for confirmation: leaving edit mode, or reloading over local edits. */
type Confirmation = 'exit' | 'reload'

/** Toolbar label key of the copy button, by clipboard status. */
const COPY_LABEL = {
  copy: 'simCopy',
  copied: 'simCopied',
  copyFailed: 'simSourceCopyFailed',
} as const

/**
 * Render a manifest source or an unsaved new-file draft. Existing documents
 * save with a sha256 version guard; a new draft asks for its path and format
 * only when the save icon or Mod-s is invoked.
 */
export function SourceDocumentEditor({ document, path, absolutePath, targetLine, actions, onNewFile, onCancelNew, onCreated, t }: {
  readonly document: SimulationDocumentController
  readonly path: string
  readonly absolutePath: string | undefined
  readonly targetLine: number | undefined
  /** Existing file actions (top/include/check), rendered before the editor tools. */
  readonly actions: ReactNode
  readonly onNewFile: () => void
  readonly onCancelNew: () => void
  readonly onCreated: (path: string) => void | Promise<void>
  readonly t: PropsLocale<'xl-build'>['t']
}): ReactNode {
  const { draft, status, error, dirty, saveStatus, saveError } = document
  const [mode, setMode] = useState<'view' | 'edit'>(document.isNew ? 'edit' : 'view')
  const [confirmation, setConfirmation] = useState<Confirmation | undefined>(undefined)
  const [copyStatus, setCopyStatus] = useState<keyof typeof COPY_LABEL>('copy')
  const [highlightFailed, setHighlightFailed] = useState(false)
  const [saveDialogOpen, setSaveDialogOpen] = useState(false)
  const [newFilePath, setNewFilePath] = useState('src/untitled')
  const [newFileFormat, setNewFileFormat] = useState<'.v' | '.sv' | '.cpp'>('.v')
  const [newFileError, setNewFileError] = useState<string | undefined>(undefined)
  const [saveDialogBusy, setSaveDialogBusy] = useState(false)
  const [Editor, setEditor] = useState<DraftEditorModule['DraftEditor'] | null>(null)
  const editor = useRef<DraftEditorInstance | null>(null)
  const mounted = useRef(true)
  const scrolled = useRef('')
  const saveRequest = useRef<() => void>(() => {})

  const phrases = useMemo(() => ({
    Find: t('simSourceFind'), next: t('simSourceNext'), previous: t('simSourcePrevious'),
    all: t('simSourceSelectAllMatches'), 'match case': t('simSourceMatchCase'),
    regexp: t('simSourceRegexp'), 'by word': t('simSourceWholeWord'), close: t('simSourceCloseSearch'),
    'current match': t('simSourceCurrentMatch'), 'on line': t('simSourceOnLine'),
  }), [t])
  const label = t('simSourceEditorLabel', { name: path })
  const latest = useRef({ document, mode, phrases, label, path })
  latest.current = { document, mode, phrases, label, path }
  const callbacks = useMemo<DraftEditorCallbacks>(() => ({
    onChange: (text) => { latest.current.document.change(text) },
    onSave: () => { saveRequest.current() },
    onHighlightFailure: () => { setHighlightFailed(true) },
  }), [])

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  useEffect(() => {
    let cancelled = false
    void loadDraftEditor().then(module => { if (!cancelled) setEditor(() => module.DraftEditor) })
    return () => { cancelled = true }
  }, [])

  const mount = useCallback((node: HTMLDivElement | null): void => {
    editor.current?.destroy()
    editor.current = node === null || Editor === null ? null : new Editor(node, {
      text: latest.current.document.draft?.text ?? '',
      wrap: false,
      phrases: latest.current.phrases,
      label: latest.current.label,
      path: latest.current.path,
      editable: latest.current.mode === 'edit',
    }, callbacks)
    // The construction values are the first mount's; the effects below apply every later change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [Editor, callbacks])

  useEffect(() => { editor.current?.setText(draft?.text ?? '') }, [draft?.text])
  useEffect(() => { editor.current?.setLocale(phrases, label) }, [phrases, label])
  useEffect(() => { editor.current?.setEditable(mode === 'edit') }, [mode])
  useEffect(() => { if (mode === 'edit') editor.current?.focus() }, [mode])
  useEffect(() => () => { editor.current?.destroy() }, [])

  // Jump once per document and target line; saving or typing never re-scrolls.
  useEffect(() => {
    if (targetLine === undefined || draft === undefined || editor.current === null) return
    const key = `${draft.path}:${targetLine}`
    if (scrolled.current === key) return
    scrolled.current = key
    editor.current.scrollToLine(targetLine)
  })

  useEffect(() => {
    if (copyStatus !== 'copied') return
    const timer = window.setTimeout(() => { setCopyStatus('copy') }, 1000)
    return () => { window.clearTimeout(timer) }
  }, [copyStatus])

  const requestExit = (): void => {
    if (dirty) setConfirmation('exit')
    else if (document.isNew) onCancelNew()
    else setMode('view')
  }
  const requestReload = (): void => {
    if (dirty) setConfirmation('reload')
    else document.reload()
  }
  const confirmDiscard = (): void => {
    setConfirmation(undefined)
    if (confirmation === 'exit') {
      if (document.isNew) onCancelNew()
      else {
        document.discard()
        setMode('view')
      }
    } else {
      document.reload()
    }
  }
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    // CodeMirror handles its own keys first: Mod-s, and Escape closing the search panel.
    if (event.defaultPrevented) return
    if (saveDialogOpen) return
    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.code === 'KeyF') {
      event.preventDefault()
      event.stopPropagation()
      editor.current?.openSearch()
      return
    }
    if (event.key === 'Escape' && mode === 'edit') {
      event.preventDefault()
      requestExit()
    }
  }

  const requestSave = (): void => {
    if (document.isNew) {
      if (saveStatus === 'saved' || saveDialogBusy) return
      setNewFileError(undefined)
      setSaveDialogOpen(true)
    } else {
      void document.save()
    }
  }
  saveRequest.current = requestSave

  const submitNewFile = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    if (saveStatus === 'saving' || saveStatus === 'saved' || saveDialogBusy) return
    const input = newFilePath.trim().replace(/[\\/]+$/, '')
    if (input === '') {
      setNewFileError(t('simNewFilePathRequired'))
      return
    }
    const extension = /\.(?:v|sv|cpp)$/i.exec(input)?.[0]
    const stem = extension === undefined ? input : input.slice(0, -extension.length)
    setNewFileError(undefined)
    setSaveDialogBusy(true)
    try {
      const createdPath = await document.save(`${stem}${newFileFormat}`)
      if (createdPath === undefined) return
      // Keep the modal up through snapshot reconciliation so the old creation
      // cannot race with editing or navigation behind an already-closed dialog.
      await onCreated(createdPath)
      if (mounted.current) setSaveDialogOpen(false)
    } catch (reason: unknown) {
      if (mounted.current) setNewFileError(messageOf(reason))
    } finally {
      if (mounted.current) setSaveDialogBusy(false)
    }
  }

  const notice = saveStatus === 'saving'
    ? t('simSourceSaving')
    : saveStatus === 'stale'
      ? (
          <>
            <span>{t('simSourceStale')}</span>
            <button type="button" data-source-action="reload" onClick={requestReload}>{t('simSourceReload')}</button>
          </>
        )
      : saveStatus === 'failed'
        ? (
            <>
              <span>{t('simSourceSaveFailed', { reason: saveError ?? '' })}</span>
              <button type="button" data-source-action="retry" onClick={requestSave}>{t('simRetry')}</button>
            </>
          )
        : dirty
          ? t('simSourceUnsaved')
          : saveStatus === 'saved' ? t('simSourceSaved') : undefined

  return (
    <div className={css.document} data-source-document={mode} data-dirty={dirty || undefined} onKeyDown={onKeyDown}>
      <div className={simCss.sourceToolbar}>
        <span className={simCss.fileTitle} title={absolutePath}>{document.isNew ? t('simNewFileUntitled') : draft?.path ?? path}{dirty ? ' •' : ''}</span>
        <div className={simCss.actionRow}>
          {actions}
          <Tooltip label={t('simSourceSearch')} side="bottom" portal>
            <button
              type="button"
              className={sourceCss.action}
              aria-label={t('simSourceSearch')}
              aria-keyshortcuts="Control+F Meta+F"
              onClick={() => { editor.current?.openSearch() }}
            >
              <IconSearchOutlineRegular size={18} />
            </button>
          </Tooltip>
          <Tooltip label={t(COPY_LABEL[copyStatus])} side="bottom" portal>
            <button
              type="button"
              className={sourceCss.action}
              aria-label={t(COPY_LABEL[copyStatus])}
              disabled={draft === undefined}
              onClick={() => {
                void writeClipboard(latest.current.document.draft?.text ?? '').then((ok) => {
                  setCopyStatus(ok ? 'copied' : 'copyFailed')
                })
              }}
            >
              {copyStatus === 'copied' ? <IconCheckOutlineRegular size={18} /> : <IconCopyOutlineRegular size={18} />}
            </button>
          </Tooltip>
          <Tooltip label={t('simNewFile')} side="bottom" portal>
            <button
              type="button"
              className={sourceCss.action}
              aria-label={t('simNewFile')}
              data-source-tool="new"
              disabled={saveStatus === 'saving' || (document.isNew && saveStatus === 'saved')}
              onClick={onNewFile}
            >
              <IconPlusOutlineRegular size={18} />
            </button>
          </Tooltip>
          {mode === 'view' ? (
            <Tooltip label={t('simSourceEdit')} side="bottom" portal>
              <button
                type="button"
                className={sourceCss.action}
                aria-label={t('simSourceEdit')}
                data-source-tool="edit"
                disabled={draft === undefined}
                onClick={() => { setMode('edit') }}
              >
                <IconEditOutlineRegular size={18} />
              </button>
            </Tooltip>
          ) : (
            <>
              <Tooltip label={t('simSourceSave')} side="bottom" portal>
                <button
                  type="button"
                  className={sourceCss.action}
                  aria-label={t('simSourceSave')}
                  aria-keyshortcuts="Control+S Meta+S"
                  data-source-tool="save"
                  disabled={(!dirty && !document.isNew) || saveStatus === 'saving' || saveStatus === 'stale' || (document.isNew && saveStatus === 'saved')}
                  onClick={requestSave}
                >
                  <IconSaveOutlineRegular size={18} />
                </button>
              </Tooltip>
              <Tooltip label={t('simSourceExitEdit')} side="bottom" portal>
                <button
                  type="button"
                  className={sourceCss.action}
                  aria-label={t('simSourceExitEdit')}
                  data-source-tool="exit"
                  onClick={requestExit}
                >
                  <IconEyeOutlineRegular size={18} />
                </button>
              </Tooltip>
            </>
          )}
        </div>
      </div>
      {confirmation !== undefined ? (
        <p className={css.notice} role="alert" data-source-confirm={confirmation}>
          <span>{t('simSourceDiscard')}</span>
          <button type="button" data-source-action="discard" onClick={confirmDiscard}>{t('simSourceDiscardConfirm')}</button>
          <button type="button" data-source-action="cancel" onClick={() => { setConfirmation(undefined) }}>{t('simCancel')}</button>
        </p>
      ) : null}
      {copyStatus === 'copyFailed' ? <p className={css.notice} role="status">{t('simSourceCopyFailed')}</p> : null}
      {highlightFailed ? <p className={css.notice} role="status">{t('simSourceHighlightFailed')}</p> : null}
      {status === 'loading' || status === 'idle' ? <p role="status">{t('simLoadingFile')}</p> : null}
      {status === 'failed' ? (
        <p className={simCss.error} role="alert">
          {t('simReadFailed', { reason: error ?? '' })}
          <button type="button" onClick={document.reload}>{t('simRetry')}</button>
        </p>
      ) : null}
      {notice !== undefined && draft !== undefined ? (
        <p className={css.notice} role={saveStatus === 'stale' || saveStatus === 'failed' ? 'alert' : 'status'} data-source-save={saveStatus}>{notice}</p>
      ) : null}
      {draft !== undefined ? (
        <div className={css.editorFrame}>
          <div ref={mount} className={sourceCss.editor} data-source-editor={Editor === null ? 'loading' : 'ready'} />
        </div>
      ) : null}
      {document.isNew && saveDialogOpen ? (
        <dialog
          ref={(dialog) => {
            if (dialog === null || dialog.open) return
            if (typeof dialog.showModal === 'function') dialog.showModal()
            else dialog.setAttribute('open', '')
          }}
          className={simCss.runDialog}
          aria-labelledby="sim-new-file-dialog-title"
          onCancel={(event) => {
            // Outside of an in-flight save let the native cancel close the
            // dialog; that also restores focus to the invoking control.
            if (saveStatus === 'saving' || saveDialogBusy) event.preventDefault()
          }}
          onClose={() => { setSaveDialogOpen(false) }}
        >
          <form className={simCss.runDialogForm} noValidate onSubmit={(event) => { void submitNewFile(event) }}>
            <div className={simCss.runDialogHead}>
              <h2 id="sim-new-file-dialog-title">{t('simNewFileDialogTitle')}</h2>
              <p>{t('simNewFileDialogDescription')}</p>
            </div>
            <div className={simCss.runField}>
              <label htmlFor="sim-new-file-path">{t('simNewFilePath')}</label>
              <input
                id="sim-new-file-path"
                autoFocus
                type="text"
                value={newFilePath}
                placeholder={t('simNewFilePlaceholder')}
                aria-describedby="sim-new-file-path-hint"
                disabled={saveStatus === 'saving' || saveDialogBusy}
                onChange={(event) => {
                  const value = event.target.value
                  setNewFilePath(value)
                  const extension = /\.(v|sv|cpp)$/i.exec(value.trim())?.[1]?.toLowerCase()
                  if (extension !== undefined) setNewFileFormat(`.${extension}` as '.v' | '.sv' | '.cpp')
                }}
              />
              <small id="sim-new-file-path-hint">{t('simNewFilePathHint')}</small>
            </div>
            <div className={simCss.runField}>
              <label htmlFor="sim-new-file-format">{t('simNewFileFormat')}</label>
              <select
                id="sim-new-file-format"
                value={newFileFormat}
                disabled={saveStatus === 'saving' || saveDialogBusy}
                onChange={(event) => { setNewFileFormat(event.target.value as '.v' | '.sv' | '.cpp') }}
              >
                <option value=".v">Verilog (.v)</option>
                <option value=".sv">SystemVerilog (.sv)</option>
                <option value=".cpp">C++ (.cpp)</option>
              </select>
            </div>
            {newFileError !== undefined ? <p className={simCss.error} role="alert">{newFileError}</p> : null}
            {saveStatus === 'failed' && saveError !== undefined ? (
              <p className={simCss.error} role="alert">{t('simSourceSaveFailed', { reason: saveError })}</p>
            ) : null}
            <div className={simCss.runDialogActions}>
              <button
                type="button"
                disabled={saveStatus === 'saving' || saveDialogBusy}
                onClick={(event) => {
                  const dialog = event.currentTarget.closest('dialog')
                  if (dialog !== null && typeof dialog.close === 'function') dialog.close()
                  setSaveDialogOpen(false)
                }}
              >{t('simCancel')}</button>
              <button type="submit" className={simCss.runPrimary} disabled={saveStatus === 'saving' || saveDialogBusy}>
                {saveStatus === 'saving' || saveDialogBusy ? t('simSourceSaving') : t('simNewFileSave')}
              </button>
            </div>
          </form>
        </dialog>
      ) : null}
    </div>
  )
}
