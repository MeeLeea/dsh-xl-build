/**
 * Shared run- and node-status dictionaries. One module owns the status-to-key
 * maps so the graph, the run board, the node detail, the run selector, and the
 * conversation run card all name the same statuses identically.
 */
import type { XlBuildKey } from './locales.ts'
import type { XlBuildNodeView } from './wire.ts'
import type { XlBuildRunCardStatus } from './run-card/definition.ts'

/** Run statuses the panel and the conversation run card name. */
export const RUN_STATUS_KEYS = {
  running: 'runStatus.running',
  completed: 'runStatus.completed',
  failed: 'runStatus.failed',
  skipped: 'runStatus.skipped',
  cancelled: 'runStatus.cancelled',
  interrupted: 'cardStatus.interrupted',
} as const satisfies Record<XlBuildRunCardStatus, XlBuildKey>

/** Node statuses the panel and the conversation run card name. */
export const NODE_STATUS_KEYS = {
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
