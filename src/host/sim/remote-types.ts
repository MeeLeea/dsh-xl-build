/** JSON value returned by the session-independent simulation projection. */
export type SimulationSnapshot = string | number | boolean | null | SimulationSnapshot[] | { [key: string]: SimulationSnapshot }

export interface SimulationSourceRange {
  readonly offset?: number
  readonly limit?: number
}

export interface SimulationExecuteResult {
  readonly ok: boolean
  readonly text: string
}

/** Machine-checkable failure code for whole-document source reads and writes. */
export type SimulationDocumentErrorCode =
  | 'not_found'
  | 'forbidden'
  | 'too_large'
  | 'read_failed'
  | 'write_failed'
  | 'stale'

export interface SimulationDocumentFailure {
  readonly ok: false
  readonly code: SimulationDocumentErrorCode
  readonly message: string
  /** Latest on-disk version, present when a write was refused as stale. */
  readonly version?: string
}

export interface SimulationSourceDocument {
  readonly ok: true
  /** Manifest display path of the document that was read. */
  readonly path: string
  readonly text: string
  /** SHA-256 hex digest of the exact file bytes this text was decoded from. */
  readonly version: string
  readonly size: number
}

export type SimulationDocumentRead = SimulationSourceDocument | SimulationDocumentFailure

export interface SimulationDocumentWritten {
  readonly ok: true
  readonly path: string
  /** SHA-256 hex digest of the bytes that were written to disk. */
  readonly version: string
  readonly size: number
}

export type SimulationDocumentWrite = SimulationDocumentWritten | SimulationDocumentFailure
