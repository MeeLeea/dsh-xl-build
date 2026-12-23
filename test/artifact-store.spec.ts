/**
 * Unit tests for the run artifact store's declared-artifact scanning: the
 * pre-run baseline that keeps a node's declarations to the files its own
 * execution created or rewrote, and the unbounded fallback.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { HandoffFile } from '../src/host/events.ts'
import { createRunArtifactStore } from '../src/host/workflow/artifact-store.ts'
import { readNodeOutputFile } from '../src/host/workflow/node-output.ts'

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

    expect(readNodeOutputFile(runsDir, 'run-out', 'n1')).toEqual({ answer: 42, nested: ['a', 'b'] })
    expect(readNodeOutputFile(runsDir, 'run-out', 'n2')).toBe('plain text')
    expect(readNodeOutputFile(runsDir, 'run-out', 'n3')).toBeNull()
    expect(readNodeOutputFile(runsDir, 'run-out', 'never-written')).toBeUndefined()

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

    expect(readNodeOutputFile(runsDir, 'run-torn', 'n1')).toBeUndefined()
    expect(readNodeOutputFile(runsDir, 'run-torn', 'n2')).toBeUndefined()
    expect(readNodeOutputFile(runsDir, 'run-torn', 'n3')).toBeUndefined()
  })

  it('is a silent no-op without run persistence', () => {
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-store-'))
    const store = storeOver(runsDir)
    store.saveNodeOutput('n1', 'value')
    expect(readNodeOutputFile(runsDir, 'run-scan', 'n1')).toBeUndefined()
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
    expect(refs[1]?.path).toBe(`dsh-resource://file/session/sess-1/${cwd.replace(/\\/g, '/')}/doc/b.md`)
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

/** Policy one handoff store test applies over a fresh runs directory and cwd. */
interface HandoffPolicy {
  readonly handoff: 'reference' | 'copy'
  readonly persistRuns?: boolean
  readonly artifactMaxBytes?: number
  readonly artifactMaxTotalBytes?: number
  readonly artifactAttemptHistory?: number
}

/** A handoff-configured store over a fresh runs directory. */
function handoffStore(cwd: string, runsDir: string, runId: string, policy: HandoffPolicy): ReturnType<typeof createRunArtifactStore> {
  return createRunArtifactStore({
    runsDir,
    runId,
    persistRuns: policy.persistRuns ?? true,
    sessionId: 'sess-1',
    cwd,
    handoff: policy.handoff,
    ...(policy.artifactMaxBytes !== undefined ? { artifactMaxBytes: policy.artifactMaxBytes } : {}),
    ...(policy.artifactMaxTotalBytes !== undefined ? { artifactMaxTotalBytes: policy.artifactMaxTotalBytes } : {}),
    ...(policy.artifactAttemptHistory !== undefined ? { artifactAttemptHistory: policy.artifactAttemptHistory } : {}),
  })
}

