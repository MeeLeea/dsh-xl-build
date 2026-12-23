import type { Context } from '@deepseek-ai/cordis'
import type { FsVersion } from '@deepseek-ai/dsh-fs'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type {} from '@deepseek-ai/dsh-fs'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-persistence'

/** Largest file, in UTF-8 bytes, the viewer's edit mode may save. */
export interface WriteLimits {
  readonly maxBytes: number
}

/** Relative route the browser posts drafts to; mirrors `WRITE_ROUTE` in the client. */
export const WRITE_ROUTE = '/api/xl-build/file-view/write'
export const WRITE_DEFAULTS: WriteLimits = { maxBytes: 8 * 1024 * 1024 }
/** A JSON body is at most six bytes per file byte (escaped control characters) plus the field names. */
const BODY_OVERHEAD_BYTES = 4096

interface WriteBody {
  readonly sessionId: string
  readonly path: string
  readonly text: string
  readonly version: string
}

/**
 * The edit mode's write path: one exact POST route.
 *
 * Reads go through the workspace-files Remote, which is generated inside the DSH
 * monorepo; a standalone plugin cannot extend it, so the editor saves through this
 * route instead. The route keeps the Remote's guarantees: only the owner Peer may
 * call it, the path resolves under the addressed Session's workspace root, the
 * target must be an existing regular file (a final symlink is refused), and the
 * write is version-guarded so a file changed since the editor read it is reported
 * (409) rather than overwritten.
 * @param ctx - Host context.
 * @param limits - Validated write limits.
 * @returns the route disposer.
 */
export function registerWriteRoute(ctx: Context, limits: WriteLimits): () => void {
  return ctx.webServer.register({
    kind: 'exact',
    path: WRITE_ROUTE,
    auth: 'required',
    handler: async (req, res, peer) => {
      if (peer?.principal.kind !== 'owner') {
        sendJson(res, 403, { code: 'forbidden', message: 'Only the owner may write files.' })
        return
      }
      if (req.method !== 'POST') {
        res.setHeader('allow', 'POST')
        sendJson(res, 405, { code: 'method-not-allowed', message: 'Use POST.' })
        return
      }
      const body = await readBoundedBody(req, limits.maxBytes * 6 + BODY_OVERHEAD_BYTES)
      if (body === null) {
        sendJson(res, 413, { code: 'too-large', message: 'The file exceeds the write limit.' })
        return
      }
      const parsed = parseBody(body)
      if (parsed === undefined) {
        sendJson(res, 400, { code: 'bad-request', message: 'Expected { sessionId, path, text, version } strings.' })
        return
      }
      try {
        const version = await writeArtifact(ctx, parsed, limits)
        sendJson(res, 200, { version })
      } catch (error) {
        const code = typeof (error as { code?: unknown }).code === 'string' ? (error as { code: string }).code : undefined
        sendJson(res, statusOf(code, error), { code: code ?? 'internal', message: error instanceof Error ? error.message : String(error) })
      }
    },
  })
}

/** Resolve the workspace root of a live or cold Session, as the workspace-files Remote does. */
async function workspaceRootOf(ctx: Context, sessionId: string): Promise<string | undefined> {
  const live = ctx.get('sessions')?.get(sessionId as SessionId)
  if (live !== undefined) return ctx.sandboxPolicy.resolve({ session: live }).workspaceRoot
  const stored = await ctx.get('sessionPersistence')?.stat(sessionId as SessionId, {})
  if (stored === undefined) return undefined
  return stored.header.cwd ?? ctx.sandboxPolicy.workspaceRoot
}

async function writeArtifact(ctx: Context, body: WriteBody, limits: WriteLimits): Promise<string> {
  const workspaceRoot = await workspaceRootOf(ctx, body.sessionId)
  if (workspaceRoot === undefined) throw new RouteError('unknown-session', `Session "${body.sessionId}" is not known.`, 404)
  if (body.path.length === 0) throw new RouteError('bad-request', 'path is required', 400)
  // lstat does not follow a final symlink, so a link is reported by its own type and refused.
  const entry = await ctx.fs.lstat(body.path, { cwd: workspaceRoot })
  if (entry === undefined) throw new RouteError('not-found', `"${body.path}" does not exist.`, 404)
  if (entry.type !== 'file') throw new RouteError('not-regular-file', `"${body.path}" is a ${entry.type}.`, 415)
  const target = await ctx.fs.resolve(body.path, { cwd: workspaceRoot })
  const info = await ctx.fs.stat(target)
  if (info === undefined) throw new RouteError('not-found', `"${body.path}" does not exist.`, 404)
  if (Buffer.byteLength(body.text, 'utf8') > limits.maxBytes) throw new RouteError('too-large', `"${body.path}" exceeds the ${limits.maxBytes} byte write limit.`, 413)
  const outcome = await ctx.fs.writeText(target, body.text, { kind: 'replaceIfVersion', version: body.version as FsVersion })
  return outcome.version
}

/** A refusal with its HTTP status; filesystem failures carry their FS code instead. */
class RouteError extends Error {
  constructor(readonly code: string, message: string, readonly status: number) {
    super(message)
  }
}

function statusOf(code: string | undefined, error: unknown): number {
  if (error instanceof RouteError) return error.status
  switch (code) {
    case 'FS_NOT_FOUND':
    case 'FS_NOT_DIRECTORY':
      return 404
    case 'FS_NOT_REGULAR_FILE':
      return 415
    case 'FS_TOO_LARGE':
      return 413
    case 'FS_STALE_VERSION':
      return 409
    case 'FS_PERMISSION_DENIED':
    case 'FS_SANDBOX_DENIED':
      return 403
    default:
      return 500
  }
}

function parseBody(text: string): WriteBody | undefined {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as Record<string, unknown>
  const { sessionId, path, text: content, version } = record
  if (typeof sessionId !== 'string' || typeof path !== 'string' || typeof content !== 'string' || typeof version !== 'string') return undefined
  return { sessionId, path, text: content, version }
}

/** Read a request body as UTF-8 text, refusing bodies past `limit` bytes. Shared by the plugin's routes. */
export async function readBoundedBody(req: IncomingMessage, limit: number): Promise<string | null> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
    size += buffer.length
    if (size > limit) {
      req.resume()
      return null
    }
    chunks.push(buffer)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** Send one JSON response with no-store caching. Shared by the plugin's routes. */
export function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body), 'cache-control': 'no-store' })
  res.end(body)
}
