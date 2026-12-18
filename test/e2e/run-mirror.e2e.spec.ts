/**
 * Run-mirror acceptance: a keyless workflow run (input → output, no model
 * call) mirrors its full `plugin:xl-build/*` record family into the
 * initiating session's journal, the run's own journal survives an
 * initiator that is disposed mid-run (the mirror is best-effort), and the
 * initiator's own projections learn the run: the catalog seed lands in its
 * xlBuild fold and the engine's agent children are badged into its
 * subagent catalog as `external` entries.
 *
 * Not gated on DEEPSEEK_API_KEY: the topology never calls the model, and
 * `commands.execute` runs the handler without a turn. The completion notice
 * wakes the initiator after the run settles; without a key that turn fails
 * contained and never touches the assertions below.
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
  await ctx.plugin(LlmDeepSeek, { models: [{ id: 'deepseek-v4-flash' }] })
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
    // The disk journal is the run's own record: the mirror assertions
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
 * One workflow whose middle node activates a real agent child under the
 * run-root through the launch-time runner. The child's model turn fails
 * contained without DEEPSEEK_API_KEY, but the activation itself — session
 * creation, run-root catalog discovery, initiator badge mirror — has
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

/** The run-root journal on disk, one entry per line; empty until it exists. */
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

describe('run mirror e2e: the initiating session watches the run', () => {
  it('mirrors the full record family into the initiating session', async () => {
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

    const runId = await startRun(ctx, initiator)

    await vi.waitFor(() => {
      expect(runEventsOf(initiator, runId).some((event) => event.type === XL_EVENTS.runEnd)).toBe(true)
    }, { timeout: 20_000, interval: 100 })

    const mirrored = runEventsOf(initiator, runId)
    // The family arrives whole and in order: run-start first, run-end last.
    expect(mirrored[0]?.type).toBe(XL_EVENTS.runStart)
    expect(mirrored.at(-1)?.type).toBe(XL_EVENTS.runEnd)
    // Every graph node starts and ends.
    for (const nodeId of ['start', 'done']) {
      expect(mirrored.some((event) => event.type === XL_EVENTS.nodeStart
        && (event.data as NodeStartPayload).nodeId === nodeId)).toBe(true)
      expect(mirrored.some((event) => event.type === XL_EVENTS.nodeEnd
        && (event.data as NodeEndPayload).nodeId === nodeId)).toBe(true)
    }
    const runEnd = mirrored.find((event) => event.type === XL_EVENTS.runEnd)?.data as RunEndPayload
    expect(runEnd.outcome).toBe('completed')
    // Session seqs grow monotonically as the mirror streams in.
    const seqs = mirrored.map((event) => event.seq)
    expect([...seqs].sort((a, b) => a - b)).toEqual(seqs)

    // The run-start record tags the run with its run-root session id, and
    // the mirror carries the same tag, so every copy agrees on the owner.
    const runStart = mirrored[0]?.data as RunStartPayload
    expect(typeof runStart.sessionId).toBe('string')
    const journalStart = readJournal(workdir, runId).find((entry) => entry.name === XL_EVENTS.runStart)?.payload as RunStartPayload
    expect(journalStart.sessionId).toBe(runStart.sessionId)

    // The mirror is a faithful copy: the run-root journal on disk holds the
    // same record sequence, record for record.
    const journal = readJournal(workdir, runId)
    expect(journal.map((entry) => entry.name)).toEqual(mirrored.map((event) => event.type))

  })

  it('completes the run journal when the initiator is disposed mid-run', async () => {
    const workdir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-mirror-'))
    roots.push(workdir)
    writeFixtures(workdir)
    const ctx = await mount()
    await apply(ctx, configFor(workdir))
    // Create this initiator through the agent registry so the test owns the
    // disposer — the same teardown path the run-root uses.
    const initiatorHandle = await ctx.agents.create({
      sessionId: SessionId(randomUUID()),
      agentOptions: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
      meta: { cwd: workdir },
    })
    const initiator = initiatorHandle.agent

    const runId = await startRun(ctx, initiator)

    // The initiator goes away while the graph is still running. The mirror
    // (and the notice) fail from here on; the run itself must not.
    await initiatorHandle.dispose()

    await vi.waitFor(() => {
      expect(readJournal(workdir, runId).at(-1)?.name).toBe(XL_EVENTS.runEnd)
    }, { timeout: 20_000, interval: 100 })
    const journal = readJournal(workdir, runId)
    expect((journal.at(-1)?.payload as RunEndPayload).outcome).toBe('completed')
    expect(journal.some((entry) => entry.name === XL_EVENTS.runStart)).toBe(true)
    expect(journal.some((entry) => entry.name === XL_EVENTS.nodeStart)).toBe(true)
  })

  it('badges engine-spawned agents into the initiator catalog', async () => {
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

    // Capture every subagent-catalog append on the event bus: the run-root's
    // real v1 record is only observable live, before the run settles and
    // disposes the run-root session out of the registry.
    const catalogEvents: { sessionId: string, data: unknown }[] = []
    const disposeCatalogTap = ctx.on('session/event', (session, event) => {
      if (event.type === 'subagent/catalog') {
        catalogEvents.push({ sessionId: session.id, data: event.data })
      }
    })

    const runId = await startRun(ctx, initiator, 'mirror-agent-e2e')

    // The initiator's own xlBuild fold carries the catalog seed, so the
    // composer's `@` popup and the run board list the deployment's agents
    // in the very conversation that started the run.
    expect(initiator.session.snapshotEvents()
      .some((event) => event.type === XL_EVENTS.catalog)).toBe(true)

    // The engine's activation under the run-root leaves one v2 `external`
    // subagent-catalog entry in the initiator: the header badge counts it
    // and the catalog menu lists it by label, without claiming a
    // navigable parent-child relationship this conversation does not own.
    const external = await vi.waitFor(() => {
      const entry = initiator.session.snapshotEvents().find((event) =>
        event.type === 'subagent/catalog'
        && (event.data as { mode?: string }).mode === 'external')
      expect(entry).toBeDefined()
      return entry?.data as { childId?: string, label?: string }
    }, { timeout: 20_000, interval: 100 })
    expect(external.label).toBe('Researcher')
    expect(typeof external.childId).toBe('string')

    // The badge mirrors a genuine activation: the child it points at is
    // the one the run-root registered in its own catalog — a v1 continuable
    // record for the same child id, captured live on the event bus.
    const rootEntry = catalogEvents.find(({ sessionId, data }) =>
      sessionId !== initiator.session.id
      && (data as { childId?: string }).childId === external.childId)
    expect(rootEntry).toBeDefined()
    expect((rootEntry?.data as { mode?: string }).mode).toBe('continuable')
    expect((rootEntry?.data as { label?: string }).label).toBe('Researcher')
    disposeCatalogTap()
  })
})
