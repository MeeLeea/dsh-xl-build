/** Right-Sidebar presentation of a workspace side conversation. */
import type { ReactNode } from 'react'
import type { ConversationViewsProps } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { PropsRenderFactories, PropsRenderSlots, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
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
  sessionId, useSession, useConversation, useSessions, renderFactorySlot,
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
  return renderFactorySlot('conversation.content', { variant: 'embedded', phase, hero }, {
    slots: { views: FixedChatConversationView },
  })
}

/** Props supplied to the sidebar conversation tab body. */
export type WsSideChatTabProps =
  PropsRuntime<'sidebar.right.pane.tab'> & PropsRenderSlots<'ws-side.conversation'>

/** Bind a conversation resource's Session reference around its Conversation slot. */
export function ChatTab({ useResource, useTabInfo, SessionProvider, renderSlot }: WsSideChatTabProps): ReactNode {
  const { tab } = useTabInfo()
  const resource = useResource<'wsside'>(tab.contentId)
  return (
    <div className={css.root} data-ws-side-chat="">
      {resource.value === undefined
        ? null
        : (
          <SessionProvider session={resource.value.reference}>
            {renderSlot('ws-side.conversation', {})}
          </SessionProvider>
        )}
    </div>
  )
}
