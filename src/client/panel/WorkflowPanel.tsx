/**
 * The xl-build main panel: an in-panel tab strip over four pages —
 * catalog, runs (topology + node detail), artifacts, and timeline — plus
 * the selection state shared across pages (active tab, run, node, and the
 * resizable window height). The panel is root-scoped and carries no Session
 * binding; it renders whatever the injected wire face currently exposes
 * and computes no run state of its own.
 */
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { XlBuildKey } from '../locales.ts'
import type { WireSource, XlBuildRunView, XlBuildView } from '../wire.ts'
import { ArtifactsPage } from './ArtifactsPage.tsx'
import { CatalogPage } from './CatalogPage.tsx'
import { RunsPage } from './RunsPage.tsx'
import { TimelinePage } from './TimelinePage.tsx'
import css from './panel.module.css'

/** Default topology window height, in px (four 84px nodes plus padding fit without overflow). */
const GRAPH_WINDOW_DEFAULT_HEIGHT = 320
/** Inclusive topology window height bounds, in px. */
const GRAPH_WINDOW_MIN_HEIGHT = 140
const GRAPH_WINDOW_MAX_HEIGHT = 640

/** How long an undefined projection reads as loading before it reports unavailable. */
const PROJECTION_STALL_MS = 15000

/** Face the mount injects into the panel. */
export interface XlBuildInjected {
  /** Wire view of the most recently active session's `xlBuild` projection; re-emits on session and projection changes. */
  readonly wire: WireSource
  /** Opens a `dsh-resource://file` artifact address in the right Sidebar (`plan.md` §7.3). */
  readonly openArtifact: (address: string) => void
  /** Archives (deletes) one run-root session, stopping the run's live work. */
  readonly archiveRunSession: (sessionId: SessionId) => Promise<void>
}

/** Props the host passes to the panel component. */
export type WorkflowPanelProps =
  PropsRuntime<'main'> &
  InjectFace<XlBuildInjected> &
  PropsLocale<'xl-build'>

/** Page ids in tab order. */
const TAB_ORDER = ['catalog', 'runs', 'artifacts', 'timeline'] as const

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
  { id: 'timeline', labelKey: 'tabTimeline', tabId: 'xl-build-tab-timeline', panelId: 'xl-build-panel-timeline' },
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
  // The agent prompt selection is a navigation preference, not run state, so
  // it survives tab switches like the workflow selection.
  const [selectedAgentId, setSelectedAgentId] = useState<string | undefined>(undefined)
  // The graph window height is a layout preference, not run state, so it
  // survives run and node switches and is shared with the catalog preview.
  const [graphHeight, setGraphHeight] = useState(GRAPH_WINDOW_DEFAULT_HEIGHT)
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

  // Deletion resolves the run's run-root session through the wire's owner
  // map and hands it to the injected archive command; refusal bubbles to
  // the delete control's inline alert.
  const deleteRun = async (runId: string): Promise<void> => {
    const owner = wire.runOwners?.get(runId)
    if (owner === undefined) throw new Error(t('deleteRunNoOwner'))
    await props.archiveRunSession(owner)
  }

  const activeIndex = TABS.findIndex((tab) => tab.id === activeTab)
  const active = TABS[activeIndex]
  return (
    <div className={css.panel}>
      <div className={css.panelTitle}>{t('panel')}</div>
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
          <div className={css.stateMessage} role="status">
            {projectionStalled ? t('emptyNoProjection') : t('loadingProjection')}
          </div>
        )
        : empty
          ? <div className={css.empty}>{t('emptyNoWorkflows')}</div>
          : active !== undefined && (
            <div className={css.tabPage} role="tabpanel" id={active.panelId} aria-labelledby={active.tabId}>
              {activeTab === 'catalog' && (
                <CatalogPage
                  view={view}
                  t={t}
                  selectedAgentId={selectedAgentId}
                  onSelectAgent={setSelectedAgentId}
                  selectedWorkflowId={selectedWorkflowId}
                  onSelectWorkflow={setSelectedWorkflowId}
                  graphHeight={graphHeight}
                  onGraphHeightChange={setGraphHeight}
                  graphMinHeight={GRAPH_WINDOW_MIN_HEIGHT}
                  graphMaxHeight={GRAPH_WINDOW_MAX_HEIGHT}
                />
              )}
              {activeTab === 'runs' && (run === undefined
                ? <div className={css.empty}>{t('emptyNoRuns')}</div>
                : (
                  <RunsPage
                    view={view}
                    t={t}
                    run={run}
                    catalogWorkflow={catalogWorkflow}
                    selectedNodeId={selectedNodeId}
                    onSelectRun={selectRun}
                    onSelectNode={setSelectedNodeId}
                    graphHeight={graphHeight}
                    onGraphHeightChange={setGraphHeight}
                    graphMinHeight={GRAPH_WINDOW_MIN_HEIGHT}
                    graphMaxHeight={GRAPH_WINDOW_MAX_HEIGHT}
                    openArtifact={props.openArtifact}
                  />
                  ))}
              {activeTab === 'artifacts' && (run === undefined
                ? <div className={css.empty}>{t('emptyNoRuns')}</div>
                : (
                  <ArtifactsPage
                    view={view}
                    run={run}
                    onSelectRun={selectRun}
                    runOwners={wire.runOwners}
                    onDeleteRun={deleteRun}
                    t={t}
                    onOpen={props.openArtifact}
                  />
                ))}
              {activeTab === 'timeline' && (run === undefined
                ? <div className={css.empty}>{t('emptyNoRuns')}</div>
                : <TimelinePage run={run} t={t} />)}
            </div>
          )}
    </div>
  )
}
