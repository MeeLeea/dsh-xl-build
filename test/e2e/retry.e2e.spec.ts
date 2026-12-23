/**
 * Retry acceptance: a keyless workflow run that fails — its script node's
 * shell command exits nonzero — retries through the real '/workflow retry'
 * command path; the completed input node is replayed as reused without
 * re-execution, the failed script node re-executes against a shell that now
 * succeeds, and the whole cycle (first attempt, run-retried boundary, retry
 * segment, settled run-end) mirrors into the initiating session while the
 * run's own journal on disk stays the authoritative record stream.
 *
 * Keyless on purpose, like run-mirror: the topology never calls the model —
 * the shell service is a stateful in-process double whose first execution
 * fails and whose later executions succeed. Not gated on DEEPSEEK_API_KEY:
 * the completion notice wakes the initiator after each settlement; without
 * a key that turn fails contained and never touches the assertions below.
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
import { XL_EVENTS, type NodeEndPayload, type NodeStartPayload, type RunEndPayload } from '../../src/host/events.ts'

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

/**
 * A stateful shell double over the `ctx.shell` seam: the first executed
 * command exits nonzero, every later execution succeeds with a fixed stdout.
 * The plugin reads the service per run, so providing it before the first run
 * covers both the failing attempt and the successful retry.
 */
function flakyShell(calls: string[]): unknown {
  return {
    resolve: (request: { command: string }) => request,
    execute: (spec: { command: string, timeoutMs?: number }) => ({
      result: async () => {
        calls.push(spec.command)
        if (calls.length === 1) {
          return {
            timedOut: false,
            aborted: false,
            exitCode: 1,
            timeoutMs: spec.timeoutMs ?? 0,
            stdout: { text: '', truncated: false },
            stderr: { text: 'first attempt fails on purpose', truncated: false },
          }
        }
        return {
          timedOut: false,
          aborted: false,
          exitCode: 0,
          timeoutMs: spec.timeoutMs ?? 0,
          stdout: { text: 'scripted output', truncated: false },
          stderr: { text: '', truncated: false },
        }
      },
    }),
  }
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
    allowedScriptRuntimes: ['shell'],
    wirePreviewBytes: 2_048,
    recentRuns: 5,
    // Retry needs the durable journal and the persisted node outputs.
    persistRuns: true,
    memoryEnabled: false,
    memoryDir: join(workdir, 'memory'),
    memoryMaxBytes: 16_000,
    memoryCurator: 'memory-curator',
  }
}

/**
 * One keyless workflow with a failing seam: an input node feeding a shell
 * script node feeding an output node. No agent, no model — the script node
 * is the only executable, and it runs through the provided shell double.
 */
