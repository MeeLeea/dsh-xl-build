/**
 * Run-status cell shared by the runs and artifacts tables: a status-painted
 * dot (the .runStatus* rules in panel.module.css) leads the status label, so
 * a run's state reads from the dot alone before the text does.
 */
import type { ReactNode } from 'react'
import type { XlBuildRunCardStatus } from '../run-card/definition.ts'
import type { XlBuildRunView } from '../wire.ts'
import css from './panel.module.css'

/** Dot-paint class per run status. */
const STATUS_CLASS: Record<XlBuildRunCardStatus, string | undefined> = {
  running: css.runStatusRunning,
  completed: css.runStatusCompleted,
  failed: css.runStatusFailed,
  skipped: css.runStatusSkipped,
  cancelled: css.runStatusCancelled,
  interrupted: css.runStatusInterrupted,
}

/** Props of the status cell. */
export type RunStatusProps = {
  /** The run's status. */
  readonly status: XlBuildRunCardStatus
  /** True when the run waits on a relayed ask round; the dot turns amber. */
  readonly waiting: boolean
  /** The status label, already translated with its awaiting tail. */
  readonly children: ReactNode
}

/**
 * True when any node of the run waits on a relayed ask round, so every table
 * shows the same awaiting dot and label tail for the same run.
 * @param run - the run view to inspect.
 * @returns whether a node is awaiting an answer.
 */
export function askWaitingOf(run: XlBuildRunView): boolean {
  return run.nodes.some((node) => node.askWaiting !== undefined)
}

/**
 * Render a run-status cell.
 * @param props - the status, the awaiting flag, and the label.
 * @returns the dot-and-label cell.
 */
export function RunStatus(props: RunStatusProps): ReactNode {
  const classes = [css.runCell, css.runStatus, STATUS_CLASS[props.status]]
  if (props.waiting) classes.push(css.runStatusWaiting)
  const className = classes.filter((name): name is string => name !== undefined).join(' ')
  return (
    <span className={className}>
      <span className={css.runStatusLabel}>{props.children}</span>
    </span>
  )
}
