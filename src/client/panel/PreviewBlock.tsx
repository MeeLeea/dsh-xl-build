/**
 * One input/output preview as a collapsible, drag-resizable window: a header
 * toggle (label, truncation mark, one-line peek, chevron) over a scroll box
 * whose height the bottom resize strip controls. The block owns its collapsed
 * and height state, so the choice survives switching nodes in the topology.
 */
import { useId, useState } from 'react'
import type { ReactNode } from 'react'
import { ResizeHandle } from './ResizeHandle.tsx'
import css from './panel.module.css'

/** Placeholder for an empty preview cell. */
const EMPTY_PREVIEW = '—'
/** Initial height of an expanded preview window, in px. */
const DEFAULT_HEIGHT = 160
/** Inclusive preview window height bounds, in px. */
const MIN_HEIGHT = 60
const MAX_HEIGHT = 640

/** Props the node detail passes to one preview window. */
export interface PreviewBlockProps {
  /** Localized block label (输入 / 输出). */
  readonly label: string
  /** Preview text; the empty placeholder renders while ''. */
  readonly text: string
  /** Whether the payload was truncated before it reached the view. */
  readonly truncated: boolean
  /** Localized truncation mark. */
  readonly truncatedMark: string
  /** Localized name of the expand-or-collapse control. */
  readonly toggleLabel: string
  /** Localized name of the resize control. */
  readonly resizeLabel: string
}

/**
 * Render one preview window.
 * @param props - label, text, truncation flag, and localized control names.
 * @returns the collapsed-by-default preview window.
 */
export function PreviewBlock(props: PreviewBlockProps): ReactNode {
  const { label, text, truncated, truncatedMark, toggleLabel, resizeLabel } = props
  const [collapsed, setCollapsed] = useState(true)
  const [height, setHeight] = useState(DEFAULT_HEIGHT)
  const bodyId = useId()
  // The peek is the payload's first line: enough context to decide whether the
  // window is worth opening, and never more than one line of panel height.
  const peek = text === '' ? EMPTY_PREVIEW : text.split('\n', 1)[0]
  return (
    <div className={css.preview}>
      <button
        type="button"
        className={css.previewHead}
        aria-label={toggleLabel}
        aria-expanded={!collapsed}
        aria-controls={bodyId}
        onClick={() => setCollapsed((open) => !open)}
      >
        <span className={css.previewLabel}>{label}{truncated ? ' ' + truncatedMark : ''}</span>
        <span className={css.previewPeek}>{peek}</span>
        <svg
          className={collapsed ? css.previewChevron : `${css.previewChevron} ${css.previewChevronOpen}`}
          width="12"
          height="12"
          viewBox="0 0 12 12"
          aria-hidden="true"
          focusable="false"
        >
          <path d="M2.5 4.5 L6 8 L9.5 4.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {!collapsed && (
        <div id={bodyId} className={css.previewBody}>
          <div className={css.previewText} style={{ height }}>{text === '' ? EMPTY_PREVIEW : text}</div>
          <ResizeHandle ariaLabel={resizeLabel} value={height} min={MIN_HEIGHT} max={MAX_HEIGHT} onChange={setHeight} />
        </div>
      )}
    </div>
  )
}
