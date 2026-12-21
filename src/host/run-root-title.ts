/**
 * The name a workflow run gives its root session.
 *
 * The run root is the session that started the run and the one the user
 * returns to when it ends. Left alone, an untitled session keeps its
 * placeholder until the user sends it a message of its own, so a run
 * started from a fresh session stays unnamed throughout. The host
 * workflow's, followed by the run's short id: the same leading characters
 * of the run id that the run panel shows, so the sessions of two runs of
 * one workflow are told apart. The host `sessionTitle` service is read
 * structurally, like the plugin's other optional host services: a host
 * without it leaves the session as it is.
 */
import type { Agent } from '@deepseek-ai/dsh-agent'

/** The session a run names, as the run root exposes it. */
type RunRootSession = Agent['session']

/** Structural read of the host `sessionTitle` service. */
export interface SessionTitleFace {
  /** The session's latest title, or undefined before it has one. */
  get(session: RunRootSession): unknown
  /**
   * Accept a title as if the user had typed it. The title is pinned: later
   * user messages schedule no automatic retitling for the session.
   */
  rename(session: RunRootSession, title: string): unknown
}

/** What naming a run-root session came to. */
export type RunRootTitleOutcome = 'titled' | 'skipped' | 'failed'

/**
 * How many leading characters of a run id name the run. The run panel shows
 * the same prefix on a run's row.
 */
export const SHORT_RUN_ID_LENGTH = 8

/**
 * The run as the run panel names it.
 * @param runId - the run's identity.
 * @returns the first {@link SHORT_RUN_ID_LENGTH} characters of the id, or the whole id when it is shorter.
 */
export function shortRunId(runId: string): string {
  return runId.slice(0, SHORT_RUN_ID_LENGTH)
}

/**
 * The title a run gives its root session.
 * @param workflowName - the display name of the launching workflow.
 * @param runId - the identity of the run being launched.
 * @returns the session title.
 */
export function runRootSessionTitle(workflowName: string, runId: string): string {
  return `xl-build · ${workflowName} · ${shortRunId(runId)}`
}

/**
 * Name an untitled run-root session after the workflow launching the run and
 * the run itself.
*
* A session that already has a title keeps it, whether the user chose it or
* an earlier run gave it. A failing rename is reported and never propagates:
* the title is decoration and must not stop the run.
* @param titles - the host title service, when the host provides one.
* @param session - the run-root session.
* @param workflowName - the display name of the launching workflow.
 * @param runId - the identity of the run being launched.
* @param warn - receives the failure to log.
* @returns whether the session was titled, kept its title, or stayed untitled.
*/
export function titleRunRootSession(
  titles: SessionTitleFace | undefined,
  session: RunRootSession,
  workflowName: string,
  runId: string,
  warn: (message: string) => void,
): RunRootTitleOutcome {
  if (titles === undefined) return 'skipped'
  try {
    if (titles.get(session) !== undefined) return 'skipped'
    titles.rename(session, runRootSessionTitle(workflowName, runId))
    return 'titled'
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    warn(`xl-build: could not title the run-root session: ${reason}`)
    return 'failed'
  }
}
