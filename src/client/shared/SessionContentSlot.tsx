/**
 * Shared embedded-conversation slot content: the session phase decision and
 * the fixed chat view that both the xl-build conversation column and the
 * ws-side conversation tab body render. Each panel keeps its own slot name,
 * session binding, and owner behavior; only the content body is shared.
 */
import type { ReactNode } from 'react'
import type { ConversationViewsProps, WorkspaceSelectedHandler } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { PropsRenderFactories, ScopeStandardProps } from '@deepseek-ai/dsh-client-ui-slots'

/** Owner prop both conversation slot registrations declare. */
export interface SessionContentOwner {
  /** Rebinds the host panel when the Hero's Workspace picker selects a workspace. */
  readonly onWorkspaceSelected: WorkspaceSelectedHandler
}

/**
 * Props the shared conversation slot content renders from: the slot owner
 * share, the framework session standard kit, and the factory render share.
 */
export type SessionContentSlotProps =
  SessionContentOwner & ScopeStandardProps<'session'> & PropsRenderFactories

/** Fixed Chat selection used by an embedded Conversation occurrence. */
export function FixedChatConversationView(props: ConversationViewsProps): ReactNode {
  return <>{props.renderSlot('conversation.session', { view: 'chat' })}</>
}

/**
 * Render the embedded conversation body: the host's `conversation.content`
 * factory in embedded variant, pinned to the fixed chat view. Settling/hero/
 * active mirrors the center conversation shell: a retained session starts as
 * loading, so the first frames render the settling skeleton instead of a flash
 * of empty content.
 * @param props - session standard props, the owner share, and render factories.
 * @returns the embedded Conversation occurrence for the bound session.
 */
export function SessionContentSlot(props: SessionContentSlotProps): ReactNode {
  const { sessionId, onWorkspaceSelected } = props
  const session = props.useSession((value) => value)
  const conversation = props.useConversation((value) => value)
  const active = conversation.activeTargets.size > 0 || (!session.blank && !session.awaitingFirstTurn) || session.running
  const shellPhase = active ? 'active' : session.promptAttempted ? 'engaging' : 'blank'
  const summaryBlank = props.useSessions((state) => state.byId[sessionId]?.blank)
  const settling = shellPhase === 'blank' && session.openState === 'loading' && summaryBlank !== true
  const hero = shellPhase === 'blank' && (session.openState === 'open' || summaryBlank === true)
  const phase = settling ? 'settling' : hero ? 'hero' : 'active'
  return props.renderFactorySlot('conversation.content', { variant: 'embedded', phase, hero, onWorkspaceSelected }, {
    slots: { views: FixedChatConversationView },
  })
}
