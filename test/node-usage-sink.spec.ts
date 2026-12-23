/** The per-node usage sink: token buckets add up, model routes collect once each. */
import { describe, expect, it } from 'vitest'
import { createNodeUsageSink } from '../src/host/workflow/preview.ts'

describe('node usage sink', () => {
  it('keeps one entry per distinct model route, in first-use order', () => {
    const sink = createNodeUsageSink()
    expect(sink.readModels()).toEqual([])
    sink.addModel({ provider: 'deepseek', model: 'deepseek-chat' })
    sink.addModel({ provider: 'openai', model: 'gpt-x', reasoningEffort: 'high' })
    // A route recorded again, as a retry of the same child would, changes nothing.
    sink.addModel({ provider: 'deepseek', model: 'deepseek-chat' })
    expect(sink.readModels()).toEqual([
      { provider: 'deepseek', model: 'deepseek-chat' },
      { provider: 'openai', model: 'gpt-x', reasoningEffort: 'high' },
    ])
    // The same model at another reasoning effort is another route.
    sink.addModel({ provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'low' })
    expect(sink.readModels()).toHaveLength(3)
  })

  it('hands out copies, so a reader cannot edit the recorded routes', () => {
    const sink = createNodeUsageSink()
    sink.addModel({ provider: 'deepseek', model: 'deepseek-chat' })
    const first = sink.readModels()[0]!
    first.provider = 'mutated'
    expect(sink.readModels()[0]?.provider).toBe('deepseek')
  })

  it('reads no usage until a child reports tokens, whatever routes were recorded', () => {
    const sink = createNodeUsageSink()
    sink.addModel({ provider: 'deepseek', model: 'deepseek-chat' })
    expect(sink.read()).toBeUndefined()
    sink.add({ uncachedInputTokens: 1, cacheReadTokens: 2, cacheWriteTokens: 3, outputTokens: 4 })
    expect(sink.read()).toEqual({ uncachedInputTokens: 1, cacheReadTokens: 2, cacheWriteTokens: 3, outputTokens: 4 })
  })
})
