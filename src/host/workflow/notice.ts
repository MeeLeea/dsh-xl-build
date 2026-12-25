/**
 * The completion notice the host delivers to the session that started a run:
 * the outcome line, the run-local output artifact, one line per node failure,
 * and the closing instruction that keeps the woken turn cheap.
 *
 * The text is a pure function of the settled summary and the runs directory,
 * so the run executor never formats host-facing prose.
 */
import { join, sep } from 'node:path'
import type { ArtifactRef } from '../events.ts'
import type { RunSummary } from './contracts.ts'

/** Whether an artifact reference points inside this run's persisted directory. */
function isRunLocalArtifact(artifact: ArtifactRef): boolean {
  return artifact.kind === 'file' && (artifact.id.startsWith(`artifacts${sep}`) || artifact.id.startsWith('artifacts/'))
}

/** Closing line every notice carries: report the outcome, do not investigate. */
const NOTICE_INSTRUCTION = [
  'Automated notification: report this outcome to the user in one or two sentences, then stop.',
  'Do not investigate the workspace or call tools; the run card in the panel and /workflow list carry the full details.',
].join(' ')

/**
 * The completion notice text the host delivers to the initiating session:
 * the outcome line, the first run-local output artifact, one line per node
 * failure, and the closing instruction. Declared node files are deliberately
 * absent — the run card and /workflow list already list them, and a stale
 * enumeration once sent the woken agent hunting through the workspace
 * instead of reporting the outcome.
 * @param summary - the settled run summary.
 * @param runsDir - absolute runs directory the artifact id resolves against.
 * @returns the notice body.
 */
export function runNoticeText(summary: RunSummary, runsDir: string): string {
  const lines = [`xl-build run ${summary.runId} ${summary.outcome} — workflow ${summary.workflowId}.`]
  if (summary.outcome === 'completed') {
    const artifact = summary.artifacts.find((candidate) => isRunLocalArtifact(candidate))
    if (artifact !== undefined) lines.push(`Output: ${join(runsDir, summary.runId, artifact.id)}`)
  }
  for (const failure of summary.failures) lines.push(`- ${failure.nodeId}: ${failure.message}`)
  lines.push(NOTICE_INSTRUCTION)
  return lines.join('\n')
}

/** Closing line every start notice carries: reply with nothing, do no work. */
const START_NOTICE_INSTRUCTION = [
  'Automated notification: no reply is needed. End your turn now without sending any message to the user.',
  "Do not investigate the workspace, call tools, or start the run's work yourself; progress is on the run card in the panel and /workflow list,",
  'and the outcome arrives as a separate notification when the run settles.',
].join(' ')

/**
 * The start notice the host delivers to the initiating session when a run
 * launches. Its turn exists for the session, not for the model: DSH treats a
 * session as a blank placeholder until its first turn, hides the placeholder's
 * title behind the "new session" label, and hands the placeholder to the next
 * "new session" action. One cheap turn makes the session visibly occupied by
 * the run, so the text asks for no reply and forbids any work.
 * @param workflowId - the id of the workflow document that is running.
 * @param runId - the run that just launched.
 * @param resumed - whether the run continues an earlier attempt (retry).
 * @returns the notice body.
 */
export function runStartNoticeText(workflowId: string, runId: string, resumed: boolean): string {
  return [
    `xl-build run ${runId} ${resumed ? 'resumed' : 'started'} — workflow ${workflowId}.`,
    START_NOTICE_INSTRUCTION,
  ].join('\n')
}
