import { describe, expect, it, vi } from 'vitest'
import { deliverConversationQuote, type SimLogQuoteRequest } from '../src/client/panel/simQuote.ts'

function request(submit: boolean): SimLogQuoteRequest {
  return {
    text: 'second line',
    summary: { label: 'sim.log:2-2', title: 'sim.log', detail: 'Lines 2–2', body: 'second line' },
    submit,
  }
}

describe('deliverConversationQuote', () => {
  it('inserts the quote and focuses the composer without submitting', () => {
    const input = { insertQuote: vi.fn(() => true), submit: vi.fn(), focus: vi.fn() }
    expect(deliverConversationQuote({ input }, request(false))).toBe('ok')
    expect(input.insertQuote).toHaveBeenCalledWith('second line', request(false).summary)
    expect(input.focus).toHaveBeenCalledTimes(1)
    expect(input.submit).not.toHaveBeenCalled()
  })

  it('submits queued when auto-send is on', () => {
    const input = { insertQuote: vi.fn(() => true), submit: vi.fn(), focus: vi.fn() }
    expect(deliverConversationQuote({ input }, request(true))).toBe('sent')
    expect(input.submit).toHaveBeenCalledWith('queue')
    expect(input.focus).not.toHaveBeenCalled()
  })

  it('reports a refused insert as blocked and never submits', () => {
    const input = { insertQuote: vi.fn(() => false), submit: vi.fn(), focus: vi.fn() }
    expect(deliverConversationQuote({ input }, request(true))).toBe('blocked')
    expect(input.submit).not.toHaveBeenCalled()
    expect(input.focus).not.toHaveBeenCalled()
  })

  it('reports a missing input channel as unavailable', () => {
    expect(deliverConversationQuote({ input: undefined }, request(false))).toBe('unavailable')
  })
})
