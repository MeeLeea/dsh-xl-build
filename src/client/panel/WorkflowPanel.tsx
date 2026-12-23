/**
 * The xl-build main panel: an in-panel tab strip over three pages —
 * catalog, runs (topology + node detail), and artifacts (run rows, the
 * artifact board, and the selected run's timeline) — plus
 * the selection state shared across pages (active tab, run, node, and the
 * resizable block heights). The panel is root-scoped and carries no Session
 * binding; it renders whatever the injected wire face currently exposes
 * and computes no run state of its own. The title row carries the active
 * page's icon actions on its right: the runs page's chat action embeds the
 * selected run's owner session conversation in the column beside the pages.
 *
 * Beside the pages rides an embedded conversation column: the board
 * declares the session-scoped 'xl-build.conversation' child slot on its
 * main-slot registration, so the host supplies a SessionProvider +
 * renderSlot pair, and the column binds a retained session into the native
 * Conversation without leaving the panel. The column header manages that
 * binding itself: it creates sessions beside the bound one and picks
 * another from the bound session's workspace, rebinding the column.
 */
import { Suspense, lazy, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react'
import type { InjectFace, PropsLocale, PropsRenderFactories, PropsRenderSlots, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type { ISessions, SessionReference } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { parseFileAddress } from '@deepseek-ai/dsh-util-workspace-path'
import type { XlBuildKey } from '../locales.ts'
import type { WireSource, XlBuildRunView, XlBuildView } from '../wire.ts'
import { ArtifactColumn } from './ArtifactColumn.tsx'
import { ArtifactsPage } from './ArtifactsPage.tsx'
import { CatalogPage } from './CatalogPage.tsx'
import { ColumnResizeHandle } from './ColumnResizeHandle.tsx'
import { ConversationColumn } from './ConversationColumn.tsx'
import type { XlBuildColumnWorkspacesFace } from './ConversationColumn.tsx'
import { EmptyState } from './EmptyState.tsx'
import { BlockHeightProvider, useBlockHeightStore } from './ResizableBlock.tsx'
import { RunsPage } from './RunsPage.tsx'
import css from './panel.module.css'

/** Default topology zoom scale (1:1 to the layout coordinates). */
const GRAPH_ZOOM_DEFAULT = 1

/** Default chat column width, in px (message gutters and composer fit without wrap). */
const CHAT_COLUMN_DEFAULT_WIDTH = 440
/** Inclusive chat column width bounds, in px. */
const CHAT_COLUMN_MIN_WIDTH = 320
const CHAT_COLUMN_MAX_WIDTH = 720

/** The artifact column opens wide enough for a document, within the same track as the chat column. */
const ARTIFACT_COLUMN_DEFAULT_WIDTH = 560
const ARTIFACT_COLUMN_MIN_WIDTH = 360
const ARTIFACT_COLUMN_MAX_WIDTH = 960

/** The artifact the embedded column shows: its address and the Session whose workspace holds it. */
interface ArtifactTarget {
  readonly sessionId: SessionId
  readonly address: string
}

/** Default prompt column width, in px (aligned with the artifact column's document width). */
const PROMPT_COLUMN_DEFAULT_WIDTH = 560
/** Inclusive prompt column width bounds, in px. */
const PROMPT_COLUMN_MIN_WIDTH = 360
const PROMPT_COLUMN_MAX_WIDTH = 960

/**
 * The agent system-prompt column loads on demand, so the CodeMirror editor
 * stays out of the panel's startup chunk.
 */
const AgentPromptColumn = lazy(async () => ({ default: (await import('./AgentPromptColumn.tsx')).AgentPromptColumn }))

/** How long an undefined projection reads as loading before it reports unavailable. */
const PROJECTION_STALL_MS = 15000

/** Speech-bubble glyph for the title-row chat action, drawn like the page glyphs (16-unit stroke icon). */
function ChatGlyph(): ReactNode {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4.5 3h7A2.5 2.5 0 0 1 14 5.5v4a2.5 2.5 0 0 1-2.5 2.5H6l-2.2 2.2.7-2.2A2.5 2.5 0 0 1 2 9.5v-4A2.5 2.5 0 0 1 4.5 3Z" />
      <path d="M5.5 6.5h5M5.5 8.5h3" />
    </svg>
  )
}

/** Title glyph: two linked stages (a flow), drawn like the page glyphs (16-unit stroke icon). */
function TitleGlyph(): ReactNode {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
      <rect x="2.5" y="2.5" width="6" height="4.5" rx="1.5" />
      <rect x="7.5" y="9" width="6" height="4.5" rx="1.5" />
      <path d="M5.5 7v2.5a1.5 1.5 0 0 0 1.5 1.5h.5" />
    </svg>
  )
}

