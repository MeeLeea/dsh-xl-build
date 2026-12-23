
/** Relative route of the Host write endpoint; the GUI serves the same origin. */
export const WRITE_ROUTE = '/api/xl-build/file-view/write'

/** HTTP status of a refused write: the file changed since the editor read it. */
export const STALE_STATUS = 409

export interface ArtifactWriteRequest {
  readonly sessionId: string
  readonly path: string
  readonly text: string
  /** The version the text was read from; the Host refuses to overwrite a newer file. */
  readonly version: string
}

export type ArtifactWriteOutcome =
  | { readonly ok: true; readonly version: string }
  | { readonly ok: false; readonly status: number; readonly message: string }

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
 * Save a draft through the Host route. Transport failures resolve (status 0) instead
 * of rejecting, so the caller shows one failure line for every outcome.
 */
export async function writeArtifact(
  fetcher: typeof fetch,
  request: ArtifactWriteRequest,
  signal?: AbortSignal,
): Promise<ArtifactWriteOutcome> {
  let response: Response
  try {
    response = await fetcher(WRITE_ROUTE, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(request),
      signal: signal ?? null,
    })
  } catch (error) {
    return { ok: false, status: 0, message: describe(error) }
  }
  if (!response.ok) return { ok: false, status: response.status, message: await describeResponse(response) }
  try {
    const payload = await response.json() as { version?: unknown } | undefined
    return { ok: true, version: typeof payload?.version === 'string' ? payload.version : '' }
  } catch (error) {
    return { ok: false, status: response.status, message: describe(error) }
  }
}
