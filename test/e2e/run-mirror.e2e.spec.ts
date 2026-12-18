/**
 * Run-root acceptance: the initiating session is the run root. A keyless
 * workflow run (input → output, no model call) streams its full
 * `plugin:xl-build/*` record family into the initiating session's own
 * journal, the run's journal on disk survives an initiator that is disposed
 * mid-run (session writes are best-effort), and the initiator's own
 * projections learn the run: the catalog seed lands in its xlBuild fold and
 * the engine's agent children are continuable entries of its own subagent
 * catalog, so the header badge counts them and the catalog menu opens them.
 *
 * Not gated on DEEPSEEK_API_KEY: the keyless topology never calls the model,
 * and `commands.execute` runs the handler without a turn. The completion
 * notice wakes the initiator after the run settles; without a key that turn
 * fails contained and never touches the assertions below. The agent
 * topologies need the activation only: the child's first model turn fails
 * contained, after its session and catalog entry already exist.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import DeepSeekAuth from '@deepseek-ai/dsh-deepseek-auth'
import * as LlmDeepSeek from '@deepseek-ai/dsh-llm-deepseek-api-key'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import * as SubagentSpawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import { SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { apply } from '../../src/host/index.ts'
import type { Config } from '../../src/host/config.ts'
import { XL_EVENTS, type NodeEndPayload, type NodeStartPayload, type RunEndPayload, type RunStartPayload } from '../../src/host/events.ts'

const contexts: Context[] = []
const roots: string[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** Mount the real loop, model adapter, subagent port, and command runtime. */
async function mount(): Promise<Context> {
  const ctx = new Context()
  contexts.push(ctx)
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(CommandRuntime)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(DeepSeekAuth)
  await ctx.plugin(LlmDeepSeek, { models: [{ id: 'deepseek-v4-flash' }, { id: 'deepseek-v4-probe' }] })
  await ctx.plugin(SubagentRuntime)
  await ctx.plugin(SubagentSpawn, { providerName: 'spawn' })
  return ctx
}

/** The plugin configuration over the temporary deployment directories. */
function configFor(workdir: string): Config {
  return {
    agentsDir: join(workdir, 'agents'),
    workflowsDir: join(workdir, 'workflows'),
    runsDir: join(workdir, 'runs'),
    maxConcurrentNodes: 2,
    maxConcurrentAgentTools: 4,
    runTimeoutMs: 600_000,
    maxSteps: 50,
    scriptTimeoutMs: 120_000,
    allowedScriptRuntimes: ['shell', 'ptc'],
    wirePreviewBytes: 2_048,
    recentRuns: 5,
    // The disk journal is the run's own record: the streaming assertions
    // compare the initiating session against it record by record.
    persistRuns: true,
    memoryEnabled: false,
    memoryDir: join(workdir, 'memory'),
    memoryMaxBytes: 16_000,
    memoryCurator: 'memory-curator',
  }
}

/**
 * One keyless workflow: an input node feeding an output node directly. No
 * agent, no script, no model — the graph still walks the full record family
 * (run-start, node-start/input/end per node, edge-transfer, run-end).
 */
function writeFixtures(workdir: string): void {
  mkdirSync(join(workdir, 'agents'), { recursive: true })
  mkdirSync(join(workdir, 'workflows'), { recursive: true })
  writeFileSync(join(workdir, 'workflows', 'mirror-e2e.json'), JSON.stringify({
    schemaVersion: 1,
    id: 'mirror-e2e',
    name: 'Mirror e2e',
    entry: 'start',
    nodes: [
      { kind: 'input', id: 'start', params: [{ name: 'topic', required: true }] },
      { kind: 'output', id: 'done', value: 'Topic: {{input.topic}}' },
    ],
    edges: [
      { id: 'start-to-done', from: 'start', to: 'done', kind: 'flow' },
    ],
    outputs: { report: '{{nodes.done}}' },
  }, null, 2))
}

