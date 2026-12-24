import type { Context } from '@deepseek-ai/cordis'
import type { Session } from '@deepseek-ai/dsh-session'
import { describe, expect, it, vi } from 'vitest'
import { registerSimulationLifecycle } from '../src/host/index.ts'

interface Harness {
  readonly ctx: Context
  readonly listeners: Map<string, (session: Session) => unknown>
  readonly session: Session
}

function harness(attached = true, cold: readonly Session[] = []): Harness {
  const listeners = new Map<string, (session: Session) => unknown>()
  const session = { id: 'legacy-session', header: { cwd: 'D:\\legacy' } } as Session
  const ctx = {
    effect(callback: () => unknown) { callback() },
    on(event: string, listener: (session: Session) => unknown) {
      listeners.set(event, listener)
      return () => { listeners.delete(event) }
    },
    sessions: { get: (id: string) => attached && id === session.id ? session : undefined },
    get: (key: string) => key === 'sessionQuery' ? {
      listSessions: async () => cold.map(current => ({ header: current.header })),
    } : undefined,
    logger: { warn: () => {} },
  } as unknown as Context
  return { ctx, listeners, session }
}

describe('simulation legacy migration lifecycle', () => {
  it('migrates a created Session without registering any disposal cancellation', async () => {
    const { ctx, listeners, session } = harness()
    const calls: string[] = []
    registerSimulationLifecycle(ctx, {
      migrateSession: async current => { calls.push(`migrate:${current.id}`); return [] },
    })
    expect([...listeners.keys()]).toEqual(['session/created'])
    await listeners.get('session/created')?.(session)
    expect(calls).toEqual(['migrate:legacy-session'])
    expect(listeners.has('session/disposed')).toBe(false)
  })

  it('does not migrate a Session detached during its creation announcement', async () => {
    const { ctx, listeners, session } = harness(false)
    let migrations = 0
    registerSimulationLifecycle(ctx, {
      migrateSession: async () => { migrations++; return [] },
    })
    await listeners.get('session/created')?.(session)
    expect(migrations).toBe(0)
  })

  it('enumerates persisted cold Sessions as well as live creation events', async () => {
    const cold = { id: 'cold-session', header: { id: 'cold-session', cwd: 'D:\\cold' } } as Session
    const { ctx } = harness(true, [cold])
    const calls: string[] = []
    registerSimulationLifecycle(ctx, {
      migrateSession: async current => { calls.push(current.id); return [] },
    })
    await vi.waitFor(() => { expect(calls).toEqual(['cold-session']) })
  })
})
