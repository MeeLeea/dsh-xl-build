import { useEffect, useState } from 'react'
import {
  DisclosureRow, StateDot,
  type StateDotState,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {
  XlBuildRunCardAskQuestion, XlBuildRunCardAskWaiting, XlBuildRunCardData, XlBuildRunCardStatus,
} from './definition.ts'
import {
  composeAskAnswerCommand, composeRetryCommand, submitAskText, type XlBuildAskDraftAnswer,
} from '../ask-submit.ts'
import { NODE_STATUS_KEYS, RUN_STATUS_KEYS } from '../status.ts'
import css from './run-card.module.css'

/**
 * Complete keyed Chat renderer props for one durable xl-build run. The slot
 * runtime injects `sessionId` for the slot's session scope; this build does
 * not pull the ui-session props merge, so the prop is declared here directly.
 */
/** Navigation action the mount injects from its layout and sidebar faces. */
export interface XlBuildRunCardInjected {
  /** Opens one session's ws-side conversation as a right-sidebar tab. */
  readonly openSideChat: (sessionId: SessionId) => void
}

export type XlBuildRunCardProps =
  PropsRuntime<'conversation.chat.node', 'xl-build-run'>
  & PropsLocale<'xl-build'>
  & XlBuildRunCardInjected
  & { readonly sessionId?: SessionId }

/** One pending ask's questions, as the card's interactive panel needs them. */
type AskPanelAsk = XlBuildRunCardAskWaiting

/** Translation callback shape shared by the card and its ask panel. */
type AskPanelT = XlBuildRunCardProps['t']

/** Session identity the panel submits its answer command into. */
type AskPanelSessionId = XlBuildRunCardProps['sessionId']

/** Lifecycle of one ask panel submission attempt. */
type AskPanelPhase = 'editing' | 'submitting' | 'submitted' | 'failed'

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

/** Copy-paste answer hint for the ask panel's manual fallback, e.g. "q1=A q2=beta". */
function askAnswerHint(
  ask: AskPanelAsk,
  t: AskPanelT,
): string {
  const tokens = ask.questions.map((question, index) => {
    const first = question.options?.[0]?.label ?? '\u7b54\u6848'
    return `q${index + 1}=${first}`
  })
  return t('askAnswerHint', { tokens: tokens.join(' ') })
}

/**
 * One pending question rendered interactively: clickable option chips
 * (multi-select, toggling) when the question carries options, a text input
 * when it asks for free text.
 */
function askQuestionRow(
  question: XlBuildRunCardAskQuestion,
  index: number,
  selected: Readonly<Record<number, readonly string[]>>,
  texts: Readonly<Record<number, string>>,
  phase: AskPanelPhase,
  t: AskPanelT,
  onToggle: (index: number, label: string) => void,
  onText: (index: number, value: string) => void,
): JSX.Element {
  const options = question.options !== undefined && question.options.length > 0
    ? question.options
    : undefined
  const locked = phase === 'submitting' || phase === 'submitted'
  return (
    <div key={question.id} className={css.askQuestion}>
      <span className={css.askQuestionLabel}>{question.header ?? `q${index + 1}`}: {question.question}</span>
      {options !== undefined ? (
        <div className={css.askOptions}>
          {options.map((option) => {
            const chosen = (selected[index] ?? []).includes(option.label)
            return (
              <button
                key={option.label}
                type="button"
                className={chosen ? css.askOptionSelected : css.askOption}
                disabled={locked}
                title={option.description}
                onClick={() => onToggle(index, option.label)}
              >{option.label}</button>
            )
          })}
        </div>
      ) : (
        <input
          className={css.askInput}
          placeholder={t('askInputPlaceholder')}
          value={texts[index] ?? ''}
          disabled={locked}
          onChange={(event) => onText(index, event.target.value)}
        />
      )}
    </div>
  )
}

/**
 * Interactive answering for one pending ask round: option chips and text
 * inputs per question, one submit button that sends the composed
 * `/workflow answer` command into the session carrying this card. The panel
 * remounts per ask round (keyed by node + round), so a re-ask starts clean.
 */
function AskPanel({
  ask, runId, sessionId, t,
}: {
  readonly ask: AskPanelAsk
  readonly runId: string
  readonly sessionId: AskPanelSessionId
  readonly t: AskPanelT
}): JSX.Element {
  const [selected, setSelected] = useState<Record<number, readonly string[]>>({})
  const [texts, setTexts] = useState<Record<number, string>>({})
  const [phase, setPhase] = useState<AskPanelPhase>('editing')
  const editable = phase === 'editing' || phase === 'failed'
  const onToggle = (index: number, label: string): void => {
    setSelected((current) => {
      const labels = current[index] ?? []
      const next = labels.includes(label)
        ? labels.filter((existing) => existing !== label)
        : [...labels, label]
      return { ...current, [index]: next }
    })
  }
  const onText = (index: number, value: string): void => {
    setTexts((current) => ({ ...current, [index]: value }))
  }
  const complete = ask.questions.every((question, index) => {
    if (question.options !== undefined && question.options.length > 0) {
      return (selected[index] ?? []).length > 0
    }
    return (texts[index] ?? '').trim() !== ''
  })
  const submit = async (): Promise<void> => {
    const answers: readonly XlBuildAskDraftAnswer[] = ask.questions.map((question, index) => {
      if (question.options !== undefined && question.options.length > 0) {
        return { kind: 'labels', labels: selected[index] ?? [] }
      }
      return { kind: 'text', text: texts[index] ?? '' }
    })
    setPhase('submitting')
    if (sessionId === undefined) {
      setPhase('failed')
      return
    }
    const ok = await submitAskText(sessionId, composeAskAnswerCommand(runId, ask.questions, answers))
    setPhase(ok ? 'submitted' : 'failed')
  }
  const hint = askAnswerHint(ask, t)
  return (
    <div className={css.askLine} title={ask.nodeId}>
      <span className={css.askBadge}>{t('askWaitingBadge')}</span>
      <div className={css.askQuestions}>
        {ask.questions.map((question, index) =>
          askQuestionRow(question, index, selected, texts, phase, t, onToggle, onText))}
      </div>
      <div className={css.askActions}>
        <button
          type="button"
          className={css.askSubmit}
          disabled={!editable || !complete}
          onClick={() => { void submit() }}
        >{t(phase === 'submitting' ? 'askSubmitting' : 'askSubmit')}</button>
        {phase === 'submitted' ? <span className={css.askNote}>{t('askSubmitted')}</span> : null}
        {phase === 'failed' ? <span className={css.askNote}>{t('askSubmitFailed')}</span> : null}
      </div>
      <div className={css.askHint} title={hint}>{hint}</div>
    </div>
  )
}

/** Lifecycle of one retry submission attempt, mirroring the ask panel's. */
type RetryPhase = 'editing' | 'submitting' | 'submitted' | 'failed'

/**
 * Interactive retry for one settled run: a single button that sends the
 * composed `/workflow retry` command into the session carrying this card,
 * through the same admission-only channel as the ask panel, with the same
 * copyable-command fallback when the transport cannot take the line.
 */
function RetryAction({
  runId, sessionId, t,
}: {
  readonly runId: string
  readonly sessionId: AskPanelSessionId
  readonly t: AskPanelT
}): JSX.Element {
  const [phase, setPhase] = useState<RetryPhase>('editing')
  const submit = async (): Promise<void> => {
    setPhase('submitting')
    if (sessionId === undefined) {
      setPhase('failed')
      return
    }
    const ok = await submitAskText(sessionId, composeRetryCommand(runId))
    setPhase(ok ? 'submitted' : 'failed')
  }
  const command = composeRetryCommand(runId)
  return (
    <div className={css.retryLine} title={runId}>
      <button
        type="button"
        className={css.askSubmit}
        disabled={phase === 'submitting' || phase === 'submitted'}
        onClick={() => { void submit() }}
      >{t(phase === 'submitting' ? 'retrySubmitting' : 'retryAction')}</button>
      {phase === 'submitted' ? <span className={css.askNote}>{t('retrySubmitted')}</span> : null}
      {phase === 'failed' ? <span className={css.askNote}>{t('retrySubmitFailed')}</span> : null}
      <span className={css.askHint} title={command}>{t('retryHint', { command })}</span>
    </div>
  )
}

/**
 * Render the durable xl-build run card inside the session timeline: one
 * disclosure header with live status and every node that actually started,
 * plus the workflow memory line. While an ask is waiting the card opens
 * itself and shows the interactive answering panel; when a run settles as
 * failed or cancelled it opens itself and offers the retry action.
 */
export function XlBuildRunCard({ node, sessionId, openSideChat, t }: XlBuildRunCardProps) {
  const data = node.data
  const askWaiting = data.askWaiting
  const retryable = data.retryable === true && askWaiting === undefined
  const [open, setOpen] = useState(data.status !== 'completed')
  useEffect(() => {
    if (askWaiting !== undefined || retryable) setOpen(true)
  }, [askWaiting, retryable])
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
            {askWaiting !== undefined ? <span className={css.askTail}>{t('askWaitingTail')}</span> : null}
            {retryable ? <span className={css.retryTail}>{t('retryableTail')}</span> : null}
          </span>
        )}
      >
        <div className={css.members}>
          {openSideChat !== undefined && sessionId !== undefined ? (
            <div className={css.retryLine} title={t('sideChatHint')}>
              <button
                type="button"
                className={css.askSubmit}
                onClick={() => { openSideChat(sessionId) }}
              >{t('sideChatAction')}</button>
              <span className={css.askHint} title={sessionId}>{t('sideChatHint')}</span>
            </div>
          ) : null}
          {retryable ? (
            <RetryAction
              runId={node.id}
              sessionId={sessionId}
              t={t}
            />
          ) : null}
          {data.retried !== undefined && data.status === 'running' ? (
            <div className={css.retriedNote}>{t('retryReusedNote', { count: data.retried.reusedNodeIds.length })}</div>
          ) : null}
          {askWaiting !== undefined ? (
            <AskPanel
              key={`${askWaiting.nodeId}:${askWaiting.round}`}
              ask={askWaiting}
              runId={node.id}
              sessionId={sessionId}
              t={t}
            />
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