/** SHA-256 of a UTF-8 text fixture. */
function sha256Of(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

describe('createRunArtifactStore.scanDeclared', () => {
  it('records the digest, role, and declaration metadata in reference mode', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'dsh-xl-store-'))
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-store-'))
    mkdirSync(join(cwd, 'doc'))
    const store = handoffStore(cwd, runsDir, 'run-hand', { handoff: 'reference' })
    const baseline = await store.snapshotArtifacts(['doc/*.md'])
    writeFileSync(join(cwd, 'doc', 'design.md'), '# design')

    const scan = await store.scanDeclared('worker', [
      { glob: 'doc/*.md', title: 'Design', summary: 'read first', role: 'handoff' },
    ], baseline)
    expect(scan.refs.map((ref) => ref.id)).toEqual(['doc/design.md'])
    expect(scan.refs[0]).toMatchObject({ nodeId: 'worker', role: 'handoff', title: 'Design', bytes: 8 })
    expect(scan.handoff).toEqual([{
      path: 'doc/design.md',
      title: 'Design',
      summary: 'read first',
      role: 'handoff',
      copied: false,
      bytes: 8,
      sha256: sha256Of('# design'),
    }])
  })

  it('keeps the legacy reference-only scan when handoff is off', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'dsh-xl-store-'))
    mkdirSync(join(cwd, 'doc'))
    writeFileSync(join(cwd, 'doc', 'untouched.md'), 'before')
    const store = storeOver(cwd)
    const baseline = await store.snapshotArtifacts(['doc/*.md'])
    writeFileSync(join(cwd, 'doc', 'fresh.md'), 'fresh')

    const scan = await store.scanDeclared('n1', [{ glob: 'doc/*.md', role: 'handoff' }], baseline)
    expect(scan.refs.map((ref) => ref.id)).toEqual(['doc/fresh.md'])
    expect(scan.refs[0]?.role).toBeUndefined()
    expect(scan.handoff).toEqual([])
  })

  it('copies handoff files under copy mode and records their storedPath', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'dsh-xl-store-'))
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-store-'))
    mkdirSync(join(cwd, 'doc'))
    const store = handoffStore(cwd, runsDir, 'run-copy', { handoff: 'copy' })
    const baseline = await store.snapshotArtifacts(['doc/*.md'])
    writeFileSync(join(cwd, 'doc', 'design.md'), '# design')

    const scan = await store.scanDeclared('worker', [{ glob: 'doc/*.md', role: 'handoff' }], baseline)
    expect(scan.handoff[0]).toMatchObject({ copied: true, storedPath: 'nodes/worker/files/doc/design.md' })
    expect(readFileSync(join(runsDir, 'run-copy', 'nodes', 'worker', 'files', 'doc', 'design.md'), 'utf8')).toBe('# design')
  })

  it('degrades an oversized file to a reference without failing the scan', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'dsh-xl-store-'))
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-store-'))
    mkdirSync(join(cwd, 'doc'))
    const store = handoffStore(cwd, runsDir, 'run-cap', { handoff: 'copy', artifactMaxBytes: 4 })
    writeFileSync(join(cwd, 'doc', 'design.md'), '# design')

    const scan = await store.scanDeclared('worker', [{ glob: 'doc/*.md', role: 'handoff' }], undefined)
    expect(scan.handoff[0]).toMatchObject({ copied: false, sha256: sha256Of('# design') })
    expect(scan.handoff[0]?.storedPath).toBeUndefined()
    expect(existsSync(join(runsDir, 'run-cap', 'nodes'))).toBe(false)
  })

  it('degrades a file that would exceed the per-node total to a reference', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'dsh-xl-store-'))
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-store-'))
    mkdirSync(join(cwd, 'doc'))
    const store = handoffStore(cwd, runsDir, 'run-total', { handoff: 'copy', artifactMaxTotalBytes: 10 })
    writeFileSync(join(cwd, 'doc', 'a.md'), '# design')
    writeFileSync(join(cwd, 'doc', 'b.md'), '# design')

    const scan = await store.scanDeclared('worker', [
      { glob: 'doc/a.md', role: 'handoff' },
      { glob: 'doc/b.md', role: 'handoff' },
    ], undefined)
    expect(scan.handoff.map((file) => file.copied)).toEqual([true, false])
    expect(scan.handoff[0]?.storedPath).toBe('nodes/worker/files/doc/a.md')
    expect(existsSync(join(runsDir, 'run-total', 'nodes', 'worker', 'files', 'doc', 'b.md'))).toBe(false)
  })

  it('keeps manifests and the index in memory only without persistence', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'dsh-xl-store-'))
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-store-'))
    mkdirSync(join(cwd, 'doc'))
    writeFileSync(join(cwd, 'doc', 'design.md'), '# design')
    const store = handoffStore(cwd, runsDir, 'run-mem', { handoff: 'reference', persistRuns: false })

    const scan = await store.scanDeclared('worker', [{ glob: 'doc/*.md', role: 'handoff' }], undefined)
    await store.writeNodeManifest({ nodeId: 'worker', round: 1, attempt: 1, summary: 'done', files: scan.handoff })
    expect(store.artifactIndex()).toEqual([{
      nodeId: 'worker',
      summary: 'done',
      files: [{ path: 'doc/design.md', bytes: 8, sha256: sha256Of('# design'), role: 'handoff' }],
    }])
    expect(existsSync(join(runsDir, 'run-mem', 'nodes'))).toBe(false)
    expect(existsSync(join(runsDir, 'run-mem', 'manifest.json'))).toBe(false)

    const copyStore = handoffStore(cwd, runsDir, 'run-mem-copy', { handoff: 'copy', persistRuns: false })
    const copyScan = await copyStore.scanDeclared('worker', [{ glob: 'doc/*.md', role: 'handoff' }], undefined)
    expect(copyScan.handoff[0]).toMatchObject({ copied: false })
    expect(copyScan.handoff[0]?.storedPath).toBeUndefined()
  })
})

