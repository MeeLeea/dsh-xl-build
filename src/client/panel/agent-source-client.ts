/**
 * Browser client of the catalog page's agent-definition editor routes: one
 * read and one version-guarded write per definition file, resolved by the
 * host registry (the client never names a path). Same-origin GUI fetch, like
 * the file viewer's write client.
 */

/** Relative route of the Host agent-source endpoints; the GUI serves the same origin. */
export const SOURCE_ROUTE = '/api/xl-build/agents/source'

/** HTTP status of a refused write: the file changed since the editor read it. */
export const STALE_STATUS = 409

export type AgentSourceOutcome =
  | {
    readonly ok: true
    readonly file: string
    readonly origin: 'user' | 'builtIn'
    readonly text: string
    readonly mtimeMs: number
    readonly size: number
  }
  | { readonly ok: false, readonly status: number, readonly message: string }

export type AgentWriteOutcome =
  | { readonly ok: true, readonly origin: 'user' | 'builtIn', readonly issues?: string }
  | { readonly ok: false, readonly status: number, readonly message: string }

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function describeResponse(response: Response): Promise<string> {
  try {
    const payload = await response.json() as { message?: unknown } | undefined
    return typeof payload?.message === 'string' ? payload.message : `HTTP ${response.status}`
  } catch {
    return `HTTP ${response.status}`
  }
}

/**
 * Read one agent's definition file through the Host route. Transport failures
 * resolve (status 0) instead of rejecting, so the caller shows one failure
 * line for every outcome.
 */
export async function loadAgentSource(agentId: string, fetcher: typeof fetch = window.fetch.bind(window)): Promise<AgentSourceOutcome> {
  let response: Response
  try {
    response = await fetcher(`${SOURCE_ROUTE}?agentId=${encodeURIComponent(agentId)}`)
  } catch (error) {
    return { ok: false, status: 0, message: describe(error) }
  }
  if (!response.ok) return { ok: false, status: response.status, message: await describeResponse(response) }
  try {
    const payload = await response.json() as {
      file?: unknown, origin?: unknown, text?: unknown, mtimeMs?: unknown, size?: unknown
    }
    if (typeof payload.file !== 'string' || (payload.origin !== 'user' && payload.origin !== 'builtIn')
      || typeof payload.text !== 'string' || typeof payload.mtimeMs !== 'number' || typeof payload.size !== 'number') {
      return { ok: false, status: response.status, message: 'Malformed source payload.' }
    }
    return {
      ok: true, file: payload.file, origin: payload.origin,
      text: payload.text, mtimeMs: payload.mtimeMs, size: payload.size,
    }
  } catch (error) {
    return { ok: false, status: response.status, message: describe(error) }
  }
}

/**
 * Save one agent's definition draft through the Host route. A stale stamp is
 * reported with STALE_STATUS instead of overwriting the newer file.
 */
export async function writeAgentSource(
  agentId: string,
  text: string,
  mtimeMs: number,
  size: number,
  fetcher: typeof fetch = window.fetch.bind(window),
): Promise<AgentWriteOutcome> {
  let response: Response
  try {
    response = await fetcher(SOURCE_ROUTE, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agentId, text, mtimeMs, size }),
    })
  } catch (error) {
    return { ok: false, status: 0, message: describe(error) }
  }
  if (!response.ok) return { ok: false, status: response.status, message: await describeResponse(response) }
  try {
    const payload = await response.json() as { origin?: unknown, issues?: unknown }
    if (payload.origin !== 'user' && payload.origin !== 'builtIn') {
      return { ok: false, status: response.status, message: 'Malformed write payload.' }
    }
    return {
      ok: true, origin: payload.origin,
      ...(typeof payload.issues === 'string' ? { issues: payload.issues } : {}),
    }
  } catch (error) {
    return { ok: false, status: response.status, message: describe(error) }
  }
}
