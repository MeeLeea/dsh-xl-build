import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type {
  ConversationLocation, ConversationNodeContext, ConversationStartMatch,
} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { SessionEventLike } from '@deepseek-ai/dsh-api-session-controller/client'
import { zh } from '../src/client/locales.ts'
import {
  xlBuildRunDefinition, type RunState, type XlBuildRunCardData,
} from '../src/client/run-card/definition.ts'
import { XlBuildRunCard } from '../src/client/run-card/XlBuildRunCard.tsx'
import { RunBoard } from '../src/client/panel/RunBoard.tsx'
import type { XlBuildRunView } from '../src/client/wire.ts'

// The npm primitives bundle pulls undeclared third-party deps that fail in
// node; static render only asserts text, so transparent stubs suffice.
vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  DisclosureRow: (props: {
    title?: string, open?: boolean,
    collapsedContent?: unknown, children?: unknown,
  }) => (
    <div data-testid="disclosure" data-title={props.title} data-open={String(props.open ?? false)}>
      {props.collapsedContent}
      {props.children}
    </div>
  ),
  StateDot: (props: { state?: string }) => <span data-state={props.state ?? ''} />
}))

/** The wire shape a `plugin:xl-build/*` record actually travels with. */
interface FoldRecord {
  readonly type: string
  readonly seq: number
  readonly time: number
  readonly data: unknown
  readonly ignorable?: true
}

function at(seq: number, type: string, data: unknown): SessionEventLike {
  const record: FoldRecord = { type, seq, time: seq * 100, data, ignorable: true }
  return record as SessionEventLike
}

type Match = { event: SessionEventLike, role: 'start' | 'update', location: ConversationLocation }

const NO_READER = { previous: () => undefined }

function context(
  state: RunState | undefined,
  start: Match | undefined,
): ConversationNodeContext<RunState> {
  return { key: 'run-1', kind: 'xl-build-run', id: 'run-1', matches: [], start, state, current: new Map() }
}

/**
 * Fold a whole record sequence through the definition exactly as the
 * assembler would, then project the final card data.
 */
function fold(
  events: readonly SessionEventLike[],
  location: ConversationLocation = { kind: 'session' },
): { data: XlBuildRunCardData, anchorSeq: number | undefined } {
  let state: RunState | undefined
  let start: Match | undefined
  for (const event of events) {
    const matched = xlBuildRunDefinition.match(event)
    if (matched === null || matched.id !== 'run-1') continue
    const match: Match = { event, role: matched.role, location }
    if (matched.role === 'start') {
      state = xlBuildRunDefinition.start(context(undefined, undefined), match, NO_READER)
      start = match
      continue
    }
    state = xlBuildRunDefinition.update(context(state, undefined), match)
  }
  if (start === undefined) return { data: undefined as never, anchorSeq: undefined }
  const view = xlBuildRunDefinition.buildViewNode(context(state, start))
  const data = view === null ? (undefined as never) : (view.data as XlBuildRunCardData)
  return { data, anchorSeq: view === null ? undefined : view.anchorSeq }
}

/** Translate stub resolving `{name}` params from the zh dictionary. */
interface XlBuildCardT {
  (key: string, params?: Record<string, unknown>): string
}

const t: XlBuildCardT = (key, params) => {
  const template = (zh as Record<string, string>)[key] ?? key
  return template.replace(/\{(\w+)\}/g, (_all, name: string) => String(params?.[name] ?? '{' + name + '}'))
}

