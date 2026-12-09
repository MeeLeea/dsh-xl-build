/**
 * Unit tests for the run artifact store's declared-artifact scanning: the
 * pre-run baseline that keeps a node's declarations to the files its own
 * execution created or rewrote, and the unbounded fallback.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createRunArtifactStore } from '../src/host/workflow/artifact-store.ts'

/** A persistence-free store over a fresh temp cwd: scanning is read-only. */
function storeOver(cwd: string): ReturnType<typeof createRunArtifactStore> {
  return createRunArtifactStore({ runsDir: '', runId: 'run-scan', persistRuns: false, sessionId: 'sess-1', cwd })
}

/** Age a file's mtime a day into the past, like `cp -p` or Copy-Item. */
function ageFile(absPath: string): void {
  const past = new Date(Date.now() - 86_400_000)
  utimesSync(absPath, past, past)
}

/** A persisted store over a fresh runs directory: outputs land on disk. */
function persistedStore(runsDir: string, runId: string): ReturnType<typeof createRunArtifactStore> {
  return createRunArtifactStore({ runsDir, runId, persistRuns: true, sessionId: 'sess-1', cwd: undefined })
}

describe('createRunArtifactStore node output persistence', () => {
  it('round-trips one node output through outputs/<nodeId>.json', () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-store-'))
    const store = persistedStore(runsDir, 'run-out')

    store.saveNodeOutput('n1', { answer: 42, nested: ['a', 'b'] })
    store.saveNodeOutput('n2', 'plain text')
    // An absent output persists as the explicit null the digest contract uses.
    store.saveNodeOutput('n3', undefined)

    expect(store.readNodeOutput('n1')).toEqual({ answer: 42, nested: ['a', 'b'] })
    expect(store.readNodeOutput('n2')).toBe('plain text')
    expect(store.readNodeOutput('n3')).toBeNull()
    expect(store.readNodeOutput('never-written')).toBeUndefined()

    // The wrapper envelope is stable for the retry loader's digest check.
    const raw = JSON.parse(readFileSync(join(runsDir, 'run-out', 'outputs', 'n1.json'), 'utf8'))
    expect(raw).toEqual({ version: 1, output: { answer: 42, nested: ['a', 'b'] } })
  })

  it('returns undefined for a torn output file instead of throwing', () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-store-'))
    const store = persistedStore(runsDir, 'run-torn')
    mkdirSync(join(runsDir, 'run-torn', 'outputs'), { recursive: true })
    writeFileSync(join(runsDir, 'run-torn', 'outputs', 'n1.json'), '{"version": 1, "outp')
    writeFileSync(join(runsDir, 'run-torn', 'outputs', 'n2.json'), '"just a string"')
    writeFileSync(join(runsDir, 'run-torn', 'outputs', 'n3.json'), '{"noversion": true}')

    expect(store.readNodeOutput('n1')).toBeUndefined()
    expect(store.readNodeOutput('n2')).toBeUndefined()
    expect(store.readNodeOutput('n3')).toBeUndefined()
  })

  it('is a silent no-op without run persistence', () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-store-'))
    const store = storeOver(runsDir)
    store.saveNodeOutput('n1', 'value')
    expect(store.readNodeOutput('n1')).toBeUndefined()
    expect(existsSync(join(runsDir, 'run-scan', 'outputs'))).toBe(false)
  })
})

describe('createRunArtifactStore.scanArtifacts', () => {
  it('resolves patterns to references without a baseline', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'dsh-xl-store-'))
    mkdirSync(join(cwd, 'doc'))
    writeFileSync(join(cwd, 'doc', 'a.md'), 'a')
    ageFile(join(cwd, 'doc', 'a.md'))
    writeFileSync(join(cwd, 'doc', 'b.md'), 'bb')

    const refs = await storeOver(cwd).scanArtifacts('n1', ['doc/*.md'])
    expect(refs.map((ref) => ref.id)).toEqual(['doc/a.md', 'doc/b.md'])
    expect(refs[1]).toMatchObject({ nodeId: 'n1', kind: 'file', title: 'b.md', bytes: 2 })
    expect(refs[1]?.path).toBe('dsh-resource://file/session/sess-1/doc/b.md')
  })

  it('keeps only files created or rewritten after the baseline snapshot', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'dsh-xl-store-'))
    mkdirSync(join(cwd, 'doc'))
    writeFileSync(join(cwd, 'doc', 'untouched.md'), 'before')
    writeFileSync(join(cwd, 'doc', 'rewritten.md'), 'before')
    const store = storeOver(cwd)
    const baseline = await store.snapshotArtifacts(['doc/*.md'])

    // The node's own writes: one new file and one rewrite of a left file.
    writeFileSync(join(cwd, 'doc', 'fresh.md'), 'new')
    writeFileSync(join(cwd, 'doc', 'rewritten.md'), 'rewritten content')

    const refs = await store.scanArtifacts('n1', ['doc/*.md'], baseline)
    expect(refs.map((ref) => ref.id)).toEqual(['doc/fresh.md', 'doc/rewritten.md'])
  })

  it('keeps a copied-in file even when its preserved mtime predates the snapshot', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'dsh-xl-store-'))
    mkdirSync(join(cwd, 'doc'))
    const store = storeOver(cwd)
    const baseline = await store.snapshotArtifacts(['doc/*.md'])

    // The copy happens after the snapshot but carries the source's old mtime,
    // the way Copy-Item / `cp -p` preserve timestamps.
    const copied = join(cwd, 'doc', 'copied.md')
    writeFileSync(copied, 'copied')
    ageFile(copied)

    const refs = await store.scanArtifacts('n1', ['doc/*.md'], baseline)
    expect(refs.map((ref) => ref.id)).toEqual(['doc/copied.md'])
  })

  it('returns nothing without patterns or a cwd', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'dsh-xl-store-'))
    writeFileSync(join(cwd, 'a.md'), 'a')
    const store = storeOver(cwd)
    expect(await store.snapshotArtifacts([])).toEqual(new Map())
    expect(await store.scanArtifacts('n1', [])).toEqual([])
    const rootless = createRunArtifactStore({ runsDir: '', runId: 'r', persistRuns: false, sessionId: 's', cwd: undefined })
    expect(await rootless.snapshotArtifacts(['*.md'])).toEqual(new Map())
    expect(await rootless.scanArtifacts('n1', ['*.md'])).toEqual([])
  })
})