/**
 * One workflow whose middle node activates a real agent child with the
 * initiating session as its delegation parent. The child's model turn
 * fails contained without DEEPSEEK_API_KEY, but the activation itself —
 * session creation and the catalog entry in the initiating session — has
 * already run, which is exactly what this spec asserts.
 */
function writeAgentFixtures(workdir: string): void {
  mkdirSync(join(workdir, 'agents'), { recursive: true })
  mkdirSync(join(workdir, 'workflows'), { recursive: true })
  writeFileSync(join(workdir, 'agents', 'researcher.yml'), [
    'id: researcher',
    'name: Researcher',
    'description: Executes one self-contained instruction and answers with text only.',
    'prompt: 收到任务后，严格按任务文本执行；只输出任务要求的文本，不要提问。',
    '',
  ].join('\n'))
  writeFileSync(join(workdir, 'workflows', 'mirror-agent-e2e.json'), JSON.stringify({
    schemaVersion: 1,
    id: 'mirror-agent-e2e',
    name: 'Mirror agent e2e',
    entry: 'start',
    nodes: [
      { kind: 'input', id: 'start', params: [{ name: 'topic', required: true }] },
      { kind: 'agent', id: 'research', agent: 'researcher', task: 'Summarize {{input.topic}} in one sentence.' },
      { kind: 'output', id: 'done', value: '{{nodes.research}}' },
    ],
    edges: [
      { id: 'start-to-research', from: 'start', to: 'research', kind: 'flow' },
      { id: 'research-to-done', from: 'research', to: 'done', kind: 'flow' },
    ],
    outputs: { report: '{{nodes.done}}' },
  }, null, 2))
}

/** The plugin records of one run, as the initiating session's journal holds them. */
function runEventsOf(agent: Agent, runId: string): SessionEvent[] {
  return agent.session.snapshotEvents().filter((event) => {
    if (!event.type.startsWith('plugin:xl-build/')) return false
    return (event.data as { runId?: string }).runId === runId
  })
}

/** The run's journal on disk, one entry per line; empty until it exists. */
function readJournal(workdir: string, runId: string): { name: string, payload: unknown }[] {
  try {
    const raw = readFileSync(join(workdir, 'runs', runId, 'journal.jsonl'), 'utf8').trim()
    if (raw === '') return []
    return raw.split('\n').map((line) => JSON.parse(line) as { name: string, payload: unknown })
  } catch {
    return []
  }
}

/** Start one run through the real command path and return its runId. */
async function startRun(ctx: Context, initiator: Agent, workflow = 'mirror-e2e'): Promise<string> {
  const execution = await ctx.commands.execute(
    initiator,
    `/workflow run ${workflow} --input topic=Probe`,
    [],
    new AbortController().signal,
  )
  expect(execution?.result.kind).toBe('success')
  const text = execution?.result.kind === 'success' ? execution.result.text : ''
  const runId = text.match(/^started run (\S+) for/)?.[1]
  expect(runId).toBeDefined()
  return runId as string
}

