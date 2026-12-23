import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Read one node's persisted output payload; undefined when the file is
 * missing, unreadable, torn, or does not carry the output envelope.
 */
export function readNodeOutputFile(runsDir: string, runId: string, nodeId: string): unknown {
  try {
    const raw = readFileSync(join(runsDir, runId, 'outputs', `${nodeId}.json`), 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (parsed === null || typeof parsed !== 'object' || !('output' in parsed)) return undefined
    return (parsed as { readonly output: unknown }).output
  } catch {
    return undefined
  }
}
