import { describe, expect, it } from 'vitest'
import { SessionId, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import type { SubagentRunEndInfo, SubagentRunInfo } from '@deepseek-ai/dsh-subagent'
import { createAgentProgressTracker } from '../src/host/agents/progress.ts'

describe('agent activation progress', () => {
  it('counts only the current run and freezes evidence after subagent/end', () => {
    const tracker = createAgentProgressTracker()
    const start = {
      runId: 'run-1', provider: 'spawn', parentSessionId: SessionId('parent'), id: SessionId('child'), local: true,
    } as SubagentRunInfo
    const session = { id: SessionId('child') } as Session
    tracker.onSubagentStart(start)
    tracker.onSessionEvent(session, { type: 'tool/call' } as SessionEvent)
    tracker.onSessionEvent(session, { type: 'assistant/message' } as SessionEvent)
    expect(tracker.forChild('child-1')).toBeUndefined()
    expect(tracker.forChild('child')).toMatchObject({ runId: 'run-1', toolCalls: 1, assistantMessages: 1 })

    tracker.onSubagentEnd({ ...start, stopReason: 'max-tokens' } as SubagentRunEndInfo)
    tracker.onSessionEvent(session, { type: 'tool/call' } as SessionEvent)
    expect(tracker.forChild('child')).toMatchObject({ toolCalls: 1, assistantMessages: 1, settled: true })

    tracker.onSubagentStart({ ...start, runId: 'run-2' })
    expect(tracker.forChild('child')).toMatchObject({ runId: 'run-2', toolCalls: 0, assistantMessages: 0, settled: false })
  })
})
