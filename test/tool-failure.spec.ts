/**
 * Tool-failure classification tests: the retry whitelist decides the class the
 * engine sees, and the tool's code stays in the message for diagnosis.
 */
import { describe, expect, it } from 'vitest'
import { classifyToolFailure } from '../src/host/workflow/tool-failure.ts'

describe('classifyToolFailure', () => {
  it('keeps a code-less failure transient', () => {
    expect(classifyToolFailure({ message: 'timed out', code: undefined, retryableToolErrors: [] }))
      .toEqual({ errorClass: 'transient', message: 'timed out' })
  })

  it('reports a non-whitelisted code as permanent and keeps the code in the message', () => {
    expect(classifyToolFailure({ message: 'denied', code: 'E_DENIED', retryableToolErrors: ['E_RETRY'] }))
      .toEqual({ errorClass: 'deterministic', message: 'denied (E_DENIED)' })
  })

  it('reports a whitelisted code as transient', () => {
    expect(classifyToolFailure({ message: 'rate limited', code: 'E_RETRY', retryableToolErrors: ['E_RETRY'] }))
      .toEqual({ errorClass: 'transient', message: 'rate limited (E_RETRY)' })
  })
})
