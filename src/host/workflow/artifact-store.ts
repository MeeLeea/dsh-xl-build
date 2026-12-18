/**
 * The on-disk artifact store for one run: the run directory, the workflow
 * document snapshot, the journal, the files `output` nodes leave behind, and
 * the handoff manifests declared artifacts settle into.
 *
 * The store honors `persistRuns`: when it is false every disk write is a no-op
 * and no file is copied, so the executor runs the same code path with and
 * without persistence while the handoff manifests stay available in memory.
 * Declared artifact scanning is read-only against the run cwd in both modes.
 */
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import type { Stats } from 'node:fs'
import { appendFile, mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import type { ArtifactHandoffMode } from '../config.ts'
import type { ArtifactRef, HandoffFile } from '../events.ts'
import { artifactRef, runDir } from '../paths.ts'
import { matchArtifactDeclarations, matchArtifactFiles, type ArtifactDeclaration } from './artifacts.ts'
import type {
  ArtifactBaseline,
  ArtifactBaselineEntry,
  ArtifactIndexFile,
  DeclaredArtifactScan,
  NodeArtifactIndex,
  NodeManifestInput,
  RunArtifactStore,
} from './contracts.ts'

/** Inputs the artifact store needs: its directory, its addressing session, and its policy. */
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
  /** Handoff mode; defaults to `off`, which keeps the legacy reference-only scan. */
  readonly handoff?: ArtifactHandoffMode
  /** Per-file byte ceiling for one copied handoff file; undefined applies no ceiling. */
  readonly artifactMaxBytes?: number
  /** Byte ceiling for one node's total copied handoff set; undefined applies no ceiling. */
  readonly artifactMaxTotalBytes?: number
  /** Number of `attempts/<round>-<attempt>/` manifests kept per node; undefined keeps all. */
  readonly artifactAttemptHistory?: number
  /** Byte budget for the rendered `.files` index; the engine falls back to `edgeMaxBytes`. */
  readonly indexMaxBytes?: number
  /** This run's scratch directory, exposed as the `{{run.scratchDir}}` root. */
  readonly scratchDir?: string
  /** Whether the run's `scratch/` directory survives settle; defaults to false (delete it). */
  readonly keepScratch?: boolean
  /**
   * Explicit run directory overriding `<runsDir>/<runId>`. A nested run passes
   * its composed path here so `runId` still names the run while the store roots
   * under its parent's directory.
   */
  readonly directory?: string
}

/** One node's handoff manifest as `nodes/<nodeId>/manifest.json` stores it. */
export interface NodeManifest {
  readonly version: 1
  readonly runId: string
  readonly nodeId: string
  readonly round: number
  readonly attempt: number
  readonly generatedAt: string
  readonly summary?: string
  readonly files: readonly HandoffFile[]
}

/** One run-index entry: a handoff file plus the node whose settlement owns it. */
export type RunManifestFile = HandoffFile & {
  /** The node whose settlement currently owns this path. */
  readonly nodeId: string
  /** Node ids whose entry for this path this one replaced, oldest first. */
  readonly supersededBy?: readonly string[]
}

/** The run-root index at `manifest.json`: handoff entries merged by path. */
export interface RunManifest {
  readonly version: 1
  readonly runId: string
  readonly generatedAt: string
  readonly files: readonly RunManifestFile[]
}

/** One path spelled with `/` separators wherever the platform uses another one. */
function toSlashes(path: string): string {
  return path.replaceAll(sep, '/')
}

/** The display path of a scanned file: run-relative when inside the cwd, absolute otherwise. */
function scanDisplayPath(cwd: string, absPath: string): string {
  const rel = relative(cwd, absPath)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return toSlashes(absPath)
  return toSlashes(rel)
}

/** Whether a run-relative path is a safe copy target (`copy` only). */
function copiable(displayPath: string): boolean {
  if (isAbsolute(displayPath)) return false
  return displayPath.split('/').every((segment) => segment !== '' && segment !== '..')
}

/** Whether an on-disk node manifest already holds this settlement; `generatedAt` is excluded from the comparison. */
async function manifestUnchanged(path: string, manifest: NodeManifest): Promise<boolean> {
  let parsed: unknown
  try {
    parsed = JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return false
  }
  if (parsed === null || typeof parsed !== 'object') return false
  const record = parsed as { readonly [key: string]: unknown }
  return (
    record.version === manifest.version &&
    record.runId === manifest.runId &&
    record.nodeId === manifest.nodeId &&
    record.round === manifest.round &&
    record.attempt === manifest.attempt &&
    (record.summary ?? undefined) === manifest.summary &&
    JSON.stringify(record.files ?? null) === JSON.stringify(manifest.files)
  )
}

