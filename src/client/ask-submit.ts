/**
 * Interactive ask answering and run retry for the durable run card: the card
 * renders the pending ask's questions as clickable option chips and text
 * inputs, then submits one `/workflow answer` command into the session whose
 * conversation shows the card; the failed-run card likewise submits one
 * `/workflow retry` command. The submitter closure is registered by the client
 * mount (which owns the sessions service) and admits the line through the
 * session's command channel — pure admission semantics, no LLM turn; the
 * component imports only this module, so no plugin-to-plugin value import
 * enters the bundle.
 */
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { XlBuildRunCardAskQuestion } from './run-card/definition.ts'

/** One drafted answer: selected option labels (multi-select) or free text. */
export type XlBuildAskDraftAnswer =
  | { readonly kind: 'labels', readonly labels: readonly string[] }
  | { readonly kind: 'text', readonly text: string }

/**
 * Submit one `/workflow answer` command into a session through the retained
 * binding, via the session's command channel (no chat prompt, no LLM turn).
 * @returns false when no submitter is mounted, the session has no live
 * binding, or the host does not match the command — the card then falls back
 * to the copyable command hint.
 */
export type XlBuildAskSubmitter = (sessionId: SessionId, text: string) => Promise<boolean>

let submitter: XlBuildAskSubmitter | undefined

/**
 * Register (or replace) the mount-provided submitter. Overwrite semantics
 * keep client HMR remounts safe.
 * @param fn - the submitting closure over the client sessions service.
 */
export function registerAskSubmitter(fn: XlBuildAskSubmitter): void {
  submitter = fn
}

/**
 * Withdraw one registered submitter, but only when it is still the current
 * one — a replacement registration must survive an older mount's dispose.
 * @param fn - the closure {@link registerAskSubmitter} installed.
 */
export function unregisterAskSubmitter(fn: XlBuildAskSubmitter): void {
  if (submitter === fn) submitter = undefined
}

/**
 * Submit one `/workflow answer` command into a session; transport failures
 * resolve false instead of rejecting so the card can show its fallback hint.
 * @param sessionId - the session whose conversation carries the card.
 * @param text - the command line (the composed `/workflow answer` command).
 * @returns whether the host admitted and matched the command.
 */
export async function submitAskText(sessionId: SessionId, text: string): Promise<boolean> {
  const fn = submitter
  if (fn === undefined) return false
  try {
    return await fn(sessionId, text)
  } catch {
    return false
  }
}

/**
 * Sanitize one answer value so the command tokenizer keeps it whole: ASCII
 * double quotes would close the surrounding quoted token, and newlines would
 * break the single-line command.
 */
function sanitizeAnswerValue(value: string): string {
  return value
    .replace(/[\n\r]+/g, ' ')
    .replace(/"/g, '\u201c')
    .trim()
}

/** Render one draft answer as a token value: labels joined with the engine's multi-part separator, or the free text. */
function answerValue(answer: XlBuildAskDraftAnswer): string {
  const raw = answer.kind === 'labels' ? answer.labels.join('\uff1b') : answer.text
  return sanitizeAnswerValue(raw)
}

/**
 * Build the answer tokens — one `q<n>=<value>` pair per question, keyed by
 * the 1-based position the engine's parser matches.
 * @param questions - the pending ask's questions.
 * @param answers - the drafted answers, aligned by question index; a missing
 * entry renders an empty value (the caller disables submit until complete).
 * @returns the quoted-token bodies, in question order.
 */
export function askAnswerTokens(
  questions: readonly XlBuildRunCardAskQuestion[],
  answers: readonly XlBuildAskDraftAnswer[],
): readonly string[] {
  return questions.map((_question, index) => {
    const answer = answers[index]
    const value = answer === undefined ? '' : answerValue(answer)
    return `q${index + 1}=${value}`
  })
}

/**
 * Compose the full answer command the card submits.
 * @param runId - the run waiting on the ask (accepts a unique prefix).
 * @param questions - the pending ask's questions.
 * @param answers - the drafted answers, aligned by question index.
 * @returns the chat message text, e.g. `/workflow answer run-1 "q1=方案A" "q2=beta"`.
 */
export function composeAskAnswerCommand(
  runId: string,
  questions: readonly XlBuildRunCardAskQuestion[],
  answers: readonly XlBuildAskDraftAnswer[],
): string {
  const tokens = askAnswerTokens(questions, answers).map((token) => `"${token}"`)
  return `/workflow answer ${runId} ${tokens.join(' ')}`
}

/**
 * Compose the retry command the failed-run card submits.
 * @param runId - the settled run to retry (accepts a unique prefix).
 * @returns the chat message text, e.g. `/workflow retry run-1`.
 */
export function composeRetryCommand(runId: string): string {
  return `/workflow retry ${runId}`
}
