/** Host-owned Typert face for the global simulation project center. */
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { Context } from '@deepseek-ai/cordis'
import type {
  SimulationDocumentRead,
  SimulationDocumentWrite,
  SimulationExecuteResult,
  SimulationSnapshot,
  SimulationSourceRange,
} from './remote-types.ts'

export interface SimulationRemoteBackend {
  snapshot(signal: AbortSignal): Promise<unknown>
  executeCommand(input: string): Promise<{ kind: 'success' | 'error'; text?: string }>
  readSource(projectId: string, path: string, range: { offset: number; limit: number }, signal: AbortSignal): Promise<string>
  readSourceDocument(projectId: string, path: string, signal: AbortSignal): Promise<SimulationDocumentRead>
  writeSourceDocument(projectId: string, path: string, text: string, version: string, signal: AbortSignal): Promise<SimulationDocumentWrite>
  createSourceDocument(projectId: string, path: string, text: string, signal: AbortSignal): Promise<SimulationDocumentWrite>
}

/** The Client mirrors this shape and validates it with its own wire schema. */
export class SimulationRemote extends TypertRemoteService {
  private readonly backend: SimulationRemoteBackend

  constructor(ctx: Context, simulation: unknown) {
    super(ctx, 'xlBuildSimulation')
    this.backend = simulation as SimulationRemoteBackend
  }

  @Remote('snapshot')
  async snapshot(signal: AbortSignal): Promise<SimulationSnapshot> {
    return await this.backend.snapshot(signal) as SimulationSnapshot
  }

  /** Execute one action-only `/sim` string; run/cancel remain global operations. */
  @Remote('execute')
  async execute(input: string, signal: AbortSignal): Promise<SimulationExecuteResult> {
    if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('simulation request was aborted')
    const result = await this.backend.executeCommand(input)
    // Execution is not cancellable through this signal. Once the command has
    // begun, preserve its result so the client can reconcile the global store
    // instead of treating an already-applied mutation as an unknown failure.
    return { ok: result.kind === 'success', text: result.text ?? '' }
  }

  /** Read only a manifest source or an artifact registered under this project. */
  @Remote('readSource')
  async readSource(projectId: string, path: string, range: SimulationSourceRange, signal: AbortSignal): Promise<string> {
    return this.backend.readSource(projectId, path, {
      offset: range?.offset ?? 0,
      limit: range?.limit ?? 200,
    }, signal)
  }

  /** Read a whole source document together with its sha256 disk version. */
  @Remote('readSourceDocument')
  async readSourceDocument(projectId: string, path: string, signal: AbortSignal): Promise<SimulationDocumentRead> {
    return this.backend.readSourceDocument(projectId, path, signal)
  }

  /** Write a manifest source only when its disk version still matches. */
  @Remote('writeSourceDocument')
  async writeSourceDocument(
    projectId: string,
    path: string,
    text: string,
    version: string,
    signal: AbortSignal,
  ): Promise<SimulationDocumentWrite> {
    return this.backend.writeSourceDocument(projectId, path, text, version, signal)
  }

  /** Create a new manifest source with the exact contents from the save dialog. */
  @Remote('createSourceDocument')
  async createSourceDocument(projectId: string, path: string, text: string, signal: AbortSignal): Promise<SimulationDocumentWrite> {
    return this.backend.createSourceDocument(projectId, path, text, signal)
  }
}

export default SimulationRemote
