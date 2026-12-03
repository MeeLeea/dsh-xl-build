import { useState } from 'react'
import {
  DisclosureRow, StateDot,
  type StateDotState,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { XlBuildRunCardAskQuestion, XlBuildRunCardData, XlBuildRunCardStatus } from './definition.ts'
import { NODE_STATUS_KEYS, RUN_STATUS_KEYS } from '../status.ts'
import css from './run-card.module.css'

/** Complete keyed Chat renderer props for one durable xl-build run. */
export type XlBuildRunCardProps =
  PropsRuntime<'conversation.chat.node', 'xl-build-run'>
  & PropsLocale<'xl-build'>

function dotState(status: XlBuildRunCardStatus): StateDotState {
  switch (status) {
    case 'running': return 'ongoing'
    case 'completed': return 'done'
    case 'failed': return 'error'
    case 'skipped':
    case 'cancelled':
    case 'interrupted': return 'warning'
  }
}

function memoryText(
  data: XlBuildRunCardData,
  t: XlBuildRunCardProps['t'],
): string | undefined {
  const memory = data.memory
  if (memory === undefined) return undefined
  if (memory.outcome === 'updated') {
    return memory.updatedBytes === undefined
      ? undefined
      : t('memoryUpdated', { bytes: memory.updatedBytes })
  }
  if (memory.outcome === 'kept') {
    return memory.reason === undefined ? undefined : t('memoryKept', { reason: memory.reason })
  }
  return memory.injectedBytes === undefined
    ? undefined
    : t('memoryInjected', { bytes: memory.injectedBytes })
}

function memberMeta(member: XlBuildRunCardData['members'][number], t: XlBuildRunCardProps['t']): string {
  const kind = member.kind === '' ? '-' : member.kind
  return member.attempt > 1 ? kind + ' \u00b7 ' + t('cardAttempt', { attempt: member.attempt }) : kind
}

/** Option list of one question, e.g. "方案A / 方案B", omitted when empty. */
function askOptionText(question: XlBuildRunCardAskQuestion): string | undefined {
  if (question.options === undefined || question.options.length === 0) return undefined
  return question.options.map((option) => option.label).join(' / ')
}

/** Copy-paste answer hint for the ask line, e.g. "q1=A q2=beta". */
function askAnswerHint(
  ask: NonNullable<XlBuildRunCardData['askWaiting']>,
  t: XlBuildRunCardProps['t'],
): string {
  const tokens = ask.questions.map((question, index) => {
    const first = question.options?.[0]?.label ?? '答案'
    return `q${index + 1}=${first}`
  })
  return t('askAnswerHint', { tokens: tokens.join(' ') })
}

/** One pending question row inside the ask line. */
function askQuestionRow(question: XlBuildRunCardAskQuestion, index: number): JSX.Element {
  const options = askOptionText(question)
  return (
    <div key={question.id} className={css.askQuestion}>
      <span className={css.askQuestionLabel}>{question.header ?? `q${index + 1}`}: {question.question}</span>
      {options !== undefined ? <span className={css.askQuestionOptions}>{options}</span> : null}
    </div>
  )
}

/**
 * Render the durable xl-build run card inside the session timeline: one
 * disclosure header with live status and every node that actually started,
 * plus the workflow memory line.
 */
export function XlBuildRunCard({ node, t }: XlBuildRunCardProps) {
  const data = node.data
  const [open, setOpen] = useState(data.status !== 'completed')
  const memory = memoryText(data, t)
  return (
    <div className={css.root} title={data.name}>
      <DisclosureRow
        icon={null}
        title={t('runCardTitle', { name: data.name === '' ? '-' : data.name })}
        open={open}
        expandable
        onToggle={() => setOpen((value) => !value)}
        expandOnRowClick
        keepContentWhenOpen
        rowClassName={css.runHeader}
        contentLayoutClassName={css.runSummary}
        titleClassName={css.runTitle}
        collapsedContent={(
          <span className={css.statusTail}>
            <span className={css.separator} />
            {t('cardMemberCount', { count: data.members.length })}
            <StateDot state={dotState(data.status)} />
            {t(RUN_STATUS_KEYS[data.status])}
            {data.askWaiting !== undefined ? <span className={css.askTail}>{t('askWaitingTail')}</span> : null}
          </span>
        )}
      >
        <div className={css.members}>
          {data.askWaiting !== undefined ? (
            <div className={css.askLine} title={data.askWaiting.nodeId}>
              <span className={css.askBadge}>{t('askWaitingBadge')}</span>
              <div className={css.askQuestions}>
                {data.askWaiting.questions.map((question, index) => askQuestionRow(question, index))}
              </div>
              <div className={css.askHint} title={askAnswerHint(data.askWaiting, t)}>
                {askAnswerHint(data.askWaiting, t)}
              </div>
            </div>
          ) : null}
          {data.members.map((member) => (
            <div key={member.label} className={css.memberRow}>
              <span className={css.memberDot}>
                <StateDot state={dotState(member.status)} />
              </span>
              <span className={css.memberLabel} title={member.label}>{member.label}</span>
              <span className={css.memberMeta}>{memberMeta(member, t)}</span>
              <span className={css.memberStatus}>{t(NODE_STATUS_KEYS[member.status])}</span>
            </div>
          ))}
          {memory !== undefined ? <div className={css.memoryLine}>{memory}</div> : null}
        </div>
      </DisclosureRow>
    </div>
  )
}
