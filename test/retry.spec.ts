import { describe, expect, it } from 'vitest'
import { attemptCap, shouldRetry } from '../src/host/workflow/retry.ts'

/** A retry decision for one failure. */
function decide(errorClass: Parameters<typeof shouldRetry>[0]['errorClass'], extra: Partial<Parameters<typeof shouldRetry>[0]> = {}) {
  return shouldRetry({ errorClass, attempt: 1, maxAttempts: 2, ...extra })
}

describe('shouldRetry', () => {
  it('retries a transient or timeout failure while attempts remain', () => {
    expect(decide('transient')).toEqual({ retry: true })
    expect(decide('timeout')).toEqual({ retry: true })
    expect(decide('transient', { attempt: 2 })).toEqual({ retry: false, reason: 'attempts-exhausted' })
  })

  it('never retries a permanent failure class', () => {
    expect(decide('deterministic')).toEqual({ retry: false, reason: 'not-retryable-class' })
    expect(decide('auth')).toEqual({ retry: false, reason: 'not-retryable-class' })
  })

  it('reports the class refusal before the cap', () => {
    expect(decide('deterministic', { attempt: 5, maxAttempts: 2 }))
      .toEqual({ retry: false, reason: 'not-retryable-class' })
    expect(attemptCap(undefined, 2)).toBe(2)
    expect(attemptCap(5, 2)).toBe(5)
  })
})
