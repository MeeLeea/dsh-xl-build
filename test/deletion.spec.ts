import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { XL_EVENTS } from '../src/host/events.ts'
import { deleteRunRecord } from '../src/host/workflow/deletion.ts'

function journalLine(name: string, payload: Record<string, unknown>): string {
  return JSON.stringify({ name, payload }) + '\n'
}

function startLine(runId: string, withSessions = true): string {
  return journalLine(XL_EVENTS.runStart, {
    version: 1,
    runId,
    workflowId: 'wf',
    workflowHash: 'hash',
    inputs: {},
    ...withSessions ? { sessionId: 'run-root', initiatorSessionId: 'session-init' } : {},
  })
}

function endLine(runId: string): string {
  return journalLine(XL_EVENTS.runEnd, {
    version: 1,
    runId,
    outcome: 'completed',
    totalDurationMs: 5,
    artifacts: [],
  })
}

function fixture(runId = 'run-abc', settled = true, withSessions = true) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-xl-build-delete-'))
  const runsDir = join(root, '.dsh', 'xl-build', 'runs')
  const runDir = join(runsDir, runId)
  const journalPath = join(runDir, 'journal.jsonl')
  mkdirSync(runDir, { recursive: true })
  writeFileSync(journalPath, startLine(runId, withSessions) + (settled ? endLine(runId) : ''), 'utf8')
  writeFileSync(join(runDir, 'private-output.md'), 'private', 'utf8')
  return { root, runsDir, runId, runDir, journalPath }
}

describe('deleteRunRecord', () => {
  it('tombstones every mirrored session before removing only the run directory', async () => {
    const run = fixture()
    const workspaceOutput = join(run.root, 'workspace-output.md')
    writeFileSync(workspaceOutput, 'keep me', 'utf8')
    const mirrored: string[] = []
    const result = await deleteRunRecord({
      runsDir: run.runsDir,
      runId: 'run-a',
      initiatorSessionId: 'session-init',
      isLive: () => false,
      mirror: async (sessionId, runId) => {
        mirrored.push(sessionId)
        expect(runId).toBe('run-abc')
        // Both live and cold mirrors happen while the journal still exists.
        expect(readFileSync(run.journalPath, 'utf8')).toContain(XL_EVENTS.runDelete)
      },
    })
    expect(result).toEqual({ kind: 'deleted', runId: 'run-abc' })
    expect(mirrored).toEqual(['session-init', 'run-root'])
    expect(existsSync(run.runDir)).toBe(false)
    expect(readFileSync(workspaceOutput, 'utf8')).toBe('keep me')
  })

  it('supports legacy journals without session tags and mirrors only the initiator', async () => {
    const run = fixture('run-legacy', true, false)
    const mirror = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
    await expect(deleteRunRecord({
      runsDir: run.runsDir,
      runId: run.runId,
      initiatorSessionId: 'session-init',
      isLive: () => false,
      mirror,
    })).resolves.toEqual({ kind: 'deleted', runId: 'run-legacy' })
    expect(mirror).toHaveBeenCalledTimes(1)
    expect(mirror).toHaveBeenCalledWith('session-init', 'run-legacy')
  })

  it('refuses live and merely unsettled runs without writing a tombstone', async () => {
    const live = fixture('run-live', false)
    const mirror = vi.fn()
    await expect(deleteRunRecord({
      runsDir: live.runsDir,
      runId: live.runId,
      initiatorSessionId: 'session-init',
      isLive: () => true,
      mirror,
    })).resolves.toMatchObject({ kind: 'rejected', reason: expect.stringContaining('stop it first') })
    expect(readFileSync(live.journalPath, 'utf8')).not.toContain(XL_EVENTS.runDelete)
    expect(mirror).not.toHaveBeenCalled()

    const unsettled = fixture('run-open', false)
    await expect(deleteRunRecord({
      runsDir: unsettled.runsDir,
      runId: unsettled.runId,
      initiatorSessionId: 'session-init',
      isLive: () => false,
      mirror,
    })).resolves.toMatchObject({ kind: 'rejected', reason: expect.stringContaining('has not settled') })
    expect(existsSync(unsettled.runDir)).toBe(true)
    expect(readFileSync(unsettled.journalPath, 'utf8')).not.toContain(XL_EVENTS.runDelete)
  })

  it('keeps the tombstoned directory after a mirror failure and can retry safely', async () => {
    const run = fixture()
    const first = await deleteRunRecord({
      runsDir: run.runsDir,
      runId: run.runId,
      initiatorSessionId: 'session-init',
      isLive: () => false,
      mirror: async (sessionId) => {
        if (sessionId === 'run-root') throw new Error('session store unavailable')
      },
    })
    expect(first).toMatchObject({ kind: 'rejected', reason: expect.stringContaining('retry the delete') })
    expect(existsSync(run.runDir)).toBe(true)
    expect(readFileSync(run.journalPath, 'utf8')).toContain(XL_EVENTS.runDelete)

    const mirror = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
    await expect(deleteRunRecord({
      runsDir: run.runsDir,
      runId: run.runId,
      initiatorSessionId: 'session-init',
      isLive: () => false,
      mirror,
    })).resolves.toEqual({ kind: 'deleted', runId: 'run-abc' })
    expect(mirror).toHaveBeenCalledTimes(2)
    expect(existsSync(run.runDir)).toBe(false)
  })

  it('reports missing and ambiguous prefixes without touching other runs', async () => {
    const first = fixture('run-a-one')
    // Both runs must share one runs directory for prefix resolution.
    const secondDir = join(first.runsDir, 'run-a-two')
    mkdirSync(secondDir, { recursive: true })
    writeFileSync(join(secondDir, 'journal.jsonl'), startLine('run-a-two') + endLine('run-a-two'), 'utf8')
    const result = await deleteRunRecord({
      runsDir: first.runsDir,
      runId: 'run-a',
      initiatorSessionId: 'session-init',
      isLive: () => false,
      mirror: vi.fn(),
    })
    expect(result).toMatchObject({ kind: 'ambiguous', candidates: ['run-a-one', 'run-a-two'] })
    expect(existsSync(first.runDir)).toBe(true)
    expect(existsSync(secondDir)).toBe(true)
  })
})
