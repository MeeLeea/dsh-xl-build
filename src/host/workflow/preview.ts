/**
 * The node preview surface: the live progress a running agent child reports,
 * the per-node token usage accumulator, and the three text renderers the engine
 * writes into `node-delta` records.
 *
 * Everything here is host-free and byte-bounded, so the engine records previews
 * the client can render without the engine knowing how the client displays them.
 */
import type { NodeModel, NodeUsage } from '../events.ts'
import { truncatePreview } from '../projection.ts'
import type { AgentAskQuestion } from './ask-protocol.ts'

/** Live progress figures for one running agent child. */
export interface NodeProgress {
  /** Steps the child has settled so far. */
  readonly steps: number
  /** Model time the child has spent so far, in milliseconds. */
  readonly llmMs: number
  /** Newest streamed assistant text; empty between steps. */
  readonly draft: string
}

/**
 * Per-node usage accumulator. Each agent activation's child usage is added
 * at settlement — whatever the activation's outcome — so retries and ask
 * rounds all count toward the node's single node-end usage figure. The model
 * routes those children ran on are collected alongside, deduplicated in
 * first-use order. A sink nothing was added to reads undefined usage and no
 * routes, which the record omits.
*/
export interface NodeUsageSink {
  /** Fold one child session's cumulative usage into the node's total. */
  add(usage: NodeUsage): void
  /** The accumulated total, or undefined while nothing was added. */
  read(): NodeUsage | undefined
  /** Record the model route one activation's child ran on; a route already recorded changes nothing. */
  addModel(model: NodeModel): void
  /** The distinct routes in first-use order; empty while none was recorded. */
  readModels(): NodeModel[]
}

/**
 * Create one node's usage sink; owned by the executeNode invocation.
 * @returns a sink that sums every activation's usage and omits zero additions.
 */
export function createNodeUsageSink(): NodeUsageSink {
  let total: NodeUsage | undefined
  const models: NodeModel[] = []
  return {
    add: (usage) => {
      total = {
        uncachedInputTokens: (total?.uncachedInputTokens ?? 0) + usage.uncachedInputTokens,
        cacheReadTokens: (total?.cacheReadTokens ?? 0) + usage.cacheReadTokens,
        cacheWriteTokens: (total?.cacheWriteTokens ?? 0) + usage.cacheWriteTokens,
        outputTokens: (total?.outputTokens ?? 0) + usage.outputTokens,
      }
    },
    read: () => total === undefined ? undefined : { ...total },
    addModel: (model) => {
      if (!models.some((recorded) => recorded.provider === model.provider && recorded.model === model.model
        && recorded.reasoningEffort === model.reasoningEffort)) models.push({ ...model })
    },
    readModels: () => models.map((model) => ({ ...model })),
  }
}

/**
 * Render one progress snapshot as the node's live preview text.
 * @param progress - the child's latest reported figures.
 * @returns the stats line followed by any streamed draft text.
 */
export function progressPreviewText(progress: NodeProgress): string {
  const stats = `${progress.steps} steps · ${Math.round(progress.llmMs / 1000)}s`
  return progress.draft === '' ? stats : `${stats}\n${progress.draft}`
}

/**
 * Render a node's final output as the preview text, within the byte budget.
 * @param output - the node's settled output value.
 * @param budgetBytes - the record-level preview budget.
 * @returns the JSON or text rendering, truncated to the budget.
 */
export function finalPreviewText(output: unknown, budgetBytes: number): string {
  const text = typeof output === 'string' ? output : JSON.stringify(output, null, 2) ?? ''
  return truncatePreview(text, budgetBytes).text
}

/**
 * Render an ask round's questions as the node's preview text: that is what
 * the node shows the user while it waits for the answers.
 * @param questions - the questions the round relayed.
 * @returns one waiting line per question.
 */
export function askWaitingPreviewText(questions: readonly AgentAskQuestion[]): string {
  return questions.map((question) => '等待用户答复: ' + question.question).join('\n')
}