describe('xlBuildRunDefinition', () => {
  it('folds a completed run with member pairing and the memory verdict', () => {
    const { data, anchorSeq } = fold([
      at(1, 'plugin:xl-build/run-start', { version: 1, runId: 'run-1', workflowId: 'chain', workflowHash: 'h', memoryBytes: 120, inputs: {} }),
      at(2, 'plugin:xl-build/node-start', { version: 1, runId: 'run-1', nodeId: 'research', kind: 'agent', attempt: 1, frame: { id: 'f1' }, startedAt: 1, inputsDigest: 'd' }),
      at(3, 'plugin:xl-build/node-end', { version: 1, runId: 'run-1', nodeId: 'research', status: 'completed', durationMs: 5, artifacts: [], outputDigest: 'o' }),
      at(4, 'plugin:xl-build/node-start', { version: 1, runId: 'run-1', nodeId: 'done', kind: 'output', attempt: 1, frame: { id: 'f2' }, startedAt: 2, inputsDigest: 'd' }),
      at(5, 'plugin:xl-build/node-end', { version: 1, runId: 'run-1', nodeId: 'done', status: 'completed', durationMs: 1, artifacts: [], outputDigest: 'o' }),
      at(6, 'plugin:xl-build/run-end', { version: 1, runId: 'run-1', workflowId: 'chain', outcome: 'completed', totalDurationMs: 9, artifacts: [] }),
      at(7, 'plugin:xl-build/memory-updated', { version: 1, runId: 'run-1', workflowId: 'chain', outcome: 'updated', bytes: 150 }),
    ])
    expect(anchorSeq).toBe(1)
    expect(data.name).toBe('chain')
    expect(data.status).toBe('completed')
    expect(data.memory).toEqual({ injectedBytes: 120, outcome: 'updated', updatedBytes: 150 })
    expect(data.members.map((member) => member.label + ':' + member.status)).toEqual(['research:completed', 'done:completed'])
  })

  it('marks a failed or cancelled run retryable once nothing waits for an answer', () => {
    const failed = fold([
      at(1, 'plugin:xl-build/run-start', { version: 1, runId: 'run-1', workflowId: 'chain', workflowHash: 'h', inputs: {} }),
      at(2, 'plugin:xl-build/run-end', { version: 1, runId: 'run-1', workflowId: 'chain', outcome: 'failed', totalDurationMs: 9, artifacts: [] }),
    ])
    expect(failed.data.status).toBe('failed')
    expect(failed.data.retryable).toBe(true)

    const cancelled = fold([
      at(1, 'plugin:xl-build/run-start', { version: 1, runId: 'run-1', workflowId: 'chain', workflowHash: 'h', inputs: {} }),
      at(2, 'plugin:xl-build/run-end', { version: 1, runId: 'run-1', workflowId: 'chain', outcome: 'cancelled', totalDurationMs: 9, artifacts: [] }),
    ])
    expect(cancelled.data.retryable).toBe(true)

    const completed = fold([
      at(1, 'plugin:xl-build/run-start', { version: 1, runId: 'run-1', workflowId: 'chain', workflowHash: 'h', inputs: {} }),
      at(2, 'plugin:xl-build/run-end', { version: 1, runId: 'run-1', workflowId: 'chain', outcome: 'completed', totalDurationMs: 9, artifacts: [] }),
    ])
    expect(completed.data.retryable).toBeUndefined()

    // A run still waiting for an answer is not retryable from the card.
    const waiting = fold([
      at(1, 'plugin:xl-build/run-start', { version: 1, runId: 'run-1', workflowId: 'chain', workflowHash: 'h', inputs: {} }),
      at(2, 'plugin:xl-build/ask-waiting', { version: 1, runId: 'run-1', nodeId: 'designer', round: 0, questions: [{ id: 'name', question: '命名？' }] }),
      at(3, 'plugin:xl-build/run-end', { version: 1, runId: 'run-1', workflowId: 'chain', outcome: 'failed', totalDurationMs: 9, artifacts: [] }),
    ])
    expect(waiting.data.retryable).toBeUndefined()
  })

  it('folds run-retried into a fresh running card that keeps the reuse note', () => {
    const { data } = fold([
      at(1, 'plugin:xl-build/run-start', { version: 1, runId: 'run-1', workflowId: 'chain', workflowHash: 'h', memoryBytes: 120, inputs: {} }),
      at(2, 'plugin:xl-build/node-start', { version: 1, runId: 'run-1', nodeId: 'research', kind: 'agent', attempt: 1, frame: { id: 'f1' }, startedAt: 1, inputsDigest: 'd' }),
      at(3, 'plugin:xl-build/node-end', { version: 1, runId: 'run-1', nodeId: 'research', status: 'completed', durationMs: 5, artifacts: [], outputDigest: 'o' }),
      at(4, 'plugin:xl-build/run-end', { version: 1, runId: 'run-1', workflowId: 'chain', outcome: 'failed', totalDurationMs: 9, artifacts: [] }),
      at(5, 'plugin:xl-build/run-retried', { version: 1, runId: 'run-1', workflowId: 'chain', workflowHash: 'h', reusedNodeIds: ['research'], retriedAt: 50 }),
      at(6, 'plugin:xl-build/node-start', { version: 1, runId: 'run-1', nodeId: 'research', kind: 'agent', attempt: 1, frame: { reused: true }, startedAt: 60, inputsDigest: 'd' }),
      at(7, 'plugin:xl-build/node-end', { version: 1, runId: 'run-1', nodeId: 'research', status: 'completed', durationMs: 0, artifacts: [], outputDigest: 'o' }),
    ])
    // The retry re-opens the card: running again, no outcome, only the reused
    // member pair from the new segment, the injected memory survives.
    expect(data.status).toBe('running')
    expect(data.retried).toEqual({ reusedNodeIds: ['research'] })
    expect(data.retryable).toBeUndefined()
    expect(data.members.map((member) => member.label + ':' + member.status)).toEqual(['research:completed'])
    expect(data.memory).toEqual({ injectedBytes: 120 })
  })

  it('marks a member failed on node-error while the run keeps running', () => {
    const { data } = fold([
      at(1, 'plugin:xl-build/run-start', { version: 1, runId: 'run-1', workflowId: 'chain', workflowHash: 'h', inputs: {} }),
      at(2, 'plugin:xl-build/node-start', { version: 1, runId: 'run-1', nodeId: 'research', kind: 'agent', attempt: 1, frame: { id: 'f1' }, startedAt: 1, inputsDigest: 'd' }),
      at(3, 'plugin:xl-build/node-error', { version: 1, runId: 'run-1', nodeId: 'research', class: 'transient', message: 'provider boom', attempt: 2 }),
    ])
    expect(data.status).toBe('running')
    expect(data.members[0]?.status).toBe('failed')
  })

  it('projects an abandoned turn as interrupted with interrupted members', () => {
    const location = {
      kind: 'turn',
      turn: { turn: 1, status: 'interrupted', steps: [], end: { seq: 9, time: 0, type: 'turn/end', data: { turn: 1, reason: { kind: 'interrupted' } } } },
    } as ConversationLocation
    const { data } = fold([
      at(1, 'plugin:xl-build/run-start', { version: 1, runId: 'run-1', workflowId: 'chain', workflowHash: 'h', inputs: {} }),
      at(2, 'plugin:xl-build/node-start', { version: 1, runId: 'run-1', nodeId: 'research', kind: 'agent', attempt: 1, frame: { id: 'f1' }, startedAt: 1, inputsDigest: 'd' }),
    ], location)
    expect(data.status).toBe('interrupted')
    expect(data.members[0]?.status).toBe('interrupted')
  })

  it('folds ask-waiting into the card data and clears it on ask-settled', () => {
    const waiting = fold([
      at(1, 'plugin:xl-build/run-start', { version: 1, runId: 'run-1', workflowId: 'chain', workflowHash: 'h', inputs: {} }),
      at(2, 'plugin:xl-build/node-start', { version: 1, runId: 'run-1', nodeId: 'designer', kind: 'agent', attempt: 1, frame: { id: 'f1' }, startedAt: 1, inputsDigest: 'd' }),
      at(3, 'plugin:xl-build/ask-waiting', {
        version: 1, runId: 'run-1', nodeId: 'designer', round: 0,
        questions: [
          { id: 'name', question: '芯粒命名用哪个？', header: '命名', options: [{ label: '方案A', description: '第一个方案' }, { label: '方案B' }] },
          { id: 'pack', question: '完成后要打包吗？' },
        ],
      }),
    ])
    expect(waiting.data.askWaiting).toEqual({
      nodeId: 'designer', round: 0,
      questions: [
        { id: 'name', question: '芯粒命名用哪个？', header: '命名', options: [{ label: '方案A', description: '第一个方案' }, { label: '方案B' }] },
        { id: 'pack', question: '完成后要打包吗？' },
      ],
    })

    const settled = fold([
      at(1, 'plugin:xl-build/run-start', { version: 1, runId: 'run-1', workflowId: 'chain', workflowHash: 'h', inputs: {} }),
      at(2, 'plugin:xl-build/ask-waiting', { version: 1, runId: 'run-1', nodeId: 'designer', round: 0, questions: [{ id: 'name', question: '芯粒命名？' }] }),
      at(3, 'plugin:xl-build/ask-settled', { version: 1, runId: 'run-1', nodeId: 'designer', round: 0, outcome: 'answered', answers: [{ id: 'name', selected: ['方案A'] }] }),
    ])
    expect(settled.data.askWaiting).toBeUndefined()
  })

  it('keeps the ask waiting when the settled record misses the node or round', () => {
    const base = [
      at(1, 'plugin:xl-build/run-start', { version: 1, runId: 'run-1', workflowId: 'chain', workflowHash: 'h', inputs: {} }),
      at(2, 'plugin:xl-build/ask-waiting', { version: 1, runId: 'run-1', nodeId: 'designer', round: 1, questions: [{ id: 'name', question: '芯粒命名？' }] }),
    ]
    expect(fold([...base, at(3, 'plugin:xl-build/ask-settled', { version: 1, runId: 'run-1', nodeId: 'designer', round: 0, outcome: 'aborted' })]).data.askWaiting).toBeDefined()
    expect(fold([...base, at(3, 'plugin:xl-build/ask-settled', { version: 1, runId: 'run-1', nodeId: 'builder', round: 1, outcome: 'aborted' })]).data.askWaiting).toBeDefined()
  })

  it('ignores an ask-waiting record whose questions are malformed', () => {
    const { data } = fold([
      at(1, 'plugin:xl-build/run-start', { version: 1, runId: 'run-1', workflowId: 'chain', workflowHash: 'h', inputs: {} }),
      at(2, 'plugin:xl-build/ask-waiting', { version: 1, runId: 'run-1', nodeId: 'designer', round: 0, questions: [{ question: '缺少 id' }] }),
    ])
    expect(data.askWaiting).toBeUndefined()
  })

  it('ignores high-frequency records and records without a runId', () => {
    expect(xlBuildRunDefinition.match(at(1, 'plugin:xl-build/node-input', { version: 1, runId: 'run-1', text: '', edges: [] }))).toBeNull()
    expect(xlBuildRunDefinition.match(at(2, 'plugin:xl-build/edge-transfer', { version: 1, runId: 'run-1', edgeId: 'e', from: 'a', to: 'b', kind: 'flow', format: 'text', bytes: 3 }))).toBeNull()
    expect(xlBuildRunDefinition.match(at(3, 'plugin:xl-build/run-start', { version: 1, workflowId: 'chain', inputs: {} }))).toBeNull()
    expect(xlBuildRunDefinition.match(at(4, 'user/message', { content: [] }))).toBeNull()
  })
})

