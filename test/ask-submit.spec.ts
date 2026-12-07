import { describe, expect, it } from 'vitest'
import type { XlBuildRunCardAskQuestion } from '../src/client/run-card/definition.ts'
import {
  askAnswerTokens, composeAskAnswerCommand, registerAskSubmitter, submitAskText,
  unregisterAskSubmitter, type XlBuildAskSubmitter,
} from '../src/client/ask-submit.ts'

const questions: readonly XlBuildRunCardAskQuestion[] = [
  { id: 'name', question: '芯粒命名？', options: [{ label: '方案A' }, { label: '方案B' }] },
  { id: 'note', question: '补充说明？' },
]

describe('askAnswerTokens', () => {
  it('joins selected labels with the engine multi-part separator and passes text through', () => {
    const tokens = askAnswerTokens(questions, [
      { kind: 'labels', labels: ['方案A', '方案B'] },
      { kind: 'text', text: '低功耗优先' },
    ])
    expect(tokens).toEqual(['q1=方案A；方案B', 'q2=低功耗优先'])
  })

  it('sanitizes quotes and newlines so the quoted token stays whole', () => {
    const tokens = askAnswerTokens(questions, [
      { kind: 'labels', labels: ['方案A'] },
      { kind: 'text', text: '说"你好"\n再换行' },
    ])
    expect(tokens).toEqual(['q1=方案A', 'q2=说“你好“ 再换行'])
  })

  it('renders a missing answer as an empty value', () => {
    expect(askAnswerTokens(questions, [])).toEqual(['q1=', 'q2='])
  })
})

describe('composeAskAnswerCommand', () => {
  it('composes one quoted token per question with the run id prefix', () => {
    const command = composeAskAnswerCommand('run-1', questions, [
      { kind: 'labels', labels: ['方案A'] },
      { kind: 'text', text: 'beta' },
    ])
    expect(command).toBe('/workflow answer run-1 "q1=方案A" "q2=beta"')
  })
})

describe('submitter registry', () => {
  it('resolves false without a submitter, forwards to the registered one, and survives a stale dispose', async () => {
    // no submitter mounted
    expect(await submitAskText('sess-1', '/workflow answer run-1 "q1=A"')).toBe(false)

    const seen: string[] = []
    const first: XlBuildAskSubmitter = async () => {
      seen.push('first')
      return false
    }
    const second: XlBuildAskSubmitter = async (sessionId, text) => {
      seen.push(sessionId + ':' + text)
      return true
    }
    registerAskSubmitter(first)
    registerAskSubmitter(second)
    // an older mount's dispose must not withdraw the newer registration
    unregisterAskSubmitter(first)
    expect(await submitAskText('sess-1', '/workflow answer run-1 "q1=A"')).toBe(true)
    expect(seen).toEqual(['sess-1:/workflow answer run-1 "q1=A"'])

    unregisterAskSubmitter(second)
    expect(await submitAskText('sess-1', '/workflow answer run-1 "q1=A"')).toBe(false)
  })

  it('resolves false when the registered submitter rejects', async () => {
    const failing: XlBuildAskSubmitter = async () => {
      throw new Error('binding released')
    }
    registerAskSubmitter(failing)
    expect(await submitAskText('sess-1', '/workflow answer run-1 "q1=A"')).toBe(false)
    unregisterAskSubmitter(failing)
  })
})
