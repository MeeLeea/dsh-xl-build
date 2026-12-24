import { mkdir, readdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Session } from '@deepseek-ai/dsh-session'
import type { ShellExecRequest, ShellExecSpec, ShellRunResult } from '@deepseek-ai/dsh-shell'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Config } from '../src/host/config.ts'
import { simEntryKey, SimulationProjectStore } from '../src/host/sim/project.ts'
import { createSimulationService } from '../src/host/sim/service.ts'
import { simulationSettings, splitSimulationCommand, type SimulationShell } from '../src/host/sim/runner.ts'

function rootPath(): string {
  return join(tmpdir(), `xl-sim-project-${randomUUID()}`)
}

async function sourceProject(): Promise<string> {
  const root = rootPath()
  await mkdir(join(root, 'rtl'), { recursive: true })
  await writeFile(join(root, 'rtl', 'top.v'), 'module top; endmodule\n')
  await writeFile(join(root, 'rtl', 'notes.txt'), 'not HDL\n')
  await writeFile(join(root, 'main.cpp'), 'int main() { return 0; }\n')
  return root
}

describe('SimulationProjectStore', () => {
  it('imports recognized entries, persists settings and reloads with stable ids', async () => {
    const root = await sourceProject()
    const store = new SimulationProjectStore({ simDir: join(root, '.sim') })
    const imported = await store.import(root)
    expect(imported.manifest.entries.map(entry => entry.path)).toEqual(['main.cpp', 'rtl/top.v'])
    const updated = await store.settings(imported.projectId, { top: 'top', durationNs: 500 })
    expect(updated.manifest.settings).toMatchObject({ top: 'top', durationNs: 500 })
    const reloaded = new SimulationProjectStore({ simDir: join(root, '.sim') })
    expect((await reloaded.load(imported.projectId)).projectId).toBe(imported.projectId)
    expect((await reloaded.list())[0]?.manifest.settings.durationNs).toBe(500)
  })

  it('removes only the project manifest and preserves imported source files', async () => {
    const root = await sourceProject()
    const store = new SimulationProjectStore({ simDir: join(root, '.sim') })
    const project = await store.import(root)
    await store.remove(project.projectId)
    await expect(readFile(join(root, '.sim', 'projects', `${project.projectId}.json`), 'utf8')).rejects.toThrow()
    expect(await readFile(join(root, 'rtl', 'top.v'), 'utf8')).toBe('module top; endmodule\n')
    expect(await store.list()).toEqual([])
  })

  it('filters entries per tool and makes include/exclude idempotent', async () => {
    const root = await sourceProject()
    const store = new SimulationProjectStore({ simDir: join(root, '.sim') })
    const project = await store.import(root)
    const excluded = await store.included(project.projectId, ['rtl/top.v'], false)
    expect(excluded.manifest.entries.find(entry => entry.path === 'rtl/top.v')?.included).toBe(false)
    const included = await store.included(project.projectId, ['rtl/top.v', 'rtl/top.v'], true)
    expect(included.manifest.entries.filter(entry => entry.path === 'rtl/top.v')).toHaveLength(1)
  })

  it('creates a new source without overwriting and rejects traversal', async () => {
    const root = await sourceProject()
    const store = new SimulationProjectStore({ simDir: join(root, '.sim') })
    const project = await store.import(root)
    const created = await store.newFile(project.projectId, 'rtl/new.v')
    expect(await readFile(created.absolutePath, 'utf8')).toBe('module new;\nendmodule\n')
    await expect(store.newFile(project.projectId, 'rtl/new.v')).rejects.toThrow(/must not already exist/)
    await expect(store.newFile(project.projectId, '../escape.v')).rejects.toThrow(/relative file path/)
    await expect(store.newFile(project.projectId, 'rtl/bad.txt')).rejects.toThrow(/supports only/)
  })

  it('keeps a stable canonical key and the original mixed-case display/tool path', async () => {
    const root = await sourceProject()
    await writeFile(join(root, 'rtl', 'TbTop.sv'), 'module TbTop; endmodule\n')
    const store = new SimulationProjectStore({ simDir: join(root, '.sim') })
    const project = await store.import(root)
    const entry = project.manifest.entries.find(candidate => candidate.displayPath === 'rtl/TbTop.sv')!
    expect(entry.path).toBe(simEntryKey(root, entry.absolutePath))
    expect(entry.displayPath).toBe('rtl/TbTop.sv')
    const topped = await store.top(project.projectId, 'TbTop')
    expect(topped.manifest.settings.top).toBe('TbTop')
    expect(simulationSettings(topped, 'verilog', {}, Config({})).files).toContain('rtl/TbTop.sv')
    const created = await store.newFile(project.projectId, 'rtl/OtherTop.SV')
    expect(created.project.manifest.entries.find(candidate => candidate.absolutePath === created.absolutePath)?.displayPath).toBe('rtl/OtherTop.SV')
    expect(await readFile(created.absolutePath, 'utf8')).toBe('module OtherTop;\nendmodule\n')
  })

  it('creates a legal module identifier when the filename starts with a digit', async () => {
    const root = await sourceProject()
    const store = new SimulationProjectStore({ simDir: join(root, '.sim') })
    const project = await store.import(root)
    const created = await store.newFile(project.projectId, 'rtl/123.v')
    expect(await readFile(created.absolutePath, 'utf8')).toBe('module _123;\nendmodule\n')
  })

  it('refuses a new file whose parent symlink escapes the project root', async () => {
    const root = await sourceProject()
    const outside = rootPath()
    await mkdir(outside, { recursive: true })
    await symlink(outside, join(root, 'rtl', 'linked'), 'junction')
    const store = new SimulationProjectStore({ simDir: join(root, '.sim') })
    const project = await store.import(root)
    await expect(store.newFile(project.projectId, 'rtl/linked/escape.v')).rejects.toThrow(/escapes project root through a symbolic link/)
    await expect(readFile(join(outside, 'escape.v'), 'utf8')).rejects.toThrow()
    await expect(store.newFile(project.projectId, 'rtl/linked/newdir/escape.v')).rejects.toThrow(/escapes project root through a symbolic link/)
    await expect(stat(join(outside, 'newdir'))).rejects.toThrow()
    await expect(readFile(join(outside, 'newdir', 'escape.v'), 'utf8')).rejects.toThrow()
  })
})

