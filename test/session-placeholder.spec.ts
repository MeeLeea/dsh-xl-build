import { Context } from '@deepseek-ai/cordis'
import type { PreStepDecision } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { StreamChunk, UserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { describe, expect, it, vi } from 'vitest'
import {
  createPlaceholderStepHandler,
  createSessionPlaceholder,
  isSessionPlaceholder,
  occupyBlankSession,
} from '../src/host/agents/session-placeholder.ts'

const RUN_ID = '24f46c9d-653e-4ebb-8648-9b93cdeef2f4'

/** A model route that fails the test if the placeholder ever reaches it. */
class NoCallAdapter extends LlmAdapter {
  requests = 0

  override resolveModel(provider: string, model: string) {
    return Promise.resolve({ provider, id: model, name: model })
  }

  async * stream(): AsyncIterable<StreamChunk> {
    this.requests += 1
    throw new Error('the session placeholder must not call the model')
  }
}

/** One user message carrying text. */
function userMessage(text: string): UserMessage {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

/** The completion notice, which the host still delivers as a real turn. */
function completionNotice(): UserMessage {
  return createUserMessage({
    content: [{ type: 'text', text: 'xl-build run completed' }],
    source: { kind: 'xl-build', form: 'notice', summary: 'xl-build run completed' },
  })
}

/** Recording stand-in for the agent of a session with the given journal. */
function fakeAgent(events: readonly { readonly type: string }[], idle: () => Promise<void> = () => Promise.resolve()) {
  const followup = vi.fn<(message: UserMessage) => void>()
  const whenIdle = vi.fn(idle)
  const readEvents = vi.fn(async () => events)
  const agent = { followup, whenIdle, session: { readEvents } }
  return { agent, followup, whenIdle, readEvents }
}

describe('isSessionPlaceholder', () => {
  it('recognises only the marked placeholder', () => {
    expect(isSessionPlaceholder(createSessionPlaceholder('rtl-chip-pipeline', RUN_ID))).toBe(true)
    expect(isSessionPlaceholder(completionNotice())).toBe(false)
    expect(isSessionPlaceholder(userMessage(`xl-build run ${RUN_ID} started — workflow rtl-chip-pipeline.`))).toBe(false)
  })
})

describe('createPlaceholderStepHandler', () => {
  it('rejects a batch made only of placeholders without consulting later listeners', async () => {
    const next = vi.fn<() => Promise<PreStepDecision>>()
    const messages = [createSessionPlaceholder('rtl-chip-pipeline', RUN_ID)]

    expect(await createPlaceholderStepHandler()({ messages }, next)).toEqual({ kind: 'reject' })
    expect(next).not.toHaveBeenCalled()
  })

  it('leaves a batch without placeholders to the later listeners', async () => {
    const message = userMessage('how is the run going?')
    const next = vi.fn(async (): Promise<PreStepDecision> => ({ kind: 'enter', messages: [message] }))

    expect(await createPlaceholderStepHandler()({ messages: [message] }, next)).toEqual({ kind: 'enter', messages: [message] })
    expect(next).toHaveBeenCalledTimes(1)
  })

  it('keeps a rejection decided by a later listener', async () => {
    const next = vi.fn(async (): Promise<PreStepDecision> => ({ kind: 'reject' }))

    expect(await createPlaceholderStepHandler()({ messages: [completionNotice()] }, next)).toEqual({ kind: 'reject' })
  })

  it('drops the placeholder from a batch that also carries real input', async () => {
    const placeholder = createSessionPlaceholder('rtl-chip-pipeline', RUN_ID)
    const message = userMessage('status?')
    const context = userMessage('runtime context')
    const next = vi.fn(async (): Promise<PreStepDecision> => ({ kind: 'enter', messages: [placeholder, message, context] }))

    const decision = await createPlaceholderStepHandler()({ messages: [placeholder, message] }, next)

    expect(decision).toEqual({ kind: 'enter', messages: [message, context] })
  })
})

describe('occupyBlankSession', () => {
  it('occupies a real Agent session without a model call or visible message', async () => {
    const ctx = new Context()
    try {
      await mountAgentLoopTestDependencies(ctx)
      await ctx.plugin(AgentLoop, {})
      const adapter = new NoCallAdapter()
      ctx.llm.registerAdapter(['mock'], adapter)
      ctx.on('agent/pre-step', createPlaceholderStepHandler())
      const agent = await ctx.agentLoop.create(SessionId('placeholder-session'), { provider: 'mock', model: 'mock' })

      expect(await occupyBlankSession(agent, 'rtl-chip-pipeline', RUN_ID, vi.fn())).toBe('occupied')

      const events = agent.session.snapshotEvents()
      expect(events.filter((event) => event.type === 'turn/start' || event.type === 'turn/end').map((event) => event.type))
        .toEqual(['turn/start', 'turn/end'])
      expect(events.find((event) => event.type === 'turn/end')?.data).toMatchObject({ reason: { kind: 'blocked' } })
      expect(events.some((event) => event.type === 'user/message' || event.type === 'assistant/message' || event.type === 'step/start')).toBe(false)
      expect(adapter.requests).toBe(0)

      // A later new-session action sees turn/start and cannot reuse this run root.
      expect(await occupyBlankSession(agent, 'rtl-chip-pipeline', RUN_ID, vi.fn())).toBe('already-occupied')
      expect(agent.session.snapshotEvents()).toHaveLength(events.length)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('opens one placeholder turn in a blank session and waits for it to close', async () => {
    const warn = vi.fn()
    const fake = fakeAgent([{ type: 'command/run' }])

    expect(await occupyBlankSession(fake.agent, 'rtl-chip-pipeline', RUN_ID, warn)).toBe('occupied')

    expect(fake.followup).toHaveBeenCalledTimes(1)
    const [message] = fake.followup.mock.calls[0] as [UserMessage]
    expect(isSessionPlaceholder(message)).toBe(true)
    expect(fake.whenIdle).toHaveBeenCalledTimes(1)
    expect(warn).not.toHaveBeenCalled()
  })

  it('does nothing once the session has started a turn', async () => {
    const warn = vi.fn()
    const fake = fakeAgent([{ type: 'turn/start' }, { type: 'turn/end' }])

    expect(await occupyBlankSession(fake.agent, 'rtl-chip-pipeline', RUN_ID, warn)).toBe('already-occupied')

    expect(fake.followup).not.toHaveBeenCalled()
    expect(fake.whenIdle).not.toHaveBeenCalled()
  })

  it('reports an unreadable journal and leaves the session alone', async () => {
    const warn = vi.fn()
    const fake = fakeAgent([])
    fake.agent.session.readEvents.mockRejectedValueOnce(new Error('journal offline'))

    expect(await occupyBlankSession(fake.agent, 'rtl-chip-pipeline', RUN_ID, warn)).toBe('failed')

    expect(fake.followup).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0][0])).toContain(`xl-build run ${RUN_ID}: session placeholder failed: journal offline`)
  })

  it('gives up waiting after the settle time so the run still starts', async () => {
    const warn = vi.fn()
    const fake = fakeAgent([{ type: 'command/run' }], () => new Promise<void>(() => {}))

    expect(await occupyBlankSession(fake.agent, 'rtl-chip-pipeline', RUN_ID, warn, 5)).toBe('occupied')
  })
})
