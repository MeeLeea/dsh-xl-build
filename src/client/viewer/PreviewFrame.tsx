import type { ReactNode } from 'react'
import type { ContextMenuTriggerProps } from '@deepseek-ai/dsh-client-ui-context-menu/client'
import { PathLabel } from '@deepseek-ai/dsh-client-ui-primitives/client'
import css from './TextPreview.module.css'

/**
 * The chrome every artifact view mode shares: the path label with its context-menu
 * trigger, the toolbar controls after it, and the content below.
 */
export type PreviewFrameProps = {
  readonly path: string
  readonly pathTrigger: ContextMenuTriggerProps
  /** A line above the header, for a changed-file notice. */
  readonly banner?: ReactNode
  /** Toolbar controls rendered after the path. */
  readonly tools?: ReactNode
  readonly children: ReactNode
  readonly [attribute: `data-${string}`]: string | undefined
}

export function PreviewFrame({ path, pathTrigger, banner, tools, children, ...data }: PreviewFrameProps): ReactNode {
  return (
    <div className={css.preview} {...data}>
      {banner}
      <div className={css.header}>
        <PathLabel path={path} className={css.path} data-textpreview-path {...pathTrigger} />
        {tools}
      </div>
      <div className={css.content} data-textpreview-content>
        {children}
      </div>
    </div>
  )
}
