/**
 * One run's timeline: the block title, the run summary line, then the run's
 * nodes on a shared time axis — offset from the first node start, each bar's
 * length being that node's share of the run's observed span — a state
 * timeline derived client-side from the run view, since the wire carries
 * snapshots, not events. The artifacts page mounts it in a drag-resizable
 * block under its run rows, so it always shows the run selected there; a run
 * without started nodes keeps the block, with an empty note in place of the
 * axis.
 *
 * Each row's meta line ends with the model ids the node ran on, as the host
 * recorded them on the node-end record; the row's tooltip names each route's
 * provider and reasoning effort. Token figures are not shown.
 */
import type { ReactNode } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { NODE_STATUS_KEYS, RUN_STATUS_KEYS } from '../status.ts'
import type { XlBuildNodeModelView, XlBuildNodeView, XlBuildRunView } from '../wire.ts'
import css from './panel.module.css'

/** Props the artifacts page passes to one run's timeline. */
export type RunTimelineProps =
  PropsLocale<'xl-build'> & {
    /** The run whose nodes are plotted: the one selected in the page's run rows. */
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

/** Format a millisecond length as its percentage of the run's observed span. */
function percent(lengthMs: number, spanMs: number): string {
  return (lengthMs / spanMs) * 100 + '%'
}

/** Model ids a node ran on, joined; undefined while the host recorded none. */
function modelLabel(models: readonly XlBuildNodeModelView[] | undefined): string | undefined {
  return models !== undefined && models.length > 0 ? models.map((model) => model.model).join(' / ') : undefined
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
 * @returns the block title, the run summary, and either the node axis or an empty note.
 */
export function RunTimeline(props: RunTimelineProps): ReactNode {
  const { t, run } = props
  const entries: TimelineEntry[] = run.nodes
    .map((node) => ({ node, startedAt: node.startedAt, endAt: node.startedAt + (node.durationMs ?? 0) }))
    .sort((a, b) => a.startedAt - b.startedAt)
  const [first] = entries
  const title = <div className={css.timelineTitle}>{t('timelineHeading')}</div>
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
        {title}
        {summary}
        <div className={css.timelineRunEmpty}>{t('tlEmpty')}</div>
      </div>
    )
  }
  const origin = first.startedAt
  const span = Math.max(1, Math.max(...entries.map((entry) => entry.endAt)) - origin)
  return (
    <div className={css.timelineRun}>
      {title}
      {summary}
      <div className={css.timelineHead}>
        <span>{t('tlStart')}</span>
        <span aria-hidden="true" />
        <span>{t('detailKeyDuration')}</span>
      </div>
      <ul className={css.timelineList}>
        {entries.map(({ node, startedAt, endAt }) => {
          const offset = offsetLabel(startedAt - origin)
          const statusClass = BAR_CLASS[node.status]
          // The meta line joins the parts the node has; a node still running has no duration yet.
          const meta = [
            node.nodeId,
            t(NODE_STATUS_KEYS[node.status]),
            node.durationMs !== undefined ? t('durationValue', { ms: node.durationMs }) : undefined,
            modelLabel(node.models),
          ]
            .filter((part) => part !== undefined)
            .join(' · ')
          return (
            <li
              key={node.nodeId}
              className={css.timelineRow}
              aria-label={t('tlBarAria', { id: node.nodeId, start: offset, ms: node.durationMs ?? 0 })}
            >
              <span className={css.timelineStart}>{offset}</span>
              <span className={css.timelineTrack}>
                <span
                  className={statusClass === undefined ? css.timelineBar : css.timelineBar + ' ' + statusClass}
                  style={{ left: percent(startedAt - origin, span), width: percent(endAt - startedAt, span) }}
                />
              </span>
              <span className={css.timelineMeta} title={modelTitle(node.models, t)}>
                {meta}
              </span>
            </li>
          )
        })}
      </ul>
    </div>
  )
}

