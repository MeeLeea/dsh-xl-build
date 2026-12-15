/**
 * Narrow structural type of the workspaces client service the picker reads.
 * The plugin carries no dependency on the workspace-controller package, so
 * the face is described by the members it uses - the same structural rule
 * xl-build applies to its own `workspaces` reads.
 */
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** One workspace row as the picker shows it. */
export interface WsSideWorkspaceSummary {
  /** Durable workspace identity; also the create() target. */
  readonly workspaceId: WorkspaceId
  /** Display title of the workspace. */
  readonly title: string
  /** Filesystem path of the workspace, shown as secondary copy. */
  readonly path: string
  /** Sessions currently catalogued under the workspace. */
  readonly sessionIds: readonly SessionId[]
}

/** Snapshot of the workspace list the picker subscribes to. */
export interface WsSideWorkspaceSnapshot {
  /** Workspaces in display order. */
  readonly items: readonly WsSideWorkspaceSummary[]
  /** List health, mirroring the controller's own states. */
  readonly state: 'idle' | 'loading' | 'error'
}

/** Structural face of `ctx.get('workspaces')`. */
export interface WsSideWorkspacesFace {
  /** Live workspace list. */
  readonly list: {
    getSnapshot(): WsSideWorkspaceSnapshot
    subscribe?: (listener: () => void) => () => void
  }
}
