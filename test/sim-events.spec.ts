import { describe, expect, it } from 'vitest'
import { XL_EVENTS, XL_VERSIONED } from '../src/host/events.ts'

const SIM_EVENTS = [
  'plugin:xl-build/sim-check-done',
  'plugin:xl-build/sim-check-start',
  'plugin:xl-build/sim-job-end',
  'plugin:xl-build/sim-job-start',
  'plugin:xl-build/sim-jobs-pruned',
  'plugin:xl-build/sim-phase',
  'plugin:xl-build/sim-project-updated',
  'plugin:xl-build/sim-project-removed',
] as const

describe('simulation durable records', () => {
  it('declares exactly eight versioned simulation record names', () => {
    const names = Object.values(XL_EVENTS).filter(name => name.includes('/sim-'))
    expect(names.sort()).toEqual([...SIM_EVENTS].sort())
    for (const name of SIM_EVENTS) {
      expect(Object.values(XL_EVENTS)).toContain(name)
      const key = Object.entries(XL_EVENTS).find(([, value]) => value === name)?.[0]
      expect(key).toBeDefined()
      expect(XL_VERSIONED[key as keyof typeof XL_VERSIONED]).toBe(true)
    }
  })
})
