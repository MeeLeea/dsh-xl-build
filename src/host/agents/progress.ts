/** Per-activation evidence used to decide whether an output-token continuation made progress. */
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { SubagentRunEndInfo, SubagentRunInfo } from '@deepseek-ai/dsh-subagent'

/** Mutable snapshot owned by one activation; a resume receives a fresh snapshot. */
export interface AgentRunProgress {
  readonly runId: string
  toolCalls: number
  assistantMessages: number
  settled: boolean
}

/** Event hooks plus a child-id lookup for the shared agent runner. */
export interface AgentProgressTracker {
  readonly forChild: (childId: string) => AgentRunProgress | undefined
  readonly onSubagentStart: (info: SubagentRunInfo) => void
  readonly onSubagentEnd: (info: SubagentRunEndInfo) => void
  readonly onSessionEvent: (session: Session, event: SessionEvent) => void
}

/** Track only the current activation of each child; continuations are sequential, never concurrent. */
export function createAgentProgressTracker(): AgentProgressTracker {
  const current = new Map<string, AgentRunProgress>()
  return {
    forChild: (childId) => current.get(childId),
    onSubagentStart: (info) => {
      current.set(info.id, { runId: info.runId, toolCalls: 0, assistantMessages: 0, settled: false })
    },
    onSubagentEnd: (info) => {
      const progress = current.get(info.id)
      if (progress?.runId === info.runId) progress.settled = true
    },
    onSessionEvent: (session, event) => {
      const progress = current.get(session.id)
      if (progress === undefined || progress.settled) return
      if (event.type === 'tool/call') progress.toolCalls += 1
      if (event.type === 'assistant/message') progress.assistantMessages += 1
    },
  }
}
