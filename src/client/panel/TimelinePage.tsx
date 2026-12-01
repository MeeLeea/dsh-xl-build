/**
 * Timeline page: the selected run's nodes on a shared time axis. Rows are
 * offset from the first node start and each bar's length is that node's
 * share of the run's observed span — a state timeline derived client-side
 * from the run view, since the wire carries snapshots, not events.
 */
import type { ReactNode } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { NODE_STATUS_KEYS, RUN_STATUS_KEYS } from '../status.ts'
import type { XlBuildNodeView, XlBuildRunView } from '../wire.ts'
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

/** Bar paint per node status; running keeps the default brand paint. */
const BAR_CLASS: Record<XlBuildNodeView['status'], string | undefined> = {
  running: undefined,
  completed: css.timelineBarCompleted,
  failed: css.timelineBarFailed,
  skipped: css.timelineBarSkipped,
  cancelled: css.timelineBarCancelled,
}

/** Format a millisecond offset from the run origin as a seconds label. */
function offsetLabel(offsetMs: number): string {
  return '+' + (offsetMs / 1000).toFixed(1) + 's'
}

/**
 * Render the timeline page.
 * @param props - shell props plus the selected run.
 * @returns the run's node timeline, or its empty state.
 */
export function TimelinePage(props: TimelinePageProps): ReactNode {
  const { t, run } = props
  const entries: TimelineEntry[] = run.nodes
    .map((node) => ({ node, startedAt: node.startedAt, endAt: node.startedAt + (node.durationMs ?? 0) }))
    .sort((a, b) => a.startedAt - b.startedAt)
  const [first] = entries
  if (first === undefined) return <div className={css.empty}>{t('tlEmpty')}</div>
  const origin = first.startedAt
  const span = Math.max(1, Math.max(...entries.map((entry) => entry.endAt)) - origin)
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
              </span>
            </li>
          )
        })}
      </ul>
    </>
  )
}