/** Whether `path` stays inside `root` (both real paths, symlinks resolved). */
function insideRoot(root: string, path: string): boolean {
  const rel = relative(root, path)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

/** The real path of `path`, or undefined when it cannot be resolved (missing link, race). */
async function realPathOf(path: string): Promise<string | undefined> {
  try {
    return await realpath(path)
  } catch {
    return undefined
  }
}

/** Copy one scanned file into the run directory; the run-relative stored path, or undefined on failure. */
async function copyIntoRun(
  directory: string,
  nodeId: string,
  displayPath: string,
  content: Buffer,
): Promise<string | undefined> {
  const storedPath = ['nodes', nodeId, 'files', ...displayPath.split('/')].join('/')
  const target = join(directory, ...storedPath.split('/'))
  const temp = `${target}.tmp`
  try {
    await mkdir(dirname(target), { recursive: true })
    // The segments of `storedPath` are validated, but a symlink planted at an
    // inner directory could still redirect the copy outside the run directory;
    // the resolved target directory must stay inside the resolved run root.
    const [realRoot, realTargetDir] = await Promise.all([realPathOf(directory), realPathOf(dirname(target))])
    if (realRoot === undefined || realTargetDir === undefined || !insideRoot(realRoot, realTargetDir)) return undefined
    await writeFile(temp, content)
    try {
      await rename(temp, target)
    } catch {
      // Windows cannot rename over an existing file; retry after removing it.
      await rm(target, { force: true })
      await rename(temp, target)
    }
    return toSlashes(storedPath)
  } catch {
    try { await rm(temp, { force: true }) } catch { /* Best-effort cleanup of the temp file. */ }
    return undefined
  }
}

/** One handoff entry with its manifest paths normalized to `/` separators. */
function normalizeHandoffFile(file: HandoffFile): HandoffFile {
  return {
    ...file,
    path: toSlashes(file.path),
    ...(file.storedPath !== undefined ? { storedPath: toSlashes(file.storedPath) } : {}),
  }
}

/** Numeric ordering of a `round-attempt` attempts directory name; larger is newer. */
function attemptOrder(name: string): number {
  const [round, attempt] = name.split('-').map((part) => Number.parseInt(part, 10))
  return (round ?? 0) * 1_000_000 + (attempt ?? 0)
}

/** Keep only the newest `keep` attempt directories for one node. */
async function pruneAttempts(directory: string, nodeId: string, keep: number | undefined): Promise<void> {
  if (keep === undefined) return
  const attemptsDir = join(directory, 'nodes', nodeId, 'attempts')
  let names: string[]
  try {
    names = (await readdir(attemptsDir, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
  } catch {
    return // Nothing written yet.
  }
  names.sort((left, right) => attemptOrder(right) - attemptOrder(left))
  for (const name of names.slice(keep)) {
    try {
      await rm(join(attemptsDir, name), { recursive: true, force: true })
    } catch {
      // Best-effort retention: a failed prune only leaves an extra manifest.
    }
  }
}

/**
 * Create the on-disk artifact store for one run.
 * @param options - the runs directory, run identity, addressing session, persistence, and handoff policy.
 * @returns the store used by the executor.
 */
export function createRunArtifactStore(options: RunArtifactStoreOptions): RunArtifactStore {
  const { runId, persistRuns } = options
  const handoff = options.handoff ?? 'off'
  const keepScratch = options.keepScratch ?? false
  const directory = options.directory ?? runDir(options.runsDir, runId)
  // In-memory handoff views: populated in both persistence modes so the
  // artifact index is available even when nothing lands on disk.
  const nodeManifests = new Map<string, { readonly summary: string, readonly files: readonly HandoffFile[] }>()
  const runFiles = new Map<string, RunManifestFile>()

  /** The run-root index document built from the merged in-memory entries. */
  const runManifestDocument = (): RunManifest => ({
    version: 1,
    runId,
    generatedAt: new Date().toISOString(),
    files: [...runFiles.values()],
  })

  /** Whether one matched file may be copied into the run directory under the caps. */
  const copyEligible = (role: HandoffFile['role'], displayPath: string, bytes: number, copiedBytes: number): boolean => {
    if (handoff !== 'copy' || !persistRuns) return false
    // In-place modifications stay in the project; only handoff entries are copied.
    if (role !== 'handoff') return false
    if (!copiable(displayPath)) return false
    const maxBytes = options.artifactMaxBytes
    if (maxBytes !== undefined && bytes > maxBytes) return false
    const maxTotal = options.artifactMaxTotalBytes
    if (maxTotal !== undefined && copiedBytes + bytes > maxTotal) return false
    return true
  }

  /** Resolve declarations to references and the handoff manifest of one settlement. */
  const scanDeclared = async (
    nodeId: string,
    decls: readonly ArtifactDeclaration[],
    baseline?: ArtifactBaseline,
  ): Promise<DeclaredArtifactScan> => {
    const cwd = options.cwd
    if (cwd === undefined || decls.length === 0) return { refs: [], handoff: [] }
    const matched = await matchArtifactDeclarations(cwd, decls)
    if (handoff === 'off') {
      // Legacy behavior: references only, no role, no digest, no manifest.
      const offRefs: ArtifactRef[] = []
      for (const artifact of matched) {
        const absPath = artifact.path
        let bytes: number | undefined
        try {
          const info = await stat(absPath)
          const before = baseline?.get(absPath)
          if (before !== undefined && before.mtimeMs === info.mtimeMs && before.size === info.size) continue
          bytes = info.size
        } catch {
          // A file vanishing mid-scan keeps its link but loses its size.
        }
        offRefs.push(artifactRef({
          nodeId,
          sessionId: options.sessionId,
          cwd,
          absPath,
          displayPath: scanDisplayPath(cwd, absPath),
          ...(bytes !== undefined ? { bytes } : {}),
        }))
      }
      return { refs: offRefs, handoff: [] }
    }
    const refs: ArtifactRef[] = []
    const files: HandoffFile[] = []
    let copiedBytes = 0
    const realCwd = await realPathOf(cwd)
    for (const artifact of matched) {
      const absPath = artifact.path
      const displayPath = scanDisplayPath(cwd, absPath)
      let info: Stats | undefined
      let content: Buffer | undefined
      try {
        info = await stat(absPath)
        // The baseline remembers what already matched before this node
        // started; an untouched left file stays out while a created or
        // rewritten file counts.
        const before = baseline?.get(absPath)
        if (before !== undefined && before.mtimeMs === info.mtimeMs && before.size === info.size) continue
        content = await readFile(absPath)
      } catch {
        info = undefined
        content = undefined
      }
      if (info === undefined || content === undefined) {
        // The file vanished after matching: keep the link, record the miss,
        // and let the index drop it.
        refs.push(artifactRef({ nodeId, sessionId: options.sessionId, cwd, absPath, displayPath }))
        files.push({
          path: displayPath,
          bytes: 0,
          sha256: '',
          role: artifact.role,
          copied: false,
          missing: true,
          ...(artifact.title !== undefined ? { title: artifact.title } : {}),
          ...(artifact.summary !== undefined ? { summary: artifact.summary } : {}),
        })
        continue
      }
      const bytes = content.byteLength
      const sha256 = createHash('sha256').update(content).digest('hex')
      // A matched path inside the cwd may still be a symlink out of it; the
      // copy source must resolve inside the resolved cwd, or the entry
      // degrades to a reference like an over-cap file does.
      let copyAllowed = copyEligible(artifact.role, displayPath, bytes, copiedBytes)
      if (copyAllowed) {
        const realSource = await realPathOf(absPath)
        if (realCwd === undefined || realSource === undefined || !insideRoot(realCwd, realSource)) copyAllowed = false
      }
      const storedPath = copyAllowed
        ? await copyIntoRun(directory, nodeId, displayPath, content)
        : undefined
      if (storedPath !== undefined) copiedBytes += bytes
      const ref = artifactRef({
        nodeId,
        sessionId: options.sessionId,
        cwd,
        absPath,
        displayPath,
        bytes,
      })
      refs.push({
        ...ref,
        role: artifact.role,
        ...(artifact.title !== undefined ? { title: artifact.title } : {}),
      })
      files.push({
        path: displayPath,
        bytes,
        sha256,
        role: artifact.role,
        copied: storedPath !== undefined,
        ...(storedPath !== undefined ? { storedPath } : {}),
        ...(artifact.title !== undefined ? { title: artifact.title } : {}),
        ...(artifact.summary !== undefined ? { summary: artifact.summary } : {}),
      })
    }
    return { refs, handoff: files }
  }

  /** Record one node's settlement in memory and, when persisted, on disk. */
  const writeNodeManifest = async (input: NodeManifestInput): Promise<void> => {
    // Every manifest and index path is written `/`-separated: a path built from
    // a platform `relative()` result (backslashes on Windows) must read the
    // same on every host.
    const files = input.files.map(normalizeHandoffFile)
    const manifest: NodeManifest = {
      version: 1,
      runId,
      nodeId: input.nodeId,
      round: input.round,
      attempt: input.attempt,
      generatedAt: new Date().toISOString(),
      ...(input.summary !== undefined ? { summary: input.summary } : {}),
      files,
    }
    nodeManifests.set(input.nodeId, { summary: input.summary ?? '', files })
    // Run-root index: handoff entries merge by path, the last completed node
    // wins, and the replaced node ids are recorded on the surviving entry.
    for (const file of files) {
      if (file.role !== 'handoff' || file.missing === true) continue
      const existing = runFiles.get(file.path)
      const supersededBy = existing === undefined
        ? []
        : existing.nodeId === input.nodeId
          ? existing.supersededBy ?? []
          : [...(existing.supersededBy ?? []), existing.nodeId]
      runFiles.set(file.path, {
        ...file,
        nodeId: input.nodeId,
        ...(supersededBy.length > 0 ? { supersededBy } : {}),
      })
    }
    if (!persistRuns) return
    try {
      const nodeDir = join(directory, 'nodes', input.nodeId)
      const manifestPath = join(nodeDir, 'manifest.json')
      const serialized = JSON.stringify(manifest, null, 2)
      // A retry rewrite of a restored settle serializes with a fresh
      // `generatedAt`; when everything else matches, the disk already holds
      // this manifest and only the in-memory views and the run index refresh.
      if (!(await manifestUnchanged(manifestPath, manifest))) {
        const attemptDir = join(nodeDir, 'attempts', `${input.round}-${input.attempt}`)
        await mkdir(attemptDir, { recursive: true })
        await writeFile(manifestPath, serialized, 'utf8')
        await writeFile(join(attemptDir, 'manifest.json'), serialized, 'utf8')
        await pruneAttempts(directory, input.nodeId, options.artifactAttemptHistory)
      }
      await writeFile(join(directory, 'manifest.json'), JSON.stringify(runManifestDocument(), null, 2), 'utf8')
    } catch {
      // Best-effort: a failed manifest write never fails the node; memory holds the view.
    }
  }

  /** The run's artifact index, missing entries excluded. */
  const artifactIndex = (): readonly NodeArtifactIndex[] => {
    const out: NodeArtifactIndex[] = []
    for (const [nodeId, manifest] of nodeManifests) {
      out.push({
        nodeId,
        summary: manifest.summary,
        files: manifest.files
          .filter((file) => file.missing !== true)
          .map((file): ArtifactIndexFile => ({
            path: toSlashes(file.path),
            bytes: file.bytes,
            sha256: file.sha256,
            role: file.role,
            ...(file.storedPath !== undefined ? { storedPath: toSlashes(file.storedPath) } : {}),
            ...(file.title !== undefined ? { title: file.title } : {}),
            ...(file.summary !== undefined ? { summary: file.summary } : {}),
          })),
      })
    }
    return out
  }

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
      // The pre-handoff scan: references only, no role, no digest, no manifest.
      const refs = await scanDeclared(
        nodeId,
        patterns.map((glob) => ({ glob, role: 'handoff' as const })),
        baseline,
      )
      return refs.refs
    },
    scanDeclared,
    writeNodeManifest,
    artifactIndex,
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
    async cleanupScratch() {
      // The legacy (`off`) run had no draft area, so it is never touched; a
      // kept or non-persisted run keeps it too. Only `scratch/` is removed, and
      // a failed removal is contained — it must never change the run outcome.
      if (!persistRuns || handoff === 'off' || keepScratch) return
      try {
        await rm(join(directory, 'scratch'), { recursive: true, force: true })
      } catch {
        // Best-effort retention: a locked or vanished draft area changes nothing.
      }
    },
    handoff,
    ...(options.indexMaxBytes !== undefined ? { indexMaxBytes: options.indexMaxBytes } : {}),
    ...(options.scratchDir !== undefined ? { scratchDir: options.scratchDir } : {}),
  }
}