describe('run-root e2e: the initiating session is the run root', () => {
  /**
   * Capture the records the event bus carries for one record family, each
   * with the session that owns it. Returns the collected records and the
   * listener disposer.
   */
  function tapRecords(ctx: Context, family: string): { records: { sessionId: string, type: string, data: unknown }[], dispose: () => void } {
    const records: { sessionId: string, type: string, data: unknown }[] = []
    const listener = ctx.on('session/event', (session, event) => {
      if (event.type.startsWith(family)) records.push({ sessionId: session.id, type: event.type, data: event.data })
    })
    return { records, dispose: () => listener() }
  }

  /** Wait until the run has written its run-end record into the given session. */
  async function waitForRunEnd(agent: Agent, runId: string): Promise<void> {
    await vi.waitFor(() => {
      expect(runEventsOf(agent, runId).some((event) => event.type === XL_EVENTS.runEnd)).toBe(true)
    }, { timeout: 20_000, interval: 100 })
  }

  it('streams the full record family into the initiating session, the run root', async () => {
    const workdir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-mirror-'))
    roots.push(workdir)
    writeFixtures(workdir)
    const ctx = await mount()
    await apply(ctx, configFor(workdir))
    const initiator = await ctx.agentLoop.create(
      SessionId(randomUUID()),
      { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
      { cwd: workdir },
    )
    // Every session that receives one of this run's records, in arrival order.
    const tap = tapRecords(ctx, 'plugin:xl-build/')

    const runId = await startRun(ctx, initiator)

    await waitForRunEnd(initiator, runId)

    const streamed = runEventsOf(initiator, runId)
    // The family arrives whole and in order: run-start first, run-end last.
    expect(streamed[0]?.type).toBe(XL_EVENTS.runStart)
    expect(streamed.at(-1)?.type).toBe(XL_EVENTS.runEnd)
    // Every graph node starts and ends.
    for (const nodeId of ['start', 'done']) {
      expect(streamed.some((event) => event.type === XL_EVENTS.nodeStart
        && (event.data as NodeStartPayload).nodeId === nodeId)).toBe(true)
      expect(streamed.some((event) => event.type === XL_EVENTS.nodeEnd
        && (event.data as NodeEndPayload).nodeId === nodeId)).toBe(true)
    }
    const runEnd = streamed.find((event) => event.type === XL_EVENTS.runEnd)?.data as RunEndPayload
    expect(runEnd.outcome).toBe('completed')
    // Session seqs grow monotonically as the records stream in.
    const seqs = streamed.map((event) => event.seq)
    expect([...seqs].sort((a, b) => a - b)).toEqual(seqs)

    // The run-start record names the initiating session as both the run
    // root and the initiator: the panel maps the run to this conversation,
    // and the record copy in the session carries the same tag.
    const runStart = streamed[0]?.data as RunStartPayload
    expect(runStart.sessionId).toBe(initiator.session.id)
    expect(runStart.initiatorSessionId).toBe(initiator.session.id)
    const journalStart = readJournal(workdir, runId).find((entry) => entry.name === XL_EVENTS.runStart)?.payload as RunStartPayload
    expect(journalStart.sessionId).toBe(initiator.session.id)

    // The session copy is a faithful copy: the journal on disk holds the
    // same record sequence, record for record.
    const journal = readJournal(workdir, runId)
    expect(journal.map((entry) => entry.name)).toEqual(streamed.map((event) => event.type))

    // No second session is created for the run: every record the event bus
    // carried for it belongs to the initiating session alone.
    const owners = new Set(tap.records
      .filter((record) => (record.data as { runId?: string }).runId === runId)
      .map((record) => record.sessionId))
    expect([...owners]).toEqual([initiator.session.id])
    tap.dispose()
  })

  it('closes the run journal when the initiator is disposed mid-run', async () => {
    const workdir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-mirror-'))
    roots.push(workdir)
    writeFixtures(workdir)
    const ctx = await mount()
    await apply(ctx, configFor(workdir))
    // Create this initiator through the agent registry so the test owns its
    // disposer, like a host that evicts the conversation's agent.
    const initiatorHandle = await ctx.agents.create({
      sessionId: SessionId(randomUUID()),
      agentOptions: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
      meta: { cwd: workdir },
    })
    const initiator = initiatorHandle.agent

    const runId = await startRun(ctx, initiator)

    // The initiator goes away while the graph is still running. Session
    // record writes (and the completion notice) fail from here on; they are
    // contained, so the run and its own journal must not notice.
    await initiatorHandle.dispose()

    await vi.waitFor(() => {
      expect(readJournal(workdir, runId).at(-1)?.name).toBe(XL_EVENTS.runEnd)
    }, { timeout: 20_000, interval: 100 })
    const journal = readJournal(workdir, runId)
    expect((journal.at(-1)?.payload as RunEndPayload).outcome).toBe('completed')
    expect(journal.some((entry) => entry.name === XL_EVENTS.runStart)).toBe(true)
    expect(journal.some((entry) => entry.name === XL_EVENTS.nodeStart)).toBe(true)
  })

  it('activates engine agents as continuable children of the initiating session', async () => {
    const workdir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-mirror-'))
    roots.push(workdir)
    writeAgentFixtures(workdir)
    const ctx = await mount()
    await apply(ctx, configFor(workdir))
    const initiator = await ctx.agentLoop.create(
      SessionId(randomUUID()),
      { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
      { cwd: workdir },
    )
    const tap = tapRecords(ctx, 'subagent/')

    const runId = await startRun(ctx, initiator, 'mirror-agent-e2e')

    // The initiator's own xlBuild fold carries the catalog seed, so the
    // composer's `@` popup and the run board list the deployment's agents
    // in the very conversation that started the run.
    expect(initiator.session.snapshotEvents()
      .some((event) => event.type === XL_EVENTS.catalog)).toBe(true)

    // The engine activates the agent with the initiating session as its
    // delegation parent, exactly like a tool-spawned subagent: the child
    // lands in this conversation's own subagent catalog as a continuable
    // entry, which the header badge counts and the catalog menu opens.
    const entry = await vi.waitFor(() => {
      const found = initiator.session.snapshotEvents().find((event) =>
        event.type === 'subagent/catalog'
        && (event.data as { label?: string }).label === 'Researcher')
      expect(found).toBeDefined()
      return found?.data as { childId?: string, label?: string, mode?: string }
    }, { timeout: 20_000, interval: 100 })
    expect(entry.mode).toBe('continuable')
    expect(typeof entry.childId).toBe('string')

    // No second session owns the child: its catalog record exists only in
    // the initiating session, and no `external` badge is written.
    await waitForRunEnd(initiator, runId)
    const childCatalog = tap.records.filter((record) => record.type === 'subagent/catalog'
      && (record.data as { childId?: string }).childId === entry.childId)
    expect(childCatalog.length).toBeGreaterThan(0)
    expect([...new Set(childCatalog.map((record) => record.sessionId))]).toEqual([initiator.session.id])
    expect(initiator.session.snapshotEvents()
      .some((event) => event.type === 'subagent/catalog' && (event.data as { mode?: string }).mode === 'external')).toBe(false)
    tap.dispose()
  })

  it('applies the configured run route to engine agents', async () => {
    const workdir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-mirror-'))
    roots.push(workdir)
    writeAgentFixtures(workdir)
    const ctx = await mount()
    // Only the model is overridden; the provider still comes from the
    // initiating session's current route.
    await apply(ctx, { ...configFor(workdir), runRootModel: 'deepseek-v4-probe' })
    const initiator = await ctx.agentLoop.create(
      SessionId(randomUUID()),
      { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
      { cwd: workdir },
    )
    // Every child records the model selection it starts with in its own log.
    const selections = tapRecords(ctx, 'model/selection')

    await startRun(ctx, initiator, 'mirror-agent-e2e')

    // The child starts on the configured route instead of the model the
    // initiating session is running on.
    const childSelections = await vi.waitFor(() => {
      const found = selections.records.filter((record) => record.sessionId !== initiator.session.id)
      expect(found.length).toBeGreaterThan(0)
      return found
    }, { timeout: 20_000, interval: 100 })
    for (const { data } of childSelections) {
      expect(data).toMatchObject({ provider: 'deepseek-official', model: 'deepseek-v4-probe' })
    }
    // The override reaches the children only: a selection recorded for the
    // conversation itself keeps the model it is running on.
    for (const { data } of selections.records.filter((record) => record.sessionId === initiator.session.id)) {
      expect(data).toMatchObject({ provider: 'deepseek-official', model: 'deepseek-v4-flash' })
    }
    selections.dispose()
  })
})