/** Face the mount injects into the panel. */
export interface XlBuildInjected {
  /** Wire view of the most recently active session's `xlBuild` projection; re-emits on session and projection changes. */
  readonly wire: WireSource
  /**
   * Retains the Session an artifact address names, for the embedded artifact
   * column: the viewer resolves the file against that Session's workspace
   * (`plan.md` §7.3). The column releases the reference when it closes.
   */
  readonly retainArtifactSession: (sessionId: SessionId) => SessionReference
  /** Retains one run-owner session in the client; the returned reference pins the embedded conversation column. */
  readonly retainConversation: (sessionId: SessionId) => SessionReference
  /** Session client: the conversation column lists, creates, and rebinds sessions through it. */
  readonly sessions: ISessions
  /** Workspaces face, when the host provides one; it scopes the column's session picker. */
  readonly workspaces: XlBuildColumnWorkspacesFace | undefined
  /** Archives (deletes) one legacy run's separate run-root session, stopping its live work. */
  readonly archiveRunSession: (sessionId: SessionId) => Promise<void>
}

/** Props the host passes to the panel component. */
export type WorkflowPanelProps =
  PropsRuntime<'main'> &
  PropsRenderSlots<'xl-build.conversation'> &
  // Every renderer-created component receives the factory renderer; the panel
  // uses it to embed the standalone artifact viewer.
  PropsRenderFactories &
  InjectFace<XlBuildInjected> &
  PropsLocale<'xl-build'>

/** Page ids in tab order. */
const TAB_ORDER = ['catalog', 'runs', 'artifacts'] as const

/** One tab strip entry: locale key and element ids for the ARIA wiring. */
interface TabDescriptor {
  readonly id: (typeof TAB_ORDER)[number]
  readonly labelKey: XlBuildKey
  readonly tabId: string
  readonly panelId: string
}

const TABS: readonly TabDescriptor[] = [
  { id: 'catalog', labelKey: 'tabCatalog', tabId: 'xl-build-tab-catalog', panelId: 'xl-build-panel-catalog' },
  { id: 'runs', labelKey: 'tabRuns', tabId: 'xl-build-tab-runs', panelId: 'xl-build-panel-runs' },
  { id: 'artifacts', labelKey: 'tabArtifacts', tabId: 'xl-build-tab-artifacts', panelId: 'xl-build-panel-artifacts' },
]

/**
 * Render the main panel shell.
 * @param props - host props plus the wire face and the panel locale.
 * @returns the tab strip and the active page for the current wire view.
 */
