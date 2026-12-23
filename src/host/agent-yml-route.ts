/**
 * The catalog page's agent-definition editor routes: read and write one
 * agent's definition file (`agents/<id>.yml`) as the file viewer's edit mode
 * does, but outside any Session workspace.
 *
 * The file is never named by the caller: both routes resolve it through the
 * live agent registry's `locateAgent`, so a request can only reach a file the
 * registry actually loaded. A write is version-guarded by modification time
 * and size instead of the workspace filesystem's version token, and the new
 * text is validated against the spec schema before it lands — a broken
 * definition still saves (the registry isolates invalid files) but the
 * response reports the issues so the editor can show them.
 */
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import { load as loadYaml } from 'js-yaml'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { AgentSpecSchema } from './agents/spec.ts'
import type { AgentRegistry } from './agents/registry.ts'
import { formatIssues } from './agents/registry.ts'
import { readBoundedBody, sendJson } from './file-view-write-route.ts'

/** Exact GET/POST route the agent editor calls; mirrors `SOURCE_ROUTE` in the client. */
export const SOURCE_ROUTE = '/api/xl-build/agents/source'
/** Largest definition file, in UTF-8 bytes, the editor may read or save. */
export const AGENT_YML_MAX_BYTES = 1024 * 1024
/** A JSON body is at most six bytes per file byte (escaped control characters) plus the field names. */
const BODY_OVERHEAD_BYTES = 4096

/** The registry the routes resolve agent ids through. */
export interface AgentYmlRouteDeps {
  readonly registry: Pick<AgentRegistry, 'locateAgent'>
}

/** Parse and shape-check the write body; every field must be present and well typed. */
function parseBody(body: string): SourceBody | undefined {
  let value: unknown
  try {
    value = JSON.parse(body) as unknown
  } catch {
    return undefined
  }
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as Record<string, unknown>
  if (typeof record.agentId !== 'string' || typeof record.text !== 'string'
    || typeof record.mtimeMs !== 'number' || !Number.isFinite(record.mtimeMs)
    || typeof record.size !== 'number' || !Number.isFinite(record.size)) {
    return undefined
  }
  return { agentId: record.agentId, text: record.text, mtimeMs: record.mtimeMs, size: record.size }
}

/** The write body the editor sends: the draft text plus the read's concurrency stamp. */
interface SourceBody {
  readonly agentId: string
  readonly text: string
  readonly mtimeMs: number
  readonly size: number
}

/**
 * Register the agent source read/write routes on the host web server.
 * @param ctx - Host context.
 * @param deps - the live agent registry.
 * @returns the route disposer.
 */
export function registerAgentYmlRoutes(ctx: Context, deps: AgentYmlRouteDeps): () => void {
  return ctx.webServer.register({
    kind: 'exact',
    path: SOURCE_ROUTE,
    auth: 'required',
    handler: async (req, res, peer) => {
      if (peer?.principal.kind !== 'owner') {
        sendJson(res, 403, { code: 'forbidden', message: 'Only the owner may read or write agent definitions.' })
        return
      }
      if (req.method === 'GET') {
        handleGet(req, res, deps)
        return
      }
      if (req.method === 'POST') {
        await handlePost(req, res, deps)
        return
      }
      res.setHeader('allow', 'GET, POST')
      sendJson(res, 405, { code: 'method-not-allowed', message: 'Use GET or POST.' })
    },
  })
}

function handleGet(req: IncomingMessage, res: ServerResponse, deps: AgentYmlRouteDeps): void {
  const url = new URL(req.url ?? '/', 'http://localhost')
  const agentId = url.searchParams.get('agentId')
  if (agentId === null || agentId.length === 0) {
    sendJson(res, 400, { code: 'bad-request', message: 'agentId is required.' })
    return
  }
  const location = deps.registry.locateAgent(agentId)
  if (location === undefined) {
    sendJson(res, 404, { code: 'not-found', message: `Agent "${agentId}" has no resolvable definition file.` })
    return
  }
  if (location.size > AGENT_YML_MAX_BYTES) {
    sendJson(res, 413, { code: 'too-large', message: `"${location.file}" exceeds the ${AGENT_YML_MAX_BYTES} byte read limit.` })
    return
  }
  let text: string
  try {
    text = readFileSync(location.absolutePath, 'utf8')
  } catch (error) {
    sendJson(res, 500, { code: 'internal', message: error instanceof Error ? error.message : String(error) })
    return
  }
  sendJson(res, 200, { file: location.file, origin: location.origin, text, mtimeMs: location.mtimeMs, size: location.size })
}

async function handlePost(req: IncomingMessage, res: ServerResponse, deps: AgentYmlRouteDeps): Promise<void> {
  const body = await readBoundedBody(req, AGENT_YML_MAX_BYTES * 6 + BODY_OVERHEAD_BYTES)
  if (body === null) {
    sendJson(res, 413, { code: 'too-large', message: 'The definition exceeds the write limit.' })
    return
  }
  const parsed = parseBody(body)
  if (parsed === undefined) {
    sendJson(res, 400, { code: 'bad-request', message: 'Expected { agentId, text, mtimeMs, size } fields.' })
    return
  }
  const location = deps.registry.locateAgent(parsed.agentId)
  if (location === undefined) {
    sendJson(res, 404, { code: 'not-found', message: `Agent "${parsed.agentId}" has no resolvable definition file.` })
    return
  }
  if (Buffer.byteLength(parsed.text, 'utf8') > AGENT_YML_MAX_BYTES) {
    sendJson(res, 413, { code: 'too-large', message: `"${location.file}" exceeds the ${AGENT_YML_MAX_BYTES} byte write limit.` })
    return
  }
  // Refuse to overwrite a file that changed since the editor read it.
  let current: ReturnType<typeof statSync>
  try {
    current = statSync(location.absolutePath)
  } catch (error) {
    sendJson(res, 500, { code: 'internal', message: error instanceof Error ? error.message : String(error) })
    return
  }
  if (current.mtimeMs !== parsed.mtimeMs || current.size !== parsed.size) {
    sendJson(res, 409, { code: 'stale-version', message: `"${location.file}" changed since it was opened; reopen it before saving.` })
    return
  }
  // Validate before landing: the registry would isolate a broken definition,
  // but the editor should still show the issues with the saved draft.
  const result = AgentSpecSchema.safeParse(parseYamlText(parsed.text, location.file))
  try {
    writeFileSync(location.absolutePath, parsed.text, 'utf8')
  } catch (error) {
    sendJson(res, 500, { code: 'internal', message: error instanceof Error ? error.message : String(error) })
    return
  }
  const saved = statSync(location.absolutePath)
  sendJson(res, 200, {
    origin: location.origin,
    file: location.file,
    mtimeMs: saved.mtimeMs,
    size: saved.size,
    ...(result.success ? {} : { issues: formatIssues(result.error) }),
  })
}

/** Parse saved text by the definition file's extension, like the registry loader does. */
function parseYamlText(text: string, file: string): unknown {
  return file.endsWith('.json') ? JSON.parse(text) as unknown : loadYaml(text) as unknown
}
