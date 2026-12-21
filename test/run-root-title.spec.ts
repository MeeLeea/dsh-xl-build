/** Naming the run-root session after the workflow that launches the run. */
import { describe, expect, it, vi } from 'vitest'
import { runRootSessionTitle, titleRunRootSession, type SessionTitleFace } from '../src/host/run-root-title.ts'

type RunRootSession = Parameters<SessionTitleFace['rename']>[0]

const session = { id: 'run-root' } as unknown as RunRootSession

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
  it('names an untitled session after the workflow', () => {
    const titles = titleService(undefined)
    const warn = vi.fn()

    expect(titleRunRootSession(titles, session, 'Spec Review', warn)).toBe('titled')
    expect(titles.rename).toHaveBeenCalledWith(session, 'xl-build · Spec Review')
    expect(warn).not.toHaveBeenCalled()
  })

  it('leaves a session that already has a title alone', () => {
    const titles = titleService({ title: 'My plan', source: { kind: 'user' } })

    expect(titleRunRootSession(titles, session, 'Spec Review', vi.fn())).toBe('skipped')
    expect(titles.rename).not.toHaveBeenCalled()
  })

  it('skips a host without a title service', () => {
    expect(titleRunRootSession(undefined, session, 'Spec Review', vi.fn())).toBe('skipped')
  })

  it('reports a failing rename instead of throwing', () => {
    const titles = titleService(undefined, () => {
      throw new Error('session "run-root" is not live in this store')
    })
    const warn = vi.fn()

    expect(titleRunRootSession(titles, session, 'Spec Review', warn)).toBe('failed')
    expect(warn).toHaveBeenCalledWith('xl-build: could not title the run-root session: session "run-root" is not live in this store')
  })

  it('reports a failing title read and renames nothing', () => {
    const rename = vi.fn()
    const warn = vi.fn()
    const titles: SessionTitleFace = {
      get: () => { throw new Error('projection unavailable') },
      rename,
    }

    expect(titleRunRootSession(titles, session, 'Spec Review', warn)).toBe('failed')
    expect(rename).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledWith('xl-build: could not title the run-root session: projection unavailable')
  })

  it('composes the title from the workflow name', () => {
    expect(runRootSessionTitle('Spec Review')).toBe('xl-build · Spec Review')
  })
})
