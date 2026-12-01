/**
 * The two ask channels an agent node can use to ask the run initiator a
 * question: the structured `ask` field of its output schema, and the `xl-ask`
 * fenced JSON block a schema-less model writes into its text output.
 *
 * Both normalize to the same question/answer types and render back into task
 * text, so the engine's ask round treats them identically and a host without
 * an ask port can ignore both without special-casing either.
 */

/** One selectable answer of an ask question. */
export interface AgentAskOption {
  /** User-facing label. */
  readonly label: string
  /** Optional extra context rendered by capable UIs. */
  readonly description?: string
}

/** One clarifying question an agent node relayed to the run initiator. */
export interface AgentAskQuestion {
  /** Stable question id; the answer echoes it. */
  readonly id: string
  /** The question to display. */
  readonly question: string
  /** Optional short heading rendered with the question. */
  readonly header?: string
  /** Optional selectable answers; absent means free text. */
  readonly options?: readonly AgentAskOption[]
}

/** One answered question. */
export interface AgentAskAnswer {
  /** The answered question id. */
  readonly id: string
  /** Selected option labels. */
  readonly selected: readonly string[]
  /** Optional free-text answer. */
  readonly custom?: string
}

/** Record guard reused by the ask-shape normalizers below. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Normalize one ask option list: 'options: [{ label, description? }]' or the
 * legacy 'choices: [{ id?, label? }]' shape, where a missing label falls back
 * to id. Returns undefined when no usable label exists.
 */
function askOptions(source: unknown): readonly AgentAskOption[] | undefined {
  if (!Array.isArray(source)) return undefined
  const options: AgentAskOption[] = []
  for (const item of source) {
    if (!isRecord(item)) continue
    const label = typeof item.label === 'string' && item.label !== ''
      ? item.label
      : typeof item.id === 'string' && item.id !== '' ? item.id : undefined
    if (label === undefined) continue
    const option: AgentAskOption = {
      label,
      ...(typeof item.description === 'string' ? { description: item.description } : {}),
    }
    options.push(option)
  }
  return options.length === 0 ? undefined : options
}

/**
 * Extract the questions one agent node's structured ask output asks the user.
 * Two shapes are accepted: 'ask: { questions: [{ id?, question, header?,
 * options? | choices? }] }' (preferred, one entry per question) and the legacy
 * single-question 'ask: { prompt, choices }' form. Non-objects, an ask without
 * usable questions, and plain-text outputs all return undefined, so a host
 * without an ask relay simply never enters the round-trip.
 * @param output - the node activation's settled structured output.
 * @returns the normalized questions, or undefined when it asks none.
 */
export function agentAskQuestions(output: unknown): readonly AgentAskQuestion[] | undefined {
  if (!isRecord(output)) return undefined
  const ask = output.ask
  if (!isRecord(ask)) return undefined
  return normalizeAskQuestions(ask)
}

/**
 * Normalize one ask description into questions shared by both ask channels:
 * the structured ask field of an agent output schema and the xl-ask fenced
 * JSON block of the text protocol.
 */
function normalizeAskQuestions(ask: Record<string, unknown>): readonly AgentAskQuestion[] | undefined {
  const questions: AgentAskQuestion[] = []
  if (Array.isArray(ask.questions)) {
    ask.questions.forEach((item, index) => {
      if (!isRecord(item)) return
      const question = typeof item.question === 'string' && item.question !== ''
        ? item.question
        : typeof item.prompt === 'string' && item.prompt !== '' ? item.prompt : undefined
      if (question === undefined) return
      const options = askOptions(item.options) ?? askOptions(item.choices)
      const header = typeof item.header === 'string' && item.header !== '' ? item.header : undefined
      questions.push({
        id: typeof item.id === 'string' && item.id !== '' ? item.id : 'q' + (index + 1),
        question,
        ...(header !== undefined ? { header } : {}),
        ...(options !== undefined ? { options } : {}),
      })
    })
  }
  if (questions.length === 0 && typeof ask.prompt === 'string' && ask.prompt !== '') {
    const options = askOptions(ask.choices)
    questions.push({
      id: 'ask',
      question: ask.prompt,
      ...(options !== undefined ? { options } : {}),
    })
  }
  return questions.length === 0 ? undefined : questions
}

/** Matches one xl-ask fenced JSON block inside an agent text output. */
const ASK_BLOCK_PATTERN = /```xl-ask[^\n]*\n([\s\S]*?)```/

/**
 * Task suffix every schema-less agent node receives when the host has an
 * ask port: it teaches the model to ask instead of guessing. Agents that
 * declare their own output schema keep the structured ask channel instead
 * (see the cmodel designer); appending both would invite conflict.
 */
export const AGENT_ASK_PROTOCOL_TEXT = [
  '[ask 通道] 如果缺少完成任务所必需的信息、或存在必须由人决定的歧义，不要猜测，也不要编造：本轮只输出下面这种围栏块（除此之外不要输出任何内容）:',
  '```xl-ask',
  '{"questions": [{"id": "q1", "question": "要问的问题", "header": "可选的标题", "options": [{"label": "选项一"}, {"label": "选项二"}]}]}',
  '```',
  '问题会弹窗给发起运行的用户；答复后本任务会带着逐题答复重新执行。一次只问最关键的少数问题；信息足够时直接输出最终结果，绝不要输出该块。',
].join('\n')

/**
 * Extract the questions an agent asked through the text protocol: one
 * xl-ask fenced block whose JSON body is a questions array, a
 * { questions: [...] } object, or the legacy { prompt, choices } form.
 * @param text - the activation settled text output.
 * @returns the normalized questions plus the output with the block removed,
 *   or undefined when the text asks nothing usable.
 */
export function textAskQuestions(text: string): { questions: readonly AgentAskQuestion[], cleaned: string } | undefined {
  const match = ASK_BLOCK_PATTERN.exec(text)
  if (match === null) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(match[1] ?? '')
  } catch {
    return undefined
  }
  const ask = Array.isArray(parsed) ? { questions: parsed } : isRecord(parsed) ? parsed : undefined
  if (ask === undefined) return undefined
  const questions = normalizeAskQuestions(ask)
  if (questions === undefined) return undefined
  const cleaned = (text.slice(0, match.index) + text.slice(match.index + match[0].length)).trim()
  return { questions, cleaned }
}

/**
 * Render one ask round's answers as task text the re-run activation reads:
 * each question with its chosen labels and free-text answer, so the child
 * treats them as settled facts rather than re-deriving them.
 * @param questions - the questions the round relayed.
 * @param answers - the answers the user returned.
 * @returns one `Q:`/`A:` block per question.
 */
export function askAnswersText(questions: readonly AgentAskQuestion[], answers: readonly AgentAskAnswer[]): string {
  const lines: string[] = []
  for (const question of questions) {
    const answer = answers.find((item) => item.id === question.id)
    const chosen = answer === undefined ? [] : [...answer.selected]
    if (answer?.custom !== undefined && answer.custom !== '') chosen.push('（补充）' + answer.custom)
    lines.push('Q: ' + question.question)
    lines.push(chosen.length === 0 ? 'A: （用户未作答复）' : 'A: ' + chosen.join('；'))
  }
  return lines.join('\n')
}
