/**
 * The agent system-prompt column: the panel's IDE-style side window (the
 * same column the artifact viewer and the conversation ride in) over the
 * CodeMirror editors the file viewer shares. The read-only body shows the
 * cataloged prompt; the edit mode loads the agent's definition file — the
 * exact file the host registry loaded — through the same version-guarded
 * route pair the file viewer's editor uses. The module stays lazy with the
 * editor chunk.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { XlBuildView } from '../wire.ts'
import { DraftEditor } from '../viewer/draft-editor.ts'
import { AgentPromptEditor } from './AgentPromptEditor.tsx'
import { loadAgentSource, STALE_STATUS, writeAgentSource } from './agent-source-client.ts'
import css from './panel.module.css'
import sourceCss from '../viewer/source/SourceBody.module.css'

/** One agent entry of the wire catalog. */
type CatalogAgentView = XlBuildView['catalog']['agents'][number]

/** Props the panel shell passes to the prompt column. */
export interface AgentPromptColumnProps extends PropsLocale<'xl-build'> {
  /** The agent whose system prompt is shown; an agent without a prompt shows the fallback note. */
  readonly agent: CatalogAgentView
  /** Column width in px; the resize handle owns changes. */
  readonly width: number
  /** Closes the column. */
  readonly onClose: () => void
}

/** One definition file read back from the host, with its concurrency stamp. */
interface EditorDraft {
  readonly text: string
  readonly mtimeMs: number
  readonly size: number
}

/** State of the edit mode, shown as the status line above the editor. */
type EditStatus =
  | { readonly kind: 'loading' }
  | { readonly kind: 'ready' }
  | { readonly kind: 'saving' }
  | { readonly kind: 'saved', readonly origin: 'user' | 'builtIn', readonly issues?: string }
  | { readonly kind: 'stale' }
  | { readonly kind: 'failed', readonly message: string }

/**
 * Render the system-prompt column: header (prompt title, edit, close) above
 * the read-only prompt body, or the definition draft when the edit mode is
 * open.
 * @param props - the agent, the panel locale, and the column chrome.
 * @returns the column shell over the prompt editor or the definition editor.
 */
export function AgentPromptColumn(props: AgentPromptColumnProps): ReactNode {
  const { agent, t } = props
  const [draft, setDraft] = useState<EditorDraft | undefined>(undefined)
  const [status, setStatus] = useState<EditStatus>({ kind: 'ready' })
  const [editorOpen, setEditorOpen] = useState(false)
  // The editor opens immediately: the loading and failed states render inside
  // it, so a slow or failing read never silently keeps the read-only view.
  const openEditor = useCallback((): void => {
    setEditorOpen(true)
    setStatus({ kind: 'loading' })
    void loadAgentSource(agent.id).then((outcome) => {
      if (outcome.ok) {
        setDraft({ text: outcome.text, mtimeMs: outcome.mtimeMs, size: outcome.size })
        setStatus({ kind: 'ready' })
      } else {
        setStatus({ kind: 'failed', message: outcome.message })
      }
    })
  }, [agent.id])
  const closeEditor = useCallback((): void => {
    setEditorOpen(false)
    setDraft(undefined)
    setStatus({ kind: 'ready' })
  }, [])
  return (
    <div
      className={css.chatColumn}
      data-xl-build-prompt=""
      style={{ width: `${props.width}px` }}
    >
      <div className={css.chatColumnHeader}>
        <span
          className={css.chatColumnTitle}
          title={`${agent.id} · ${agent.description}`}
        >
          {t('agentPromptHeading')} · {agent.name}
        </span>
        {agent.file !== undefined && !editorOpen && (
          <button
            type="button"
            className={css.chatColumnAction}
            title={`${t('agentPromptEdit')} · ${agent.file}`}
            onClick={openEditor}
          >
            {t('agentPromptEdit')}
          </button>
        )}
        <button
          type="button"
          className={css.chatColumnAction}
          title={t('agentPromptClose')}
          onClick={props.onClose}
        >
          {t('agentPromptClose')}
        </button>
      </div>
      <div className={css.chatColumnBody}>
        {editorOpen
          ? (draft === undefined
            ? (
              <div className={sourceCss.renderer} data-agent-yml-loading="">
                {status.kind === 'loading'
                  ? <p className={sourceCss.notice} role="status" data-testid="agent-yml-status">{t('agentPromptLoadingYml')}</p>
                  : status.kind === 'failed'
                    ? <p className={sourceCss.notice} role="alert" data-testid="agent-yml-status">{t('agentPromptLoadFailed')} {status.message}</p>
                    : null}
                <div className={sourceCss.toolbar}>
                  <div className={sourceCss.actions}>
                    {status.kind === 'failed' && (
                      <button type="button" className={css.chatColumnAction} onClick={openEditor}>
                        {t('agentPromptRetry')}
                      </button>
                    )}
                    <button type="button" className={css.chatColumnAction} onClick={closeEditor}>
                      {t('agentPromptCancelEdit')}
                    </button>
                  </div>
                </div>
              </div>
            )
            : (
              <AgentDefinitionDraft
                agent={agent}
                draft={draft}
                status={status}
                t={t}
                onStatusChange={setStatus}
                onClose={closeEditor}
              />
            ))
          : (agent.prompt === undefined
            ? <div className={css.chatColumnFallback}>{t('agentPromptEmpty')}</div>
            : <AgentPromptEditor text={agent.prompt} t={t} />)}
      </div>
    </div>
  )
}

