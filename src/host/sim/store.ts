/** Global filesystem persistence for simulation projects, jobs and checks. */
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import type { PluginRecordMap } from '@deepseek-ai/dsh-session/types'
import type { Config } from '../config.ts'
import {
  SimCheckDoneRecordSchema,
  SimJobEndRecordSchema,
  SimJobStartRecordSchema,
  XL_EVENTS,
  type SimJobEndPayload,
  type XlEventType,
} from '../events.ts'
import {
  XlBuildProjectionStateSchema,
  applyXlBuildRecord,
  buildXlBuildView,
  emptyXlBuildProjection,
  type XlBuildProjectionView,
} from '../projection.ts'
import { SimulationProjectStore } from './project.ts'
import { loadSimulationJob } from './runner.ts'

export type XlBuildSimView = XlBuildProjectionView['sim']

const SnapshotFileSchema = z.object({
  version: z.literal(1),
  sequence: z.number().int().nonnegative(),
  state: XlBuildProjectionStateSchema,
})

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(join(path, '..'), { recursive: true })
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  try {
    await rename(temporary, path)
  } catch {
    await rm(path, { force: true })
    try {
      await rename(temporary, path)
    } catch (error) {
      await rm(temporary, { force: true })
      throw error
    }
  }
}

/**
 * The Session fold remains the compatibility reader; this store owns the same
 * pure simulation fold without writing any Session event. Every mutation is
 * serialized and atomically persisted before its caller observes completion.
 */
export class SimulationStateStore {
  readonly ready: Promise<void>
  private state = emptyXlBuildProjection()
  private sequence = 0
  private queue: Promise<void> = Promise.resolve()

  constructor(
    private readonly config: Config,
    readonly simDir: string,
    private readonly projects: SimulationProjectStore,
    private readonly warn: (message: string) => void,
  ) {
    this.ready = this.initialize()
  }

  private apply(type: XlEventType, data: unknown): void {
    this.sequence += 1
    this.state = applyXlBuildRecord(this.state, { type, seq: this.sequence, data })
  }

  private async persist(): Promise<void> {
    await writeJson(join(this.simDir, 'snapshot.json'), {
      version: 1,
      sequence: this.sequence,
      state: this.state,
    })
    await writeJson(join(this.simDir, 'checks.json'), this.state.sim.checks)
  }

  private async initialize(): Promise<void> {
    try {
      const parsed = SnapshotFileSchema.safeParse(JSON.parse(await readFile(join(this.simDir, 'snapshot.json'), 'utf8')))
        if (parsed.success) {
          this.state = parsed.data.state
          this.sequence = parsed.data.sequence
        }
    } catch {
      // Manifests and job/result files below independently rebuild the index.
    }
    // A running state left by an earlier Host has no process in this process.
    for (const job of this.state.sim.jobs.filter(candidate => candidate.status === 'running')) {
      const endedAt = Date.now()
      const terminal: SimJobEndPayload = {
        version: 1,
        jobId: job.jobId,
        projectId: job.projectId,
        tool: job.tool,
        rootPath: job.rootPath,
        settings: job.settings,
        startedAt: job.startedAt,
        endedAt,
        durationMs: Math.max(0, endedAt - job.startedAt),
        status: 'aborted',
        phases: job.phases,
        error: 'simulation was interrupted when the previous Host stopped',
        diagnostics: [],
        truncated: false,
        artifacts: [],
      }
      this.apply(XL_EVENTS.simJobEnd, terminal)
    }
    await this.scan(false)
    await this.persist()
  }

  /** Merge newly migrated files without replacing any known live global job. */
  async recover(): Promise<void> {
    await this.ready
    const operation = this.queue.then(async () => {
      await this.scan(true)
      await this.persist()
    })
    this.queue = operation.catch(() => {})
    return operation
  }

  private async scan(merge: boolean): Promise<void> {
    for (const project of await this.projects.list()) {
      this.apply(XL_EVENTS.simProjectUpdated, { version: 1, ...project })
    }
    try {
      const checks = XlBuildProjectionStateSchema.shape.sim.shape.checks.parse(
        JSON.parse(await readFile(join(this.simDir, 'checks.json'), 'utf8')),
      )
      this.state = {
        ...this.state,
        sim: { ...this.state.sim, checks: { ...checks, ...this.state.sim.checks } },
      }
    } catch {
      // No persisted checks yet, or an invalid optional cache; snapshot remains valid.
    }
    let names: string[] = []
    try {
      names = await readdir(this.simDir)
    } catch {
      return
    }
    for (const name of names.filter(candidate => candidate.startsWith('job-')).sort()) {
      if (merge && this.state.sim.jobs.some(job => job.jobId === name)) continue
      try {
        const job = await loadSimulationJob(this.simDir, name)
        const start = SimJobStartRecordSchema.parse({
          version: 1,
          jobId: job.jobId,
          projectId: job.projectId,
          tool: job.tool,
          rootPath: job.rootPath,
          settings: job.settings,
          startedAt: job.startedAt,
        })
        this.apply(XL_EVENTS.simJobStart, start)
        let terminal: SimJobEndPayload | undefined
        try {
          terminal = SimJobEndRecordSchema.parse(JSON.parse(await readFile(join(this.simDir, name, 'result.json'), 'utf8')))
        } catch {
          const endedAt = Date.now()
          terminal = {
            ...start,
            endedAt,
            durationMs: Math.max(0, endedAt - job.startedAt),
            status: 'aborted',
            phases: [],
            error: 'simulation result is unavailable; the previous Host did not settle this job',
            diagnostics: [],
            truncated: false,
            artifacts: [],
          }
          await writeJson(join(this.simDir, name, 'result.json'), terminal)
          await writeJson(join(this.simDir, name, 'job.json'), { ...job, status: 'aborted', endedAt })
        }
        this.apply(XL_EVENTS.simJobEnd, terminal)
      } catch (error) {
        this.warn(`xl-build simulation: ignored invalid global job ${name}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  async record<K extends XlEventType>(type: K, payload: PluginRecordMap[K]): Promise<void> {
    await this.ready
    const operation = this.queue.then(async () => {
      const previous = this.state
      const previousSequence = this.sequence
      this.apply(type, payload)
      try {
        await this.persist()
      } catch (error) {
        this.state = previous
        this.sequence = previousSequence
        throw error
      }
    })
    this.queue = operation.catch(() => {})
    return operation
  }

  async snapshot(): Promise<XlBuildSimView> {
    await this.ready
    await this.queue
    return buildXlBuildView(this.state, this.config).sim
  }

  async check(projectId: string, path: string): Promise<unknown> {
    await this.ready
    await this.queue
    return this.state.sim.checks[`${projectId}:${path}`]
  }

  /** Test and migration hook for validating a recovered check record. */
  async checkPayload(projectId: string, path: string): Promise<z.infer<typeof SimCheckDoneRecordSchema> | undefined> {
    const value = await this.check(projectId, path)
    const parsed = SimCheckDoneRecordSchema.safeParse(value)
    return parsed.success ? parsed.data : undefined
  }
}
