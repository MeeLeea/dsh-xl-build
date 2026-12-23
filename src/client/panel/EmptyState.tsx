/**
 * Empty-state block shared by the panel shell and its pages: a dimmed
 * dashed-board glyph over the explanatory line, so a page with nothing to
 * show yet still reads as a designed state rather than a blank frame.
 */
import type { ReactNode } from 'react'
import css from './panel.module.css'

/** Props of the empty-state block. */
export type EmptyStateProps = {
  /** The explanatory line (already translated). */
  readonly children: ReactNode
}

/**
 * Render an empty-state block.
 * @param props - the explanatory line.
 * @returns the glyph and the line, centred.
 */
export function EmptyState(props: EmptyStateProps): ReactNode {
  return (
    <div className={css.empty}>
      <span className={css.emptyGlyph} aria-hidden="true">
        <svg viewBox="0 0 32 32" width="32" height="32" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
          <rect x="4.5" y="4.5" width="23" height="23" rx="6" strokeDasharray="3 3" />
          <circle cx="16" cy="16" r="3.5" />
        </svg>
      </span>
      <span className={css.emptyText}>{props.children}</span>
    </div>
  )
}