class BlockingShell implements SimulationShell {
  readonly program = { dialect: 'pwsh' as const }
  readonly runs: ShellExecSpec[] = []
  constructor(private readonly immediateArtifact = false) {}
  resolve(request: ShellExecRequest): ShellExecSpec {
    const spec: ShellExecSpec = {
      command: request.command, workdir: request.workdir,
      env: request.env, signal: request.signal, timeoutMs: request.timeoutMs, onExpiry: 'kill',
      sandboxPolicy: request.sandboxPolicy, stdoutMaxBytes: request.stdoutMaxBytes ?? 1024 * 1024,
    }
    return spec
  }
  async execute(spec: ShellExecSpec) {
    if (splitSimulationCommand(spec.command).includes('--version')) {
      return { result: () => Promise.resolve(this.result('Python 3.13.0')) }
    }
    this.runs.push(spec)
    if (this.immediateArtifact) {
      const out = spec.workdir!
      await writeFile(join(out, 'wave.vcd'), 'zero\none\ntwo\n', 'utf8')
      return {
        result: () => Promise.resolve(this.result(JSON.stringify({
          version: 1, job_id: 'child', status: 'passed', phases: [], warnings: [],
          artifacts: [{ path: 'wave.vcd', kind: 'vcd', label: 'Wave' }],
        }))),
      }
    }
    return {
      result: () => new Promise<ShellRunResult>(resolve => {
        spec.signal?.addEventListener('abort', () => resolve(this.result(JSON.stringify({ version: 1, job_id: 'child', status: 'passed', phases: [], warnings: [], artifacts: [] }), true)), { once: true })
      }),
    }
  }
  private result(stdout: string, aborted = false): ShellRunResult {
    return { exitCode: 0, signal: null, timedOut: false, aborted, timeoutMs: 1, stdout: { text: stdout, truncated: false }, stderr: { text: '', truncated: false } }
  }
}

function serviceFixture(root: string, shell = new BlockingShell()) {
  vi.spyOn(process, 'cwd').mockReturnValue(root)
  const ctx = {
    shell,
    logger: { warn: vi.fn() },
  } as unknown as Context
  const service = createSimulationService(ctx, Config({ simEnabled: true, simDir: '.sim', simRecentJobs: 2 }))
  return { service, shell }
}