/** Props of the definition draft body. */
interface AgentDefinitionDraftProps extends PropsLocale<'xl-build'> {
  readonly agent: CatalogAgentView
  /** The definition text and its concurrency stamp, from the read that opened the editor. */
  readonly draft: EditorDraft
  /** Current edit-mode state, rendered as the status line. */
  readonly status: EditStatus
  /** Reports every state change the save flow produces. */
  readonly onStatusChange: (status: EditStatus) => void
  /** Returns to the read-only prompt view. */
  readonly onClose: () => void
}

/**
 * Render one definition file being edited: a localized status line, the
 * save/discard controls, and the editable CodeMirror body with YAML
 * highlighting and the shared search panel.
 * @param props - the agent, the draft, the status, and the flow callbacks.
 * @returns the draft editor with its controls.
 */
function AgentDefinitionDraft(props: AgentDefinitionDraftProps): ReactNode {
  const { agent, draft, status, t } = props
  const editor = useRef<DraftEditor | null>(null)
  const textRef = useRef(draft.text)
  const [highlightFailed, setHighlightFailed] = useState(false)
  const options = {
    text: draft.text, wrap: true, path: agent.file ?? 'agent.yml', label: t('agentPromptYmlLabel'),
    phrases: {
      Find: t('agentPromptFind'), next: t('agentPromptNext'), previous: t('agentPromptPrevious'),
      all: t('agentPromptSelectAllMatches'), 'match case': t('agentPromptMatchCase'),
      regexp: t('agentPromptRegexp'), 'by word': t('agentPromptWholeWord'), close: t('agentPromptCloseSearch'),
      'current match': t('agentPromptCurrentMatch'), 'on line': t('agentPromptOnLine'),
    },
  }
  const latest = useRef(options)
  latest.current = options
  const mount = useCallback((node: HTMLDivElement | null) => {
    editor.current?.destroy()
    editor.current = node === null ? null : new DraftEditor(node, latest.current, {
      onChange: (text) => { textRef.current = text },
      onSave: () => { save() },
      onHighlightFailure: () => { setHighlightFailed(true) },
    })
    /* eslint-disable react-hooks/exhaustive-deps -- save reads refs only */
  }, [])
  useEffect(() => () => { editor.current?.destroy() }, [])
  const save = useCallback((): void => {
    props.onStatusChange({ kind: 'saving' })
    void writeAgentSource(agent.id, textRef.current, draft.mtimeMs, draft.size).then((outcome) => {
      if (!outcome.ok) {
        props.onStatusChange(outcome.status === STALE_STATUS ? { kind: 'stale' } : { kind: 'failed', message: outcome.message })
        return
      }
      props.onStatusChange({ kind: 'saved', origin: outcome.origin, ...(outcome.issues !== undefined ? { issues: outcome.issues } : {}) })
    })
    /* eslint-enable react-hooks/exhaustive-deps */
  }, [agent.id, draft.mtimeMs, draft.size, props])
  const saveDisabled = status.kind === 'saving' || status.kind === 'saved'
  const saveLabel = status.kind === 'saving' ? t('agentPromptSaving') : t('agentPromptSave')
  return (
    <div className={sourceCss.renderer} data-agent-yml onKeyDown={(event) => {
      // Find inside the editor opens its own search panel, never the host's.
      if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.code === 'KeyF') {
        event.preventDefault()
        event.stopPropagation()
      }
    }}>
      <div className={sourceCss.toolbar}>
        <span className={sourceCss.language}>{agent.file} · {t('agentPromptYmlLabel')}</span>
        <div className={sourceCss.actions}>
          {status.kind === 'saved'
            ? (
              <button type="button" className={css.chatColumnAction} onClick={props.onClose}>
                {t('agentPromptDone')}
              </button>
            )
            : (
              <>
                <button
                  type="button"
                  className={css.chatColumnAction}
                  disabled={saveDisabled}
                  onClick={save}
                >
                  {saveLabel}
                </button>
                <button type="button" className={css.chatColumnAction} onClick={props.onClose}>
                  {t('agentPromptCancelEdit')}
                </button>
              </>
            )}
        </div>
      </div>
      {status.kind === 'loading' && <p className={sourceCss.notice} role="status" data-testid="agent-yml-status">{t('agentPromptLoadingYml')}</p>}
      {status.kind === 'failed' && <p className={sourceCss.notice} role="alert" data-testid="agent-yml-status">{t('agentPromptLoadFailed')} {status.message}</p>}
      {status.kind === 'stale' && <p className={sourceCss.notice} role="alert" data-testid="agent-yml-status">{t('agentPromptStaleNotice')}</p>}
      {status.kind === 'saved' && (
        <p className={sourceCss.notice} role="status" data-testid="agent-yml-status">
          {status.origin === 'builtIn' ? t('agentPromptSavedBuiltIn') : t('agentPromptSavedUser')}
          {status.issues !== undefined && <span> {t('agentPromptInvalidNotice')} {status.issues}</span>}
        </p>
      )}
      {highlightFailed && <p className={sourceCss.notice} role="status">{t('agentPromptHighlightFailed')}</p>}
      <div ref={mount} className={sourceCss.editor} />
    </div>
  )
}
