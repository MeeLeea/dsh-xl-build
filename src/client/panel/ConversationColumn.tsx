/**
 * The xl-build panel's embedded conversation column: a retained Session's
 * native Conversation rendered beside the board pages through the
 * session-scoped 'xl-build.conversation' child slot. The panel shell
 * declares that child on its main-slot registration, so the host hands the
 * shell a `SessionProvider` + `renderSlot` pair — the same contract the
 * right-sidebar conversation tab uses, kept inside the panel so the board
 * never loses the center column to a view jump.
 *
 * The slot itself is a plain session-scoped entry: the host supplies the
 * session standard props (sessionId, useSession, useConversation, useSessions)
 * plus the render factories, and the panel component pins the Conversation to
 * its embedded variant with the chat view fixed.
 *
 * The column header carries its session management: a create button that
 * mints a session beside the bound one (in its workspace, else at its cwd)
 * and a picker that lists the sessions of the bound session's workspace, so
 * the column rebinds to another conversation without leaving the board.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { ISessions, SessionReference } from '@deepseek-ai/dsh-api-session-controller/client'
import type { WorkspaceSelectedHandler, WorkspaceSessionAdopter } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {
  PropsLocale,
  PropsRenderFactories,
  PropsRenderSlots,
  PropsRuntime,
  SessionProviderComponent,
} from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import { FixedChatConversationView } from '../wsside/chat/ChatTab.tsx'
import css from './panel.module.css'

declare module '@deepseek-ai/dsh-api-session-controller/client' {
  interface SessionReferenceSourceMap {
    /** Retention that keeps the panel's embedded conversation column live. */
    xlBuildConversation: unknown
  }
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    'xl-build.conversation': {
      kind: 'single'
      scope: 'session'
      owner: { onWorkspaceSelected: WorkspaceSelectedHandler }
    }
  }
}

/**
 * First-frame placement for the portaled menu: hidden at the origin while the
 * component measures it, so no stale position ever paints (the host menus'
 * MEASURE_STYLE rule).
 */
const MEASURE_STYLE: CSSProperties = { visibility: 'hidden', left: 0, top: 0 }

/** Props the host passes to the conversation slot panel (session scope). */
export type XlBuildConversationSlotPanelProps =
  PropsRuntime<'xl-build.conversation'> & PropsRenderFactories

/**
 * Render the embedded conversation body: the host's `conversation.content`
 * factory in embedded variant, pinned to the fixed chat view.
 * @param props - session standard props plus render factories.
 * @returns the embedded Conversation occurrence for the bound session.
 */
export function XlBuildConversationSlotPanel(props: XlBuildConversationSlotPanelProps): ReactNode {
  const { sessionId, onWorkspaceSelected } = props
  const session = props.useSession((value) => value)
  const conversation = props.useConversation((value) => value)
  // Settling/hero/active mirrors the center conversation shell: a retained
  // session starts as loading, so the first frames render the settling
  // skeleton instead of a flash of empty content.
  const active = conversation.activeTargets.size > 0 || (!session.blank && !session.awaitingFirstTurn) || session.running
  const shellPhase = active ? 'active' : session.promptAttempted ? 'engaging' : 'blank'
  const summaryBlank = props.useSessions((state) => state.byId[sessionId]?.blank)
  const settling = shellPhase === 'blank' && session.openState === 'loading' && summaryBlank !== true
  const hero = shellPhase === 'blank' && (session.openState === 'open' || summaryBlank === true)
  const phase = settling ? 'settling' : hero ? 'hero' : 'active'
  return props.renderFactorySlot('conversation.content', { variant: 'embedded', phase, hero, onWorkspaceSelected }, {
    slots: { views: FixedChatConversationView },
  })
}

/** One workspace the picker may scope its session list to. */
export interface XlBuildColumnWorkspaceItem {
  readonly workspaceId: WorkspaceId
  readonly sessionIds: readonly SessionId[]
}

/**
 * Narrow structural type of the workspaces client service the column reads.
 * The plugin carries no workspace-controller dependency, so the face is
 * described by the members it uses — the same structural-discovery rule the
 * mount applies to its own workspaces face.
 */
