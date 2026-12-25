import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { runWorkflowCommand } from '../src/host/commands/workflow.ts'
import type { WorkflowRunRuntime } from '../src/host/workflow/contracts.ts'
import { parseWorkflowText } from '../src/host/workflow/loaders.ts'
import { validateWorkflow } from '../src/host/workflow/validate.ts'
import {
  BUILT_IN_WORKFLOW_MARKER,
  createBuiltInWorkflowCatalog,
  loadMergedWorkflowCatalog,
  readBuiltInWorkflowCatalog,
  resolveBuiltInWorkflowsDir,
} from '../src/host/workflow/builtins.ts'

/** A fresh directory for one test's workflow files. */
function workflowsDir(): string {
  return mkdtempSync(join(tmpdir(), 'dsh-xl-build-workflows-'))
}

/** Poll until `predicate` holds so watcher timing does not need fixed sleeps. */
async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error('waitFor timed out')
}

/** Write one workflow document file and return its directory. */
function writeWorkflow(fileName: string, lines: readonly string[]): string {
  const dir = workflowsDir()
  writeFileSync(join(dir, fileName), lines.join('\n'))
  return dir
}

const SHIPPED_YAML = [
  'schemaVersion: 1',
  'id: shipped',
  'name: Shipped',
  'entry: start',
  'nodes:',
  '  - kind: input',
  '    id: start',
  '    params:',
  '      - name: version',
  '        required: true',
  '  - kind: output',
  '    id: done',
  '    value: "{{input.version}}"',
  'edges:',
  '  - id: e1',
  '    from: start',
  '    to: done',
  '    kind: flow',
].join('\n')

const SHIPPED_V2_YAML = SHIPPED_YAML.replace('name: Shipped', 'name: Shipped v2')

const USER_SHADOW_YAML = SHIPPED_YAML
  .replace('id: shipped', 'id: shipped')
  .replace('name: Shipped', 'name: User override')

describe('shipped workflow documents', () => {
  it('ships cmodel-chip-pipeline as a valid document with only requirement required', () => {
    const here = dirname(fileURLToPath(import.meta.url))
    const shipped = readFileSync(join(here, '..', 'workflow', 'cmodel-chip-pipeline.yml'), 'utf8')
    const document = parseWorkflowText(shipped, 'cmodel-chip-pipeline.yml')
    // validateWorkflow folds in the graph rules (V5-V17), so this covers
    // reachability, loops, and template references too.
    expect(validateWorkflow(document)).toEqual([])
    const requirement = document.nodes.find((node) => node.kind === 'input')?.params ?? []
    expect(requirement).toEqual([{ name: 'requirement', required: true }])
  })

  it('ships rtl-chip-pipeline as a valid document with only requirement required', () => {
    const here = dirname(fileURLToPath(import.meta.url))
    const shipped = readFileSync(join(here, '..', 'workflow', 'rtl-chip-pipeline.yml'), 'utf8')
    const document = parseWorkflowText(shipped, 'rtl-chip-pipeline.yml')
    expect(validateWorkflow(document)).toEqual([])
    const requirement = document.nodes.find((node) => node.kind === 'input')?.params ?? []
    expect(requirement).toEqual([{ name: 'requirement', required: true }])
  })
})

/** A runtime stub recording every startRun call. */
function recordingRuntime(): { runtime: WorkflowRunRuntime, calls: { id: string, name: string }[] } {
  const calls: { id: string, name: string }[] = []
  return {
    calls,
    runtime: {
      startRun: async ({ document }) => {
        calls.push({ id: document.id, name: document.name })
        return { runId: 'run-1' }
      },
    },
  }
}

const INITIATOR = { id: 'initiator-1', followup: () => {} } as Agent

describe('resolveBuiltInWorkflowsDir', () => {
  it('locates the shipped workflow directory of this package', () => {
    const dir = resolveBuiltInWorkflowsDir()
    expect(dir).toBeDefined()
    expect(basename(dir!)).toBe('workflow')
    expect(join(dir!, BUILT_IN_WORKFLOW_MARKER)).toMatch(/xl-build-pipeline\.yml$/)
  })
})

describe('readBuiltInWorkflowCatalog', () => {
  it('accepts the shipped directory as all valid', () => {
    const dir = resolveBuiltInWorkflowsDir()
    expect(dir).toBeDefined()
    const entries = readBuiltInWorkflowCatalog(dir!)
    expect(entries.length).toBeGreaterThan(0)
    expect(entries.every((entry) => entry.status === 'valid')).toBe(true)
  })

  it('throws when a shipped file fails to parse', () => {
    const dir = writeWorkflow('broken.yml', ['schemaVersion: 1', 'id: broken'])
    expect(() => readBuiltInWorkflowCatalog(dir)).toThrow('broken built-in workflow definitions')
  })
})

