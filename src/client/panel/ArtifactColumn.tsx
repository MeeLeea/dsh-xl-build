/**
 * The xl-build panel's embedded artifact column: one artifact file shown by
 * the standalone document viewer beside the board pages, so an artifact link
 * never leaves the board for the conversation.
 *
 * The viewer is the `artifact-view` Component Factory the dsh-artifact-viewer
 * plugin registers: the right Sidebar's document preview made standalone
 * (CodeMirror 6, with a read-only / edit switch). It is session-scoped — its
 * reads resolve the path against the Session the artifact address names — so
 * the column retains that Session and renders the factory occurrence inside
 * the host's SessionProvider, exactly as the conversation column does. The
 * board only names the factory and carries no dependency on the viewer
 * package: a host without the plugin shows a notice in place of the file.
 */
import { useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import type { SessionReference } from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type { PropsLocale, PropsRenderFactories, SessionProviderComponent } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { parseFileAddress } from '@deepseek-ai/dsh-util-workspace-path'
import css from './panel.module.css'

declare module '@deepseek-ai/dsh-api-session-controller/client' {
  interface SessionReferenceSourceMap {
    /** Retention that keeps the artifact column's file Session resolvable. */
    xlBuildArtifact: unknown
  }
}

/**
 * Input the `artifact-view` factory takes, declared here so the board does
 * not depend on the viewer package.
 */
interface ArtifactViewInput {
  /** The `dsh-resource://file/session/<sessionId>/<path>` address to show. */
  readonly address: string
  /** Closes the occurrence; the viewer shows its close tool only when given one. */
  readonly onClose?: () => void
}

/** Name of the viewer Component Factory the dsh-artifact-viewer plugin registers. */
const ARTIFACT_VIEW_FACTORY = 'artifact-view'

/**
 * The host's factory renderer narrowed to the one call this column makes:
 * `renderFactorySlot(name, input, { fallback })`, with the factory's fallback
 * shown when no plugin registers the viewer.
 */
type RenderArtifactView = (name: string, input: ArtifactViewInput, options: { fallback: ReactNode }) => ReactNode

/** Props the panel shell passes to the embedded artifact column. */
export interface ArtifactColumnProps extends PropsLocale<'xl-build'> {
  /** The artifact address to show. */
  readonly address: string
  /** Session whose workspace holds the file. */
  readonly sessionId: SessionId
  /** Retains the Session client-side while the column is mounted. */
  readonly retainSession: (sessionId: SessionId) => SessionReference
  /** Host factory renderer, handed down by the panel shell; absent on hosts without the contract. */
  readonly renderFactorySlot: PropsRenderFactories['renderFactorySlot'] | undefined
  /** Host session-area component, handed down by the panel shell; absent on hosts without the contract. */
  readonly SessionProvider: SessionProviderComponent | undefined
  /** Column width in px; the resize handle owns changes. */
  readonly width: number
  /** Closes the column. */
  readonly onClose: () => void
}

/**
 * Render one factory occurrence; it must sit inside the SessionProvider so the
 * session-scoped factory binds the retained Session.
 * @param props - the renderer, the address, and the close/fallback pair.
 * @returns the viewer occurrence, or the fallback.
 */
function ArtifactPreview(props: {
  readonly render: RenderArtifactView
  readonly address: string
  readonly onClose: () => void
  readonly fallback: ReactNode
}): ReactNode {
  return props.render(ARTIFACT_VIEW_FACTORY, { address: props.address, onClose: props.onClose }, { fallback: props.fallback })
}

/**
 * Render the embedded artifact column: header (file name, close) above the
 * retained Session's viewer occurrence. Retention lives in an effect so the
 * reference releases when the column closes or shows another file's Session.
 * @param props - the address, its Session, the session faces, and column chrome.
 * @returns the column shell, or a notice on hosts without the contract.
 */
export function ArtifactColumn(props: ArtifactColumnProps): ReactNode {
  const { address, sessionId, retainSession } = props
  const [reference, setReference] = useState<SessionReference | undefined>(undefined)
  useEffect(() => {
    // The reference keeps the file's Session scope live while the board holds
    // the center column; release on unmount or rebind lets idle sessions settle.
    const retained = retainSession(sessionId)
    setReference(retained)
    return () => {
      retained.release()
    }
  }, [sessionId, retainSession])

  const name = parseFileAddress(address)?.path.split('/').pop() || address
  const SessionProvider = props.SessionProvider
  const render = props.renderFactorySlot as unknown as RenderArtifactView | undefined
  return (
    <div className={css.chatColumn} data-xl-build-artifact="" style={{ width: `${props.width}px` }}>
      <div className={css.chatColumnHeader}>
        <span className={css.chatColumnTitle} title={address}>{name}</span>
        <button
          type="button"
          className={css.chatColumnAction}
          title={props.t('artifactColumnClose')}
          onClick={props.onClose}
        >
          {props.t('artifactColumnClose')}
        </button>
      </div>
      <div className={css.chatColumnBody}>
        {SessionProvider === undefined || render === undefined
          ? <div className={css.chatColumnFallback}>{props.t('artifactViewerUnavailable')}</div>
          : reference === undefined
            ? null
            : (
              <SessionProvider session={reference}>
                <ArtifactPreview
                  render={render}
                  address={address}
                  onClose={props.onClose}
                  fallback={<div className={css.chatColumnFallback}>{props.t('artifactViewerUnavailable')}</div>}
                />
              </SessionProvider>
            )}
      </div>
    </div>
  )
}