export interface XlBuildColumnWorkspacesFace {
  readonly list: {
    getSnapshot(): {
      readonly items?: readonly XlBuildColumnWorkspaceItem[] | undefined
      readonly archivedSessionIds?: readonly string[] | undefined
    }
    subscribe?: (listener: () => void) => () => void
  }
}

/** Props the panel shell passes to the embedded conversation column. */
export type ConversationColumnProps =
  PropsLocale<'xl-build'> & {
    /** Session whose conversation the column embeds. */
    readonly sessionId: SessionId
    /** Retains the session client-side while the column is mounted. */
    readonly retainConversation: (sessionId: SessionId) => SessionReference
    /** Session client: the picker lists, creates, and re-catalogues sessions through it. */
    readonly sessions: ISessions
    /** Workspaces face, when the host provides one; it scopes the picker to the bound session's workspace. */
    readonly workspaces: XlBuildColumnWorkspacesFace | undefined
    /** Rebinds the column to another session; the picker and the create action call it. */
    readonly onBindSession: (sessionId: SessionId) => void
    /** Header title naming the bound run; absent for a session no run owns. */
    readonly title: string | undefined
    /** Column width in px; the resize handle owns changes. */
    readonly width: number
    /** Closes the column. */
    readonly onClose: () => void
    /** Host child-slot renderer, handed down by the panel shell; absent on hosts without the contract. */
    readonly renderSlot: PropsRenderSlots<'xl-build.conversation'>['renderSlot'] | undefined
    /** Host session-area component, handed down by the panel shell; absent on hosts without the contract. */
    readonly SessionProvider: SessionProviderComponent | undefined
  }

/** Reduce an unknown rejection to displayable text, like the ws-side picker. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Render the embedded conversation column: header (title, session
 * management, close) above the retained session's native Conversation.
 * Retention lives in an effect so the reference releases when the column
 * closes or rebinds to another session.
 * @param props - the bound session, the session faces, and column chrome.
 * @returns the column shell, or a notice on hosts without the contract.
 */
