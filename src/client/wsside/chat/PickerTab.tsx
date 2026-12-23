/** Right-Sidebar page that picks a workspace and opens its side conversation. */
import { useState } from 'react'
import type { ReactNode } from 'react'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { PropsRuntime, TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import { messageOf } from '../../shared/message.ts'
import { useWorkspacesSnapshot, type WorkspacesFace } from '../../shared/workspaces.ts'
import { wssideChatAddress } from '../address.ts'
import { type NS } from '../locales.ts'
import css from './WsSide.module.css'

/** Services the picker body needs beyond the standard tab face. */
export interface WsSidePickerInjected {
  readonly sessions: ISessions
  readonly workspaces: WorkspacesFace | undefined
  readonly t: TranslateNS<typeof NS>
}

/** Props supplied to the picker tab body. */
export type WsSidePickerTabProps = PropsRuntime<'sidebar.right.pane.tab'> & WsSidePickerInjected

/**
 * List the workspaces and open one's side conversation: creating the Session
 * only catalogues it under its workspace (the main panel never navigates),
 * then the conversation opens as its own revealed tab.
 */
export function PickerTab({ useTabInfo, sessions, workspaces, t }: WsSidePickerTabProps): ReactNode {
  const { tab } = useTabInfo()
  const snapshot = useWorkspacesSnapshot(workspaces)
  const [pending, setPending] = useState<WorkspaceId | undefined>(undefined)
  const [failure, setFailure] = useState<string | undefined>(undefined)

  const openInWorkspace = (workspaceId: WorkspaceId) => {
    if (pending !== undefined) return
    setPending(workspaceId)
    setFailure(undefined)
    void (async () => {
      let sessionId
      try {
        sessionId = await sessions.create({ workspaceId })
      } catch (error) {
        setPending(undefined)
        setFailure(t('picker.createFailed', { reason: messageOf(error) }))
        return
      }
      // Catalogue the new session before the tab claims its title; failure
      // here is non-fatal - the resource retains the session directly.
      await sessions.refresh().catch(() => undefined)
      setPending(undefined)
      tab.actions.openResource(wssideChatAddress(sessionId), { revealIfOpened: true })
    })()
  }

  if (workspaces === undefined) {
    return (
      <div className={css.picker} data-ws-side-picker="">
        <p className={css.heading}>{t('picker.heading')}</p>
        <p className={css.status}>{t('picker.unavailable')}</p>
      </div>
    )
  }
  const items = snapshot.items ?? []
  const state = snapshot.state ?? 'idle'
  const body = items.length === 0
    ? (
      <p className={css.status}>
        {state === 'loading'
          ? t('picker.loading')
          : state === 'error'
            ? t('picker.error')
            : t('picker.empty')}
      </p>
    )
    : (
      <div className={css.list}>
        {items.map((workspace) => {
          const title = workspace.title ?? workspace.workspaceId
          return (
            <button
              key={workspace.workspaceId}
              type="button"
              className={css.item}
              disabled={pending !== undefined}
              aria-label={t('picker.openAria', { title })}
              onClick={() => { openInWorkspace(workspace.workspaceId) }}
            >
              <span className={css.itemTitle}>
                {pending === workspace.workspaceId ? t('picker.creating') : title}
              </span>
              <span className={css.itemMeta}>{t('picker.sessionCount', { count: workspace.sessionIds.length })}</span>
              <span className={css.itemMeta}>{workspace.path ?? ''}</span>
            </button>
          )
        })}
      </div>
    )
  return (
    <div className={css.picker} data-ws-side-picker="">
      <p className={css.heading}>{t('picker.heading')}</p>
      <p className={css.hint}>{t('picker.hint')}</p>
      {body}
      {failure === undefined ? null : <p className={css.error}>{failure}</p>}
    </div>
  )
}

