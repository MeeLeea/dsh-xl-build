/**
 * Shared structural view of the workspaces client service: the board's
 * conversation column, the wire's archive filter, and the ws-side workspace
 * picker read the same list through this face. The plugin carries no
 * dependency on the workspace-controller package, so the face is described by
 * the members its consumers use - the same structural-discovery rule the mount
 * applies to its other optional services.
 */
import { useCallback, useSyncExternalStore } from 'react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'

/** One workspace row: durable identity, display copy, and its catalogued sessions. */
export interface WorkspaceItem {
  /** Durable workspace identity; also the create() target. */
  readonly workspaceId: WorkspaceId
  /** Display title; absent leaves the picker to name the workspace by id. */
  readonly title?: string | undefined
  /** Filesystem path shown as secondary copy; absent shows none. */
  readonly path?: string | undefined
  /** Sessions currently catalogued under the workspace. */
  readonly sessionIds: readonly SessionId[]
}

/** Snapshot of the workspace list its consumers subscribe to. */
export interface WorkspacesSnapshot {
  /** Workspaces in display order; absent reads as none. */
  readonly items?: readonly WorkspaceItem[] | undefined
  /** Registry-global archived session ids the wire's owner filter reads. */
  readonly archivedSessionIds?: readonly string[] | undefined
  /** List health, mirroring the controller's own states. */
  readonly state?: 'idle' | 'loading' | 'error' | undefined
}

/** Structural face of `ctx.get('workspaces')`. */
export interface WorkspacesFace {
  /** Live workspace list. */
  readonly list: {
    getSnapshot(): WorkspacesSnapshot
    subscribe?: (listener: () => void) => () => void
  }
  /** Archives one session; an absent face rejects the archive command. */
  archiveSession?(sessionId: SessionId, options?: { readonly stopActivity?: boolean }): Promise<void>
}

/** Snapshot shown while the workspaces service is absent. */
const EMPTY_WORKSPACES: WorkspacesSnapshot = { items: [], state: 'idle' }

/**
 * Subscribe to the workspaces list and read its snapshot, falling back to an
 * empty list while the service is absent. The subscribe/getSnapshot pair is
 * memoized on the face's list identity, so the external-store subscription
 * stays put across renders.
 * @param workspaces - the face, or undefined on a host without the service.
 * @returns the current snapshot, ref-stable while the list is unchanged.
 */
export function useWorkspacesSnapshot(workspaces: WorkspacesFace | undefined): WorkspacesSnapshot {
  const list = workspaces?.list
  const subscribe = useCallback(
    (listener: () => void) => list?.subscribe?.(listener) ?? (() => {}),
    [list],
  )
  const getSnapshot = useCallback(() => list?.getSnapshot() ?? EMPTY_WORKSPACES, [list])
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}
