/**
 * The workflow's cross-run distilled memory: one bounded Markdown file per workflow id.
 *
 * The file is the only source of truth (plan.md §6.8): a run reads it once at start
 * and injects it only through the `{{memory}}` template reference and the
 * `context: { from: 'memory' }` preamble; after the run ends one curation activation
 * rewrites it wholesale. A missing file or a disabled switch yields the empty string
 * so workflows stay portable across deployments.
 *
 * Text between the invariant markers survives every curation verbatim: the engine
 * re-asserts the previous block over the curator's rewrite, because the curator
 * rewrites wholesale and once mis-derived a "no-ask rule" from an unattended abort.
 */
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { AgentRunner } from '../agents/run.ts'
import type { AgentSpec } from '../agents/spec.ts'
import type { MemoryUpdatedPayload } from '../events.ts'
import { cutToBytes } from './bytes.ts'
import type { RunSummary } from './contracts.ts'

/** Options the composition root binds from `Config`. */
export interface ReadMemoryOptions {
  /** Directory holding one `<workflowId>.md` file per workflow. */
  readonly memoryDir: string
  /** The memory switch; `false` skips both the read and the curation pass. */
  readonly memoryEnabled: boolean
  /** Byte ceiling on the injected text. */
  readonly memoryMaxBytes: number
}

/**
 * Read one workflow's memory document.
 * @param workflowId - the workflow whose memory file is read.
 * @param options - the configured directory, switch, and byte ceiling.
 * @returns the memory text truncated to `memoryMaxBytes` bytes; '' when the
 *   switch is off or the file does not exist.
 */
