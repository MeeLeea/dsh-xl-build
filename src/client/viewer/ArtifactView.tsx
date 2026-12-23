import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { PaneId, TabId } from '@deepseek-ai/dsh-client-ui-dockkit/client'
import {
  IconCloseOutlineRegular,
  IconEditOutlineRegular,
  IconEyeOutlineRegular,
  IconNowrapFillRegular,
  IconSaveOutlineRegular,
  IconWrapFillRegular,
  Tooltip,
  classifyFileType,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { SidebarRightTabInfo, UseSidebarRightTabInfo } from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { FactoryComponentPropsOf, TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import { pathPartsOf } from '@deepseek-ai/dsh-util-workspace-path'
import type { DocumentPreviewDefinition } from './document/registry.ts'
import type { DraftEditorCallbacks, DraftEditorOptions } from './draft-editor.ts'
import type { TextInjected } from './face.ts'
import { LoadingIndicator } from './LoadingIndicator.tsx'
import { PreviewFrame } from './PreviewFrame.tsx'
import { hostFileOf } from './rpc.ts'
import type { ReadDocumentBytes } from './rpc.ts'
import { searchPhrases } from './source/locales.ts'
import { TextPreview } from './TextPreview.tsx'
import previewCss from './TextPreview.module.css'
import { STALE_STATUS, writeArtifact } from './write-client.ts'
import css from './ArtifactView.module.css'

/** The file to show, and how the embedding panel is told to stop showing it. */
export interface ArtifactViewInput {
  /** `dsh-resource://file/session/<sessionId>/<path>` of the file. */
  readonly address: string
  /** Called by the close control; omit it to hide the control. */
  readonly onClose?: () => void
}

/** `view` shows the file through the registered preview renderers; `edit` shows it in an editable CodeMirror document. */
export type ArtifactViewMode = 'view' | 'edit'

/** What the factory registration supplies to the view. */
export interface ArtifactViewInjected extends TextInjected {
  readonly hooks: { readonly xlBuildFilePreviews: ObservableSnapshot<readonly DocumentPreviewDefinition[]> }
  readonly readDocumentBytes: ReadDocumentBytes
  /** Search-panel copy, from the source renderer's dictionary. */
  readonly editorLocale: { readonly t: TranslateNS<'xlBuildFileViewSource'> }
}

/** File types whose bytes are not text, so the edit mode is not offered for them. */
const BINARY_TYPES: ReadonlySet<string> = new Set(['image', 'pdf', 'excel', 'word', 'ppt', 'video'])
/** A NUL byte in the leading window marks a file binary whatever its extension says. */
const BINARY_SNIFF_BYTES = 8192
const PANEL_ID = 'xl-build.file-view'

/** The text being edited, the version it was read from, and the text last saved or loaded. */
interface Draft {
  readonly text: string
  readonly version: string
  readonly saved: string
}

type DraftStatus = 'loading' | 'ready' | 'binary' | 'failed'
type SaveStatus = 'idle' | 'saving' | 'saved' | 'stale' | 'failed'
/** A destructive step waiting for the user's confirmation: leaving the edit mode, or reloading over local edits. */
type Confirmation = 'exit' | 'reload'

/** Decode UTF-8, or report a binary file when a NUL byte appears in the leading window. */
function decodeText(data: Uint8Array): string | undefined {
  const window = data.subarray(0, Math.min(data.length, BINARY_SNIFF_BYTES))
  for (let index = 0; index < window.length; index++) if (window[index] === 0) return undefined
  return new TextDecoder().decode(data)
}

function describe(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'message' in error) {
    const { message } = error as { message?: unknown }
    if (typeof message === 'string' && message.length > 0) return message
  }
  return String(error)
}

interface DraftEditorViewProps {
  readonly text: string
  readonly wrap: boolean
  readonly path: string
  readonly phrases: Record<string, string>
  readonly label: string
  readonly callbacks: DraftEditorCallbacks
}

type DraftEditorModule = typeof import('./draft-editor.ts')
type DraftEditorClass = DraftEditorModule['DraftEditor']
type DraftEditorInstance = InstanceType<DraftEditorClass>
type DraftEditorConstructor = new (parent: HTMLElement, options: DraftEditorOptions, callbacks: DraftEditorCallbacks) => DraftEditorInstance

let draftEditorModule: Promise<DraftEditorModule> | undefined

/** The editable document and its CodeMirror runtime are a lazy chunk: they load once the edit mode is first used. */
function loadDraftEditor(): Promise<DraftEditorModule> {
  draftEditorModule ??= import('./draft-editor.ts')
  return draftEditorModule
}

/** Mounts a {@link DraftEditor} on one element and keeps it in step with the props. */
function DraftEditorView({ text, wrap, path, phrases, label, callbacks }: DraftEditorViewProps): ReactNode {
  const editor = useRef<DraftEditorInstance | null>(null)
  const [Editor, setEditor] = useState<DraftEditorConstructor | null>(null)
  useEffect(() => {
    let cancelled = false
    void loadDraftEditor().then(module => {
      if (!cancelled) setEditor(() => module.DraftEditor)
    })
    return () => { cancelled = true }
  }, [])
  const mount = useCallback((node: HTMLDivElement | null): void => {
    editor.current?.destroy()
    editor.current = node === null || Editor === null ? null : new Editor(node, { text, wrap, phrases, label, path }, callbacks)
    // The construction values are the first render's; the effects below apply every later change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [Editor])
  useEffect(() => { editor.current?.setCallbacks(callbacks) })
  useEffect(() => { editor.current?.setText(text) }, [text])
  useEffect(() => { editor.current?.setWrap(wrap) }, [wrap])
  useEffect(() => { editor.current?.setLocale(phrases, label) }, [phrases, label])
  useEffect(() => () => { editor.current?.destroy() }, [])
  return <div ref={mount} className={css.editor} data-artifact-editor={Editor === null ? 'loading' : 'ready'} />
}

/**
 * Show one file. In `view` mode the file goes through the preview renderers exactly as
 * the right Sidebar shows it: a synthetic tab description stands in for the Sidebar's
 * own, so every renderer registers unchanged. In `edit` mode the file is read whole
 * into an editable document and saved through the Host write route with a version
 * guard.
 * @param props - Factory input (`address`, `onClose`) and registration face.
 * @returns the view for the current mode.
 */
export function ArtifactView(props: FactoryComponentPropsOf<'xl-build.file-view'>): ReactNode {
  const { address, onClose, readDocumentBytes, editorLocale, t, useContextMenu } = props
  const file = useMemo(() => hostFileOf(address), [address])
  const { name } = pathPartsOf(file.path)
  const editable = !BINARY_TYPES.has(classifyFileType(file.path))
  const { getTriggerProps } = useContextMenu()
  const pathTrigger = getTriggerProps({ kind: 'file', value: { sessionId: file.sessionId, path: file.path, paneId: PANEL_ID as PaneId } })
  const phrases = useMemo(() => searchPhrases(editorLocale.t), [editorLocale.t])
  const editorLabel = t('edit.editorLabel', { name })

  const [mode, setMode] = useState<ArtifactViewMode>('view')
  const [wrap, setWrap] = useState(true)
  // Bumped after every save so the view mode reads the file again instead of reusing its pages.
  const [nonce, setNonce] = useState(0)
  const lifetime = useMemo(() => new AbortController(), [address, nonce])
  useEffect(() => () => { lifetime.abort() }, [lifetime])
  const tabId = useMemo(() => `xl-build-file:${address}:${nonce}` as TabId, [address, nonce])
  const info = useMemo((): SidebarRightTabInfo => ({
    sidebar: { expanded: true, fullscreen: false },
    panel: { id: PANEL_ID as PaneId, isFloating: false },
    tab: {
      id: tabId,
      kind: 'text',
      contentId: address,
      title: name,
      visible: true,
      navigation: { address, params: undefined, revision: 0 },
      signal: lifetime.signal,
      refreshShortcut: undefined,
      actions: {
        bindCommands: () => () => {},
        openResource: () => {},
        openTab: () => {},
        close: () => { onClose?.() },
      },
    },
  }), [address, tabId, name, lifetime, onClose])
  const useTabInfo = useCallback<UseSidebarRightTabInfo>(() => info, [info])

  const [draft, setDraft] = useState<Draft | undefined>(undefined)
  const [draftStatus, setDraftStatus] = useState<DraftStatus>('loading')
  const [draftFailure, setDraftFailure] = useState<string | undefined>(undefined)
  const [saveStatus, setSaveStatus] = useState<SaveStatus>('idle')
  const [saveFailure, setSaveFailure] = useState<string | undefined>(undefined)
  const [confirmation, setConfirmation] = useState<Confirmation | undefined>(undefined)
  // Counts reads; a result from an earlier read than the latest is dropped.
  const readGeneration = useRef(0)

  const loadDraft = useCallback((): void => {
    const generation = ++readGeneration.current
    setDraft(undefined)
    setDraftStatus('loading')
    setDraftFailure(undefined)
    setSaveStatus('idle')
    setSaveFailure(undefined)
    setConfirmation(undefined)
    void readDocumentBytes(file, lifetime.signal).then((result) => {
      if (generation !== readGeneration.current) return
      if (!result.ok) {
        setDraftStatus('failed')
        setDraftFailure(describe(result.error))
        return
      }
      const text = decodeText(result.value.data)
      if (text === undefined) {
        setDraftStatus('binary')
        return
      }
      setDraft({ text, version: result.value.version, saved: text })
      setDraftStatus('ready')
    }, (error: unknown) => {
      if (generation !== readGeneration.current) return
      setDraftStatus('failed')
      setDraftFailure(describe(error))
    })
  }, [readDocumentBytes, file, lifetime])

  const dirty = draft !== undefined && draft.text !== draft.saved

  const save = useCallback((): void => {
    if (draft === undefined || !dirty || saveStatus === 'saving' || saveStatus === 'stale') return
    const text = draft.text
    setSaveStatus('saving')
    setSaveFailure(undefined)
    void writeArtifact(fetch, { sessionId: file.sessionId, path: file.path, text, version: draft.version }, lifetime.signal).then((outcome) => {
      if (outcome.ok) {
        // Text typed while the save was in flight stays unsaved relative to the text just written.
        setDraft((current) => (current === undefined ? current : { ...current, version: outcome.version, saved: text }))
        setSaveStatus('saved')
        setNonce((value) => value + 1)
        return
      }
      setSaveStatus(outcome.status === STALE_STATUS ? 'stale' : 'failed')
      setSaveFailure(outcome.message)
    })
  }, [draft, dirty, saveStatus, file, lifetime])

  const enterEdit = (): void => {
    setMode('edit')
    loadDraft()
  }
  const exitEdit = (): void => {
    readGeneration.current++
    setMode('view')
    setDraft(undefined)
    setDraftStatus('loading')
    setSaveStatus('idle')
    setSaveFailure(undefined)
    setConfirmation(undefined)
  }
  const requestExit = (): void => {
    if (dirty) setConfirmation('exit')
    else exitEdit()
  }
  const requestReload = (): void => {
    if (dirty) setConfirmation('reload')
    else loadDraft()
  }

  const editorCallbacks = useMemo<DraftEditorCallbacks>(() => ({
    onChange: (text) => { setDraft((current) => (current === undefined ? current : { ...current, text })) },
    onSave: save,
    onHighlightFailure: () => {},
  }), [save])

  const wrapLabel = t('wrap.aria')
  const tools = (
    <>
      {editable && (
        <Tooltip label={mode === 'edit' ? t('edit.exit') : t('edit.enter')} side="bottom" delayMs={500}>
          <button
            type="button"
            className={previewCss.tool}
            aria-pressed={mode === 'edit'}
            aria-label={mode === 'edit' ? t('edit.exit') : t('edit.enter')}
            data-artifact-tool="mode"
            onClick={mode === 'edit' ? requestExit : enterEdit}
          >
            {mode === 'edit' ? <IconEyeOutlineRegular /> : <IconEditOutlineRegular />}
          </button>
        </Tooltip>
      )}
      {mode === 'edit' && (
        <>
          <Tooltip label={t('edit.saveHint')} side="bottom" delayMs={500}>
            <button
              type="button"
              className={previewCss.tool}
              aria-label={t('edit.save')}
              data-artifact-tool="save"
              disabled={!dirty || saveStatus === 'saving' || saveStatus === 'stale'}
              onClick={save}
            >
              <IconSaveOutlineRegular />
            </button>
          </Tooltip>
          {draft !== undefined && (
            <Tooltip label={wrap ? t('wrap.disable') : t('wrap.enable')} side="bottom" delayMs={500}>
              <button
                type="button"
                className={previewCss.tool}
                aria-pressed={wrap}
                aria-label={wrapLabel}
                data-artifact-tool="wrap"
                onClick={() => { setWrap((value) => !value) }}
              >
                {wrap ? <IconNowrapFillRegular /> : <IconWrapFillRegular />}
              </button>
            </Tooltip>
          )}
        </>
      )}
      {onClose !== undefined && (
        <Tooltip label={t('close')} side="bottom" delayMs={500}>
          <button type="button" className={previewCss.tool} aria-label={t('close')} data-artifact-tool="close" onClick={onClose}>
            <IconCloseOutlineRegular />
          </button>
        </Tooltip>
      )}
    </>
  )

  if (mode === 'edit') {
    const status = saveStatus === 'saving'
      ? t('edit.saving')
      : saveStatus === 'stale'
        ? (
            <>
              <span>{t('edit.stale')}</span>
              <button type="button" className={previewCss.action} data-artifact-action="reload" onClick={requestReload}>
                {t('edit.reload')}
              </button>
            </>
          )
        : saveStatus === 'failed'
          ? (
              <>
                <span>{t('edit.failed', { message: saveFailure ?? '' })}</span>
                <button type="button" className={previewCss.action} data-artifact-action="retry" onClick={save}>
                  {t('retry')}
                </button>
              </>
            )
          : dirty
            ? t('edit.unsaved')
            : saveStatus === 'saved' ? t('edit.saved') : undefined
    return (
      <PreviewFrame path={file.path} pathTrigger={pathTrigger} tools={tools} data-artifact-view="edit">
        <div className={css.draft}>
          {confirmation !== undefined && (
            <p className={css.notice} role="alert" data-artifact-confirm={confirmation}>
              <span>{t('edit.discard')}</span>
              <button
                type="button"
                className={previewCss.action}
                data-artifact-action="discard"
                onClick={confirmation === 'exit' ? exitEdit : loadDraft}
              >
                {t('edit.discardConfirm')}
              </button>
              <button type="button" className={previewCss.action} data-artifact-action="cancel" onClick={() => { setConfirmation(undefined) }}>
                {t('edit.cancel')}
              </button>
            </p>
          )}
          {draftStatus === 'loading' && <LoadingIndicator label={t('edit.loading')} />}
          {draftStatus === 'binary' && <p className={css.notice} role="alert" data-artifact-draft="binary">{t('edit.binary')}</p>}
          {draftStatus === 'failed' && (
            <p className={css.notice} role="alert" data-artifact-draft="failed">
              <span>{t('edit.loadFailed', { message: draftFailure ?? '' })}</span>
              <button type="button" className={previewCss.action} data-artifact-action="retry" onClick={loadDraft}>
                {t('retry')}
              </button>
            </p>
          )}
          {draft !== undefined && (
            <>
              {status !== undefined && (
               <p className={css.notice} role="status" data-artifact-save={saveStatus === 'idle' ? 'unsaved' : saveStatus}>{status}</p>
              )}
              <DraftEditorView
                text={draft.text}
                wrap={wrap}
                path={file.path}
                phrases={phrases}
                label={editorLabel}
                callbacks={editorCallbacks}
              />
            </>
          )}
        </div>
      </PreviewFrame>
    )
  }
  return <TextPreview {...props} useTabInfo={useTabInfo} extraTools={tools} />
}