export function ConversationColumn(props: ConversationColumnProps): ReactNode {
  const { sessionId, retainConversation, sessions } = props
  const [reference, setReference] = useState<SessionReference | undefined>(undefined)
  useEffect(() => {
    // The reference keeps the session's client scope live while the board
    // holds the center column, so the embedded conversation keeps streaming;
    // release on unmount or rebind lets idle sessions settle back down.
    const retained = retainConversation(sessionId)
    setReference(retained)
    return () => {
      retained.release()
    }
  }, [sessionId, retainConversation])

  // Session management state: picker open flag, portaled-menu placement,
  // in-flight create, notice.
  const [menuOpen, setMenuOpen] = useState(false)
  const [menuPos, setMenuPos] = useState<CSSProperties | null>(null)
  const [creating, setCreating] = useState(false)
  const [notice, setNotice] = useState<string | undefined>(undefined)

  // The session list backs the picker options and the title fallback. The
  // store adapter is memoized on the face identity so the external-store
  // subscription stays put across renders.
  const listStore = useMemo(() => ({
    subscribe: (listener: () => void) => sessions.list.subscribe(listener),
    getSnapshot: () => sessions.list.getSnapshot(),
  }), [sessions])
  const sessionList = useSyncExternalStore(listStore.subscribe, listStore.getSnapshot)
  const summary = sessionList.byId[sessionId]

  // The picker scope: the workspace holding the bound session, when the
  // workspaces face lists one; the whole session list otherwise. The
  // workspaces snapshot is read during render — it changes together with the
  // session list, whose subscription already re-renders the column.
  const workspacesSnapshot = props.workspaces?.list.getSnapshot()
  const workspace = workspacesSnapshot?.items?.find((item) => item.sessionIds.includes(sessionId))
  const archived = new Set(workspacesSnapshot?.archivedSessionIds ?? [])
  const candidateIds = workspace !== undefined
    ? workspace.sessionIds.filter((id) => sessionList.byId[id] !== undefined && !archived.has(id))
    : sessionList.ids.filter((id) => !archived.has(id))

  const pickerRef = useRef<HTMLDivElement | null>(null)
  const pickerButtonRef = useRef<HTMLButtonElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const optionRefs = useRef<(HTMLButtonElement | null)[]>([])

  // A pointer outside the picker closes the menu; Escape does the same and
  // returns focus to the label button. The menu lives in a body portal, so
  // both its old home (the picker) and its new one (the portal node) count
  // as inside — otherwise a pointerdown on an option would close the menu
  // before the click could select it. The listener lives only while open.
  useEffect(() => {
    if (!menuOpen) return
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target
      if (target instanceof Node && pickerRef.current?.contains(target) !== true
        && menuRef.current?.contains(target) !== true) setMenuOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown)
    return () => { document.removeEventListener('pointerdown', onPointerDown) }
  }, [menuOpen])

  // The menu portals to document.body (the host dropdown rule), so no
  // ancestor transform or overflow clip can re-parent or crop it; the first
  // render keeps it hidden at the origin (MEASURE_STYLE) while it is
  // measured, then it is placed under the picker button, right-aligned,
  // flipping above the button when the viewport bottom cannot fit it. Any
  // scroll (captured, so the board's inner scrollers count too), window
  // resize, or menu resize re-anchors it; closing clears the placement so
  // the next open re-measures from scratch.
  useLayoutEffect(() => {
    if (!menuOpen) {
      setMenuPos(null)
      return
    }
    const margin = 8
    const place = (): void => {
      const menu = menuRef.current
      const button = pickerButtonRef.current
      if (menu === null || button === null) return
      const rect = button.getBoundingClientRect()
      const menuWidth = menu.offsetWidth
      const menuHeight = menu.offsetHeight
      let left = rect.right - menuWidth
      left = Math.max(margin, Math.min(left, window.innerWidth - margin - menuWidth))
      let top = rect.bottom + 4
      if (top + menuHeight > window.innerHeight - margin) {
        top = Math.max(margin, Math.min(rect.top - 4 - menuHeight, window.innerHeight - margin - menuHeight))
      }
      setMenuPos({ left: `${Math.round(left)}px`, top: `${Math.round(top)}px` })
    }
    place()
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    const observer = typeof ResizeObserver === 'undefined'
      ? null
      : new ResizeObserver(place)
    if (observer !== null && menuRef.current !== null) observer.observe(menuRef.current)
    return () => {
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
      observer?.disconnect()
    }
    // Re-anchor when the column width or the option count changes the menu
    // size; the scroll listeners cover every position shift while open.
  }, [menuOpen, props.width, candidateIds.length, sessionId])

  // Create a session beside the bound one: in its workspace when the face
  // resolves one (the host attaches and orders it), else at its cwd; a
  // summary with neither cannot name a home for the new session.
  const createSession = (): void => {
    if (creating) return
    const createOptions = workspace !== undefined
      ? { workspaceId: workspace.workspaceId }
      : summary !== undefined && summary.cwd !== undefined
        ? { cwd: summary.cwd }
        : undefined
    if (createOptions === undefined) {
      setNotice(props.t('chatColumnCreateUnavailable'))
      return
    }
    setCreating(true)
    setNotice(undefined)
    void (async () => {
      try {
        const created = await sessions.create(createOptions)
        // Catalogue the new session before the column claims its binding —
        // the same ordering the ws-side picker applies after a create.
        await sessions.refresh().catch(() => undefined)
        setMenuOpen(false)
        props.onBindSession(created)
      } catch (error) {
        setNotice(props.t('chatColumnCreateFailed', { reason: messageOf(error) }))
      } finally {
        setCreating(false)
      }
    })()
  }

  const pickSession = (id: SessionId): void => {
    setMenuOpen(false)
    props.onBindSession(id)
  }

  // The Hero's Workspace picker: create the workspace's blank session, show
  // it in place of the bound one (the same rebind the picker applies), and
  // move the draft while both sessions are retained. A failed pick rejects;
  // the Conversation reports it and the Hero restores the bound session.
  const onWorkspaceSelected = async (workspaceId: WorkspaceId, adopt: WorkspaceSessionAdopter): Promise<void> => {
    const created = await sessions.create({ workspaceId })
    await sessions.refresh().catch(() => undefined)
    const reference = retainConversation(created)
    try {
      pickSession(created)
      adopt(created)
    } finally {
      reference.release()
    }
  }

  // Roving focus inside the open listbox: arrows cycle through options.
  const onMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    event.preventDefault()
    if (candidateIds.length === 0) return
    const delta = event.key === 'ArrowDown' ? 1 : -1
    const current = optionRefs.current.findIndex(
      (element) => element !== null && element === document.activeElement,
    )
    const next = current === -1
      ? delta === 1 ? 0 : candidateIds.length - 1
      : (current + delta + candidateIds.length) % candidateIds.length
    optionRefs.current[next]?.focus()
  }

  const onPickerKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Escape' && menuOpen) {
      event.stopPropagation()
      setMenuOpen(false)
      pickerButtonRef.current?.focus()
    }
  }

  const SessionProvider = props.SessionProvider
  const renderSlot = props.renderSlot
  return (
    <div className={css.chatColumn} data-xl-build-chat="" style={{ width: `${props.width}px` }}>
      <div className={css.chatColumnHeader}>
        <span className={css.chatColumnTitle} title={sessionId}>
          {props.title ?? summary?.displayTitle ?? props.t('chatColumnTitle')}
        </span>
        <button
          type="button"
          className={css.chatColumnAction}
          title={props.t('chatColumnNewSession')}
          disabled={creating}
          onClick={createSession}
        >
          {creating ? props.t('chatColumnCreatePending') : props.t('chatColumnNewSession')}
        </button>
        <div className={css.chatColumnPicker} ref={pickerRef} onKeyDown={onPickerKeyDown}>
          <button
            ref={pickerButtonRef}
            type="button"
            className={css.chatColumnAction}
            title={props.t('chatColumnSwitch')}
            aria-haspopup="listbox"
            aria-expanded={menuOpen}
            onClick={() => {
              setMenuOpen((open) => !open)
              setNotice(undefined)
            }}
          >
            {props.t('chatColumnPickerLabel')}
          </button>
          {/* Portaled to body so the column's overflow clip (kept for the
              rounded corners) and any transformed ancestor cannot crop or
              re-parent the fixed-position card; synthetic events still bubble
              through this React subtree, keeping the keyboard handlers live. */}
          {menuOpen && createPortal(
            <div
              ref={menuRef}
              className={css.chatColumnMenu}
              style={menuPos ?? MEASURE_STYLE}
              role="listbox"
              aria-label={props.t('chatColumnSessionsAria')}
              onKeyDown={onMenuKeyDown}
            >
              {candidateIds.length === 0
                ? <div className={css.chatColumnMenuEmpty}>{props.t('chatColumnNoSessions')}</div>
                : candidateIds.map((id, index) => {
                  const candidate = sessionList.byId[id]
                  if (candidate === undefined) return null
                  return (
                    <button
                      key={id}
                      ref={(element) => { optionRefs.current[index] = element }}
                      type="button"
                      role="option"
                      aria-selected={id === sessionId}
                      className={css.chatColumnMenuItem}
                      title={candidate.displayTitle}
                      aria-label={props.t('chatColumnSessionOption', { title: candidate.displayTitle })}
                      onClick={() => { pickSession(id) }}
                    >
                      <span className={css.chatColumnMenuItemText}>{candidate.displayTitle}</span>
                    </button>
                  )
                })}
            </div>,
            document.body,
          )}
        </div>
        <button
          type="button"
          className={css.chatColumnAction}
          title={props.t('chatColumnClose')}
          onClick={props.onClose}
        >
          {props.t('chatColumnClose')}
        </button>
      </div>
      {notice !== undefined && <div className={css.chatColumnNotice} role="alert">{notice}</div>}
      <div className={css.chatColumnBody}>
        {SessionProvider === undefined || renderSlot === undefined
          ? <div className={css.chatColumnFallback}>{props.t('chatColumnUnsupported')}</div>
          : reference === undefined
            ? null
            : (
              <SessionProvider session={reference}>
                {renderSlot('xl-build.conversation', { onWorkspaceSelected })}
              </SessionProvider>
            )}
      </div>
    </div>
  )
}
