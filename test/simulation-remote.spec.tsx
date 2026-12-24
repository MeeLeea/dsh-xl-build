// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useSimulation } from '../src/client/panel/useSimulation.ts'
import { useSimulationSource } from '../src/client/panel/useSimulationSource.ts'
import type { SimulationPanelRemote } from '../src/client/sim-remote.ts'
import type { XlBuildSimView } from '../src/client/wire.ts'
import { zh, type XlBuildKey } from '../src/client/locales.ts'

const t = (key: XlBuildKey, params?: Record<string, string | number>): string => {
  const template = zh[key]
  return params === undefined ? template : template.replace(/\{(\w+)\}/g, (_, name: string) => String(params[name]))
}

function simWithStatus(status: 'running' | 'passed'): XlBuildSimView {
  return {
    projects: [],
    jobs: [{
      jobId: 'job-1', projectId: 'project-1', tool: 'verilog', status,
      phases: [], diagnostics: [], diagnosticsTruncated: false, artifacts: [],
    }],
    checks: {},
  }
}

function simWithCheck(status: 'pending' | 'done'): XlBuildSimView {
  return {
    projects: [], jobs: [],
    checks: { 'project-1:src/top.v': { projectId: 'project-1', path: 'src/top.v', tool: 'verilog', status, diagnostics: [] } },
  }
}

function remoteOf(snapshots: () => Promise<unknown>): SimulationPanelRemote {
  return {
    xlBuildSimulation: {
      snapshot: vi.fn(async () => ({ ok: true as const, value: await snapshots() })),
      execute: vi.fn(async () => ({ ok: true as const, value: { ok: true, text: 'started' } })),
      readSource: vi.fn(async () => ({ ok: true as const, value: '' })),
      readSourceDocument: vi.fn(async () => ({
        ok: true as const,
        value: { ok: true as const, path: 'src/top.v', text: '', version: 'v1', size: 0 },
      })),
      writeSourceDocument: vi.fn(async () => ({
        ok: true as const,
        value: { ok: true as const, path: 'src/top.v', version: 'v2', size: 0 },
      })),
      createSourceDocument: vi.fn(async () => ({
        ok: true as const,
        value: { ok: true as const, path: 'src/new.v', version: 'v2', size: 0 },
      })),
    },
    directoryPicker: { pick: vi.fn(async () => ({ ok: true as const, value: null })) },
  }
}

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('useSimulation', () => {
  it('refreshes immediately after execute and preserves the action-only input', async () => {
    const remote = remoteOf(async () => simWithStatus('passed'))
    const { result } = renderHook(() => useSimulation(remote, t))
    await waitFor(() => expect(result.current.loaded).toBe(true))
    expect(remote.xlBuildSimulation.snapshot).toHaveBeenCalledTimes(1)

    let accepted = false
    await act(async () => { accepted = await result.current.execute('run-verilog', 'run project-1 verilog') })
    expect(accepted).toBe(true)
    expect(remote.xlBuildSimulation.execute).toHaveBeenCalledWith('run project-1 verilog', expect.any(AbortSignal))
    expect(remote.xlBuildSimulation.snapshot).toHaveBeenCalledTimes(2)
    expect(result.current.notice).toEqual({ kind: 'success', text: 'started' })
  })

  it('polls running jobs and stops after a terminal snapshot', async () => {
    vi.useFakeTimers()
    let calls = 0
    const remote = remoteOf(async () => {
      calls += 1
      return simWithStatus(calls === 1 ? 'running' : 'passed')
    })
    const { result } = renderHook(() => useSimulation(remote, t))
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve() })
    expect(result.current.view?.jobs[0]?.status).toBe('running')

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000)
      await Promise.resolve()
    })
    expect(remote.xlBuildSimulation.snapshot).toHaveBeenCalledTimes(2)
    expect(result.current.view?.jobs[0]?.status).toBe('passed')

    await act(async () => { await vi.advanceTimersByTimeAsync(12000) })
    expect(remote.xlBuildSimulation.snapshot).toHaveBeenCalledTimes(2)
  })

  it('validates the Remote payload instead of rendering an invalid snapshot', async () => {
    const remote = remoteOf(async () => ({ projects: [{ unexpected: true }], jobs: [], checks: {} }))
    const { result } = renderHook(() => useSimulation(remote, t))
    await waitFor(() => expect(result.current.loaded).toBe(true))
    expect(result.current.view).toBeUndefined()
    expect(result.current.error).toContain('invalid snapshot')
  })

  it('replaces an older mirror with the latest global snapshot', async () => {
    let snapshot: XlBuildSimView = {
      projects: [{ projectId: 'old', rootPath: '/old', updatedAt: 1, manifest: { entries: [], settings: {} } }],
      jobs: [], checks: {},
    }
    const remote = remoteOf(async () => snapshot)
    const { result } = renderHook(() => useSimulation(remote, t))
    await waitFor(() => expect(result.current.view?.projects[0]?.projectId).toBe('old'))

    snapshot = {
      projects: [{ projectId: 'new', rootPath: '/new', updatedAt: 2, manifest: { entries: [], settings: {} } }],
      jobs: [], checks: {},
    }
    await act(async () => { await result.current.refresh() })
    expect(result.current.view).toEqual(snapshot)
    expect(result.current.view?.projects.map((project) => project.projectId)).toEqual(['new'])
  })

  it('rejects execute after unmount without calling the Remote', async () => {
    const remote = remoteOf(async () => simWithStatus('passed'))
    const { result, unmount } = renderHook(() => useSimulation(remote, t))
    await waitFor(() => expect(result.current.loaded).toBe(true))
    unmount()

    await expect(result.current.execute('run', 'run project-1')).resolves.toBe(false)
    expect(remote.xlBuildSimulation.execute).not.toHaveBeenCalled()
    expect(remote.xlBuildSimulation.snapshot).toHaveBeenCalledTimes(1)
  })
})

