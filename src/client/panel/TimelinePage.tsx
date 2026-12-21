/**
 * Timeline page: the selected run's nodes on a shared time axis. Rows are
 * offset from the first node start and each bar's length is that node's
 * share of the run's observed span — a state timeline derived client-side
 * from the run view, since the wire carries snapshots, not events.
 *
 * Below the axis sits the token block: one row per node that consumed
 * tokens, its four provider buckets and their sum, with a run total footed
 * at the end. Nodes without usage (pre-upgrade records, deterministic
 * kinds, usage-less hosts) simply stay out of the block.
 */
import type { ReactNode } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { NODE_STATUS_KEYS, RUN_STATUS_KEYS } from '../status.ts'
import type { XlBuildNodeUsageView, XlBuildNodeView, XlBuildRunView } from '../wire.ts'
import { EmptyState } from './EmptyState.tsx'
import css from './panel.module.css'

/** Props the panel shell passes to the timeline page. */
export type TimelinePageProps =
  PropsLocale<'xl-build'> & {
    /** The run whose nodes are plotted. */
    readonly run: XlBuildRunView
  }

/** One plotted node: start and duration resolved into axis coordinates. */
interface TimelineEntry {
  readonly node: XlBuildNodeView
  readonly startedAt: number
  readonly endAt: number
}

/** Bar paint per node status; running keeps the default accent paint and adds the pulse. */
const BAR_CLASS: Record<XlBuildNodeView['status'], string | undefined> = {
  running: css.timelineBarRunning,
  completed: css.timelineBarCompleted,
  failed: css.timelineBarFailed,
  skipped: css.timelineBarSkipped,
  cancelled: css.timelineBarCancelled,
}

/** Format a millisecond offset from the run origin as a seconds label. */
function offsetLabel(offsetMs: number): string {
  return '+' + (offsetMs / 1000).toFixed(1) + 's'
}

/** One node's token total across its buckets. */
function usageTotal(usage: XlBuildNodeUsageView): number {
  return usage.uncachedInputTokens + usage.cacheReadTokens + usage.cacheWriteTokens + usage.outputTokens
}

/** Format a token count compactly; exact figures ride the row title. */
function tokenLabel(count: number): string {
  if (count < 1000) return String(count)
  if (count < 1000000) return (count / 1000).toFixed(1) + 'k'
  return (count / 1000000).toFixed(2) + 'M'
}

/** Sum every bucket over the nodes that carry usage. */
function sumUsage(usages: readonly XlBuildNodeUsageView[]): XlBuildNodeUsageView {
  const total = { uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 }
  for (const usage of usages) {
    total.uncachedInputTokens += usage.uncachedInputTokens
    total.cacheReadTokens += usage.cacheReadTokens
    total.cacheWriteTokens += usage.cacheWriteTokens
    total.outputTokens += usage.outputTokens
  }
  return total
}

/**
 * Render the timeline page.
 * @param props - shell props plus the selected run.
 * @returns the run's node timeline with its token block, or its empty state.
 */
