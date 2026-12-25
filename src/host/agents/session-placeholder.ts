/**
 * The session placeholder: one turn that ends a blank session without a
 * model call.
 *
 * DSH keeps a session in its blank placeholder state until its journal holds
 * a `turn/start`: the session list shows the placeholder as a new session
 * instead of its title, and the next "new session" action reuses it. A run
 * started from such a session would look disposable for as long as it runs.
 *
 * Waking the session with a real message would spend a model request on the
 * full system prompt for nothing, and the model may not stop at one reply.
 * The placeholder avoids both: the host queues one marked message with
 * `Agent.followup`, which opens a turn and claims the message, and the
 * `agent/pre-step` handler here rejects that step. The loop then records
 * `turn/start` and `turn/end` and nothing else: no `user/message`, no
 * `step/start`, no request.
 */
import type { PreStepDecision } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { UserMessage } from '@deepseek-ai/dsh-llm'

/** The `agent/pre-step` payload fields this handler consumes. */
export interface PlaceholderStepPayload {
  readonly messages: readonly UserMessage[]
}

/** Waterfall handler for `agent/pre-step`. */
export type PlaceholderStepHandler = (
  payload: PlaceholderStepPayload,
  next: () => Promise<PreStepDecision>,
) => Promise<PreStepDecision>

/**
 * Whether one message is the session placeholder this plugin queues.
 * @param message - any message proposed for one step.
 * @returns whether the message carries the placeholder mark.
 */
export function isSessionPlaceholder(message: UserMessage): boolean {
  const source: unknown = message.source
  if (typeof source !== 'object' || source === null) return false
  const marked = source as { readonly kind?: unknown; readonly placeholder?: unknown }
  return marked.kind === 'xl-build' && marked.placeholder === true
}

/**
 * Create the placeholder message for one run.
 *
 * The message is recorded as inbox input and claimed by the turn it opens;
 * the pre-step handler rejects it before the loop logs it as a user message,
 * so neither the model nor the conversation ever sees its text.
 * @param workflowId - the id of the workflow document that is starting.
 * @param runId - the run that is about to launch.
 * @returns the placeholder message.
 */
export function createSessionPlaceholder(workflowId: string, runId: string): UserMessage {
  return createUserMessage({
    content: [{ type: 'text', text: `xl-build run ${runId} started — workflow ${workflowId}.` }],
    source: { kind: 'xl-build', form: 'notice', summary: `xl-build run ${runId} started`, placeholder: true },
  })
}

/**
 * Create the placeholder guard for `agent/pre-step`.
 *
 * A claimed batch made only of placeholders is rejected outright. Every other
 * listener must see that rejection: the built-in context injectors append to
 * any `enter` decision, an empty one included, and would otherwise send the
 * model a request that carries the whole system prompt. A batch that mixes a
 * placeholder with real input keeps its turn; the placeholder is dropped
 * from the messages that reach the model.
 * @returns the waterfall handler to register on `agent/pre-step`.
 */
export function createPlaceholderStepHandler(): PlaceholderStepHandler {
  return async (payload, next) => {
    if (payload.messages.length > 0 && payload.messages.every(isSessionPlaceholder)) return { kind: 'reject' }
    const decision = await next()
    if (decision.kind !== 'enter' || !payload.messages.some(isSessionPlaceholder)) return decision
    return { ...decision, messages: decision.messages.filter((message) => !isSessionPlaceholder(message)) }
  }
}

/** How long a launch waits for the placeholder turn to close before the run starts anyway. */
export const PLACEHOLDER_SETTLE_MS = 1500

/** The agent surface the placeholder needs; the live `Agent` satisfies it. */
export interface PlaceholderAgent {
  /** Queue one message for the next turn and wake the agent. */
  followup(message: UserMessage): void
  /** Fulfil once no turn or maintenance task is active. */
  whenIdle(): Promise<void>
  /** The session whose journal tells whether a turn ever started. */
  readonly session: { readEvents(): Promise<readonly { readonly type: string }[]> }
}

/** What `occupyBlankSession` did. */
export type OccupyResult = 'occupied' | 'already-occupied' | 'failed'

/**
 * End the blank state of the session a run starts from.
 *
 * Nothing happens once the session has started a turn, so a session with a
 * conversation pays nothing. Otherwise the placeholder opens and closes one
 * turn, and the call resolves when that turn has closed: the run's own
 * records are then appended after it and stay at the top level of the
 * conversation instead of inside a turn's folded tool activity. A failed
 * placeholder is reported and never fails the launch.
 * @param agent - the agent of the session that starts the run.
 * @param workflowId - the id of the workflow document that is starting.
 * @param runId - the run that is about to launch.
 * @param warn - receives one line when the placeholder could not be delivered.
 * @param settleMs - how long to wait for the placeholder turn before giving up.
 * @returns what happened.
 */
export async function occupyBlankSession(
  agent: PlaceholderAgent,
  workflowId: string,
  runId: string,
  warn: (message: string) => void,
  settleMs: number = PLACEHOLDER_SETTLE_MS,
): Promise<OccupyResult> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const events = await agent.session.readEvents()
    if (events.some((event) => event.type === 'turn/start')) return 'already-occupied'
    agent.followup(createSessionPlaceholder(workflowId, runId))
    await Promise.race([
      agent.whenIdle(),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, settleMs) }),
    ])
    return 'occupied'
  } catch (error) {
    warn(`xl-build run ${runId}: session placeholder failed: ${error instanceof Error ? error.message : String(error)}`)
    return 'failed'
  } finally {
    clearTimeout(timer)
  }
}
