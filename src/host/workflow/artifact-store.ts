/**
 * The on-disk artifact store for one run: the run directory, the workflow
 * document snapshot, the journal, and the files `output` nodes leave behind.
 *
 * The store honors `persistRuns`: when it is false every write is a no-op, so
 * the executor runs the same code path with and without persistence. Declared
 * artifact scanning stays read-only in both modes.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { appendFile, mkdir, stat, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import type { ArtifactRef } from '../events.ts'
import { artifactRef, runDir } from '../paths.ts'
import { matchArtifactFiles } from './artifacts.ts'
import type { RunArtifactStore } from './contracts.ts'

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
    async scanArtifacts(nodeId, patterns, writtenSince) {
      const cwd = options.cwd
      if (cwd === undefined || patterns.length === 0) return []
      const refs: ArtifactRef[] = []
      for (const absPath of await matchArtifactFiles(cwd, patterns)) {
        let bytes: number | undefined
        try {
          const info = await stat(absPath)
          // The run cwd is shared with earlier runs, whose leftovers match
          // the same patterns. A file counts as this node's output when it
          // was modified since the node started, or created since then: a
          // copy with a preserved mtime (Copy-Item, `cp -p`, archive
          // extraction) still shows a fresh birth time, so either timestamp
          // proves it. Without a bound every match still counts.
          if (writtenSince !== undefined && info.mtimeMs < writtenSince && info.birthtimeMs < writtenSince) continue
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
  }
}