async function waitForRun(shell: BlockingShell): Promise<void> {
  while (shell.runs.length === 0) await new Promise(resolve => setImmediate(resolve))
}

describe('simulation process ownership', () => {
  beforeEach(() => vi.clearAllMocks())
  afterEach(() => vi.restoreAllMocks())

  it('persists a task name and carries it into a rerun', async () => {
    const root = await sourceProject()
    const { service, shell } = serviceFixture(root)
    const project = await service.importProject('.')
    const { jobId } = await service.run(project.projectId, {}, 'verilog', 'ALU smoke test')
    await waitForRun(shell)
    service.cancel(jobId)
    while ((await service.snapshot()).jobs.find(job => job.jobId === jobId)?.status === 'running') {
      await new Promise(resolve => setImmediate(resolve))
    }
    const rerun = await service.rerun(jobId)
    expect(rerun.jobId).not.toBe(jobId)
    expect(JSON.parse(await readFile(join(root, '.sim', jobId, 'job.json'), 'utf8')).name).toBe('ALU smoke test')
    expect(JSON.parse(await readFile(join(root, '.sim', rerun.jobId, 'job.json'), 'utf8')).name).toBe('ALU smoke test')
    service.cancel(rerun.jobId)
    await service.dispose()
  })

  it('manual prune cancels and settles every running process before retention', async () => {
    const root = await sourceProject()
    const { service, shell } = serviceFixture(root)
    const project = await service.importProject('.')
    const { jobId } = await service.run(project.projectId, {}, 'verilog')
    await waitForRun(shell)
    await service.prune()
    expect(shell.runs[0]?.signal?.aborted).toBe(true)
    expect(JSON.parse(await readFile(join(root, '.sim', jobId, 'job.json'), 'utf8')).status).toBe('aborted')
    await service.dispose()
  })

  it('dispose cancels children, while legacy migration never binds them to a Session', async () => {
    const root = await sourceProject()
    const first = serviceFixture(root)
    const project = await first.service.importProject('.')
    await first.service.run(project.projectId, {}, 'verilog')
    await waitForRun(first.shell)
    const legacy = await sourceProject()
    await first.service.migrateSession({ id: 'other-session', header: { cwd: legacy } } as Session)
    expect(first.shell.runs[0]?.signal?.aborted).toBe(false)
    expect(JSON.parse(await readFile(join(root, '.sim', (await first.service.snapshot()).jobs[0]!.jobId, 'job.json'), 'utf8'))).not.toHaveProperty('sessionId')
    await first.service.dispose()
    while (!first.shell.runs[0]?.signal?.aborted) await new Promise(resolve => setImmediate(resolve))
    await expect(first.service.run(project.projectId)).rejects.toThrow(/disposed/)

    const secondRoot = await sourceProject()
    const second = serviceFixture(secondRoot)
    const other = await second.service.importProject('.')
    await second.service.run(other.projectId, {}, 'verilog')
    await waitForRun(second.shell)
    await second.service.dispose()
    while (!second.shell.runs[0]?.signal?.aborted) await new Promise(resolve => setImmediate(resolve))
    await expect(second.service.run(other.projectId)).rejects.toThrow(/disposed/)
    await expect(second.service.wave('job-after-dispose')).rejects.toThrow(/disposed/)
  })

  it('reloads global projects and checks from the filesystem across Host instances', async () => {
    const root = await sourceProject()
    const first = serviceFixture(root)
    const project = await first.service.importProject('.')
    await first.service.check(project.projectId, 'rtl/top.v')
    await waitForRun(first.shell)
    await first.service.dispose()
    while (!first.shell.runs[0]?.signal?.aborted) await new Promise(resolve => setImmediate(resolve))
    await first.service.snapshot().catch(() => undefined)
    vi.restoreAllMocks()

    const second = serviceFixture(root)
    const snapshot = await second.service.snapshot()
    expect(snapshot.projects.some(candidate => candidate.projectId === project.projectId)).toBe(true)
    expect(snapshot.checks[`${project.projectId}:rtl/top.v`]).toBeDefined()
    await second.service.dispose()
  })

  it('keeps a removed project out of snapshots after a Host reload', async () => {
    const root = await sourceProject()
    const first = serviceFixture(root)
    const project = await first.service.importProject('.')
    await first.service.removeProject(project.projectId)
    expect((await first.service.snapshot()).projects).toEqual([])
    expect(await readFile(join(root, 'rtl', 'top.v'), 'utf8')).toBe('module top; endmodule\n')
    await first.service.dispose()
    vi.restoreAllMocks()

    const second = serviceFixture(root)
    expect((await second.service.snapshot()).projects).toEqual([])
    await second.service.dispose()
  })

  it('coalesces concurrent checks for one key before startup finishes', async () => {
    const root = await sourceProject()
    const { service, shell } = serviceFixture(root)
    const project = await service.importProject('.')
    const [first, second] = await Promise.all([
      service.check(project.projectId, 'rtl/top.v'),
      service.check(project.projectId, 'rtl/top.v'),
    ])
    expect(second).toEqual(first)
    await waitForRun(shell)
    for (let turn = 0; turn < 4; turn += 1) await new Promise(resolve => setImmediate(resolve))
    expect(shell.runs).toHaveLength(1)
    await service.dispose()
  })

  it('clears a failed in-flight check so the same key can be retried', async () => {
    const root = await sourceProject()
    const { service, shell } = serviceFixture(root)
    const project = await service.importProject('.')
    await writeFile(join(root, '.sim', 'checks'), 'blocks check directory creation\n')
    const failed = await Promise.allSettled([
      service.check(project.projectId, 'rtl/top.v'),
      service.check(project.projectId, 'rtl/top.v'),
    ])
    expect(failed.every(result => result.status === 'rejected')).toBe(true)
    await rm(join(root, '.sim', 'checks'))
    await expect(service.check(project.projectId, 'rtl/top.v')).resolves.toEqual({ path: 'rtl/top.v' })
    await waitForRun(shell)
    expect(shell.runs).toHaveLength(1)
    await service.dispose()
  })

  it('serializes concurrent include, settings, and newFile mutations per project', async () => {
    const root = await sourceProject()
    const { service } = serviceFixture(root)
    const project = await service.importProject('.')
    const [withSettings, withInclude, created] = await Promise.all([
      service.settings(project.projectId, { durationNs: 200 }),
      service.included(project.projectId, ['rtl/top.v'], false),
      service.newFile(project.projectId, 'rtl/generated.v'),
    ])
    expect(withSettings.manifest.settings.durationNs).toBe(200)
    expect(withInclude.manifest.entries.find(entry => entry.path === 'rtl/top.v')?.included).toBe(false)
    expect(created.project.manifest.entries.some(entry => entry.path === 'rtl/generated.v')).toBe(true)
    const snapshot = await service.snapshot()
    const current = snapshot.projects.find(candidate => candidate.projectId === project.projectId)
    expect(current?.manifest.settings.durationNs).toBe(200)
    expect(current?.manifest.entries.find(entry => entry.path === 'rtl/top.v')?.included).toBe(false)
    expect(current?.manifest.entries.some(entry => entry.path === 'rtl/generated.v')).toBe(true)
    await service.dispose()
  })

  it('migration skips source symlinks and refuses destination symlink escapes', async () => {
    const root = await sourceProject()
    const legacy = await sourceProject()
    const legacySim = join(legacy, '.sim')
    const legacyProject = await new SimulationProjectStore({ simDir: legacySim }).import(legacy)
    const outsideSource = rootPath()
    await mkdir(outsideSource, { recursive: true })
    await writeFile(join(outsideSource, 'evil.json'), '{}\n')
    await symlink(outsideSource, join(legacySim, 'projects', 'linked'), 'junction')
    await mkdir(join(legacySim, 'job-legacy'), { recursive: true })
    await writeFile(join(legacySim, 'job-legacy', 'marker.txt'), 'must not escape\n')

    const outsideDestination = rootPath()
    await mkdir(outsideDestination, { recursive: true })
    await mkdir(join(root, '.sim'), { recursive: true })
    await symlink(outsideDestination, join(root, '.sim', 'job-legacy'), 'junction')
    const { service } = serviceFixture(root)
    await service.migrateSession({ id: 'legacy', header: { cwd: legacy } } as Session)
    expect(await readFile(join(root, '.sim', 'projects', `${legacyProject.projectId}.json`), 'utf8')).toContain(legacyProject.projectId)
    await expect(readFile(join(root, '.sim', 'projects', 'linked', 'evil.json'), 'utf8')).rejects.toThrow()
    await expect(readFile(join(outsideDestination, 'marker.txt'), 'utf8')).rejects.toThrow()
    await service.dispose()
  })

  it('rewrites absolute legacy artifact refs into the migrated job directory for readSource', async () => {
    const root = await sourceProject()
    const legacy = await sourceProject()
    const legacySim = join(legacy, '.sim')
    const legacyProject = await new SimulationProjectStore({ simDir: legacySim }).import(legacy)
    const jobId = 'job-legacy-artifacts'
    const legacyJobDir = join(legacySim, jobId)
    await mkdir(legacyJobDir, { recursive: true })
    await writeFile(join(legacyJobDir, 'log.txt'), 'zero\none\ntwo\n')
    const oldLog = join(legacyJobDir, 'log.txt')
    const artifact = {
      path: oldLog,
      kind: 'log',
      ref: { id: oldLog, nodeId: jobId, kind: 'log', path: oldLog, title: 'log.txt' },
    }
    const start = {
      version: 1, jobId, sessionId: 'legacy-session', projectId: legacyProject.projectId,
      tool: 'verilog', rootPath: legacy, settings: {}, startedAt: 1,
    }
    await writeFile(join(legacyJobDir, 'job.json'), JSON.stringify({
      ...start, status: 'passed', endedAt: 2, artifacts: [artifact],
    }))
    await writeFile(join(legacyJobDir, 'result.json'), JSON.stringify({
      ...start, status: 'passed', endedAt: 2, durationMs: 1,
      phases: [], diagnostics: [], truncated: false, artifacts: [artifact],
    }))

    const { service } = serviceFixture(root)
    await service.migrateSession({ id: 'legacy-session', header: { cwd: legacy } } as Session)
    const job = (await service.snapshot()).jobs.find(candidate => candidate.jobId === jobId)
    const migrated = job?.artifacts.find(candidate => candidate.kind === 'log')
    expect(migrated).toBeDefined()
    expect(migrated?.path).not.toBe(oldLog)
    expect(migrated?.ref.path).toBe(migrated?.path)
    expect(migrated?.ref.id).toBe(migrated?.path)
    expect(migrated?.path).toBe(await realpath(join(root, '.sim', jobId, 'log.txt')))
    await expect(service.readSource(legacyProject.projectId, migrated!.path, { offset: 1, limit: 1 }))
      .resolves.toBe('one')
    const migratedJob = JSON.parse(await readFile(join(root, '.sim', jobId, 'job.json'), 'utf8'))
    const migratedResult = JSON.parse(await readFile(join(root, '.sim', jobId, 'result.json'), 'utf8'))
    expect(migratedJob.artifacts[0].path).toBe(migrated?.path)
    expect(migratedJob.artifacts[0].ref.path).toBe(migrated?.path)
    expect(migratedResult.artifacts[0].path).toBe(migrated?.path)
    await service.dispose()
  })

  it('readSource limits reads to manifest sources and registered artifacts of the same project', async () => {
    const root = await sourceProject()
    const { service } = serviceFixture(root, new BlockingShell(true))
    const project = await service.importProject('.')
    await expect(service.readSource(project.projectId, 'rtl/top.v', { offset: 0, limit: 1 }, new AbortController().signal))
      .resolves.toBe('module top; endmodule')
    await expect(service.readSource(project.projectId, 'rtl/notes.txt', { offset: 0, limit: 1 }, new AbortController().signal))
      .rejects.toThrow(/not a manifest source or registered artifact/)
    await expect(service.readSource(project.projectId, 'rtl/top.v', { offset: 0, limit: 5001 }, new AbortController().signal))
      .rejects.toThrow(/limit between 1 and 5000/)

    const { jobId } = await service.run(project.projectId, {}, 'verilog')
    while ((await service.snapshot()).jobs.find(candidate => candidate.jobId === jobId)?.status === 'running') {
      await new Promise(resolve => setImmediate(resolve))
    }
    const job = (await service.snapshot()).jobs.find(candidate => candidate.jobId === jobId)!
    const artifact = job.artifacts.find(candidate => candidate.path.endsWith('wave.vcd'))!
    expect(artifact, JSON.stringify(job)).toBeDefined()
    await expect(service.readSource(project.projectId, artifact.path, { offset: 1, limit: 1 }, new AbortController().signal))
      .resolves.toBe('one')
    const other = await sourceProject()
    const otherProject = await service.importProject(other)
    await expect(service.readSource(otherProject.projectId, artifact.path, { offset: 0, limit: 1 }, new AbortController().signal))
      .rejects.toThrow(/not a manifest source or registered artifact/)
    const controller = new AbortController()
    controller.abort()
    await expect(service.readSource(project.projectId, 'rtl/top.v', { offset: 0, limit: 1 }, controller.signal)).rejects.toThrow()
    await service.dispose()
  })

  it('reads a registered check log but never exposes it through another project', async () => {
    const root = await sourceProject()
    const { service, shell } = serviceFixture(root)
    const project = await service.importProject('.')
    await service.check(project.projectId, 'rtl/top.v')
    await waitForRun(shell)
    const check = (await service.snapshot()).checks[`${project.projectId}:rtl/top.v`]
    expect(check?.logPath).toBeDefined()
    const logPath = check!.logPath!
    await mkdir(dirname(logPath), { recursive: true })
    await writeFile(logPath, 'compiler one\ncompiler two\n', 'utf8')
    await expect(service.readSource(project.projectId, logPath, { offset: 1, limit: 1 })).resolves.toBe('compiler two')

    const other = await service.importProject(await sourceProject())
    await expect(service.readSource(other.projectId, logPath)).rejects.toThrow(/not a manifest source or registered artifact/)
    await service.dispose()
  })

  it('readSourceDocument returns the whole file with a sha256 version and reports missing paths', async () => {
    const root = await sourceProject()
    const { service } = serviceFixture(root)
    const project = await service.importProject('.')
    const document = await service.readSourceDocument(project.projectId, 'rtl/top.v')
    expect(document).toMatchObject({
      ok: true, path: 'rtl/top.v', text: 'module top; endmodule\n', size: Buffer.byteLength('module top; endmodule\n'),
    })
    if (document.ok) expect(document.version).toMatch(/^[0-9a-f]{64}$/)
    await expect(service.readSourceDocument(project.projectId, 'rtl/missing.v')).resolves.toMatchObject({ ok: false, code: 'not_found' })
    await expect(service.readSourceDocument(project.projectId, '../escape.v')).resolves.toMatchObject({ ok: false, code: 'not_found' })
    await service.dispose()
  })

  it('writeSourceDocument round-trips atomically and a stale version never touches the disk', async () => {
    const root = await sourceProject()
    const { service } = serviceFixture(root)
    const project = await service.importProject('.')
    const read = await service.readSourceDocument(project.projectId, 'rtl/top.v')
    if (!read.ok) throw new Error('expected a readable document')
    const written = await service.writeSourceDocument(project.projectId, 'rtl/top.v', 'module top; endmodule // v2\n', read.version)
    expect(written).toMatchObject({ ok: true, path: 'rtl/top.v', size: Buffer.byteLength('module top; endmodule // v2\n') })
    if (written.ok) expect(written.version).not.toBe(read.version)
    expect(await readFile(join(root, 'rtl', 'top.v'), 'utf8')).toBe('module top; endmodule // v2\n')

    const stale = await service.writeSourceDocument(project.projectId, 'rtl/top.v', 'module top; endmodule // v3\n', read.version)
    expect(stale).toMatchObject({ ok: false, code: 'stale' })
    if (!stale.ok && written.ok) expect(stale.version).toBe(written.version)
    expect(await readFile(join(root, 'rtl', 'top.v'), 'utf8')).toBe('module top; endmodule // v2\n')
    const files = await import('node:fs/promises').then(fs => fs.readdir(join(root, 'rtl')))
    expect(files.filter(name => name.endsWith('.tmp'))).toEqual([])
    await service.dispose()
  })

  it('createSourceDocument saves exact draft contents, registers the source, and refuses overwrites', async () => {
    const root = await sourceProject()
    const { service } = serviceFixture(root)
    const project = await service.importProject('.')
    const text = 'module created;\nendmodule // draft\n'
    const created = await service.createSourceDocument(project.projectId, 'rtl/created.sv', text)
    expect(created).toMatchObject({ ok: true, path: 'rtl/created.sv', size: Buffer.byteLength(text) })
    if (created.ok) expect(created.version).toMatch(/^[0-9a-f]{64}$/)
    expect(await readFile(join(root, 'rtl', 'created.sv'), 'utf8')).toBe(text)
    expect((await service.snapshot()).projects[0]?.manifest.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: 'rtl/created.sv', kind: 'verilog', included: true }),
    ]))
    await expect(service.createSourceDocument(project.projectId, 'rtl/created.sv', 'replacement'))
      .resolves.toMatchObject({ ok: false, code: 'write_failed' })
    expect(await readFile(join(root, 'rtl', 'created.sv'), 'utf8')).toBe(text)
    await service.dispose()
  })

  it('writeSourceDocument refuses artifacts, logs, and non-manifest files', async () => {
    const root = await sourceProject()
    const { service } = serviceFixture(root, new BlockingShell(true))
    const project = await service.importProject('.')
    const { jobId } = await service.run(project.projectId, {}, 'verilog')
    while ((await service.snapshot()).jobs.find(candidate => candidate.jobId === jobId)?.status === 'running') {
      await new Promise(resolve => setImmediate(resolve))
    }
    const job = (await service.snapshot()).jobs.find(candidate => candidate.jobId === jobId)!
    const artifact = job.artifacts.find(candidate => candidate.path.endsWith('wave.vcd'))!
    const current = await service.readSourceDocument(project.projectId, artifact.path)
    if (!current.ok) throw new Error('expected a readable artifact')
    await expect(service.writeSourceDocument(project.projectId, artifact.path, 'hacked\n', current.version))
      .resolves.toMatchObject({ ok: false, code: 'forbidden' })
    expect(await readFile(artifact.path, 'utf8')).toBe('zero\none\ntwo\n')
    await expect(service.writeSourceDocument(project.projectId, 'rtl/notes.txt', 'hacked\n', current.version))
      .resolves.toMatchObject({ ok: false, code: 'not_found' })
    await service.dispose()
  })

  it('document reads and writes refuse a manifest path that escapes through a symlink', async () => {
    const root = await sourceProject()
    const { service } = serviceFixture(root)
    const project = await service.importProject('.')
    const read = await service.readSourceDocument(project.projectId, 'rtl/top.v')
    if (!read.ok) throw new Error('expected a readable document')
    const outside = rootPath()
    await mkdir(outside, { recursive: true })
    await writeFile(join(outside, 'top.v'), 'module top; endmodule // outside\n')
    await rm(join(root, 'rtl'), { recursive: true })
    await symlink(outside, join(root, 'rtl'), 'junction')
    await expect(service.readSourceDocument(project.projectId, 'rtl/top.v')).resolves.toMatchObject({ ok: false, code: 'forbidden' })
    await expect(service.writeSourceDocument(project.projectId, 'rtl/top.v', 'module top; endmodule // evil\n', read.version))
      .resolves.toMatchObject({ ok: false, code: 'forbidden' })
    expect(await readFile(join(outside, 'top.v'), 'utf8')).toBe('module top; endmodule // outside\n')
    await service.dispose()
  })

  it('document reads and writes enforce the byte limit', async () => {
    const root = await sourceProject()
    await writeFile(join(root, 'rtl', 'big.v'), `module big; endmodule ${'a'.repeat(8 * 1024 * 1024)}\n`)
    const { service } = serviceFixture(root)
    const project = await service.importProject('.')
    await expect(service.readSourceDocument(project.projectId, 'rtl/big.v')).resolves.toMatchObject({ ok: false, code: 'too_large' })
    const read = await service.readSourceDocument(project.projectId, 'rtl/top.v')
    if (!read.ok) throw new Error('expected a readable document')
    await expect(service.writeSourceDocument(project.projectId, 'rtl/top.v', 'a'.repeat(8 * 1024 * 1024 + 1), read.version))
      .resolves.toMatchObject({ ok: false, code: 'too_large' })
    expect(await readFile(join(root, 'rtl', 'top.v'), 'utf8')).toBe('module top; endmodule\n')
    await service.dispose()
  })
})
