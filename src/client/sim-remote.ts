import type { RemoteResult } from '@deepseek-ai/dsh-api-remotes/client'

/** Host action outcome. All simulation state is subsequently obtained through snapshot. */
export interface SimulationRemoteResult {
  readonly ok: boolean
  readonly text: string
}

export interface SimulationSourceRange {
  readonly offset: number
  readonly limit: number
}

/** Machine-checkable failure code of a whole-document read or write. */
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
  readonly path: string
  readonly text: string
  /** SHA-256 hex digest of the file bytes this text was decoded from. */
  readonly version: string
  readonly size: number
}

export type SimulationDocumentRead = SimulationSourceDocument | SimulationDocumentFailure

export interface SimulationDocumentWritten {
  readonly ok: true
  readonly path: string
  readonly version: string
  readonly size: number
}

export type SimulationDocumentWrite = SimulationDocumentWritten | SimulationDocumentFailure

/**
 * Client-local mirror of the project-scoped Host Remote. It deliberately
 * imports no Host source: both faces share only this structural wire contract.
 */
export interface XlBuildSimulationRemote {
  snapshot(signal?: AbortSignal): Promise<RemoteResult<unknown>>
  execute(input: string, signal?: AbortSignal): Promise<RemoteResult<SimulationRemoteResult>>
  readSource(
    projectId: string,
    path: string,
    range: SimulationSourceRange,
    signal?: AbortSignal,
  ): Promise<RemoteResult<string>>
  readSourceDocument(
    projectId: string,
    path: string,
    signal?: AbortSignal,
  ): Promise<RemoteResult<SimulationDocumentRead>>
  writeSourceDocument(
    projectId: string,
    path: string,
    text: string,
    version: string,
    signal?: AbortSignal,
  ): Promise<RemoteResult<SimulationDocumentWrite>>
  createSourceDocument(
    projectId: string,
    path: string,
    text: string,
    signal?: AbortSignal,
  ): Promise<RemoteResult<SimulationDocumentWrite>>
}

/** Remote namespaces used by Files/Sim. Artifact/run viewers retain their own clients. */
export interface SimulationPanelRemote {
  readonly xlBuildSimulation: XlBuildSimulationRemote
  readonly directoryPicker: {
    pick(signal?: AbortSignal): Promise<RemoteResult<string | null>>
  }
}

export type OpenWorkflowResource = (address: string, line?: number) => void
