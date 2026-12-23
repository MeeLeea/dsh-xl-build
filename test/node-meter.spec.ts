/** Structural reads of the host session units behind a node's token and model figures. */
import { describe, expect, it } from 'vitest'
import type { ReadonlySessionData } from '@deepseek-ai/dsh-session-data'
import { nodeModelSelection, nodeTokenUsage } from '../src/host/index.ts'

/** A read-only view serving canned states per key, as the session-data service would. */
function viewOf(states: Record<string, unknown>): ReadonlySessionData {
  return {
    getState: (key: string) => (key in states ? { value: states[key], meta: {} } : undefined),
  } as unknown as ReadonlySessionData
}

const BUCKETS = { uncachedInputTokens: 1200, cacheReadTokens: 340, cacheWriteTokens: 0, outputTokens: 560 }
const ROUTE = { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' }

describe('nodeTokenUsage', () => {
  it('reads the buckets the tokenUsage unit keeps under totals', () => {
    expect(nodeTokenUsage(viewOf({ tokenUsage: { totals: BUCKETS, last: null } }))).toEqual(BUCKETS)
    const last = { turn: 1, step: 1, buckets: BUCKETS }
    expect(nodeTokenUsage(viewOf({ tokenUsage: { totals: BUCKETS, last } }))).toEqual(BUCKETS)
  })

  it('accepts a bare-bucket state and skips an absent or malformed one', () => {
    expect(nodeTokenUsage(viewOf({ tokenUsage: BUCKETS }))).toEqual(BUCKETS)
    expect(nodeTokenUsage(viewOf({}))).toBeUndefined()
    expect(nodeTokenUsage(viewOf({ tokenUsage: null }))).toBeUndefined()
    expect(nodeTokenUsage(viewOf({ tokenUsage: { totals: { uncachedInputTokens: -1 }, last: null } }))).toBeUndefined()
  })
})

describe('nodeModelSelection', () => {
  it("reads the route the child's latest model request used", () => {
    expect(nodeModelSelection(viewOf({ modelSelection: { lastUsed: ROUTE, pending: null } }))).toEqual(ROUTE)
    expect(nodeModelSelection(viewOf({ modelSelection: { lastUsed: { provider: 'deepseek', model: 'deepseek-chat' }, pending: ROUTE } })))
      .toEqual({ provider: 'deepseek', model: 'deepseek-chat' })
    // Keys the route does not declare are dropped rather than rejected.
    expect(nodeModelSelection(viewOf({ modelSelection: { lastUsed: { ...ROUTE, extra: 1 }, pending: null } }))).toEqual(ROUTE)
  })

  it('skips a child that reached no model request, an absent unit, or a malformed route', () => {
    expect(nodeModelSelection(viewOf({ modelSelection: { lastUsed: null, pending: ROUTE } }))).toBeUndefined()
    expect(nodeModelSelection(viewOf({}))).toBeUndefined()
    expect(nodeModelSelection(viewOf({ modelSelection: { lastUsed: { provider: 'deepseek' }, pending: null } }))).toBeUndefined()
    expect(nodeModelSelection(viewOf({ modelSelection: { lastUsed: { provider: 'deepseek', model: '' }, pending: null } }))).toBeUndefined()
  })
})
