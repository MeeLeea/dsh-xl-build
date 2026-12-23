/**
 * Shared failure-text helper: reduce an unknown rejection to the text a
 * localized notice carries. The conversation column, the ws-side workspace
 * picker, and the run delete control all report caught rejections the same way.
 */

/**
 * Render an unknown failure as displayable text.
 * @param error - the caught rejection value.
 * @returns the Error message, or the stringified value for a non-Error.
 */
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
