/** Naming the run-root session after the workflow that launches the run and the run's short id. */
import { describe, expect, it, vi } from 'vitest'
import { runRootSessionTitle, titleRunRootSession, type SessionTitleFace } from '../src/host/run-root-title.ts'

type RunRootSession = Parameters<SessionTitleFace['rename']>[0]

const session = { id: 'run-root' } as unknown as RunRootSession

/** The run being launched: a UUID, as the runtime issues one. */
const runId = '6f1c2b0e-3d7a-4c55-9f10-2b8e7d6a1c90'

/** A title service face with the current title and rename behaviour the test sets. */
function titleService(current: unknown, onRename?: () => void): SessionTitleFace {
  return {
    get: vi.fn(() => current),
    rename: vi.fn(() => {
      onRename?.()
    }),
  }
}

describe('run-root session title', () => {
  it('names an untitled session after the workflow and the run', () => {
    const titles = titleService(undefined)
    const warn = vi.fn()

    expect(titleRunRootSession(titles, session, 'Spec Review', runId, warn)).toBe('titled')
    expect(titles.rename).toHaveBeenCalledWith(session, 'xl-build · Spec Review · 6f1c2b0e')
    expect(warn).not.toHaveBeenCalled()
  })

  it('leaves a session that already has a title alone', () => {
    const titles = titleService({ title: 'My plan', source: { kind: 'user' } })

    expect(titleRunRootSession(titles, session, 'Spec Review', runId, vi.fn())).toBe('skipped')
    expect(titles.rename).not.toHaveBeenCalled()
  })

  it('skips a host without a title service', () => {
    expect(titleRunRootSession(undefined, session, 'Spec Review', runId, vi.fn())).toBe('skipped')
  })

  it('reports a failing rename instead of throwing', () => {
    const titles = titleService(undefined, () => {
      throw new Error('session "run-root" is not live in this store')
    })
    const warn = vi.fn()

    expect(titleRunRootSession(titles, session, 'Spec Review', runId, warn)).toBe('failed')
    expect(warn).toHaveBeenCalledWith('xl-build: could not title the run-root session: session "run-root" is not live in this store')
  })

  it('reports a failing title read and renames nothing', () => {
    const rename = vi.fn()
    const warn = vi.fn()
    const titles: SessionTitleFace = {
      get: () => { throw new Error('projection unavailable') },
      rename,
    }

    expect(titleRunRootSession(titles, session, 'Spec Review', runId, warn)).toBe('failed')
    expect(rename).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledWith('xl-build: could not title the run-root session: projection unavailable')
  })

  it('composes the title from the workflow name and the run id prefix', () => {
    expect(runRootSessionTitle('Spec Review', runId)).toBe('xl-build · Spec Review · 6f1c2b0e')
  })

  it('keeps a run id shorter than the prefix whole', () => {
    expect(runRootSessionTitle('Spec Review', 'abc')).toBe('xl-build · Spec Review · abc')
  })
})
