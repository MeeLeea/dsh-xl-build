/**
 * Shared run- and node-status dictionaries. One module owns the status-to-key
 * map so the graph, the run board, the node detail, the run selector, and the
 * conversation run card all name the same statuses identically.
 */
import type { XlBuildKey } from './locales.ts'
import type { XlBuildNodeView } from './wire.ts'
import type { XlBuildRunCardStatus } from './run-card/definition.ts'

/** Run and node statuses the panel and the conversation run card name. */
export const STATUS_KEYS = {
  running: 'runStatus.running',
  completed: 'runStatus.completed',
  failed: 'runStatus.failed',
  skipped: 'runStatus.skipped',
  cancelled: 'runStatus.cancelled',
  interrupted: 'cardStatus.interrupted',
} as const satisfies Record<XlBuildRunCardStatus, XlBuildKey>

/** Retry-refusal reasons the node detail names. */
export const RETRY_REFUSAL_KEYS = {
  'not-retryable-class': 'refusalNotRetryableClass',
  'attempts-exhausted': 'refusalAttemptsExhausted',
} as const satisfies Record<NonNullable<NonNullable<XlBuildNodeView['error']>['refusal']>, XlBuildKey>
