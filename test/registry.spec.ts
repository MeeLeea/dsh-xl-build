import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createAgentRegistry } from '../src/host/agents/registry.ts'
import type { EffectScope } from '../src/host/agents/registry.ts'

/** Minimal effect scope: records disposers and runs them on `dispose`. */
function createScope(): { scope: EffectScope, dispose: () => void } {
  const disposers: (() => void)[] = []
  return {
    scope: {
      effect: (callback: () => () => void) => {
        const disposer = callback()
        disposers.push(disposer)
        return disposer
      },
    },
    dispose: () => {
      for (const disposer of disposers.splice(0)) disposer()
    },
  }
}

/** Poll until `predicate` holds so reload timing does not need fixed sleeps. */
async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error('waitFor timed out')
}

/** Create a fresh directory for one test's agent definitions. */
function createAgentsDir(): string {
  const dir = join(mkdtempSync(join(tmpdir(), 'dsh-xl-build-agents-')), 'agents')
  mkdirSync(dir, { recursive: true })
  return dir
}

const REVIEWER = {
  id: 'reviewer',
  name: 'Reviewer',
  description: 'Reviews a diff.',
  prompt: 'You review diffs.',
}

describe('agent registry', () => {
  it('loads yml, yaml, and json definitions and resolves by id', () => {
    const dir = createAgentsDir()
    writeFileSync(join(dir, 'reviewer.yml'), `id: reviewer\nname: Reviewer\ndescription: Reviews a diff.\nprompt: You review diffs.\n`)
    writeFileSync(join(dir, 'writer.yaml'), `id: writer\nname: Writer\ndescription: Writes docs.\nprompt: You write docs.\n`)
    writeFileSync(join(dir, 'tester.json'), JSON.stringify({ id: 'tester', name: 'Tester', description: 'Tests.', prompt: 'You test.' }))

    const { scope } = createScope()
    const registry = createAgentRegistry(scope, { agentsDir: dir })

    expect(registry.listAgents()).toHaveLength(3)
    expect(registry.resolveAgent('reviewer')?.readOnly).toBe(true)
    expect(registry.resolveAgent('writer')?.name).toBe('Writer')
    expect(registry.resolveAgent('tester')?.prompt).toBe('You test.')
    expect(registry.resolveAgent('missing')).toBeUndefined()
  })

  it('keeps a broken file isolated and reports its error', () => {
    const dir = createAgentsDir()
    writeFileSync(join(dir, 'good.yml'), `id: good\nname: Good\ndescription: Works.\nprompt: Work.\n`)
    writeFileSync(join(dir, 'bad.yaml'), `id: Bad_Name\nname: Bad\ndescription: Broken.\nprompt: Nope.\n`)

    const { scope } = createScope()
    const registry = createAgentRegistry(scope, { agentsDir: dir })

    expect(registry.resolveAgent('good')?.name).toBe('Good')
    const invalid = registry.listAgents().find((entry) => entry.status === 'invalid')
    expect(invalid).toBeDefined()
    expect(invalid?.file).toBe('bad.yaml')
    expect(invalid?.error).toContain('bad.yaml')
    expect(invalid?.error).toContain('id')
  })

  it('marks a duplicate id as invalid on the later file', async () => {
    const dir = createAgentsDir()
    writeFileSync(join(dir, 'a.yml'), `id: reviewer\nname: A\ndescription: First.\nprompt: First.\n`)
    writeFileSync(join(dir, 'b.yml'), `id: reviewer\nname: B\ndescription: Second.\nprompt: Second.\n`)

    const { scope } = createScope()
    const registry = createAgentRegistry(scope, { agentsDir: dir })

    expect(registry.resolveAgent('reviewer')?.name).toBe('A')
    const invalid = registry.listAgents().find((entry) => entry.status === 'invalid')
    expect(invalid?.file).toBe('b.yml')
    expect(invalid?.error).toContain('duplicate agent id')
  })

  it('reloads when a definition file is added or edited', async () => {
    const dir = createAgentsDir()
    const { scope } = createScope()
    const registry = createAgentRegistry(scope, { agentsDir: dir })
    expect(registry.listAgents()).toHaveLength(0)

    writeFileSync(join(dir, 'reviewer.yml'), `id: reviewer\nname: Reviewer\ndescription: Reviews a diff.\nprompt: You review diffs.\n`)
    await waitFor(() => registry.resolveAgent('reviewer') !== undefined)

    writeFileSync(join(dir, 'reviewer.yml'), `id: reviewer\nname: Reviewer v2\ndescription: Reviews a diff.\nprompt: You review diffs.\n`)
    await waitFor(() => registry.resolveAgent('reviewer')?.name === 'Reviewer v2')
  })

  it('stops reloading after the effect scope is disposed', async () => {
    const dir = createAgentsDir()
    const { scope, dispose } = createScope()
    const registry = createAgentRegistry(scope, { agentsDir: dir })
    dispose()

    writeFileSync(join(dir, 'late.yml'), `id: late\nname: Late\ndescription: Late.\nprompt: Late.\n`)
    await new Promise((resolve) => setTimeout(resolve, 400))
    expect(registry.resolveAgent('late')).toBeUndefined()
  })

  it('notifies onChange listeners on reload and stops after removal', async () => {
    const dir = createAgentsDir()
    const { scope } = createScope()
    const registry = createAgentRegistry(scope, { agentsDir: dir })
    let changes = 0
    const stop = registry.onChange(() => {
      changes += 1
    })

    writeFileSync(join(dir, 'reviewer.yml'), `id: reviewer\nname: Reviewer\ndescription: Reviews.\nprompt: You review.\n`)
    await waitFor(() => changes > 0)

    stop()
    const afterRemoval = changes
    writeFileSync(join(dir, 'reviewer.yml'), `id: reviewer\nname: Reviewer v2\ndescription: Reviews.\nprompt: You review.\n`)
    await waitFor(() => registry.resolveAgent('reviewer')?.name === 'Reviewer v2')
    expect(changes).toBe(afterRemoval)
  })

  it('marks entry origins and locates definition files across user and built-in directories', () => {
    const dir = createAgentsDir()
    const builtInDir = createAgentsDir()
    writeFileSync(join(dir, 'reviewer.yml'), `id: reviewer\nname: Reviewer\ndescription: Reviews a diff.\nprompt: You review diffs.\n`)
    writeFileSync(join(builtInDir, 'planner.yml'), `id: planner\nname: Planner\ndescription: Plans.\nprompt: You plan.\n`)

    const { scope } = createScope()
    const registry = createAgentRegistry(scope, { agentsDir: dir }, { dir: builtInDir })

    const entryOf = (id: string) => registry.listAgents().find((entry) => entry.status === 'valid' && entry.spec.id === id)
    expect(entryOf('reviewer')).toMatchObject({ origin: 'user', file: 'reviewer.yml' })
    expect(entryOf('planner')).toMatchObject({ origin: 'builtIn', file: 'planner.yml' })

    const reviewer = registry.locateAgent('reviewer')
    expect(reviewer?.origin).toBe('user')
    expect(reviewer?.file).toBe('reviewer.yml')
    expect(reviewer?.absolutePath).toBe(join(dir, 'reviewer.yml'))
    expect(reviewer?.size).toBeGreaterThan(0)
    const planner = registry.locateAgent('planner')
    expect(planner?.origin).toBe('builtIn')
    expect(planner?.absolutePath).toBe(join(builtInDir, 'planner.yml'))
    expect(registry.locateAgent('missing')).toBeUndefined()
  })

  it('reloads an edited built-in definition without a restart', async () => {
    const dir = createAgentsDir()
    const builtInDir = createAgentsDir()
    writeFileSync(join(builtInDir, 'planner.yml'), `id: planner\nname: Planner\ndescription: Plans.\nprompt: You plan.\n`)
    const { scope, dispose } = createScope()
    try {
      const registry = createAgentRegistry(scope, { agentsDir: dir }, { dir: builtInDir })
      expect(registry.resolveAgent('planner')?.name).toBe('Planner')

      writeFileSync(join(builtInDir, 'planner.yml'), `id: planner\nname: Planner v2\ndescription: Plans.\nprompt: You plan.\n`)
      await waitFor(() => registry.resolveAgent('planner')?.name === 'Planner v2')
    } finally {
      dispose()
    }
  })

  it('keeps the previous built-in snapshot on a broken edit and recovers', async () => {
    const dir = createAgentsDir()
    const builtInDir = createAgentsDir()
    writeFileSync(join(builtInDir, 'planner.yml'), `id: planner\nname: Planner\ndescription: Plans.\nprompt: You plan.\n`)
    const { scope, dispose } = createScope()
    const errors: string[] = []
    try {
      const registry = createAgentRegistry(scope, { agentsDir: dir }, { dir: builtInDir }, (message) => { errors.push(message) })
      writeFileSync(join(builtInDir, 'planner.yml'), `id: Bad_Name\nname: Broken\ndescription: Bad.\nprompt: Nope.\n`)
      await waitFor(() => errors.length > 0)
      expect(errors[0]).toContain('built-in agent')
      expect(registry.resolveAgent('planner')?.name).toBe('Planner')

      writeFileSync(join(builtInDir, 'planner.yml'), `id: planner\nname: Planner v2\ndescription: Plans.\nprompt: You plan.\n`)
      await waitFor(() => registry.resolveAgent('planner')?.name === 'Planner v2')
    } finally {
      dispose()
    }
  })

  it('fails loud when the initial built-in directory is broken', () => {
    const dir = createAgentsDir()
    const builtInDir = createAgentsDir()
    writeFileSync(join(builtInDir, 'planner.yml'), `id: Bad_Name\nname: Broken\ndescription: Bad.\nprompt: Nope.\n`)
    const { scope } = createScope()
    expect(() => createAgentRegistry(scope, { agentsDir: dir }, { dir: builtInDir }))
      .toThrow('built-in agent definition is invalid')
  })
})
