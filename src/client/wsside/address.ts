/**
 * Resource addresses of workspace side conversations: one address names the
 * session a right-sidebar tab chats with, so the tab survives navigation and
 * restores from the address alone.
 */
import type { SessionReference } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** Resource-address prefix of a workspace side conversation. */
export const WS_SIDE_ADDRESS = 'dsh-resource://wsside/session/'

/** Value retained by one live conversation resource occurrence. */
export interface WsSideChatResource {
  /** Session the sidebar tab converses with. */
  readonly sessionId: SessionId
  /** Retained client reference; released when the resource closes. */
  readonly reference: SessionReference
}

/**
 * Address one workspace conversation Session.
 * @param sessionId - Session already catalogued under its workspace.
 * @returns canonical ws-side resource address.
 */
export function wssideChatAddress(sessionId: SessionId): string {
  return `${WS_SIDE_ADDRESS}${encodeURIComponent(sessionId)}`
}

/**
 * Parse one canonical ws-side conversation resource address.
 * @param value - possible conversation resource address.
 * @returns the Session it names, or undefined for another or malformed resource.
 */
export function parseWssideChatAddress(value: string): SessionId | undefined {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return undefined
  }
  if (url.protocol !== 'dsh-resource:' || url.hostname.toLowerCase() !== 'wsside') return undefined
  const parts = url.pathname.split('/').filter(Boolean)
  if (parts.length !== 2 || parts[0] !== 'session') return undefined
  try {
    return decodeURIComponent(parts[1]!) as SessionId
  } catch {
    return undefined
  }
}