function writeFixtures(workdir: string): void {
  mkdirSync(join(workdir, 'agents'), { recursive: true })
  mkdirSync(join(workdir, 'workflows'), { recursive: true })
  writeFileSync(join(workdir, 'workflows', 'retry-e2e.json'), JSON.stringify({
    schemaVersion: 1,
    id: 'retry-e2e',
    name: 'Retry e2e',
    entry: 'start',
    nodes: [
      { kind: 'input', id: 'start', params: [{ name: 'topic', required: true }] },
      { kind: 'script', id: 'emit', runtime: 'shell', command: 'render the topic' },
      { kind: 'output', id: 'done', value: 'Built: {{nodes.emit}}' },
    ],
    edges: [
      { id: 'start-to-emit', from: 'start', to: 'emit', kind: 'flow' },
      { id: 'emit-to-done', from: 'emit', to: 'done', kind: 'flow' },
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
async function startRun(ctx: Context, initiator: Agent): Promise<string> {
  const execution = await ctx.commands.execute(
    initiator,
    '/workflow run retry-e2e --input topic=Probe',
    [],
    new AbortController().signal,
  )
  expect(execution?.result.kind).toBe('success')
  const text = execution?.result.kind === 'success' ? execution.result.text : ''
  const runId = text.match(/^started run (\S+) for/)?.[1]
  expect(runId).toBeDefined()
  return runId as string
}

describe('retry e2e: a failed run retries to completion', () => {
  it('reuses the completed input node, re-executes the failed script, and mirrors the retry segment', async () => {
    const workdir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-retry-'))
    roots.push(workdir)
    writeFixtures(workdir)
    const ctx = await mount()
    const shellCalls: string[] = []
    ;(ctx as unknown as { provide(name: string, value: unknown): () => void }).provide('shell', flakyShell(shellCalls))
    await apply(ctx, configFor(workdir))
    const initiator = await ctx.agentLoop.create(
      SessionId(randomUUID()),
      { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
      { cwd: workdir },
    )

    // First attempt: the script node's shell command exits nonzero and the
    // failure class is deterministic, so the run settles failed, not retried.
    const runId = await startRun(ctx, initiator)
    await vi.waitFor(() => {
      const journal = readJournal(workdir, runId)
      expect(journal.at(-1)?.name).toBe(XL_EVENTS.runEnd)
      expect((journal.at(-1)?.payload as RunEndPayload).outcome).toBe('failed')
    }, { timeout: 20_000, interval: 100 })
    expect(shellCalls).toHaveLength(1)

    // Retry through the real command path; the input node was the only
    // completed node, and its persisted output restores it.
    const retry = await ctx.commands.execute(
      initiator,
      `/workflow retry ${runId}`,
      [],
      new AbortController().signal,
    )
    expect(retry?.result.kind).toBe('success')
    const retryText = retry?.result.kind === 'success' ? retry.result.text : ''
    expect(retryText).toMatch(/^retried run \S+; reusing 1 completed node\(s\), the rest re-execute$/)

    // Only the script node re-executes: the input node replays from the seed.
    await vi.waitFor(() => {
      expect(shellCalls).toHaveLength(2)
    }, { timeout: 20_000, interval: 100 })

    // The initiating session folds the whole cycle and settles completed.
    const mirrored = await vi.waitFor(() => {
      const events = runEventsOf(initiator, runId)
      expect(events.at(-1)?.type).toBe(XL_EVENTS.runEnd)
      expect((events.at(-1)?.data as RunEndPayload).outcome).toBe('completed')
      return events
    }, { timeout: 20_000, interval: 100 })

    // Exactly one run-retried boundary, after the first attempt's run-end.
    const firstEnd = mirrored.findIndex((event) => event.type === XL_EVENTS.runEnd)
    const retriedAt = mirrored.findIndex((event) => event.type === XL_EVENTS.runRetried)
    expect(mirrored.filter((event) => event.type === XL_EVENTS.runRetried)).toHaveLength(1)
    expect(retriedAt).toBeGreaterThan(firstEnd)

    // The retry segment replays the input node as reused, not re-executed.
    const segment = mirrored.slice(retriedAt)
    const startReplay = segment.find((event) => event.type === XL_EVENTS.nodeStart
      && (event.data as NodeStartPayload).nodeId === 'start')
    expect((startReplay?.data as NodeStartPayload).frame).toMatchObject({ reused: true })
    const startEnd = segment.find((event) => event.type === XL_EVENTS.nodeEnd
      && (event.data as NodeEndPayload).nodeId === 'start')
    expect((startEnd?.data as NodeEndPayload).status).toBe('completed')
    expect((startEnd?.data as NodeEndPayload).durationMs).toBe(0)

    // The failed script node re-executed and completed in the retry segment.
    const emitEnd = segment.find((event) => event.type === XL_EVENTS.nodeEnd
      && (event.data as NodeEndPayload).nodeId === 'emit')
    expect((emitEnd?.data as NodeEndPayload).status).toBe('completed')

    // The disk journal is the same record stream the initiator mirrored.
    const journal = readJournal(workdir, runId)
    expect(journal.map((entry) => entry.name)).toEqual(mirrored.map((event) => event.type))
  })

  it('refuses to retry when the workflow definition changed since the run', async () => {
    const workdir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-retry-'))
    roots.push(workdir)
    writeFixtures(workdir)
    const ctx = await mount()
    const shellCalls: string[] = []
    ;(ctx as unknown as { provide(name: string, value: unknown): () => void }).provide('shell', flakyShell(shellCalls))
    await apply(ctx, configFor(workdir))
    const initiator = await ctx.agentLoop.create(
      SessionId(randomUUID()),
      { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
      { cwd: workdir },
    )

    const runId = await startRun(ctx, initiator)
    await vi.waitFor(() => {
      const journal = readJournal(workdir, runId)
      expect(journal.at(-1)?.name).toBe(XL_EVENTS.runEnd)
      expect((journal.at(-1)?.payload as RunEndPayload).outcome).toBe('failed')
    }, { timeout: 20_000, interval: 100 })

    // The workflow document changes after the run settled. The retry must
    // refuse — restored state cannot merge with a changed definition — and
    // must not launch anything (the shell never runs a second time).
    const document = JSON.parse(readFileSync(join(workdir, 'workflows', 'retry-e2e.json'), 'utf8')) as { name: string }
    writeFileSync(
      join(workdir, 'workflows', 'retry-e2e.json'),
      JSON.stringify({ ...document, name: 'Retry e2e v2' }, null, 2),
    )
    const retry = await ctx.commands.execute(
      initiator,
      `/workflow retry ${runId}`,
      [],
      new AbortController().signal,
    )
    expect(retry?.result.kind).toBe('error')
    const text = retry?.result.kind === 'error' ? retry.result.text : ''
    expect(text).toBe(`cannot retry: workflow "retry-e2e" changed since run "${runId}"; start a fresh run instead`)
    expect(shellCalls).toHaveLength(1)
    // The journal is untouched: no retry segment was appended.
    expect(readJournal(workdir, runId).some((entry) => entry.name === XL_EVENTS.runRetried)).toBe(false)
  })
})
