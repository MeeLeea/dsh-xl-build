/** Right-Sidebar presentation of a workspace side conversation. */
import type { ReactNode } from 'react'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type {
  ConversationViewsProps,
  WorkspaceSessionAdopter,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { InjectFace, PropsRenderFactories, PropsRenderSlots, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import { wssideChatAddress } from '../address.ts'
import css from './WsSide.module.css'

/** Fixed Chat selection used by an embedded Conversation occurrence. */
export function FixedChatConversationView(props: ConversationViewsProps): ReactNode {
  return <>{props.renderSlot('conversation.session', { view: 'chat' })}</>
}

/** Props supplied to the child-Session Conversation host. */
export type WsSideConversationSlotPanelProps =
  PropsRuntime<'ws-side.conversation'> & PropsRenderFactories

/** Render the shared Conversation content for one explicitly provided Session. */
export function WsSideConversationSlotPanel({
  sessionId, useSession, useConversation, useSessions, renderFactorySlot, onWorkspaceSelected,
}: WsSideConversationSlotPanelProps): ReactNode {
  const session = useSession((value) => value)
  const conversation = useConversation((value) => value)
  const active = conversation.activeTargets.size > 0
    || (!session.blank && !session.awaitingFirstTurn)
    || session.running
  const shellPhase = active ? 'active' : session.promptAttempted ? 'engaging' : 'blank'
  const summaryBlank = useSessions((state) => state.byId[sessionId]?.blank)
  const settling = shellPhase === 'blank' && session.openState === 'loading' && summaryBlank !== true
  const hero = shellPhase === 'blank' && (session.openState === 'open' || summaryBlank === true)
  const phase = settling ? 'settling' : hero ? 'hero' : 'active'
  return renderFactorySlot('conversation.content', { variant: 'embedded', phase, hero, onWorkspaceSelected }, {
    slots: { views: FixedChatConversationView },
  })
}

/** Session client injected into the conversation tab for the Hero's workspace picker. */
export interface WsSideChatInjected {
  readonly sessions: ISessions
}

/** Props supplied to the sidebar conversation tab body. */
export type WsSideChatTabProps =
  PropsRuntime<'sidebar.right.pane.tab'>
  & PropsRenderSlots<'ws-side.conversation'>
  & InjectFace<WsSideChatInjected>

/** Bind a conversation resource's Session reference around its Conversation slot. */
export function ChatTab({
  useResource, useTabInfo, SessionProvider, renderSlot, sessions,
}: WsSideChatTabProps): ReactNode {
  const { tab } = useTabInfo()
  const resource = useResource<'wsside'>(tab.contentId)

  // The Hero's Workspace picker: create the workspace's blank session, show
  // it in place by re-addressing this tab, and move the draft while both
  // sessions are retained. A failed pick rejects; the Conversation reports
  // it and the Hero restores.
  const onWorkspaceSelected = async (workspaceId: WorkspaceId, adopt: WorkspaceSessionAdopter): Promise<void> => {
    const created = await sessions.create({ workspaceId })
    await sessions.refresh().catch(() => undefined)
    const reference = sessions.retain(created, { source: 'wssideConversation', facets: { conversation: true } })
    try {
      tab.actions.openResource(wssideChatAddress(created), { revealIfOpened: true })
      adopt(created)
    } finally {
      reference.release()
    }
  }

  return (
    <div className={css.root} data-ws-side-chat="">
      {resource.value === undefined
        ? null
        : (
          <SessionProvider session={resource.value.reference}>
            {renderSlot('ws-side.conversation', { onWorkspaceSelected })}
          </SessionProvider>
        )}
    </div>
  )
}