describe('XlBuildRunCard render', () => {
  it('renders the title, member rows, and the memory line', () => {
    const node = {
      key: 'run-1', kind: 'xl-build-run', id: 'run-1', target: 'chat',
      anchorSeq: 1, location: { kind: 'session' }, visibility: 'visible',
      data: {
        name: 'chain',
        status: 'failed',
        memory: { injectedBytes: 120, outcome: 'kept', reason: 'invalid memory payload' },
        members: [
          { seq: 2, label: 'research', nodeId: 'research', kind: 'agent', attempt: 2, status: 'failed' },
          { seq: 4, label: 'done', nodeId: 'done', kind: 'output', attempt: 1, status: 'skipped' },
        ],
      },
    }
    const props = { node, t }
    const markup = renderToStaticMarkup(<XlBuildRunCard {...(props as never)} />)
    expect(markup).toContain(zh.runCardTitle.replace('{name}', 'chain'))
    expect(markup).toContain('research')
    expect(markup).toContain(zh['cardStatus.failed'])
    expect(markup).toContain(zh.cardAttempt.replace('{attempt}', '2'))
    expect(markup).toContain(zh.memoryKept.replace('{reason}', 'invalid memory payload'))
    expect(markup).toContain(zh['cardStatus.skipped'])
  })

  it('renders the interactive ask panel with chips, inputs, and the submit button', () => {
    const node = {
      key: 'run-1', kind: 'xl-build-run', id: 'run-1', target: 'chat',
      anchorSeq: 1, location: { kind: 'session' }, visibility: 'visible',
      data: {
        name: 'chain',
        status: 'running',
        askWaiting: {
          nodeId: 'designer',
          round: 0,
          questions: [
            { id: 'name', question: '芯粒命名用哪个？', header: '命名', options: [{ label: '方案A', description: '第一个方案' }, { label: '方案B' }] },
            { id: 'note', question: '补充说明？' },
          ],
        },
        members: [
          { seq: 2, label: 'designer', kind: 'agent', attempt: 1, status: 'running' },
        ],
      },
    }
    const props = { node, t }
    const markup = renderToStaticMarkup(<XlBuildRunCard {...(props as never)} />)
    expect(markup).toContain(zh.askWaitingBadge)
    expect(markup).toContain('芯粒命名用哪个？')
    expect(markup).toContain('方案A')
    expect(markup).toContain('方案B')
    expect(markup).toContain(zh.askInputPlaceholder)
    expect(markup).toContain(zh.askSubmit)
    // the hint template's <runId> is HTML-escaped in static markup; assert its stable parts
    expect(markup).toContain('答复提示：/workflow answer')
    expect(markup).toContain('q1=方案A q2=答案')
    expect(markup).toContain(zh.askWaitingTail)
    // option chips are buttons (option A carries its description tooltip); the free-text question is an input
    expect(markup).toContain('<button')
    expect(markup).toContain('title="第一个方案"')
    expect(markup).toContain('<input')
  })

  it('renders no ask panel once the ask settled', () => {
    const node = {
      key: 'run-1', kind: 'xl-build-run', id: 'run-1', target: 'chat',
      anchorSeq: 1, location: { kind: 'session' }, visibility: 'visible',
      data: {
        name: 'chain',
        status: 'running',
        members: [
          { seq: 2, label: 'designer', kind: 'agent', attempt: 1, status: 'running' },
        ],
      },
    }
    const props = { node, t }
    const markup = renderToStaticMarkup(<XlBuildRunCard {...(props as never)} />)
    expect(markup).not.toContain(zh.askWaitingBadge)
    expect(markup).not.toContain(zh.askSubmit)
  })

  it('renders the sidebar-chat action when the face and session id are present', () => {
    const node = {
      key: 'run-1', kind: 'xl-build-run', id: 'run-1', target: 'chat',
      anchorSeq: 1, location: { kind: 'session' }, visibility: 'visible',
      data: {
        name: 'chain',
        status: 'completed',
        members: [
          { seq: 2, label: 'designer', kind: 'agent', attempt: 1, status: 'completed' },
        ],
      },
    }
    const openSideChat = vi.fn()
    const withFace = renderToStaticMarkup(<XlBuildRunCard {...({ node, sessionId: 'session-9', openSideChat, t } as never)} />)
    expect(withFace).toContain(zh.sideChatAction)
    expect(withFace).toContain(zh.sideChatHint)
    expect(withFace).toContain('session-9')

    // Without the face or the session id the action row stays away.
    const bare = renderToStaticMarkup(<XlBuildRunCard {...({ node, t } as never)} />)
    expect(bare).not.toContain(zh.sideChatAction)
  })
})

