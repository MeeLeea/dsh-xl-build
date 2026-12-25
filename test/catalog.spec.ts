import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildCatalog, catalogFingerprint, catalogSourceFingerprint, createCatalogPublisher, createCatalogSeeder } from '../src/host/catalog.ts'
import { createBuiltInWorkflowCatalog } from '../src/host/workflow/builtins.ts'
import { toMermaid } from '../src/host/workflow/mermaid.ts'
import type { AgentRegistryEntry } from '../src/host/agents/registry.ts'
import type { CatalogPayload } from '../src/host/events.ts'

/** Mutable registry stub over a plain entry list. */
function registryOf(entries: AgentRegistryEntry[]) {
  return { listAgents: () => entries }
}

const VALID: AgentRegistryEntry = {
  status: 'valid',
  origin: 'user',
  file: 'reviewer.yml',
  spec: {
    id: 'reviewer',
    name: 'Reviewer',
    description: 'Reviews a diff.',
    prompt: 'SECRET PROMPT',
    provider: 'spawn',
    readOnly: true,
    timeoutMs: 600_000,
  },
}

/** A fresh directory for one test's workflow files. */
function workflowsDir(): string {
  return mkdtempSync(join(tmpdir(), 'dsh-xl-build-catalog-'))
}

/** One valid workflow document written by the source-change test. */
const RELEASE_YAML = [
  'schemaVersion: 1',
  'id: release',
  'name: Release',
  'entry: start',
  'nodes:',
  '  - kind: note',
  '    id: start',
  '    text: x',
  'edges: []',
].join('\n')

/** One valid built-in workflow document written by the live-source tests. */
const SHIPPED_WORKFLOW_YAML = [
  'schemaVersion: 1',
  'id: shipped',
  'name: Shipped',
  'entry: start',
  'nodes:',
  '  - kind: note',
  '    id: start',
  '    text: x',
  'edges: []',
].join('\n')

describe('buildCatalog', () => {
  it('lists valid agents with their full prompts and definition files', () => {
    const broken: AgentRegistryEntry = { status: 'invalid', file: 'bad.yml', error: 'bad.yml: broken' }
    const builtIn: AgentRegistryEntry = {
      status: 'valid',
      origin: 'builtIn',
      file: 'planner.yml',
      spec: { ...VALID.spec, id: 'planner', name: 'Planner' },
    }
    const catalog = buildCatalog(registryOf([VALID, builtIn, broken]), workflowsDir())
    expect(catalog.agents).toEqual([
      { id: 'reviewer', name: 'Reviewer', description: 'Reviews a diff.', prompt: 'SECRET PROMPT', file: 'reviewer.yml', origin: 'user' },
      { id: 'planner', name: 'Planner', description: 'Reviews a diff.', prompt: 'SECRET PROMPT', file: 'planner.yml', origin: 'builtIn' },
    ])
    expect(JSON.stringify(catalog)).toContain('SECRET PROMPT')
  })

  it('includes saved workflows with their optional description', () => {
    const dir = workflowsDir()
    writeFileSync(join(dir, 'release.yml'), [
      'schemaVersion: 1',
      'id: release',
      'name: Release',
      'description: Ships the release.',
      'entry: start',
      'nodes:',
      '  - kind: note',
      '    id: start',
      '    text: x',
      'edges: []',
    ].join('\n'))
    writeFileSync(join(dir, 'broken.yaml'), 'schemaVersion: 1\nid: broken\n')

    const catalog = buildCatalog(registryOf([]), dir)
    expect(catalog.workflows).toEqual([
      {
        id: 'release',
        name: 'Release',
        description: 'Ships the release.',
        mermaid: toMermaid({
          schemaVersion: 1,
          id: 'release',
          name: 'Release',
          entry: 'start',
          nodes: [{ kind: 'note', id: 'start', text: 'x' }],
          edges: [],
        }),
        nodes: [{ id: 'start', kind: 'note' }],
        edges: [],
      },
    ])
    expect(catalog.workflows[0]?.mermaid).toBe('flowchart TD\n  %% note: x\n')
  })

  it('projects each workflow node and edge structurally', () => {
    const dir = workflowsDir()
    writeFileSync(join(dir, 'pipeline.yml'), [
      'schemaVersion: 1',
      'id: pipeline',
      'name: Pipeline',
      'entry: start',
      'nodes:',
      '  - kind: input',
      '    id: start',
      '  - kind: agent',
      '    id: plan',
      '    agent: planner',
      '    task: make a plan',
      '  - kind: loop',
      '    id: build',
      '    body: plan',
      '    until:',
      '      expr: done',
      '    maxIters: 3',
      'edges:',
      '  - id: start-to-plan',
      '    from: start',
      '    to: plan',
      '    kind: flow',
      '  - id: plan-to-build',
      '    from: plan',
      '    to: build',
      '    kind: flow',
      '  - id: build-to-plan',
      '    from: build',
      '    to: plan',
      '    kind: loop-back',
    ].join('\n'))
    const catalog = buildCatalog(registryOf([]), dir)
    const workflow = catalog.workflows.find((entry) => entry.id === 'pipeline')
    expect(workflow?.nodes).toEqual([
      { id: 'start', kind: 'input' },
      { id: 'plan', kind: 'agent', agent: 'planner' },
      { id: 'build', kind: 'loop', body: 'plan' },
    ])
    expect(workflow?.edges).toEqual([
      { id: 'start-to-plan', from: 'start', to: 'plan', kind: 'flow' },
      { id: 'plan-to-build', from: 'plan', to: 'build', kind: 'flow' },
      { id: 'build-to-plan', from: 'build', to: 'plan', kind: 'loop-back' },
    ])
  })

  it('fingerprints content changes only', () => {
    const dir = workflowsDir()
    const first = buildCatalog(registryOf([VALID]), dir)
    const same = buildCatalog(registryOf([VALID]), dir)
    expect(catalogFingerprint(first)).toBe(catalogFingerprint(same))

    const renamed: AgentRegistryEntry = {
      status: 'valid',
      origin: 'user',
      file: 'reviewer.yml',
      spec: { ...VALID.spec, name: 'Senior Reviewer' },
    }
    expect(catalogFingerprint(buildCatalog(registryOf([renamed]), dir)))
      .not.toBe(catalogFingerprint(first))

    const reprompted: AgentRegistryEntry = {
      status: 'valid',
      origin: 'user',
      file: 'reviewer.yml',
      spec: { ...VALID.spec, prompt: 'SECRET PROMPT v2' },
    }
    expect(catalogFingerprint(buildCatalog(registryOf([reprompted]), dir)))
      .not.toBe(catalogFingerprint(first))
  })
})

