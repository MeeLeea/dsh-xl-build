/**
 * Pre-run readiness for `tool` nodes.
 *
 * A tool node needs host state that document validation cannot see: the
 * deployment allowlist, the initiating session's tool scope, and that scope's
 * presentation mode. Checking it before a run starts keeps a misconfigured
 * graph from creating a run-root session, a journal, and a half-executed
 * artifact directory only to fail at the first tool node.
 */
import { RUN_CODE_NAME } from '@deepseek-ai/dsh-tools'
import type { WorkflowDocument } from './domain.ts'

/** One pre-run readiness finding, with the severity that decides whether it blocks. */
export interface ToolReadinessIssue {
  /** Human-readable reason, naming the node or presentation mode at fault. */
  readonly message: string
  /** `error` blocks the run; `warning` is reported but does not block. */
  readonly severity: 'error' | 'warning'
}

/** What the initiating session's host can execute. */
export interface ToolReadiness {
  /** Deployment allowlist of tool names a tool node may call. */
  readonly allowedTools: readonly string[]
  /** Whether the initiating agent's scope resolves a tool definition. */
  readonly visible: (name: string) => boolean
  /**
   * Whether the initiating agent presents tools only through PTC. A direct
   * call is then rejected as unknown before any policy runs, so no tool node
   * can succeed.
   */
  readonly ptcOnly: boolean
}

/**
 * Find the tool nodes a run would fail on.
 * @param document - the validated workflow document.
 * @param readiness - what the initiating session's host can execute.
 * @returns one record per blocking node, or one record when PTC collapses
 *   every direct call; empty means every tool node can be attempted. Every
 *   condition here is `error`; the record shape leaves room for a later
 *   non-blocking advisory.
 */
export function toolNodeIssues(document: WorkflowDocument, readiness: ToolReadiness): ToolReadinessIssue[] {
  const toolNodes = document.nodes.filter((node) => node.kind === 'tool')
  if (toolNodes.length === 0) return []
  if (readiness.ptcOnly) {
    return [{
      severity: 'error',
      message: `tool nodes cannot run in this session: it presents tools only through ${RUN_CODE_NAME}, and a direct tool call is rejected as unknown there; start the run from a session whose tool presentation is native`,
    }]
  }
  const issues: ToolReadinessIssue[] = []
  for (const node of toolNodes) {
    if (!readiness.allowedTools.includes(node.tool)) {
      issues.push({ severity: 'error', message: `tool node "${node.id}" calls "${node.tool}", which allowedTools does not include` })
      continue
    }
    if (!readiness.visible(node.tool)) {
      issues.push({ severity: 'error', message: `tool node "${node.id}" calls "${node.tool}", which this session's tool scope does not expose` })
    }
  }
  return issues
}