export function WorkflowPanel(props: WorkflowPanelProps): ReactNode {
  const { t } = props
  // InjectFace passes the injected face's members through verbatim.
  const wire = useSyncExternalStore(props.wire.subscribe, props.wire.getSnapshot)
  // The runs page is the working view; the catalog page is the only page with
  // content before any run exists, so it opens the panel instead.
  const [activeTab, setActiveTab] = useState<(typeof TAB_ORDER)[number]>(
    () => ((wire.view?.runs.length ?? 0) > 0 ? 'runs' : 'catalog'),
  )
  const [selectedRunId, setSelectedRunId] = useState<string | undefined>(undefined)
  const [selectedNodeId, setSelectedNodeId] = useState<string | undefined>(undefined)
  const [selectedWorkflowId, setSelectedWorkflowId] = useState<string | undefined>(undefined)
  // Every page block height is a layout preference, not run state: the store
  // survives tab switches (each page unmounts) and shares the topology block
  // between the catalog preview and the runs page.
  const blockHeights = useBlockHeightStore()
  // The graph zoom is a view preference like the window height, so it is
  // shared by both graph pages and survives tab switches and selection
  // changes.
  const [graphZoom, setGraphZoom] = useState(GRAPH_ZOOM_DEFAULT)
  // The embedded conversation column: its bound session and width are
  // layout preferences, not run state, so both survive tab switches and
  // selection changes — the column stays on the session it opened with,
  // rebindable by its own header controls.
  const [chatSessionId, setChatSessionId] = useState<SessionId | undefined>(undefined)
  const [chatWidth, setChatWidth] = useState(CHAT_COLUMN_DEFAULT_WIDTH)
  // The embedded artifact column: the artifact last opened and the column
  // width are view preferences too, so both survive tab switches and
  // selection changes; the column stays on the file it opened with.
  const [artifact, setArtifact] = useState<ArtifactTarget | undefined>(undefined)
  const [artifactWidth, setArtifactWidth] = useState(ARTIFACT_COLUMN_DEFAULT_WIDTH)
  // The agent prompt column: the agent whose prompt is open rides beside the
  // pages like the other columns; its width is a view preference too.
  const [promptAgentId, setPromptAgentId] = useState<string | undefined>(undefined)
  const [promptWidth, setPromptWidth] = useState(PROMPT_COLUMN_DEFAULT_WIDTH)
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([])

  const view: XlBuildView | undefined = wire.view
  // The wire exposes no explicit "loaded" flag: an undefined view stays
  // undefined until a valid projection arrives, so it reads as loading and
  // becomes unavailable only after a bounded wait.
  const [projectionStalled, setProjectionStalled] = useState(false)
  useEffect(() => {
    if (view !== undefined) {
      setProjectionStalled(false)
      return
    }
    const timer = setTimeout(() => { setProjectionStalled(true) }, PROJECTION_STALL_MS)
    return () => { clearTimeout(timer) }
  }, [view])

  const empty = view !== undefined && view.runs.length === 0 && view.catalog.workflows.length === 0

  // Selection is by run id, so a newly arriving run never silently replaces
  // the user's choice; a vanished run falls back to the first.
  const run: XlBuildRunView | undefined = view !== undefined && view.runs.length > 0
    ? (view.runs.find((candidate) => candidate.runId === selectedRunId) ?? view.runs[0])
    : undefined
  const catalogWorkflow = view === undefined || run === undefined
    ? undefined
    : view.catalog.workflows.find((workflow) => workflow.id === run.workflowId)

  /**
   * Roving-tabindex keyboard control per the tablist contract: arrows cycle,
   * Home/End jump, and activation follows focus.
   */
  const onTabsKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight' && event.key !== 'Home' && event.key !== 'End') return
    event.preventDefault()
    const current = TABS.findIndex((tab) => tab.id === activeTab)
    let next = current
    if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = TABS.length - 1
    else if (event.key === 'ArrowLeft') next = (current + TABS.length - 1) % TABS.length
    else next = (current + 1) % TABS.length
    const tab = TABS[next]
    if (tab === undefined) return
    setActiveTab(tab.id)
    tabRefs.current[next]?.focus()
  }

  const selectRun = (runId: string): void => {
    setSelectedRunId(runId)
    // A new run's topology selection starts clean.
    setSelectedNodeId(undefined)
  }

  // Deletion resolves a legacy run's separate run-root session through the
  // wire's owner map and hands it to the injected archive command; refusal
  // bubbles to the delete control's inline alert. Runs rooted in their own
  // conversation never ask for it: their rows render no delete control.
  const deleteRun = async (runId: string): Promise<void> => {
    const owner = wire.runOwners?.get(runId)
    if (owner === undefined) throw new Error(t('deleteRunNoOwner'))
    await props.archiveRunSession(owner)
  }

  // An artifact link opens the file in the panel's artifact column. The
  // address names the Session whose workspace holds the file; an address
  // without a Session scope has no column to open in.
  const openArtifact = (address: string): void => {
    const file = parseFileAddress(address)
    if (file?.scope !== 'session') return
    setArtifact({ sessionId: file.sessionId as SessionId, address })
  }

  // The title-row chat action embeds the selected run's run-root
  // conversation in the panel's right column. It rides the runs page only, and
  // a run without an owner session hides it; re-opening the bound run is a
  // no-op.
  const sideChatOwner = activeTab === 'runs' && run !== undefined ? wire.runOwners?.get(run.runId) : undefined

  // The column header names the run that owns the bound session, so it
  // stays truthful across selection changes and falls back to the session's
  // own display title once no run owns the bound session (e.g. after
  // archiving, or after the picker binds a session outside the runs).
  const chatRun = chatSessionId !== undefined
    ? view?.runs.find((candidate) => wire.runOwners?.get(candidate.runId) === chatSessionId)
    : undefined
  const chatTitle = chatRun !== undefined ? `${chatRun.workflowId} · ${chatRun.runId}` : undefined

  // The prompt column resolves its agent through the wire, so a catalog
  // refresh keeps the column truthful; a vanished agent closes the column.
  const promptAgent = promptAgentId === undefined
    ? undefined
    : view?.catalog.agents.find((agent) => agent.id === promptAgentId)

  const activeIndex = TABS.findIndex((tab) => tab.id === activeTab)
  const active = TABS[activeIndex]
  return (
    <div className={css.panel}>
      <div className={css.panelSplit}>
        <div className={css.panelMain}>
          <div className={css.panelHead}>
            <div className={css.panelTitle}>
              <span className={css.panelTitleGlyph} aria-hidden="true"><TitleGlyph /></span>
              {t('panel')}
            </div>
            {sideChatOwner !== undefined ? (
              <button
                type="button"
                className={css.panelIconAction}
                title={t('chatColumnHint')}
                aria-label={t('chatColumnAction')}
                onClick={() => { setChatSessionId(sideChatOwner) }}
              >
                <ChatGlyph />
              </button>
            ) : null}
          </div>
          <div className={css.tabs} role="tablist" aria-label={t('tabsAria')} onKeyDown={onTabsKeyDown}>
            {TABS.map((tab, index) => (
              <button
                key={tab.id}
                ref={(element) => { tabRefs.current[index] = element }}
                id={tab.tabId}
                className={tab.id === activeTab ? `${css.tab} ${css.tabActive}` : css.tab}
                role="tab"
                type="button"
                aria-selected={tab.id === activeTab}
                aria-controls={tab.panelId}
                tabIndex={tab.id === activeTab ? 0 : -1}
                onClick={() => { setActiveTab(tab.id) }}
              >{t(tab.labelKey)}</button>
            ))}
          </div>
          {view === undefined
            ? (
              <div
                className={projectionStalled ? css.stateMessage : `${css.stateMessage} ${css.stateLoading}`}
                role="status"
              >
                {projectionStalled ? t('emptyNoProjection') : t('loadingProjection')}
              </div>
            )
            : empty
              ? <EmptyState>{t('emptyNoWorkflows')}</EmptyState>
              : active !== undefined && (
                <div className={css.tabPage} role="tabpanel" id={active.panelId} aria-labelledby={active.tabId}>
                  <BlockHeightProvider store={blockHeights}>
                    {activeTab === 'catalog' && (
                      <CatalogPage
                        view={view}
                        t={t}
                        selectedWorkflowId={selectedWorkflowId}
                        onSelectWorkflow={setSelectedWorkflowId}
                        graphZoom={graphZoom}
                        onGraphZoomChange={setGraphZoom}
                        promptAgentId={promptAgentId}
                        onOpenAgent={setPromptAgentId}
                      />
                    )}
                    {activeTab === 'runs' && (run === undefined
                      ? <EmptyState>{t('emptyNoRuns')}</EmptyState>
                      : (
                        <RunsPage
                          view={view}
                          t={t}
                          run={run}
                          catalogWorkflow={catalogWorkflow}
                          selectedNodeId={selectedNodeId}
                          onSelectRun={selectRun}
                          onSelectNode={setSelectedNodeId}
                          graphZoom={graphZoom}
                          onGraphZoomChange={setGraphZoom}
                          openArtifact={openArtifact}
                        />
                        ))}
                    {activeTab === 'artifacts' && (run === undefined
                      ? <EmptyState>{t('emptyNoRuns')}</EmptyState>
                      : (
                        <ArtifactsPage
                          view={view}
                          run={run}
                          onSelectRun={selectRun}
                          runOwners={wire.runOwners}
                          onDeleteRun={deleteRun}
                          t={t}
                          onOpen={openArtifact}
                        />
                      ))}
                  </BlockHeightProvider>
                </div>
              )}
        </div>
        {chatSessionId !== undefined && (
          <>
            <ColumnResizeHandle
              ariaLabel={t('resizeChatColumn')}
              value={chatWidth}
              min={CHAT_COLUMN_MIN_WIDTH}
              max={CHAT_COLUMN_MAX_WIDTH}
              onChange={setChatWidth}
            />
            <ConversationColumn
              sessionId={chatSessionId}
              retainConversation={props.retainConversation}
              sessions={props.sessions}
              workspaces={props.workspaces}
              onBindSession={setChatSessionId}
              title={chatTitle}
              width={chatWidth}
              onClose={() => { setChatSessionId(undefined) }}
              renderSlot={props.renderSlot}
              SessionProvider={props.SessionProvider}
              t={t}
            />
          </>
        )}
        {artifact !== undefined && (
          <>
            <ColumnResizeHandle
              ariaLabel={t('resizeArtifactColumn')}
              value={artifactWidth}
              min={ARTIFACT_COLUMN_MIN_WIDTH}
              max={ARTIFACT_COLUMN_MAX_WIDTH}
              onChange={setArtifactWidth}
            />
            <ArtifactColumn
              address={artifact.address}
              sessionId={artifact.sessionId}
              retainSession={props.retainArtifactSession}
              renderFactorySlot={props.renderFactorySlot}
              SessionProvider={props.SessionProvider}
              width={artifactWidth}
              onClose={() => { setArtifact(undefined) }}
              t={t}
            />
          </>
        )}
        {promptAgent !== undefined && (
          <>
            <ColumnResizeHandle
              ariaLabel={t('resizePromptColumn')}
              value={promptWidth}
              min={PROMPT_COLUMN_MIN_WIDTH}
              max={PROMPT_COLUMN_MAX_WIDTH}
              onChange={setPromptWidth}
            />
            <Suspense fallback={null}>
              <AgentPromptColumn
                agent={promptAgent}
                width={promptWidth}
                onClose={() => { setPromptAgentId(undefined) }}
                t={t}
              />
            </Suspense>
          </>
        )}
      </div>
    </div>
  )
}