export function readMemory(workflowId: string, options: ReadMemoryOptions): string {
  if (!options.memoryEnabled) return ''
  let text: string
  try {
    text = readFileSync(memoryFile(options.memoryDir, workflowId), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''
    throw error
  }
  return Buffer.byteLength(text, 'utf8') > options.memoryMaxBytes
    ? cutToBytes(text, options.memoryMaxBytes)
    : text
}

/** The memory file for one workflow id inside the configured directory. */
function memoryFile(memoryDir: string, workflowId: string): string {
  return join(memoryDir, workflowId + '.md')
}

/**
 * Write the memory file atomically: temp file first, rename over the target, so a
 * crash mid-write never leaves a half-written memory behind.
 */
async function writeMemoryFile(memoryDir: string, workflowId: string, memory: string): Promise<void> {
  await mkdir(memoryDir, { recursive: true })
  const temp = join(memoryDir, workflowId + '.' + randomUUID() + '.tmp')
  try {
    await writeFile(temp, memory, 'utf8')
    await rename(temp, memoryFile(memoryDir, workflowId))
  } finally {
    try {
      await rm(temp, { force: true })
    } catch {
      // Best-effort temp cleanup: the write or rename failure above is the one
      // the caller reports, and an untouched target survives either way.
    }
  }
}

/** Inputs for one curation pass; the curator serializes passes per workflow id. */
export interface CurateMemoryInput<P> {
  /** The settled run's identity, carried into the memory-updated record. */
  readonly runId: string
  readonly workflowId: string
  /** The finished run's digest text (`runDigestText`). */
  readonly runDigest: string
  /** Activation parent: the settled run's session agent. */
  readonly parent: P
  /** Journal sink bound to the run session; delivers the memory-updated record. */
  readonly record: (payload: MemoryUpdatedPayload) => Promise<void> | void
  /** Resolves `Config.memoryCurator` at pass time so hot reloads apply. */
  readonly resolveCurator: () => AgentSpec | undefined
}

/** The curation queue for one plugin instance, serialized per workflow id. */
export interface MemoryCurator<P> {
  /**
   * Enqueue one curation pass.
   * @param input - the settled run and the sink for its memory-updated record.
   * @returns a promise that settles when this pass and every earlier pass for the
   *   same workflow id have finished; never rejects.
   */
  curate(input: CurateMemoryInput<P>): Promise<void>
  /** Abort the in-flight curation activation; the memory file is untouched. */
  dispose(): void
}

/** Extract the memory string from a structured curator result; undefined when the shape mismatches. */
function structuredMemory(structured: unknown): string | undefined {
  if (structured === null || typeof structured !== 'object') return undefined
  const memory = (structured as { memory?: unknown }).memory
  return typeof memory === 'string' ? memory : undefined
}

/**
 * Markers around the engine-preserved invariant block. Keep the marker strings in
 * sync with the memory-curator prompt, which instructs the curator to copy the
 * block forward verbatim; the engine enforces it regardless of what it does.
 */
export const INVARIANT_BEGIN = '<!-- invariant:begin -->'
export const INVARIANT_END = '<!-- invariant:end -->'

const INVARIANT_SPAN = /<!--\s*invariant:begin\s*-->[\s\S]*?<!--\s*invariant:end\s*-->/

/**
 * Extract the invariant block (markers included) from a memory document.
 * @param memory - the document that may carry one invariant block.
 * @returns the first marked span verbatim, or '' when the document has none.
 */
export function extractInvariantBlock(memory: string): string {
  const match = INVARIANT_SPAN.exec(memory)
  return match === null ? '' : match[0]
}

/**
 * Re-assert the previous invariant block over the curator's rewrite. The rewrite
 * is kept as-is when it already carries the block verbatim; otherwise any block
 * the rewrite did carry is stripped and the authoritative one appended, with the
 * rewrite trimmed so the combined document stays within the byte ceiling.
 * @param curated - the curator's rewritten memory.
 * @param block - the previous invariant block, markers included ('' when none).
 * @param maxBytes - the memory byte ceiling.
 * @returns the memory text to persist.
 */
export function enforceInvariantBlock(curated: string, block: string, maxBytes: number): string {
  if (block === '' || curated.includes(block)) return curated
  const blockBytes = Buffer.byteLength(block, 'utf8')
  const head = curated.replace(INVARIANT_SPAN, '').trimEnd()
  if (head === '') return blockBytes > maxBytes ? cutToBytes(block, maxBytes) : block
  const room = maxBytes - blockBytes - 2 // the joining blank line
  const trimmed = room <= 0 ? '' : cutToBytes(head, room).trimEnd()
  if (trimmed === '') return blockBytes > maxBytes ? cutToBytes(block, maxBytes) : block
  return trimmed + '\n\n' + block
}

/**
 * Create the memory curation queue.
 * @param options - the shared agent runner, the curator config slice, and the
 *   memory directory and ceiling.
 * @returns the queue; passes for the same workflow id run FIFO, passes for
 *   different ids run concurrently.
 */
export function createMemoryCurator<P>(options: {
  readonly runner: AgentRunner<P>
  /** The configured curator id, named in the record when it cannot resolve. */
  readonly curatorId: string
  readonly memoryDir: string
  readonly memoryEnabled: boolean
  readonly memoryMaxBytes: number
}): MemoryCurator<P> {
  const chains = new Map<string, Promise<void>>()
  // Owned cancellation: `dispose()` aborts whatever curation activation is in
  // flight, so unload never waits on a model call that no longer has a consumer.
  const abort = new AbortController()
  const runOne = async (input: CurateMemoryInput<P>): Promise<void> => {
    const emit = async (outcome: 'updated' | 'kept', fields: { bytes?: number, reason?: string }): Promise<void> => {
      await input.record({
        version: 1,
        runId: input.runId,
        workflowId: input.workflowId,
        outcome,
        ...fields.bytes !== undefined ? { bytes: fields.bytes } : {},
        ...fields.reason !== undefined ? { reason: fields.reason } : {},
      })
    }
    const spec = input.resolveCurator()
    if (spec === undefined) {
      await emit('kept', { reason: `curator agent "${options.curatorId}" is not defined` })
      return
    }
    const previousMemory = readMemory(input.workflowId, {
      memoryDir: options.memoryDir,
      memoryEnabled: true,
      memoryMaxBytes: options.memoryMaxBytes,
    })
    const execution = await options.runner.start({
      spec,
      task: `[run digest]\n${input.runDigest}\n\n[workflow memory]\n${previousMemory}`,
      parent: input.parent,
      signal: abort.signal,
      delivery: 'caller',
    })
    const result = await execution.result
    if (result.stopReason !== 'completed') {
      await emit('kept', { reason: result.diagnostic ?? `curator activation ended (${result.stopReason})` })
      return
    }
    const memory = structuredMemory(result.structured)
    if (memory === undefined) {
      await emit('kept', { reason: 'curator output did not satisfy the { memory: string } schema' })
      return
    }
    const bytes = Buffer.byteLength(memory, 'utf8')
    if (bytes > options.memoryMaxBytes) {
      await emit('kept', { reason: `curated memory is ${bytes} bytes, over the ${options.memoryMaxBytes}-byte ceiling` })
      return
    }
    // The invariant block is engine ground truth: whatever the rewrite did to
    // it is undone here so no curation can drop or reword it.
    const final = enforceInvariantBlock(memory, extractInvariantBlock(previousMemory), options.memoryMaxBytes)
    try {
      await writeMemoryFile(options.memoryDir, input.workflowId, final)
    } catch (error) {
      await emit('kept', { reason: `memory write failed: ${(error as Error).message}` })
      return
    }
    await emit('updated', { bytes: Buffer.byteLength(final, 'utf8') })
  }
  return {
    curate: (input) => {
      if (!options.memoryEnabled) return Promise.resolve()
      const previous = chains.get(input.workflowId) ?? Promise.resolve()
      const pass = previous
        .then(() => runOne(input), () => runOne(input))
        .catch(() => {
          // A record-sink failure leaves nothing recordable; the memory file is
          // untouched either way and the chain must stay alive for the next pass.
        })
      chains.set(input.workflowId, pass)
      // Drop the settled entry only while it is still the tail: a newer pass for
      // the same id must keep its chain, and the map must not grow per workflow.
      void pass.then(() => {
        if (chains.get(input.workflowId) === pass) chains.delete(input.workflowId)
      })
      return pass
    },
    dispose: () => {
      abort.abort()
    },
  }
}

/** Output values longer than this are capped in the digest; the curator sees the shape, not the full artifact. */
const DIGEST_OUTPUT_CAP = 500

/**
 * Assemble the bounded digest text the curator receives: the run outcome, one line
 * per node end and node error, the failures, the artifacts, and the rendered outputs.
 * @param summary - the settled run summary.
 * @param nodeEvents - lines captured from the run's node-end and node-error records.
 * @returns the digest text.
 */
export function runDigestText(summary: RunSummary, nodeEvents: readonly string[]): string {
  const lines = [
    `run ${summary.runId} on workflow ${summary.workflowId}: ${summary.outcome} in ${summary.totalDurationMs}ms`,
    ...nodeEvents,
  ]
  for (const failure of summary.failures) lines.push(`[failure ${failure.nodeId}] ${failure.message}`)
  for (const artifact of summary.artifacts) lines.push(`[artifact ${artifact.nodeId}] ${artifact.id}`)
  for (const [name, value] of Object.entries(summary.outputs)) {
    lines.push(`[output ${name}] ${value.length > DIGEST_OUTPUT_CAP ? value.slice(0, DIGEST_OUTPUT_CAP) + '…' : value}`)
  }
  return lines.join('\n')
}
