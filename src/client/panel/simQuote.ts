/**
 * Quote delivery for the Sim page's log selection: the selected log excerpt
 * becomes an atomic quote in the panel conversation column's composer through
 * the host's own input channel (the same `insertQuote` the native context
 * menu uses), so the draft survives a panel reload and the conversation
 * column needs no custom submission path.
 */
import type { QuoteSummary } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { SessionInput } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** One log excerpt on its way to the conversation column. */
export interface SimLogQuoteRequest {
  /** Exact selected log text; becomes the quote body and the sent blockquote. */
  readonly text: string
  /** Readable chip form: log path and global line range instead of a long excerpt. */
  readonly summary: QuoteSummary
  /** Submit right after inserting instead of only focusing the composer. */
  readonly submit: boolean
}

/** A quote plus the Session whose composer receives it. */
export interface SimConversationQuoteRequest extends SimLogQuoteRequest {
  readonly sessionId: SessionId
}

/** Delivery outcome; the Sim page maps these to localized feedback. */
export type SimQuoteResult =
  /** Inserted into the draft and the composer focused. */
  | 'ok'
  /** Inserted and submitted (queued while the session runs). */
  | 'sent'
  /** The composer refused the insert (sending, claimed, or an ended session). */
  | 'blocked'
  /** No conversation input channel is available. */
  | 'unavailable'
  /** No session could be chosen as the quote target. */
  | 'no-session'

/** The receiving end of a quote: a resolved Session input, when the host has one. */
export interface ConversationQuoteTarget {
  readonly input: Pick<SessionInput, 'insertQuote' | 'submit' | 'focus'> | undefined
}

/**
 * Insert the quote and optionally submit it in one step.
 * @param target - the resolved Session input for the column's bound session.
 * @param request - excerpt, readable summary, and whether to submit.
 * @returns the delivery outcome; never throws on a refused insert.
 */
export function deliverConversationQuote(target: ConversationQuoteTarget, request: SimLogQuoteRequest): SimQuoteResult {
  const input = target.input
  if (input === undefined) return 'unavailable'
  if (!input.insertQuote(request.text, request.summary)) return 'blocked'
  if (request.submit) input.submit('queue')
  else input.focus()
  return request.submit ? 'sent' : 'ok'
}