describe('createBuiltInWorkflowCatalog', () => {
  it('replaces the snapshot when a refresh sees an edited document', () => {
    const dir = writeWorkflow('shipped.yml', SHIPPED_YAML.split('\n'))
    const source = createBuiltInWorkflowCatalog(dir, { watch: false })
    try {
      const before = source.signature()
      const names = () => source.current().flatMap((entry) => entry.status === 'valid' ? [entry.document.name] : [])
      expect(names()).toEqual(['Shipped'])

      writeFileSync(join(dir, 'shipped.yml'), SHIPPED_V2_YAML)
      expect(source.refresh()).toBe(true)
      expect(source.signature()).not.toBe(before)
      expect(names()).toEqual(['Shipped v2'])
      expect(source.refresh()).toBe(false)
    } finally {
      source.dispose()
    }
  })

  it('keeps the previous snapshot on a broken edit, reports once, and recovers', () => {
    const dir = writeWorkflow('shipped.yml', SHIPPED_YAML.split('\n'))
    const errors: string[] = []
    const source = createBuiltInWorkflowCatalog(dir, {
      watch: false,
      onError: (message) => { errors.push(message) },
    })
    try {
      const names = () => source.current().flatMap((entry) => entry.status === 'valid' ? [entry.document.name] : [])
      writeFileSync(join(dir, 'shipped.yml'), 'schemaVersion: 1\nid: broken\nname: Broken\n')
      expect(source.refresh()).toBe(false)
      expect(source.refresh()).toBe(false)
      expect(errors).toHaveLength(1)
      expect(errors[0]).toContain('kept the previous snapshot')
      expect(names()).toEqual(['Shipped'])

      writeFileSync(join(dir, 'shipped.yml'), SHIPPED_V2_YAML)
      expect(source.refresh()).toBe(true)
      expect(names()).toEqual(['Shipped v2'])
    } finally {
      source.dispose()
    }
  })

  it('fails the initial load when a shipped file is broken', () => {
    const dir = writeWorkflow('broken.yml', ['schemaVersion: 1', 'id: broken'])
    expect(() => createBuiltInWorkflowCatalog(dir, { watch: false })).toThrow('broken built-in workflow definitions')
  })

  it('watches the directory and refreshes after an edit', async () => {
    const dir = writeWorkflow('shipped.yml', SHIPPED_YAML.split('\n'))
    const source = createBuiltInWorkflowCatalog(dir, { debounceMs: 20 })
    try {
      writeFileSync(join(dir, 'shipped.yml'), SHIPPED_V2_YAML)
      await waitFor(() => source.current().some((entry) => entry.status === 'valid' && entry.document.name === 'Shipped v2'))
    } finally {
      source.dispose()
    }
  })
})

describe('loadMergedWorkflowCatalog', () => {
  it('merges shipped documents under the user catalog', () => {
    const userDir = writeWorkflow('release.yml', [
      'schemaVersion: 1',
      'id: release',
      'name: Release',
      'entry: start',
      'nodes:',
      '  - kind: output',
      '    id: start',
      '    value: "x"',
      'edges: []',
    ])
    const builtInDir = writeWorkflow('shipped.yml', SHIPPED_YAML.split('\n'))

    const { entries, builtInIds } = loadMergedWorkflowCatalog(userDir, builtInDir)
    expect(entries.map((entry) => entry.status === 'valid' ? entry.document.id : entry.file))
      .toEqual(['release', 'shipped'])
    expect([...builtInIds]).toEqual(['shipped'])
  })

  it('shadows a shipped id with a valid user document', () => {
    const userDir = writeWorkflow('override.yml', USER_SHADOW_YAML.split('\n'))
    const builtInDir = writeWorkflow('shipped.yml', SHIPPED_YAML.split('\n'))

    const { entries, builtInIds } = loadMergedWorkflowCatalog(userDir, builtInDir)
    const ids = entries.flatMap((entry) => entry.status === 'valid' ? [entry.document.id] : [])
    expect(ids).toEqual(['shipped'])
    expect(entries[0]?.status === 'valid' && entries[0].document.name).toBe('User override')
    expect(builtInIds.size).toBe(0)
  })

  it('collapses shipped duplicate ids to the first file in name order', () => {
    const userDir = workflowsDir()
    mkdirSync(userDir, { recursive: true })
    const builtInDir = writeWorkflow('dup.json', [JSON.stringify({
      schemaVersion: 1,
      id: 'shipped',
      name: 'JSON twin',
      entry: 'start',
      nodes: [{ kind: 'note', id: 'start', text: 'x' }],
      edges: [],
    })])
    writeFileSync(join(builtInDir, 'zdup.yml'), SHIPPED_YAML)

    const { entries } = loadMergedWorkflowCatalog(userDir, builtInDir)
    const shipped = entries.filter((entry) => entry.status === 'valid' && entry.document.id === 'shipped')
    expect(shipped).toHaveLength(1)
    expect(shipped[0]?.status === 'valid' && shipped[0].document.name).toBe('JSON twin')
  })
})

