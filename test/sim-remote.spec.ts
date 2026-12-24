import { Context } from '@deepseek-ai/cordis'
import { remoteMethods } from '@deepseek-ai/dsh-typert-protocol'
import { describe, expect, it, vi } from 'vitest'
import { SimulationRemote, type SimulationRemoteBackend } from '../src/host/sim/remote.ts'

function fixture() {
  const ctx = new Context()
  const snapshot = vi.fn(async (_signal: AbortSignal) => ({ projects: [], jobs: [], checks: {} }))
  const executeCommand = vi.fn(async (_input: string) => ({ kind: 'success' as const, text: 'ok' }))
  const readSource = vi.fn(async (_projectId: string, _path: string, _range: { offset: number; limit: number }, _signal: AbortSignal) => 'source')
  const readSourceDocument = vi.fn(async (_projectId: string, _path: string, _signal: AbortSignal) => (
    { ok: true as const, path: 'rtl/top.v', text: 'source', version: 'v1', size: 6 }
  ))
  const writeSourceDocument = vi.fn(async (_projectId: string, _path: string, _text: string, _version: string, _signal: AbortSignal) => (
    { ok: true as const, path: 'rtl/top.v', version: 'v2', size: 7 }
  ))
  const createSourceDocument = vi.fn(async (_projectId: string, _path: string, _text: string, _signal: AbortSignal) => (
    { ok: true as const, path: 'rtl/new.sv', version: 'v3', size: 8 }
  ))
  const simulation: SimulationRemoteBackend = { snapshot, executeCommand, readSource, readSourceDocument, writeSourceDocument, createSourceDocument }
  return { ctx, snapshot, executeCommand, readSource, readSourceDocument, writeSourceDocument, createSourceDocument, remote: new SimulationRemote(ctx, simulation) }
}

describe('SimulationRemote', () => {
  it('exposes exactly the six direct Remote methods', async () => {
    const { ctx, remote } = fixture()
    expect(remoteMethods(remote).map(marker => marker.method)).toEqual(['snapshot', 'execute', 'readSource', 'readSourceDocument', 'writeSourceDocument', 'createSourceDocument'])
    await ctx.fiber.dispose()
  })

  it('forwards complete new-document saves', async () => {
    const { ctx, remote, createSourceDocument } = fixture()
    const controller = new AbortController()
    await expect(remote.createSourceDocument('project', 'rtl/new.sv', 'module new; endmodule', controller.signal)).resolves.toMatchObject({ ok: true, version: 'v3' })
    expect(createSourceDocument).toHaveBeenCalledWith('project', 'rtl/new.sv', 'module new; endmodule', controller.signal)
    await ctx.fiber.dispose()
  })

  it('forwards snapshot/readSource ranges and the request AbortSignal', async () => {
    const { ctx, remote, snapshot, readSource } = fixture()
    const controller = new AbortController()
    await expect(remote.snapshot(controller.signal)).resolves.toEqual({ projects: [], jobs: [], checks: {} })
    expect(snapshot).toHaveBeenCalledWith(controller.signal)
    await expect(remote.readSource('project', 'rtl/top.v', { offset: 4, limit: 20 }, controller.signal)).resolves.toBe('source')
    expect(readSource).toHaveBeenCalledWith('project', 'rtl/top.v', { offset: 4, limit: 20 }, controller.signal)
    await ctx.fiber.dispose()
  })

  it('forwards whole-document reads and version-guarded writes', async () => {
    const { ctx, remote, readSourceDocument, writeSourceDocument } = fixture()
    const controller = new AbortController()
    await expect(remote.readSourceDocument('project', 'rtl/top.v', controller.signal)).resolves.toMatchObject({ ok: true, version: 'v1' })
    expect(readSourceDocument).toHaveBeenCalledWith('project', 'rtl/top.v', controller.signal)
    await expect(remote.writeSourceDocument('project', 'rtl/top.v', 'module end', 'v1', controller.signal)).resolves.toMatchObject({ ok: true, version: 'v2' })
    expect(writeSourceDocument).toHaveBeenCalledWith('project', 'rtl/top.v', 'module end', 'v1', controller.signal)
    await ctx.fiber.dispose()
  })

  it('shares action-only /sim help and rejects an already aborted request', async () => {
    const { ctx, remote } = fixture()
    await expect(remote.execute('help', new AbortController().signal)).resolves.toMatchObject({ ok: true })
    const controller = new AbortController()
    controller.abort(new Error('request gone'))
    await expect(remote.execute('help', controller.signal)).rejects.toThrow('request gone')
    await ctx.fiber.dispose()
  })

  it('returns a completed command even if the caller aborts while it runs', async () => {
    const { ctx, remote, executeCommand } = fixture()
    let release = (): void => {}
    const gate = new Promise<void>((resolve) => { release = resolve })
    executeCommand.mockImplementationOnce(async () => {
      await gate
      return { kind: 'success', text: 'project imported' }
    })
    const controller = new AbortController()
    const pending = remote.execute('import D:/project', controller.signal)
    controller.abort(new Error('caller gone'))
    release()
    await expect(pending).resolves.toEqual({ ok: true, text: 'project imported' })
    await ctx.fiber.dispose()
  })
})