describe('RunBoard render', () => {
  it('renders the run summary, the memory line, and artifacts grouped by node', () => {
    const run: XlBuildRunView = {
      runId: 'run-1',
      workflowId: 'chain',
      workflowHash: 'h',
      status: 'completed',
      totalDurationMs: 1234,
      memoryBytes: 88,
      memoryUpdated: { outcome: 'updated', bytes: 200 },
      nodes: [
        { nodeId: 'research', kind: 'agent', attempt: 1, status: 'completed', startedAt: 1, inputPreview: '', inputTruncated: false, outputPreview: '', outputTruncated: false, artifacts: [] },
        { nodeId: 'done', kind: 'output', attempt: 1, status: 'completed', startedAt: 2, inputPreview: '', inputTruncated: false, outputPreview: '', outputTruncated: false, artifacts: [{ id: 'artifacts/done/output.md', nodeId: 'done', kind: 'file', path: 'dsh-resource://file/session/sess-1/artifacts/done/output.md', bytes: 42, title: 'output.md' }] },
      ],
      edges: [],
      artifacts: [{ id: 'artifacts/done/output.md', nodeId: 'done', kind: 'file', path: 'dsh-resource://file/session/sess-1/artifacts/done/output.md', bytes: 42, title: 'output.md' }],
    }
    const markup = renderToStaticMarkup(<RunBoard run={run} t={t} />)
    expect(markup).toContain('chain')
    expect(markup).toContain(zh['runStatus.completed'])
    expect(markup).toContain(zh.runDuration.replace('{ms}', '1234'))
    expect(markup).toContain(zh.memoryInjected.replace('{bytes}', '88'))
    expect(markup).toContain(zh.memoryUpdated.replace('{bytes}', '200'))
    expect(markup).toContain('done')
    expect(markup).toContain('output.md')
  })
})