describe('workflow command with a built-in catalog', () => {
  it('runs a shipped workflow without a user document', async () => {
    const { runtime, calls } = recordingRuntime()
    const result = await runWorkflowCommand('run shipped "2.0"', {
      workflowsDir: workflowsDir(),
      builtInWorkflowsDir: writeWorkflow('shipped.yml', SHIPPED_YAML.split('\n')),
      runtime,
    }, INITIATOR)
    expect(result).toEqual({ kind: 'success', text: 'started run run-1 for shipped' })
    expect(calls).toEqual([{ id: 'shipped', name: 'Shipped' }])
  })

  it('prefers a user document over the shipped one with the same id', async () => {
    const { runtime, calls } = recordingRuntime()
    const result = await runWorkflowCommand('run shipped --input version=2', {
      workflowsDir: writeWorkflow('override.yml', USER_SHADOW_YAML.split('\n')),
      builtInWorkflowsDir: writeWorkflow('shipped.yml', SHIPPED_YAML.split('\n')),
      runtime,
    }, INITIATOR)
    expect(result.kind).toBe('success')
    expect(calls[0]?.name).toBe('User override')
  })

  it('marks shipped entries in the listing and hides shadowed ones', async () => {
    const builtInDir = writeWorkflow('shipped.yml', SHIPPED_YAML.split('\n'))

    const plain = await runWorkflowCommand('list', { workflowsDir: workflowsDir(), builtInWorkflowsDir: builtInDir })
    expect(plain.text).toContain('- shipped: Shipped (2 nodes, 1 edges) (builtin)')

    const shadowed = await runWorkflowCommand('list', {
      workflowsDir: writeWorkflow('override.yml', USER_SHADOW_YAML.split('\n')),
      builtInWorkflowsDir: builtInDir,
    })
    expect(shadowed.text).toContain('- shipped: User override (2 nodes, 1 edges)')
    expect(shadowed.text).not.toContain('(builtin)')
  })

  it('refreshes a live shipped catalog when the command runs', async () => {
    const { runtime, calls } = recordingRuntime()
    const builtInDir = writeWorkflow('shipped.yml', SHIPPED_YAML.split('\n'))
    const source = createBuiltInWorkflowCatalog(builtInDir, { watch: false })
    try {
      const options = { workflowsDir: workflowsDir(), builtInWorkflows: source, runtime }
      const first = await runWorkflowCommand('run shipped --input version=2', options, INITIATOR)
      expect(first.kind).toBe('success')
      writeFileSync(join(builtInDir, 'shipped.yml'), SHIPPED_V2_YAML)
      const second = await runWorkflowCommand('run shipped --input version=2', options, INITIATOR)
      expect(second.kind).toBe('success')
      expect(calls.map((call) => call.name)).toEqual(['Shipped', 'Shipped v2'])
    } finally {
      source.dispose()
    }
  })

  it('exports a shipped workflow and names the shipped catalog on a miss', async () => {
    const builtInDir = writeWorkflow('shipped.yml', SHIPPED_YAML.split('\n'))

    const exported = await runWorkflowCommand('export shipped --mermaid', {
      workflowsDir: workflowsDir(),
      builtInWorkflowsDir: builtInDir,
    })
    expect(exported.kind).toBe('success')
    expect(exported.text).toContain('flowchart TD')

    const missing = await runWorkflowCommand('run ghost', {
      workflowsDir: workflowsDir(),
      builtInWorkflowsDir: builtInDir,
      runtime: { startRun: async () => ({ runId: 'unused' }) },
    }, INITIATOR)
    expect(missing).toMatchObject({ kind: 'error', text: expect.stringContaining('or shipped with the plugin') })
  })
})
