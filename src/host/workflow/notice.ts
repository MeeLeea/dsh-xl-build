/**
 * The completion notice the host delivers to the session that started a run:
 * the outcome line, the run-local output artifact, the declared files the nodes
 * left behind, and one line per node failure.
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

/**
 * The completion notice text the host delivers to the initiating session:
 * the outcome line, the first run-local output artifact, the declared files
 * the nodes left behind, and one line per node failure.
 * @param summary - the settled run summary.
 * @param runsDir - absolute runs directory the artifact id resolves against.
 * @returns the notice body.
 */
export function runNoticeText(summary: RunSummary, runsDir: string): string {
  const lines = [`xl-build run ${summary.runId} ${summary.outcome} — workflow ${summary.workflowId}.`]
  if (summary.outcome === 'completed') {
    const artifact = summary.artifacts.find((candidate) => isRunLocalArtifact(candidate))
    if (artifact !== undefined) lines.push(`Output: ${join(runsDir, summary.runId, artifact.id)}`)
    const declared = summary.artifacts.filter((candidate) => !isRunLocalArtifact(candidate)).map((candidate) => candidate.id)
    if (declared.length > 0) {
      const shown = declared.slice(0, 5).join(', ')
      lines.push(`Files: ${shown}${declared.length > 5 ? ` (+${declared.length - 5} more)` : ''}`)
    }
  }
  for (const failure of summary.failures) lines.push(`- ${failure.nodeId}: ${failure.message}`)
  return lines.join('\n')
}
