/**
 * One run's timeline as horizontal rows: the run summary line, then the
 * run's nodes as rows on a shared horizontal time axis — time flowing
 * right from the first node start, each row's bar sitting at its node's
 * start offset with its length being that node's share of the run's
 * observed span — a state timeline derived client-side from the run view,
 * since the wire carries snapshots, not events. The runs page mounts it
 * in one drag-resizable block beside the artifact board, so it always
 * shows the run selected there; a run without started nodes keeps the
 * card, with an empty note in place of the axis.
 *
 * Each row leads with the node's start offset, the bar in the middle, and
 * the meta line — status, duration, and the model ids the node ran on —
 * to the right; the meta line's tooltip names each route's provider and
 * reasoning effort as the host recorded them on the node-end record.
 * Token figures are not shown.
 */
import type { ReactNode } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { NODE_STATUS_KEYS, RUN_STATUS_KEYS } from '../status.ts'
import type { XlBuildNodeModelView, XlBuildNodeView, XlBuildRunView } from '../wire.ts'
import css from './panel.module.css'

/** Props the runs page passes to one run's timeline. */
export type RunTimelineProps =
  PropsLocale<'xl-build'> & {
    /** The run whose nodes are plotted: the one selected in the page's run rows. */
    readonly run: XlBuildRunView
  }

/** One plotted node: start and duration resolved into axis coordinates. */
interface TimelineEntry {
  readonly node: XlBuildNodeView
  readonly startedAt: number
  readonly end: number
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

/** Format a millisecond length as its percentage of the run's observed span. */
function percent(lengthMs: number, spanMs: number): string {
  return (lengthMs / spanMs) * 100 + '%'
}

/** Tooltip naming each route's provider and model, plus its reasoning effort when it has one. */
function modelTitle(
  models: readonly XlBuildNodeModelView[] | undefined,
  t: RunTimelineProps['t'],
): string | undefined {
  if (models === undefined || models.length === 0) return undefined
  return models
    .map((model) => t('tlModelTitle', { provider: model.provider, model: model.model })
      + (model.reasoningEffort === undefined ? '' : ' · ' + model.reasoningEffort))
    .join('\n')
}

/**
 * Render one run's timeline content.
 * @param props - the panel locale and the run whose nodes are plotted.
 * @returns the run summary and either the horizontal node axis or an empty note.
 */
export function RunTimeline(props: RunTimelineProps): ReactNode {
  const { t, run } = props
  const entries: TimelineEntry[] = run.nodes
    .map((node) => ({ node, startedAt: node.startedAt, end: node.startedAt + (node.durationMs ?? 0) }))
    .sort((a, b) => a.startedAt - b.startedAt)
  const [first] = entries
  const summary = (
    <div className={css.runSummaryLine}>
      <span className={css.runSummaryId}>{run.workflowId}</span>
      <span className={css.runSummaryStatus}>{t(RUN_STATUS_KEYS[run.status])}</span>
      <span className={css.runSummaryId}>{run.runId.slice(0, 8)}</span>
      {run.totalDurationMs !== undefined && <span>{t('runDuration', { ms: run.totalDurationMs })}</span>}
    </div>
  )
  if (first === undefined) {
    return (
      <div className={css.timelineRun}>
        {summary}
        <div className={css.timelineRunEmpty}>{t('tlEmpty')}</div>
      </div>
    )
  }
  const origin = first.startedAt
  const span = Math.max(1, Math.max(...entries.map((entry) => entry.end)) - origin)
  return (
    <div className={css.timelineRun}>
      {summary}
      <ul className={css.timelineList}>
        {entries.map(({ node, startedAt, end }) => {
          const offset = offsetLabel(startedAt - origin)
          const statusClass = BAR_CLASS[node.status]
          // The meta line joins the parts the node has; a node still running has no duration yet.
          const meta = [
            t(NODE_STATUS_KEYS[node.status]),
            node.durationMs !== undefined ? t('durationValue', { ms: node.durationMs }) : undefined,
            node.models?.map((model) => model.model).join(' '),
          ]
            .filter((part) => part !== undefined && part !== '')
            .join(' · ')
          return (
            <li
              key={node.nodeId}
              className={css.timelineRow}
              aria-label={t('tlBarAria', { id: node.nodeId, start: offset, ms: node.durationMs ?? 0 })}
            >
              <span className={css.timelineNode}>{node.nodeId}</span>
              <span className={css.timelineOffset}>{offset}</span>
              <span className={css.timelineTrack}>
                <span
                  className={statusClass === undefined ? css.timelineBar : css.timelineBar + ' ' + statusClass}
                  style={{ left: percent(startedAt - origin, span), width: percent(end - startedAt, span) }}
                />
              </span>
              <span className={css.timelineMeta} title={modelTitle(node.models, t)}>{meta}</span>
            </li>
          )
        })}
      </ul>
    </div>
  )
}