describe('createRunArtifactStore handoff manifests', () => {
  /** One handoff manifest entry with an explicit digest. */
  const file = (sha256: string): HandoffFile => ({ path: 'doc/x.md', bytes: 1, sha256, role: 'handoff', copied: false })

  /** Whether this host may create symlinks (Windows needs developer mode or admin). */
  const symlinkSupported = (() => {
    try {
      const dir = mkdtempSync(join(tmpdir(), 'dsh-xl-sym-'))
      const link = join(dir, 'link')
      symlinkSync(dir, link, 'dir')
      unlinkSync(link)
      rmSync(dir, { recursive: true, force: true })
      return true
    } catch {
      return false
    }
  })()

  it('writes the node manifest, its attempt history, and the merged run index', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'dsh-xl-store-'))
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-store-'))
    const store = handoffStore(cwd, runsDir, 'run-manifest', { handoff: 'reference' })

    await store.writeNodeManifest({ nodeId: 'a', round: 1, attempt: 1, summary: 'A done', files: [file('aa')] })
    await store.writeNodeManifest({ nodeId: 'b', round: 1, attempt: 1, files: [file('bb')] })

    const nodeManifest = JSON.parse(readFileSync(join(runsDir, 'run-manifest', 'nodes', 'a', 'manifest.json'), 'utf8')) as Record<string, unknown>
    expect(nodeManifest).toMatchObject({ version: 1, runId: 'run-manifest', nodeId: 'a', round: 1, attempt: 1, summary: 'A done' })
    expect(existsSync(join(runsDir, 'run-manifest', 'nodes', 'a', 'attempts', '1-1', 'manifest.json'))).toBe(true)

    // Last completed node wins the shared path and records what it replaced.
    const runManifest = JSON.parse(readFileSync(join(runsDir, 'run-manifest', 'manifest.json'), 'utf8')) as { files: unknown[] }
    expect(runManifest.files).toEqual([{
      path: 'doc/x.md', bytes: 1, sha256: 'bb', role: 'handoff', copied: false, nodeId: 'b', supersededBy: ['a'],
    }])
    expect(store.artifactIndex().map((entry) => entry.nodeId)).toEqual(['a', 'b'])

    // An in-place entry stays in the node manifest without entering the run index.
    await store.writeNodeManifest({
      nodeId: 'c',
      round: 1,
      attempt: 1,
      files: [{ path: 'doc/y.md', bytes: 1, sha256: 'cc', role: 'inplace', copied: false }],
    })
    const after = JSON.parse(readFileSync(join(runsDir, 'run-manifest', 'manifest.json'), 'utf8')) as { files: unknown[] }
    expect(after.files).toHaveLength(1)
    expect(store.artifactIndex().find((entry) => entry.nodeId === 'c')?.files[0]?.role).toBe('inplace')
  })

  it('keeps only the newest attempt manifests when history is capped', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'dsh-xl-store-'))
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-store-'))
    const store = handoffStore(cwd, runsDir, 'run-attempts', { handoff: 'reference', artifactAttemptHistory: 1 })

    await store.writeNodeManifest({ nodeId: 'a', round: 1, attempt: 1, files: [file('aa')] })
    await store.writeNodeManifest({ nodeId: 'a', round: 1, attempt: 2, files: [file('aa')] })

    expect(readdirSync(join(runsDir, 'run-attempts', 'nodes', 'a', 'attempts'))).toEqual(['1-2'])
  })

  it('skips the disk write when a rewrite carries the same settle', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'dsh-xl-store-'))
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-store-'))
    const store = handoffStore(cwd, runsDir, 'run-skip', { handoff: 'reference' })
    const manifestPath = join(runsDir, 'run-skip', 'nodes', 'a', 'manifest.json')

    await store.writeNodeManifest({ nodeId: 'a', round: 2, attempt: 3, summary: 'S', files: [file('aa')] })
    const before = readFileSync(manifestPath, 'utf8')

    // The retry rewrite serializes a fresh `generatedAt`; the settle is
    // otherwise identical, so the on-disk manifest stays untouched.
    await store.writeNodeManifest({ nodeId: 'a', round: 2, attempt: 3, summary: 'S', files: [file('aa')] })
    expect(readFileSync(manifestPath, 'utf8')).toBe(before)
    expect(store.artifactIndex().find((entry) => entry.nodeId === 'a')?.files[0]?.sha256).toBe('aa')

    // A changed settle rewrites the manifest with the new content.
    await store.writeNodeManifest({ nodeId: 'a', round: 2, attempt: 3, files: [file('bb')] })
    const after = JSON.parse(readFileSync(manifestPath, 'utf8')) as { summary?: string, files: { sha256: string }[] }
    expect(after.summary).toBeUndefined()
    expect(after.files[0]?.sha256).toBe('bb')
  })

  it.skipIf(!symlinkSupported)('degrades a copy source that is a symlink out of the origin to a reference', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'dsh-xl-store-'))
    const outside = mkdtempSync(join(tmpdir(), 'dsh-xl-outside-'))
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-store-'))
    const outsideFile = join(outside, 'report.md')
    writeFileSync(outsideFile, 'written outside the origin')
    mkdirSync(join(cwd, 'doc'), { recursive: true })
    symlinkSync(outsideFile, join(cwd, 'doc', 'linked.md'), 'file')

    const store = handoffStore(cwd, runsDir, 'run-symlink', { handoff: 'copy' })
    const baseline = await store.snapshotArtifacts(['doc/*.md'])
    const scan = await store.scanDeclared('worker', [{ glob: 'doc/*.md', role: 'handoff' }], baseline)
    expect(scan.handoff[0]).toMatchObject({ path: 'doc/linked.md', copied: false })
    expect(scan.handoff[0]?.storedPath).toBeUndefined()
    expect(existsSync(join(runsDir, 'run-symlink', 'nodes', 'worker', 'files'))).toBe(false)
  })

  it('excludes missing entries from the index but keeps them in the manifest', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'dsh-xl-store-'))
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-store-'))
    const store = handoffStore(cwd, runsDir, 'run-missing', { handoff: 'reference' })

    await store.writeNodeManifest({
      nodeId: 'n',
      round: 1,
      attempt: 1,
      files: [
        { path: 'gone.md', bytes: 0, sha256: '', role: 'handoff', copied: false, missing: true },
        { path: 'ok.md', bytes: 2, sha256: 'zz', role: 'handoff', copied: false },
      ],
    })
    expect(store.artifactIndex()[0]?.files.map((entry) => entry.path)).toEqual(['ok.md'])
    const onDisk = JSON.parse(readFileSync(join(runsDir, 'run-missing', 'nodes', 'n', 'manifest.json'), 'utf8')) as { files: unknown[] }
    expect(onDisk.files).toHaveLength(2)
  })

  it('normalizes a platform-spelled manifest path to forward slashes', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'dsh-xl-store-'))
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-store-'))
    const store = handoffStore(cwd, runsDir, 'run-sep', { handoff: 'reference' })

    // `join` spells the path with the platform separator: backslashes on
    // Windows, forward slashes elsewhere. The manifest and index always read `/`.
    const platformPath = join('doc', 'design.md')
    const platformStored = join('nodes', 'worker', 'files', 'doc', 'design.md')
    await store.writeNodeManifest({
      nodeId: 'worker',
      round: 1,
      attempt: 1,
      files: [{ path: platformPath, storedPath: platformStored, bytes: 1, sha256: 'aa', role: 'handoff', copied: true }],
    })
    expect(store.artifactIndex()[0]?.files[0]).toMatchObject({
      path: 'doc/design.md',
      storedPath: 'nodes/worker/files/doc/design.md',
    })
  })

  it('keeps a nested copied file both in its storedPath and its index entry slash-separated', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'dsh-xl-store-'))
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-store-'))
    mkdirSync(join(cwd, 'doc', 'nested'), { recursive: true })
    const store = handoffStore(cwd, runsDir, 'run-nested', { handoff: 'copy' })
    const baseline = await store.snapshotArtifacts(['doc/**/*.md'])
    writeFileSync(join(cwd, 'doc', 'nested', 'design.md'), '# design')

    const scan = await store.scanDeclared('worker', [{ glob: 'doc/**/*.md', role: 'handoff' }], baseline)
    expect(scan.handoff[0]).toMatchObject({
      path: 'doc/nested/design.md',
      storedPath: 'nodes/worker/files/doc/nested/design.md',
      copied: true,
    })
    expect(scan.handoff[0]?.path).not.toContain('\\')
    expect(scan.handoff[0]?.storedPath).not.toContain('\\')
    expect(existsSync(join(runsDir, 'run-nested', 'nodes', 'worker', 'files', 'doc', 'nested', 'design.md'))).toBe(true)

    await store.writeNodeManifest({ nodeId: 'worker', round: 1, attempt: 1, files: scan.handoff })
    expect(store.artifactIndex()[0]?.files[0]).toMatchObject({
      path: 'doc/nested/design.md',
      storedPath: 'nodes/worker/files/doc/nested/design.md',
    })
  })
})

