/**
 * Answer-token parsing specs: the lenient parsers that turn
 * `/workflow answer` tokens and ordinary chat replies into structured ask
 * answers, and the completeness check the late-answer channels gate on.
 */
import { describe, expect, it } from 'vitest'
import {
  missingAskAnswerIds,
  parseAskAnswers,
  parseAskReplyText,
  type AgentAskQuestion,
} from '../src/host/workflow/ask-protocol.ts'

const twoQuestions: readonly AgentAskQuestion[] = [
  { id: 'chip', question: '芯粒命名用哪个？', options: [{ label: 'TempSensor' }, { label: 'TS80' }] },
  { id: 'driver', question: '生成驱动吗？', options: [{ label: '生成' }, { label: '不生成' }] },
]

const singleQuestion: readonly AgentAskQuestion[] = [
  { id: 'pack', question: '打包吗？', options: [{ label: 'yes' }, { label: 'no' }] },
]

describe('parseAskAnswers', () => {
  it('maps q=<option label> pairs onto questions', () => {
    const answers = parseAskAnswers(twoQuestions, ['q1=TempSensor', 'q2=生成'])
    expect(answers).toEqual([
      { id: 'chip', selected: ['TempSensor'], custom: undefined },
      { id: 'driver', selected: ['生成'], custom: undefined },
    ])
  })

  it('accepts question ids and 1-based indices as keys', () => {
    const byId = parseAskAnswers(twoQuestions, ['chip=TS80'])
    expect(byId[0]?.selected).toEqual(['TS80'])
    const byIndex = parseAskAnswers(twoQuestions, ['2=不生成'])
    expect(byIndex[0]?.id).toBe('driver')
  })

  it('supports multi-select with separators and falls back to custom text', () => {
    const multi: readonly AgentAskQuestion[] = [
      { id: 'features', question: '要哪些？', options: [{ label: '日志' }, { label: '重试' }, { label: '校验' }] },
    ]
    expect(parseAskAnswers(multi, ['q1=日志;重试'])[0]?.selected).toEqual(['日志', '重试'])
    const free: readonly AgentAskQuestion[] = [{ id: 'note', question: '备注？' }]
    expect(parseAskAnswers(free, ['q1=自定义备注'])[0]).toEqual({ id: 'note', selected: [], custom: '自定义备注' })
  })

  it('answers a single question from one bare token', () => {
    const answers = parseAskAnswers(singleQuestion, ['yes'])
    expect(answers).toEqual([{ id: 'pack', selected: ['yes'], custom: undefined }])
  })

  it('joins bare tokens into one value for a single question', () => {
    const multi: readonly AgentAskQuestion[] = [
      { id: 'features', question: '要哪些？', options: [{ label: '日志' }, { label: '重试' }] },
    ]
    // One bare token with separators selects multiple options.
    expect(parseAskAnswers(multi, ['日志；重试'])).toEqual([{ id: 'features', selected: ['日志', '重试'] }])
    // Two bare tokens join with a space, which names no option: custom text.
    expect(parseAskAnswers(multi, ['日志', '重试'])).toEqual([{ id: 'features', selected: [], custom: '日志 重试' }])
  })

  it('treats an unmatched pair value as custom text', () => {
    const answers = parseAskAnswers(singleQuestion, ['q1=随便'])
    expect(answers[0]).toEqual({ id: 'pack', selected: [], custom: '随便' })
  })
})

describe('parseAskReplyText', () => {
  it('recognizes a single-question option pick from a plain message', () => {
    const answers = parseAskReplyText(singleQuestion, 'yes')
    expect(answers).toEqual([{ id: 'pack', selected: ['yes'], custom: undefined }])
  })

  it('recognizes q= prefixed pairs for multi-question asks', () => {
    const answers = parseAskReplyText(twoQuestions, 'q1=TS80 q2=不生成')
    expect(answers).toEqual([
      { id: 'chip', selected: ['TS80'], custom: undefined },
      { id: 'driver', selected: ['不生成'], custom: undefined },
    ])
  })

  it('ignores a multi-question reply without pair tokens', () => {
    // Only explicit 'q1=...' pairs disambiguate which question is answered.
    expect(parseAskReplyText(twoQuestions, 'TempSensor 生成')).toEqual([])
  })

  it('returns no answers for ordinary chat that matches no options', () => {
    expect(parseAskReplyText(singleQuestion, '今天天气怎么样')).toEqual([])
  })

  it('does not treat a questionless message as a custom answer', () => {
    // Free text must go through /workflow answer, never the chat channel.
    expect(parseAskReplyText([{ id: 'note', question: '备注？' }], '我再说两句')).toEqual([])
  })
})

describe('missingAskAnswerIds', () => {
  it('lists unanswered question ids', () => {
    expect(missingAskAnswerIds(twoQuestions, [{ id: 'chip', selected: ['TS80'] }])).toEqual(['driver'])
  })

  it('is empty when every question has an answer', () => {
    expect(missingAskAnswerIds(twoQuestions, [
      { id: 'chip', selected: ['TS80'] },
      { id: 'driver', selected: [] },
    ])).toEqual([])
  })
})
