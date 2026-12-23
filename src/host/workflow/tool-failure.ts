/**
 * Tool-failure classification for `tool` nodes.
 *
 * The retry whitelist lives here, not in the engine's retry policy: whether a
 * tool error is worth another attempt is a property of the tool failure, while
 * the engine sees only the resulting class. A code outside
 * `retryableToolErrors` is reported `deterministic`, so the engine never
 * retries it; a whitelisted code is `transient` and follows the normal attempt
 * cap. A failure without a code stays `transient` — nothing identifies it as
 * permanent.
 */
import type { NodeErrorClass } from '../events.ts'

/**
 * Classify one failed tool call for the retry policy.
 * @param input - the tool's message and code, plus the deployment whitelist.
 * @returns the failure class, and the message the node error carries with the
 * code appended for diagnosis when the tool reported one.
 */
export function classifyToolFailure(input: {
  readonly message: string
  readonly code: string | undefined
  readonly retryableToolErrors: readonly string[]
}): { readonly errorClass: NodeErrorClass, readonly message: string } {
  if (input.code === undefined) return { errorClass: 'transient', message: input.message }
  return {
    errorClass: input.retryableToolErrors.includes(input.code) ? 'transient' : 'deterministic',
    message: `${input.message} (${input.code})`,
  }
}
