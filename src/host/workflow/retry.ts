/**
 * Retry policy for node failures.
 *
 * Two gates: the failure class, and the node's attempt cap. `deterministic`
 * and `auth` failures are never retried because repeating them cannot change
 * the outcome. Tool-error codes are settled before a failure reaches this
 * policy: the tool executor reports only a whitelisted code as `transient`
 * (see `tool-failure.ts`), so this policy never widens what may retry.
 */
import type { NodeErrorClass, RetryRefusal } from '../events.ts'

/** What one retry decision needs. */
export interface RetryDecisionInput {
  readonly errorClass: NodeErrorClass
  /** Attempts made so far, one-based. */
  readonly attempt: number
  /** Attempt cap for this node (`node.maxAttempts ?? document.defaults.maxAttempts`). */
  readonly maxAttempts: number
}

/** The retry decision plus the reason when it is refused. */
export type RetryDecision =
  | { readonly retry: true }
  | { readonly retry: false, readonly reason: RetryRefusal }

/** Failure classes that can never succeed on a retry. */
const PERMANENT_CLASSES: ReadonlySet<NodeErrorClass> = new Set(['deterministic', 'auth'])

/**
 * Decide whether one failed node attempt may be retried.
 * @param input - the failure class and code, the attempt count, and the policy.
 * @returns the decision and, when refused, the reason.
 */
export function shouldRetry(input: RetryDecisionInput): RetryDecision {
  if (PERMANENT_CLASSES.has(input.errorClass)) return { retry: false, reason: 'not-retryable-class' }
  if (input.attempt >= input.maxAttempts) return { retry: false, reason: 'attempts-exhausted' }
  return { retry: true }
}

/**
 * The attempt cap for one node.
 * @param nodeMaxAttempts - the node's own cap, when set.
 * @param documentDefault - the document-wide default.
 * @returns the cap the retry policy uses.
 */
export function attemptCap(nodeMaxAttempts: number | undefined, documentDefault: number): number {
  return nodeMaxAttempts ?? documentDefault
}