describe('createRunArtifactStore.cleanupScratch', () => {
  it('removes scratch/ by default and keeps it when keepScratch is set', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'dsh-xl-store-'))
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-store-'))

    const drop = createRunArtifactStore({ runsDir, runId: 'run-drop', persistRuns: true, sessionId: 's', cwd, handoff: 'reference' })
    const dropScratch = join(runsDir, 'run-drop', 'scratch')
    mkdirSync(dropScratch, { recursive: true })
    writeFileSync(join(dropScratch, 'draft.md'), 'draft')
    // A sibling of scratch/ is never touched: only the draft area is reclaimed.
    writeFileSync(join(runsDir, 'run-drop', 'journal.jsonl'), 'keep')
    await drop.cleanupScratch()
    expect(existsSync(dropScratch)).toBe(false)
    expect(existsSync(join(runsDir, 'run-drop', 'journal.jsonl'))).toBe(true)

    const keep = createRunArtifactStore({
      runsDir, runId: 'run-keep', persistRuns: true, sessionId: 's', cwd, handoff: 'reference', keepScratch: true,
    })
    const keepScratch = join(runsDir, 'run-keep', 'scratch')
    mkdirSync(keepScratch, { recursive: true })
    writeFileSync(join(keepScratch, 'draft.md'), 'draft')
    await keep.cleanupScratch()
    expect(existsSync(join(keepScratch, 'draft.md'))).toBe(true)
  })

  it('never touches scratch when handoff is off or runs are not persisted', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'dsh-xl-store-'))
    const runsDir = mkdtempSync(join(tmpdir(), 'dsh-xl-store-'))

    // Legacy (`off`) runs have no draft area: nothing is deleted.
    const legacy = createRunArtifactStore({ runsDir, runId: 'run-off', persistRuns: true, sessionId: 's', cwd })
    const offScratch = join(runsDir, 'run-off', 'scratch')
    mkdirSync(offScratch, { recursive: true })
    await legacy.cleanupScratch()
    expect(existsSync(offScratch)).toBe(true)

    const memory = createRunArtifactStore({
      runsDir, runId: 'run-mem-clean', persistRuns: false, sessionId: 's', cwd, handoff: 'reference',
    })
    await memory.cleanupScratch()
    expect(existsSync(join(runsDir, 'run-mem-clean'))).toBe(false)
  })
})