export function TimelinePage(props: TimelinePageProps): ReactNode {
  const { t, run } = props
  const entries: TimelineEntry[] = run.nodes
    .map((node) => ({ node, startedAt: node.startedAt, endAt: node.startedAt + (node.durationMs ?? 0) }))
    .sort((a, b) => a.startedAt - b.startedAt)
  const [first] = entries
  if (first === undefined) return <EmptyState>{t('tlEmpty')}</EmptyState>
  const origin = first.startedAt
  const span = Math.max(1, Math.max(...entries.map((entry) => entry.endAt)) - origin)
  const usageEntries: { node: XlBuildNodeView, usage: XlBuildNodeUsageView }[] = []
  for (const entry of entries) {
    if (entry.node.usage !== undefined) usageEntries.push({ node: entry.node, usage: entry.node.usage })
  }
  const usageTotalRow = usageEntries.length > 0 ? sumUsage(usageEntries.map((entry) => entry.usage)) : undefined
  return (
    <>
      <div className={css.runSummaryLine}>
        <span className={css.runSummaryId}>{run.workflowId}</span>
        <span className={css.runSummaryStatus}>{t(RUN_STATUS_KEYS[run.status])}</span>
        <span className={css.runSummaryId}>{run.runId.slice(0, 8)}</span>
        {run.totalDurationMs !== undefined && <span>{t('runDuration', { ms: run.totalDurationMs })}</span>}
      </div>
      <div className={css.timelineHead}>
        <span>{t('tlStart')}</span>
        <span aria-hidden="true" />
        <span>{t('detailKeyDuration')}</span>
      </div>
      <ul className={css.timelineList}>
        {entries.map(({ node, startedAt, endAt }) => {
          const offset = startedAt - origin
          const label = offsetLabel(offset)
          return (
            <li
              key={node.nodeId}
              className={css.timelineRow}
              aria-label={t('tlBarAria', { id: node.nodeId, start: label, ms: node.durationMs ?? 0 })}
            >
              <span className={css.timelineStart}>{label}</span>
              <span className={css.timelineTrack} aria-hidden="true">
                <span
                  className={[css.timelineBar, BAR_CLASS[node.status]].filter(Boolean).join(' ')}
                  style={{
                    left: `${(offset / span) * 100}%`,
                    width: `${Math.max(1.5, ((endAt - startedAt) / span) * 100)}%`,
                  }}
                />
              </span>
              <span className={css.timelineMeta}>
                {node.nodeId} · {t(NODE_STATUS_KEYS[node.status])}
                {node.durationMs !== undefined ? ' · ' + t('durationValue', { ms: node.durationMs }) : ''}
                {node.usage !== undefined
                  ? ' · ' + t('tlTokensCount', { tokens: tokenLabel(usageTotal(node.usage)) })
                  : ''}
              </span>
            </li>
          )
        })}
      </ul>
      {usageTotalRow !== undefined && (
        <section className={css.tlTokens}>
          <div className={css.tlTokensTitle}>{t('tlTokensHeading')}</div>
          <div className={css.tlTokensHead}>
            <span>{t('tlTokensNode')}</span>
            <span className={css.tlTokensNum}>{t('tlTokensIn')}</span>
            <span className={css.tlTokensNum}>{t('tlTokensCacheRead')}</span>
            <span className={css.tlTokensNum}>{t('tlTokensCacheWrite')}</span>
            <span className={css.tlTokensNum}>{t('tlTokensOut')}</span>
            <span className={css.tlTokensNum}>{t('tlTokensTotal')}</span>
          </div>
          <ul className={css.tlTokensList}>
            {usageEntries.map(({ node, usage }) => {
              return (
                <li
                  key={node.nodeId}
                  className={css.tlTokensRow}
                  title={t('tlTokensRowTitle', {
                    id: node.nodeId,
                    in: usage.uncachedInputTokens,
                    cacheRead: usage.cacheReadTokens,
                    cacheWrite: usage.cacheWriteTokens,
                    out: usage.outputTokens,
                  })}
                >
                  <span className={css.tlTokensId}>{node.nodeId}</span>
                  <span className={css.tlTokensNum}>{tokenLabel(usage.uncachedInputTokens)}</span>
                  <span className={css.tlTokensNum}>{tokenLabel(usage.cacheReadTokens)}</span>
                  <span className={css.tlTokensNum}>{tokenLabel(usage.cacheWriteTokens)}</span>
                  <span className={css.tlTokensNum}>{tokenLabel(usage.outputTokens)}</span>
                  <span className={css.tlTokensNum}>{tokenLabel(usageTotal(usage))}</span>
                </li>
              )
            })}
          </ul>
          <div className={css.tlTokensFoot}>
            <span className={css.tlTokensFootLabel}>{t('tlTokensTotal')}</span>
            <span className={css.tlTokensNum}>{tokenLabel(usageTotalRow.uncachedInputTokens)}</span>
            <span className={css.tlTokensNum}>{tokenLabel(usageTotalRow.cacheReadTokens)}</span>
            <span className={css.tlTokensNum}>{tokenLabel(usageTotalRow.cacheWriteTokens)}</span>
            <span className={css.tlTokensNum}>{tokenLabel(usageTotalRow.outputTokens)}</span>
            <span className={css.tlTokensFootNum}>{tokenLabel(usageTotal(usageTotalRow))}</span>
          </div>
        </section>
      )}
    </>
  )
}
