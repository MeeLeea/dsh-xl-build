/**
 * The on-disk artifact store for one run: the run directory, the workflow
 * document snapshot, the journal, and the files `output` nodes leave behind.
 *
 * The store honors `persistRuns`: when it is false every write is a no-op, so
 * the executor runs the same code path with and without persistence. Declared
 * artifact scanning stays read-only in both modes.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { appendFile, mkdir, stat, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import type { ArtifactRef } from '../events.ts'
import { artifactRef, runDir } from '../paths.ts'
import { matchArtifactFiles } from './artifacts.ts'
import type { ArtifactBaselineEntry, RunArtifactStore } from './contracts.ts'

/** Inputs the artifact store needs: its directory, its addressing session, and persistence. */
export interface RunArtifactStoreOptions {
  /** The configured runs directory. */
  readonly runsDir: string
  /** This run's identity. */
  readonly runId: string
  /** Whether the run writes to disk at all. */
  readonly persistRuns: boolean
  /** The run root session the artifact addresses are scoped to. */
  readonly sessionId: string
  /** The run's working directory; paths inside it address relatively. */
  readonly cwd: string | undefined
}

/** The display path of a scanned file: run-relative when inside the cwd, absolute otherwise. */
function scanDisplayPath(cwd: string, absPath: string): string {
  const rel = relative(cwd, absPath)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return absPath.replaceAll(sep, '/')
  return rel.replaceAll(sep, '/')
}

/**
 * Create the on-disk artifact store for one run.
 * @param options - the runs directory, run identity, addressing session, and persistence flag.
 * @returns the store used by the executor.
 */
export function createRunArtifactStore(options: RunArtifactStoreOptions): RunArtifactStore {
  const { runId, persistRuns } = options
  const directory = runDir(options.runsDir, runId)
  return {
    async init(document) {
      if (!persistRuns) return
      await mkdir(join(directory, 'artifacts'), { recursive: true })
      await writeFile(join(directory, 'workflow.json'), JSON.stringify(document, null, 2), 'utf8')
    },
    async appendJournal(name, payload) {
      if (!persistRuns) return
      await appendFile(join(directory, 'journal.jsonl'), JSON.stringify({ name, payload }) + '\n', 'utf8')
    },
    writeArtifact(nodeId, filename, content) {
      if (!persistRuns) return undefined
      const relative = join('artifacts', nodeId, filename)
      mkdirSync(join(directory, 'artifacts', nodeId), { recursive: true })
      const absPath = join(directory, relative)
      writeFileSync(absPath, content, 'utf8')
      return artifactRef({
        nodeId,
        sessionId: options.sessionId,
        cwd: options.cwd,
        absPath,
        displayPath: relative,
        bytes: Buffer.byteLength(content, 'utf8'),
      })
    },
    async snapshotArtifacts(patterns) {
      const cwd = options.cwd
      const baseline = new Map<string, ArtifactBaselineEntry>()
      if (cwd === undefined || patterns.length === 0) return baseline
      for (const absPath of await matchArtifactFiles(cwd, patterns)) {
        try {
          const info = await stat(absPath)
          baseline.set(absPath, { mtimeMs: info.mtimeMs, size: info.size })
        } catch {
          // A file vanishing mid-snapshot is simply not baselined; the
          // post-run scan decides whether it reappeared.
        }
      }
      return baseline
    },
    async scanArtifacts(nodeId, patterns, baseline) {
      const cwd = options.cwd
      if (cwd === undefined || patterns.length === 0) return []
      const refs: ArtifactRef[] = []
      for (const absPath of await matchArtifactFiles(cwd, patterns)) {
        let bytes: number | undefined
        try {
          const info = await stat(absPath)
          // The run cwd is shared with earlier runs, whose leftovers match the
          // same patterns. The baseline remembers what already matched before
          // this node started, so an untouched left file stays out while a
          // file the node created or rewrote counts. Timestamps are compared
          // to the baseline rather than to the wall clock: filesystem clocks
          // can lag or round against `Date.now()`, and that comparison made a
          // node's own first writes look like leftovers.
          const before = baseline?.get(absPath)
          if (before !== undefined && before.mtimeMs === info.mtimeMs && before.size === info.size) continue
          bytes = info.size
        } catch {
          // A file vanishing mid-scan keeps its link but loses its size.
        }
        refs.push(artifactRef({
          nodeId,
          sessionId: options.sessionId,
          cwd,
          absPath,
          displayPath: scanDisplayPath(cwd, absPath),
          ...(bytes !== undefined ? { bytes } : {}),
        }))
      }
      return refs
    },
    saveNodeOutput(nodeId, output) {
      if (!persistRuns) return
      try {
        mkdirSync(join(directory, 'outputs'), { recursive: true })
        writeFileSync(
          join(directory, 'outputs', `${nodeId}.json`),
          JSON.stringify({ version: 1, output: output === undefined ? null : output }) + '\n',
          'utf8',
        )
      } catch {
        // Best-effort persistence: the journal keeps the digest, and a later
        // retry without this file degrades to re-executing the node.
      }
    },
    readNodeOutput(nodeId) {
      if (!persistRuns) return undefined
      try {
        const raw = readFileSync(join(directory, 'outputs', `${nodeId}.json`), 'utf8')
        const parsed: unknown = JSON.parse(raw)
        if (parsed === null || typeof parsed !== 'object' || !('output' in parsed)) return undefined
        return (parsed as { output: unknown }).output
      } catch {
        return undefined
      }
    },
  }
}
