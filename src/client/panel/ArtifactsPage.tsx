/**
 * Artifacts page: one selectable row per run session — workflow, status,
 * short id, duration, artifact count, and the two-step delete — above two
 * drag-resizable blocks for the selected run: its artifact board, which
 * groups the artifacts by the node that produced them, and its timeline,
 * which plots the run's nodes on a shared time axis. Clicking a row selects
 * the run both blocks show. The rows scroll inside their block with the
 * header pinned, so long histories never push the blocks out of reach. The
 * rows share the shell's run selection with the runs page, so both pages
 * browse the same run.
 */
import type { ReactNode } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { RUN_STATUS_KEYS } from '../status.ts'
import type { XlBuildRunView, XlBuildView } from '../wire.ts'
import { EmptyState } from './EmptyState.tsx'
import { ResizableBlock } from './ResizableBlock.tsx'
import { RunBoard } from './RunBoard.tsx'
import { RunDeleteControl } from './RunDeleteControl.tsx'
import { RunStatus, askWaitingOf } from './RunStatus.tsx'
import { RunTimeline } from './RunTimeline.tsx'
import css from './panel.module.css'

/** Distinct artifact count across the run and its nodes, by id. */
function artifactCountOf(run: XlBuildRunView): number {
  const seen = new Set<string>()
  for (const artifact of run.artifacts) seen.add(artifact.id)
  for (const node of run.nodes) {
    for (const artifact of node.artifacts) seen.add(artifact.id)
  }
  return seen.size
}

/**
 * The session a run's delete control may archive. Runs that kept a separate
 * run-root session delete through it; a run rooted in its own conversation
 * has nothing of its own to delete, because archiving that session would
 * archive the conversation the user started the run from.
 */
function deletableOwnerOf(run: XlBuildRunView, owners: ReadonlyMap<string, SessionId> | undefined): SessionId | undefined {
  if (run.sessionId !== undefined && run.sessionId === run.initiatorSessionId) return undefined
  return owners?.get(run.runId)
}

/** Props the panel shell passes to the artifacts page. */
export type ArtifactsPageProps =
  PropsLocale<'xl-build'> & {
    /** Wire view carrying the runs whose artifacts are browsed. */
    readonly view: XlBuildView
    /** The currently selected run. */
    readonly run: XlBuildRunView
    /** Selects a run by id (shared with the runs page). */
    readonly onSelectRun: (runId: string) => void
    /** Run id to run-root session id, when the wire resolved owners. */
    readonly runOwners: ReadonlyMap<string, SessionId> | undefined
    /** Archives one run's separate run-root session; rejects on host refusal. */
    readonly onDeleteRun: (runId: string) => Promise<void>
    /** Opens a `dsh-resource://file` artifact address in the right Sidebar. */
    readonly onOpen: (address: string) => void
  }

/**
 * Render the artifacts page.
 * @param props - shell props plus the selected run, owner map, and actions.
 * @returns the run-session rows and the selected run's artifact board.
 */
export function ArtifactsPage(props: ArtifactsPageProps): ReactNode {
  const { t, view, run } = props
  if (view.runs.length === 0) return <EmptyState>{t('emptyNoRuns')}</EmptyState>
  return (
    <>
      <ResizableBlock
        id="artifacts.sessions"
        ariaLabel={t('resizeBlock', { name: t('sessionListAria') })}
        hint={t('resizeBlockHint')}
        bodyClassName={css.runWindow}
      >
          <div className={css.sessionHead}>
            <div className={css.sessionHeadLabels}>
              <span>{t('catalogWorkflowsHeading')}</span>
              <span>{t('detailKeyStatus')}</span>
              <span>{t('detailKeyId')}</span>
              <span className={css.runHeadNum}>{t('detailKeyDuration')}</span>
              <span className={css.runHeadNum}>{t('artifactsHeading')}</span>
            </div>
            <span className={css.sessionAction} aria-hidden="true" />
          </div>
          <ul className={css.runList} aria-label={t('sessionListAria')}>
            {view.runs.map((candidate) => (
              <li key={candidate.runId} className={css.sessionRow}>
                <button
                  type="button"
                  className={candidate.runId === run.runId ? `${css.sessionRowButton} ${css.runRowActive}` : css.sessionRowButton}
                  aria-current={candidate.runId === run.runId ? 'true' : undefined}
                  aria-label={t('sessionRowAria', { id: candidate.runId.slice(0, 8) })}
                  onClick={() => { props.onSelectRun(candidate.runId) }}
                >
                  <span className={`${css.runCell} ${css.runCellId}`}>{candidate.workflowId}</span>
                  <RunStatus status={candidate.status} waiting={askWaitingOf(candidate)}>
                    {t(RUN_STATUS_KEYS[candidate.status])}
                    {askWaitingOf(candidate) ? ` ${t('askWaitingTail')}` : ''}
                  </RunStatus>
                  <span className={`${css.runCell} ${css.runCellId}`}>{candidate.runId.slice(0, 8)}</span>
                  <span className={`${css.runCell} ${css.runCellNum}`}>
                    {candidate.totalDurationMs !== undefined ? t('durationValue', { ms: candidate.totalDurationMs }) : '—'}
                  </span>
                  <span className={`${css.runCell} ${css.runCellNum}`}>{t('artifactsCount', { count: artifactCountOf(candidate) })}</span>
                </button>
                <div className={css.sessionAction}>
                  <RunDeleteControl
                    runId={candidate.runId}
                    ownerSessionId={deletableOwnerOf(candidate, props.runOwners)}
                    onArchive={props.onDeleteRun}
                    t={t}
                  />
                </div>
              </li>
            ))}
          </ul>
      </ResizableBlock>
      <div className={css.runWindowCaption}>{t('runCountCaption', { count: view.runs.length })}</div>
      <ResizableBlock
        id="artifacts.board"
        ariaLabel={t('resizeBlock', { name: t('artifactsHeading') })}
        hint={t('resizeBlockHint')}
        bodyClassName={css.blockPad}
      >
        <RunBoard run={run} t={t} onOpen={props.onOpen} />
      </ResizableBlock>
      <ResizableBlock
        id="artifacts.timeline"
        ariaLabel={t('resizeBlock', { name: t('timelineHeading') })}
        hint={t('resizeBlockHint')}
        bodyClassName={css.blockPad}
      >
        <RunTimeline run={run} t={t} />
      </ResizableBlock>
    </>
  )
}