describe('catalog publisher', () => {
  it('publishes once per Session and again only after a change', () => {
    const entries: AgentRegistryEntry[] = [VALID]
    const publisher = createCatalogPublisher({ registry: registryOf(entries), workflowsDir: workflowsDir() })
    const session = {}
    const written: CatalogPayload[] = []
    const append = (catalog: CatalogPayload): void => { written.push(catalog) }

    publisher.ensure(session, append)
    publisher.ensure(session, append)
    expect(written).toHaveLength(1)

    entries.push({
      status: 'valid',
      origin: 'user',
      file: 'writer.yml',
      spec: { ...VALID.spec, id: 'writer', name: 'Writer' },
    })
    publisher.ensure(session, append)
    expect(written).toHaveLength(2)
    expect(written[1]?.agents.map((agent) => agent.id)).toEqual(['reviewer', 'writer'])
  })

  it('rebuilds only when the workflow source changes and skips a content-preserving touch', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-catalog-source-'))
    try {
      const publisher = createCatalogPublisher({ registry: registryOf([VALID]), workflowsDir: dir })
      const session = {}
      const written: CatalogPayload[] = []
      const append = (catalog: CatalogPayload): void => { written.push(catalog) }

      // Two calls with an unchanged directory publish once.
      publisher.ensure(session, append)
      publisher.ensure(session, append)
      expect(written).toHaveLength(1)

      // A real content change moves both signatures and appends again.
      writeFileSync(join(dir, 'release.yml'), RELEASE_YAML)
      publisher.ensure(session, append)
      expect(written).toHaveLength(2)
      expect(written[1]?.workflows.map((workflow) => workflow.id)).toEqual(['release'])

      // A touch moves mtime without changing the document: the source signature
      // refreshes, but the catalog content is identical and is not re-published.
      const later = new Date(Date.now() + 10_000)
      utimesSync(join(dir, 'release.yml'), later, later)
      publisher.ensure(session, append)
      expect(written).toHaveLength(2)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('tracks Sessions independently', () => {
    const publisher = createCatalogPublisher({ registry: registryOf([VALID]), workflowsDir: workflowsDir() })
    const written: CatalogPayload[] = []
    const append = (catalog: CatalogPayload): void => { written.push(catalog) }

    publisher.ensure({}, append)
    publisher.ensure({}, append)
    expect(written).toHaveLength(2)
  })

  it('moves the source fingerprint when a built-in workflow directory changes', () => {
    const builtInDir = workflowsDir()
    writeFileSync(join(builtInDir, 'shipped.yml'), SHIPPED_WORKFLOW_YAML)
    const deps = { registry: registryOf([VALID]), workflowsDir: workflowsDir(), builtInWorkflowsDir: builtInDir }
    const first = catalogSourceFingerprint(deps)
    writeFileSync(join(builtInDir, 'shipped.yml'), SHIPPED_WORKFLOW_YAML.replace('Shipped', 'Shipped v2'))
    expect(catalogSourceFingerprint(deps)).not.toBe(first)
  })

  it('refreshes a live built-in workflow source and republishes only on content change', () => {
    const builtInDir = workflowsDir()
    writeFileSync(join(builtInDir, 'shipped.yml'), SHIPPED_WORKFLOW_YAML)
    const errors: string[] = []
    const builtInWorkflows = createBuiltInWorkflowCatalog(builtInDir, {
      watch: false,
      onError: (message) => { errors.push(message) },
    })
    try {
      const publisher = createCatalogPublisher({
        registry: registryOf([VALID]),
        workflowsDir: workflowsDir(),
        builtInWorkflows,
      })
      const session = {}
      const written: CatalogPayload[] = []
      const append = (catalog: CatalogPayload): void => { written.push(catalog) }
      const names = () => written.at(-1)?.workflows.map((workflow) => workflow.name)

      publisher.ensure(session, append)
      expect(written).toHaveLength(1)
      expect(names()).toEqual(['Shipped'])

      writeFileSync(join(builtInDir, 'shipped.yml'), SHIPPED_WORKFLOW_YAML.replace('Shipped', 'Shipped v2'))
      publisher.ensure(session, append)
      expect(written).toHaveLength(2)
      expect(names()).toEqual(['Shipped v2'])

      writeFileSync(join(builtInDir, 'shipped.yml'), 'schemaVersion: 1\nid: broken\nname: Broken\n')
      publisher.ensure(session, append)
      expect(errors).toHaveLength(1)
      expect(written).toHaveLength(2)
      expect(names()).toEqual(['Shipped v2'])
    } finally {
      builtInWorkflows.dispose()
      rmSync(builtInDir, { recursive: true, force: true })
    }
  })
})

describe('catalog creation seeder', () => {
  /** One Session as the seeder sees it. */
  interface SeedSession {
    readonly id: string
  }

  /** A store holding the given Sessions and recording its flushes. */
  function storeOf(...sessions: SeedSession[]) {
    const flushed: string[] = []
    return {
      flushed,
      get: (id: string): SeedSession | undefined => sessions.find((session) => session.id === id),
      flush: async (session: SeedSession): Promise<void> => { flushed.push(session.id) },
    }
  }

  /** A seeder over one valid agent whose durable writes are recorded. */
  function setup(options: { carried?: boolean, live?: boolean, appendFails?: boolean } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-xl-build-catalog-seed-'))
    const session: SeedSession = { id: 'session-1' }
    const written: CatalogPayload[] = []
    const warnings: string[] = []
    const store = storeOf(...(options.live === false ? [] : [session]))
    const publisher = createCatalogPublisher({ registry: registryOf([VALID]), workflowsDir: dir })
    const seeder = createCatalogSeeder<SeedSession>({
      publisher,
      sessions: store,
      append: (target, catalog) => {
        if (options.appendFails) throw new Error('disk full')
        if (target === session) written.push(catalog)
      },
      carried: () => options.carried === true,
      sessionId: (target) => target.id,
      warn: (message) => { warnings.push(message) },
    })
    const cleanup = (): void => { rmSync(dir, { recursive: true, force: true }) }
    return { session, written, warnings, store, publisher, seeder, cleanup }
  }

  it('waits for the creation announcement to finish, then seeds and flushes the Session', async () => {
    const { session, written, store, seeder, cleanup } = setup()
    try {
      const pending = seeder(session)
      // Nothing is written while the synchronous `session/created` dispatch
      // still rejects appends.
      expect(written).toHaveLength(0)
      await pending
      expect(written).toHaveLength(1)
      expect(written[0]?.agents.map((agent) => agent.id)).toEqual(['reviewer'])
      expect(store.flushed).toEqual([session.id])
    } finally {
      cleanup()
    }
  })

  it('leaves a Session that already carries a catalog alone', async () => {
    const { session, written, store, seeder, cleanup } = setup({ carried: true })
    try {
      await seeder(session)
      expect(written).toHaveLength(0)
      expect(store.flushed).toHaveLength(0)
    } finally {
      cleanup()
    }
  })

  it('skips a Session that left the store before the seed ran', async () => {
    const { session, written, warnings, seeder, cleanup } = setup({ live: false })
    try {
      await seeder(session)
      expect(written).toHaveLength(0)
      expect(warnings).toHaveLength(0)
    } finally {
      cleanup()
    }
  })

  it('shares the publisher with the step-start seed, so the first step adds no duplicate', async () => {
    const { session, written, publisher, seeder, cleanup } = setup()
    try {
      await seeder(session)
      // The `agent/pre-step` seed for the same Session.
      publisher.ensure(session, (catalog) => { written.push(catalog) })
      expect(written).toHaveLength(1)
    } finally {
      cleanup()
    }
  })

  it('reports a failed seed without rejecting the listener', async () => {
    const { session, written, warnings, seeder, cleanup } = setup({ appendFails: true })
    try {
      await expect(seeder(session)).resolves.toBeUndefined()
      expect(written).toHaveLength(0)
      expect(warnings).toHaveLength(1)
      expect(warnings[0]).toContain('session-1')
      expect(warnings[0]).toContain('disk full')
    } finally {
      cleanup()
    }
  })
})
