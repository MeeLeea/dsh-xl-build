/**
 * Unit tests for the run artifact store's declared-artifact scanning: the
 * freshness bound that keeps a node's declarations to the files its own
 * execution could have written, and the unbounded fallback.
 */
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs'
import { stat } from 'node:fs/promises'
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

/** Wait long enough that a later bound strictly postdates an earlier write. */
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 25))

describe('createRunArtifactStore.scanArtifacts', () => {
  it('resolves patterns to references without a freshness bound', async () => {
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

  it('drops leftovers whose mtime and birth time both predate the bound', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'dsh-xl-store-'))
    mkdirSync(join(cwd, 'doc'))
    const stale = join(cwd, 'doc', 'stale.md')
    writeFileSync(stale, 'old')
    ageFile(stale)
    await tick()
    const since = Date.now()
    writeFileSync(join(cwd, 'doc', 'fresh.md'), 'new')

    const refs = await storeOver(cwd).scanArtifacts('n1', ['doc/*.md'], since)
    expect(refs.map((ref) => ref.id)).toEqual(['doc/fresh.md'])
  })

  it('keeps a copied-in file whose preserved mtime predates the bound', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'dsh-xl-store-'))
    mkdirSync(join(cwd, 'doc'))
    // Everything below happens after the bound; the copy then ages its mtime
    // back, the way Copy-Item / `cp -p` preserve the source's timestamps.
    const since = Date.now() - 60_000
    const copied = join(cwd, 'doc', 'copied.md')
    writeFileSync(copied, 'copied')
    ageFile(copied)
    // The keep side relies on a real birth time, so expect the file exactly
    // when the filesystem reports one distinct from the aged mtime.
    const info = await stat(copied)
    const birthIsReal = info.birthtimeMs > info.mtimeMs

    const refs = await storeOver(cwd).scanArtifacts('n1', ['doc/*.md'], since)
    expect(refs.some((ref) => ref.id === 'doc/copied.md')).toBe(birthIsReal)
  })

  it('returns nothing without patterns or a cwd', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'dsh-xl-store-'))
    writeFileSync(join(cwd, 'a.md'), 'a')
    expect(await storeOver(cwd).scanArtifacts('n1', [])).toEqual([])
    const rootless = createRunArtifactStore({ runsDir: '', runId: 'r', persistRuns: false, sessionId: 's', cwd: undefined })
    expect(await rootless.scanArtifacts('n1', ['*.md'])).toEqual([])
  })
})