describe('useSimulation polling for checks', () => {
  it('polls pending checks without a running job and stops when checks finish', async () => {
    vi.useFakeTimers()
    let calls = 0
    const remote = remoteOf(async () => {
      calls += 1
      return simWithCheck(calls === 1 ? 'pending' : 'done')
    })
    const { result } = renderHook(() => useSimulation(remote, t))
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve() })
    expect(result.current.view?.checks['project-1:src/top.v']?.status).toBe('pending')

    await act(async () => { await vi.advanceTimersByTimeAsync(3000); await Promise.resolve() })
    expect(remote.xlBuildSimulation.snapshot).toHaveBeenCalledTimes(2)
    expect(result.current.view?.checks['project-1:src/top.v']?.status).toBe('done')
    await act(async () => { await vi.advanceTimersByTimeAsync(12000) })
    expect(remote.xlBuildSimulation.snapshot).toHaveBeenCalledTimes(2)
  })
})

describe('useSimulationSource', () => {
  it('clears project A content when project B starts and fails, using a 0-based Host offset', async () => {
    const remote = remoteOf(async () => simWithStatus('passed'))
    vi.mocked(remote.xlBuildSimulation.readSource)
      .mockResolvedValueOnce({ ok: true, value: 'project A source' })
      .mockRejectedValueOnce(new Error('project B unavailable'))
    const { result, rerender } = renderHook(
      ({ projectId, path }) => useSimulationSource({ remote, projectId, path, offset: 1, limit: 200 }),
      { initialProps: { projectId: 'project-a', path: 'src/a.v' } },
    )
    await waitFor(() => expect(result.current.page?.text).toBe('project A source'))
    expect(remote.xlBuildSimulation.readSource).toHaveBeenLastCalledWith(
      'project-a', 'src/a.v', { offset: 0, limit: 200 }, expect.any(AbortSignal),
    )

    rerender({ projectId: 'project-b', path: 'src/b.v' })
    expect(result.current.page).toBeUndefined()
    await waitFor(() => expect(result.current.error).toContain('project B unavailable'))
    expect(result.current.page).toBeUndefined()
    expect(remote.xlBuildSimulation.readSource).toHaveBeenLastCalledWith(
      'project-b', 'src/b.v', { offset: 0, limit: 200 }, expect.any(AbortSignal),
    )
  })
})
