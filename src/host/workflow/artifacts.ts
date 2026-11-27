/**
 * Artifact declaration matching: turning a node's `artifacts` patterns into
 * the concrete files it left behind.
 *
 * A pattern is a `/`-separated path relative to the run's working directory.
 * Within one segment `*` matches any run of characters; a whole `**` segment
 * matches any number of directories (zero included), so `doc/*.md` lists the
 * design reports and `src/**` every delivered source file. Hidden entries
 * (names starting with `.`) are skipped unless the matching pattern segment
 * itself starts with a dot. Matching is read-only and best-effort: a pattern
 * naming files that were never written simply resolves to nothing — it never
 * fails the node, because a missing artifact is information, not an error.
 */
import type { Dirent } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { WorkflowNode } from './domain.ts'
import { renderTemplate, type TemplateFrame } from './template.ts'

/** Upper bound on files one node's declarations may resolve to. */
export const MAX_NODE_ARTIFACT_FILES: number = 100

/** One precompiled pattern segment. */
interface Segment {
  /** Segment text after normalization. */
  readonly text: string
  /** A whole `**` segment. */
  readonly doubleStar: boolean
}

/** Classic greedy `*` wildcard match over one path segment. */
function wildcardMatch(pattern: string, name: string): boolean {
  let p = 0
  let n = 0
  let star = -1
  let mark = 0
  while (n < name.length) {
    if (p < pattern.length && pattern[p] === name[n]) {
      p += 1
      n += 1
    } else if (p < pattern.length && pattern[p] === '*') {
      star = p
      p += 1
      mark = n
    } else if (star >= 0) {
      p = star + 1
      mark += 1
      n = mark
    } else {
      return false
    }
  }
  while (p < pattern.length && pattern[p] === '*') p += 1
  return p === pattern.length
}

/** Backslashes become separators; a leading `./` is dropped. */
function normalizePattern(pattern: string): string {
  const replaced = pattern.replaceAll('\\', '/')
  return replaced.startsWith('./') ? replaced.slice(2) : replaced
}

function compileSegments(pattern: string): readonly Segment[] {
  return normalizePattern(pattern)
    .split('/')
    .filter((text) => text.length > 0)
    .map((text) => ({ text, doubleStar: text === '**' }))
}

/** Hidden entries are skipped unless the pattern segment opted in with a leading dot. */
function hidden(entryName: string, segment: Segment): boolean {
  return entryName.startsWith('.') && !segment.text.startsWith('.')
}

/** Slots left before the node cap is reached. */
interface Budget {
  remaining: number
}

async function collectMatches(dir: string, segments: readonly Segment[], out: string[], budget: Budget): Promise<void> {
  if (budget.remaining <= 0 || segments.length === 0) return
  const [segment, ...rest] = segments
  if (segment === undefined) return
  let entries: Dirent[]
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return // Unreadable or missing directories resolve to no files.
  }
  if (segment.doubleStar) {
    if (rest.length === 0) {
      // A trailing `**` selects every file at any depth below `dir`.
      for (const entry of entries) {
        if (budget.remaining <= 0) return
        if (hidden(entry.name, segment)) continue
        if (entry.isFile()) {
          out.push(join(dir, entry.name))
          budget.remaining -= 1
        } else if (entry.isDirectory()) {
          await collectMatches(join(dir, entry.name), segments, out, budget)
        }
      }
      return
    }
    // `**` may consume zero directories...
    await collectMatches(dir, rest, out, budget)
    for (const entry of entries) {
      if (budget.remaining <= 0) return
      if (entry.isDirectory() && !hidden(entry.name, segment)) {
        // ...or one directory and still be a `**` below it.
        await collectMatches(join(dir, entry.name), segments, out, budget)
      }
    }
    return
  }
  for (const entry of entries) {
    if (budget.remaining <= 0) return
    if (hidden(entry.name, segment)) continue
    if (!wildcardMatch(segment.text, entry.name)) continue
    if (entry.isDirectory()) {
      await collectMatches(join(dir, entry.name), rest, out, budget)
    } else if (entry.isFile() && rest.length === 0) {
      out.push(join(dir, entry.name))
      budget.remaining -= 1
    }
  }
}

/**
 * Resolve declaration patterns against the run's working directory.
 * @param cwd - absolute working directory the patterns are relative to.
 * @param patterns - rendered glob patterns; duplicates and misses are fine.
 * @returns matching absolute file paths, deduplicated, sorted, capped at
 * {@link MAX_NODE_ARTIFACT_FILES}.
 */
export async function matchArtifactFiles(cwd: string, patterns: readonly string[]): Promise<readonly string[]> {
  const out: string[] = []
  const budget: Budget = { remaining: MAX_NODE_ARTIFACT_FILES }
  for (const pattern of patterns) {
    if (budget.remaining <= 0) break
    await collectMatches(cwd, compileSegments(pattern), out, budget)
  }
  return [...new Set(out)].sort()
}

/**
 * Render a node's artifact declarations against the run frame.
 * @param node - the node whose declarations to render.
 * @param frame - the template frame in scope for the node.
 * @returns rendered patterns; empty for node kinds without declarations.
 */
export function renderedArtifactPatterns(node: WorkflowNode, frame: TemplateFrame): readonly string[] {
  if (node.kind !== 'agent' && node.kind !== 'script') return []
  return node.artifacts.map((pattern) => renderTemplate(pattern, frame))
}
