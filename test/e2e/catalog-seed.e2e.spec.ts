/**
 * Creation-time catalog seed: a brand-new session carries the agent and
 * workflow catalog in its own journal and xlBuild fold before its first
 * model step, so the composer's `@` popup lists the 子智能体 in an empty
 * conversation.
 *
 * Not gated on DEEPSEEK_API_KEY: no turn runs. The session is created
 * through the real agent loop — the store path a new conversation takes —
 * and the seed wiring is mounted on a child plugin scope the way the host
 * mounts the plugin, so listener scoping and the store's announcement rules
 * are the production ones.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import { SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { seedCatalogForNewSessions } from '../../src/host/index.ts'
import { createCatalogPublisher } from '../../src/host/catalog.ts'
import { loadAgentDirectory } from '../../src/host/agents/registry.ts'
import { createXlBuildProjection } from '../../src/host/projection.ts'
import type { Config } from '../../src/host/config.ts'
import { XL_EVENTS, type CatalogPayload } from '../../src/host/events.ts'

const contexts: Context[] = []
const roots: string[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** Mount the real session store, agent loop, and projection registry. */
async function mount(): Promise<Context> {
  const ctx = new Context()
  contexts.push(ctx)
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(CommandRuntime)
  await ctx.plugin(AgentLoop, { agents: [] })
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
    persistRuns: false,
    memoryEnabled: false,
    memoryDir: join(workdir, 'memory'),
    memoryMaxBytes: 16_000,
    memoryCurator: 'memory-curator',
  }
}

/** One agent definition and one keyless workflow: the catalog's two sections. */
function writeFixtures(workdir: string): void {
  mkdirSync(join(workdir, 'agents'), { recursive: true })
  mkdirSync(join(workdir, 'workflows'), { recursive: true })
  writeFileSync(join(workdir, 'agents', 'researcher.yml'), [
    'id: researcher',
    'name: Researcher',
    'description: Executes one self-contained instruction and answers with text only.',
    'prompt: 收到任务后，严格按任务文本执行；只输出任务要求的文本，不要提问。',
    '',
  ].join('\n'))
  writeFileSync(join(workdir, 'workflows', 'seed-e2e.json'), JSON.stringify({
    schemaVersion: 1,
    id: 'seed-e2e',
    name: 'Seed e2e',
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

/** Every catalog record the session's journal carries, in order. */
function catalogRecords(agent: Agent): CatalogPayload[] {
  return agent.session.snapshotEvents()
    .filter((event: SessionEvent) => event.type === XL_EVENTS.catalog)
    .map((event) => event.data as CatalogPayload)
}

/** The catalog the session's own xlBuild fold exposes to the client. */
function foldedCatalog(agent: Agent): CatalogPayload | undefined {
  const value = agent.session.readonlyView().getState('xlBuild')?.value
  return typeof value === 'object' && value !== null
    ? (value as { catalog?: CatalogPayload }).catalog
    : undefined
}

describe('catalog seed e2e: a fresh session lists its agents before the first turn', () => {
  it('seeds the journal and the xlBuild fold of a new session, exactly once', async () => {
    const workdir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-seed-e2e-'))
    roots.push(workdir)
    writeFixtures(workdir)
    const config = configFor(workdir)
    const ctx = await mount()

    // The host mounts the plugin on a child scope: its `session/created`
    // listener must reach sessions created elsewhere (the agent loop here).
    await ctx.plugin({
      name: 'dsh-xl-build-catalog-seed',
      inject: ['sessions', 'sessionProjections'],
      apply: async (scope: Context) => {
        await scope.sessionProjections.register(createXlBuildProjection(config))
        seedCatalogForNewSessions(scope, createCatalogPublisher({
          registry: { listAgents: () => loadAgentDirectory(config.agentsDir, 'user') },
          workflowsDir: config.workflowsDir,
        }))
      },
    })

    // No message is sent: the session only enters the store.
    const agent = await ctx.agentLoop.create(
      SessionId(randomUUID()),
      { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
      { cwd: workdir },
    )

    await vi.waitFor(() => {
      expect(catalogRecords(agent)).toHaveLength(1)
    }, { timeout: 5_000, interval: 20 })
    const [catalog] = catalogRecords(agent)
    expect(catalog.agents.map((entry) => entry.id)).toEqual(['researcher'])
    expect(catalog.workflows.map((entry) => entry.id)).toEqual(['seed-e2e'])

    // The projection the composer reads has folded the record.
    await vi.waitFor(() => {
      expect(foldedCatalog(agent)?.agents.map((entry) => entry.id)).toEqual(['researcher'])
      expect(foldedCatalog(agent)?.workflows.map((entry) => entry.id)).toEqual(['seed-e2e'])
    }, { timeout: 5_000, interval: 20 })

    // The seed is durable and is not written a second time.
    await ctx.sessions.flush(agent.session)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(catalogRecords(agent)).toHaveLength(1)
  }, 30_000)
})
