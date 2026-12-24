/** Read-only CodeMirror view of one agent's system prompt, with find and copy controls. */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import {
  IconCheckOutlineRegular, IconCopyOutlineRegular, IconSearchOutlineRegular, Tooltip, writeClipboard,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import { openSearchPanel } from '@codemirror/search'
import { PreviewEditor, SELECTED_MATCH_LIMIT } from '../viewer/source/editor.ts'
import sourceCss from '../viewer/source/SourceBody.module.css'

/** The editor resolves its grammar from a file name; the prompt is Markdown. */
const PROMPT_PATH = 'prompt.md'

/** Toolbar label key of the copy button, by clipboard status. */
const COPY_LABEL = {
  copy: 'agentPromptCopy',
  copied: 'agentPromptCopied',
  copyFailed: 'agentPromptCopyFailed',
} as const

/**
 * Render the prompt editor: the shared file-viewer CodeMirror instance with
 * localized search chrome, wrapped lines, and a find/copy toolbar.
 * @param props - the prompt text and the panel locale.
 * @returns the editor and its controls.
 */
export function AgentPromptEditor(props: PropsLocale<'xl-build'> & { readonly text: string }): ReactNode {
  const { text, t } = props
  const editor = useRef<PreviewEditor | null>(null)
  const [copyStatus, setCopyStatus] = useState<keyof typeof COPY_LABEL>('copy')
  const [highlightFailed, setHighlightFailed] = useState(false)
  const [selectionLimited, setSelectionLimited] = useState(false)
  const options = {
    text, wrap: true, path: PROMPT_PATH, label: t('agentPromptEditorLabel'),
    phrases: {
      Find: t('agentPromptFind'), next: t('agentPromptNext'), previous: t('agentPromptPrevious'),
      all: t('agentPromptSelectAllMatches'), 'match case': t('agentPromptMatchCase'),
      regexp: t('agentPromptRegexp'), 'by word': t('agentPromptWholeWord'), close: t('agentPromptCloseSearch'),
      'current match': t('agentPromptCurrentMatch'), 'on line': t('agentPromptOnLine'),
    },
    onHighlightFailure: () => { setHighlightFailed(true) },
    onSelectAll: (limited: boolean) => { setSelectionLimited(limited) },
  }
  const latest = useRef(options)
  latest.current = options
  const mount = useCallback((node: HTMLDivElement | null) => {
    editor.current?.destroy()
    editor.current = node === null ? null : new PreviewEditor(node, latest.current)
  }, [])
  useEffect(() => { editor.current?.update(options) }, [text, t])
  useEffect(() => {
    if (copyStatus !== 'copied') return
    const timer = window.setTimeout(() => { setCopyStatus('copy') }, 1000)
    return () => { window.clearTimeout(timer) }
  }, [copyStatus])
  const openSearch = (): void => {
    /* v8 ignore next -- controls receive events only after the editor's callback ref commits. */
    if (editor.current !== null) openSearchPanel(editor.current.view)
  }
  return (
    <div className={sourceCss.renderer} data-agent-prompt onKeyDown={(event) => {
      // Find inside the dialog opens the editor's search panel, never the host's.
      if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.code === 'KeyF') {
        event.preventDefault()
        event.stopPropagation()
        openSearch()
      }
    }}>
      <div className={sourceCss.toolbar}>
        <span className={sourceCss.language}>{t('agentPromptMeta', { count: text.split('\n').length })}</span>
        <div className={sourceCss.actions}>
          <Tooltip label={t('agentPromptSearch')} side="bottom" portal>
            <button
              type="button"
              className={sourceCss.action}
              aria-label={t('agentPromptSearch')}
              aria-keyshortcuts="Control+F Meta+F"
              onClick={openSearch}
            >
              <IconSearchOutlineRegular size={18} />
            </button>
          </Tooltip>
          <Tooltip label={t(COPY_LABEL[copyStatus])} side="bottom" portal>
            <button
              type="button"
              className={sourceCss.action}
              aria-label={t(COPY_LABEL[copyStatus])}
              onClick={() => {
                const instance = editor.current
                void writeClipboard(text).then((ok) => {
                  if (editor.current === instance) setCopyStatus(ok ? 'copied' : 'copyFailed')
                })
              }}
            >
              {copyStatus === 'copied' ? <IconCheckOutlineRegular size={18} /> : <IconCopyOutlineRegular size={18} />}
            </button>
          </Tooltip>
        </div>
      </div>
      {copyStatus === 'copyFailed' && <p className={sourceCss.notice} role="status">{t('agentPromptCopyFailed')}</p>}
      {selectionLimited && (
        <p className={sourceCss.notice} role="status">{t('agentPromptSelectionLimited', { count: SELECTED_MATCH_LIMIT })}</p>
      )}
      {highlightFailed && <p className={sourceCss.notice} role="status">{t('agentPromptHighlightFailed')}</p>}
      <div ref={mount} className={sourceCss.editor} />
    </div>
  )
}
