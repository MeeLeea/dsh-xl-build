/**
 * Runs page: the run history table as a dropdown window — a header toggle
 * (title, run count, chevron) over a hairline rule, pinned above a sliding
 * window that scrolls inside itself with the column head pinned, one row per
 * run with a copy icon beside its id, a two-step session delete, and
 * click-to-select through a full-row overlay button — the cell grid rides
 * above it, so no button nests inside another. The workflow and
 * status column heads double as filter dropdowns — their column-name option
 * clears the filter and the count turns relative while one is active — and
 * collapsing the window drops the table without losing its stored height or
 * the count. Below the window ride two separate cards — the selected
 * run's artifact board and its timeline, each in its own frame — in one
 * frameless block: a draggable seam splits their widths, and the block's
 * single resize strip stretches both cards at once while each card's
 * content scrolls inside its frame. Then the topology window and the node
 * detail block, each drag resizable, so long histories never push the
 * boards below out of reach. The node detail rides the same frameless
 * two-card pattern once a node is selected — the identity grid and node
 * artifacts in the left card, the collapsible input and output previews
 * in the right, split by a draggable seam — while an unselected run keeps
 * the framed empty state. The Mermaid export rides the catalog page's
 * structure preview, not this page.
 */
import { useEffect, useId, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { layoutWorkflow, type LayoutEdgeInput, type LayoutNodeInput } from '../graph/layout.ts'
import { WorkflowGraph, type GraphEdgeState, type GraphNodeStatus } from '../graph/render.tsx'
import { NODE_STATUS_KEYS, RUN_STATUS_KEYS } from '../status.ts'
import type { XlBuildRunView, XlBuildView } from '../wire.ts'
import { CardSplit } from './CardSplit.tsx'
import { COPIED_RESET_MS, copyText } from './ExportMermaid.tsx'
import { EmptyState } from './EmptyState.tsx'
import { NodeDetail } from './NodeDetail.tsx'
import { RunBoard } from './RunBoard.tsx'
import { RunDeleteControl } from './RunDeleteControl.tsx'
import { RunStatus, askWaitingOf } from './RunStatus.tsx'
import { RunTimeline } from './RunTimeline.tsx'
import { GRAPH_WINDOW_DEFAULT_HEIGHT, GRAPH_WINDOW_MAX_HEIGHT, GRAPH_WINDOW_MIN_HEIGHT } from './graphWindow.ts'
import { ResizableBlock } from './ResizableBlock.tsx'
import { useGraphZoom } from './useGraphZoom.ts'
import css from './panel.module.css'

/** Copy glyph for the row id-copy button: two overlapping sheets. */
const RUN_ID_COPY_GLYPH = (
  <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true" focusable="false">
    <rect x="1.5" y="1.5" width="7" height="7" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.2" />
    <rect x="3.5" y="3.5" width="7" height="7" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.2" />
  </svg>
)

/** Check glyph the id-copy button wears while its copied confirmation is up. */
const RUN_ID_COPIED_GLYPH = (
  <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true" focusable="false">
    <path d="M2.5 6.5 L5 9 L9.5 3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
)

/** Props the panel shell passes to the runs page. */
export type RunsPageProps =
  PropsLocale<'xl-build'> & {
    /** Wire view carrying the run history to list. */
    readonly view: XlBuildView
    /** The currently selected run. */
    readonly run: XlBuildRunView
    /** Catalog entry matching the selected run's workflow, if any. */
    readonly catalogWorkflow: XlBuildView['catalog']['workflows'][number] | undefined
    /** Node selected in the topology, if any. */
    readonly selectedNodeId: string | undefined
    /** Selects a run by id (the shell also clears the node selection). */
    readonly onSelectRun: (runId: string) => void
    /** Selects a topology node for the detail pane. */
    readonly onSelectNode: (nodeId: string) => void
    /** Shared graph zoom scale. */
    readonly graphZoom: number
    /** Changes the shared graph zoom scale. */
    readonly onGraphZoomChange: (zoom: number) => void
    /** Opens a `dsh-resource://file` artifact address in the right Sidebar. */
    readonly openArtifact: (address: string) => void
    /** Run id to run-root session id, when the wire resolved owners. */
    readonly runOwners: ReadonlyMap<string, SessionId> | undefined
    /** Archives one run's separate run-root session; rejects on host refusal. */
    readonly onDeleteRun: (runId: string) => Promise<void>
  }

/** Node statuses as the graph renderer reads them. */
function nodeStatusesOf(run: XlBuildRunView): Record<string, GraphNodeStatus> {
  return Object.fromEntries(run.nodes.map((node) => [node.nodeId, node.status]))
}

/** Every recorded transfer reads as transferred; truncation is surfaced through the view data. */
function edgeStatesOf(run: XlBuildRunView): Record<string, GraphEdgeState> {
  return Object.fromEntries(run.edges.map((edge) => [edge.edgeId, {
    status: 'transferred',
    format: edge.format,
    bytes: edge.bytes,
  }]))
}

/**
 * Nodes for the topology layout. The catalog document carries the full graph
 * (start, joins, tail, and edges the journal never records — e.g. an input
 * node's null-payload transfer); the run view only carries what actually
 * executed. Prefer the document so an in-flight or cancelled run still shows
 * every node it never reached; fall back to the run view when the catalog
 * predates the structural projection. Agent spec ids ride along from the
 * document so agent nodes can wear their corner marks.
 * @param catalogWorkflow - catalog entry matching the run's workflow, if any.
 * @param run - the selected run view.
 * @returns layout node inputs for the topology board.
 */
function graphNodesOf(
  catalogWorkflow: XlBuildView['catalog']['workflows'][number] | undefined,
  run: XlBuildRunView,
): LayoutNodeInput[] {
  if (catalogWorkflow === undefined || catalogWorkflow.nodes.length === 0) {
    return run.nodes.map((node) => ({ id: node.nodeId, kind: node.kind }))
  }
  return catalogWorkflow.nodes.map((node) => ({
    id: node.id,
    kind: node.kind,
    ...node.body !== undefined ? { body: node.body } : {},
    ...node.agent !== undefined ? { agent: node.agent } : {},
  }))
}

/**
 * Edges for the topology layout, mirroring graphNodesOf: the document
 * edges whenever the catalog carries them, else the run view's recorded
 * transfers.
 * @param catalogWorkflow - catalog entry matching the run's workflow, if any.
 * @param run - the selected run view.
 * @returns layout edge inputs for the topology board.
 */
function graphEdgesOf(
  catalogWorkflow: XlBuildView['catalog']['workflows'][number] | undefined,
  run: XlBuildRunView,
): LayoutEdgeInput[] {
  if (catalogWorkflow === undefined || catalogWorkflow.nodes.length === 0) {
    return run.edges.map((edge) => ({ id: edge.edgeId, from: edge.from, to: edge.to, kind: edge.kind }))
  }
  return catalogWorkflow.edges.map((edge) => ({ id: edge.id, from: edge.from, to: edge.to, kind: edge.kind }))
}

/** Distinct artifact count across the run and its nodes, by id. */
function artifactCountOf(run: XlBuildRunView): number {
  const seen = new Set<string>()
  for (const artifact of run.artifacts) seen.add(artifact.id)
  for (const node of run.nodes) {
    for (const artifact of node.artifacts) seen.add(artifact.id)
  }
  return seen.size
}

/**
 * The session a run's delete control archives. Deletion is archiving, and
 * the wire's owner map names the session that owns the run's journal: a
 * legacy run's separate run-root session, or the initiating conversation
 * itself for a run rooted in it — the conversation IS that run's session,
 * so its row deletes by archiving that conversation, stopping any run still
 * in flight. A run the wire cannot attribute keeps no control rather than
 * deleting the wrong session.
 * @param runId - the run whose owner session the control archives.
 * @param owners - run id to owner session id, from the wire.
 * @returns the session the delete control may archive.
 */
function deletableOwnerOf(runId: string, owners: ReadonlyMap<string, SessionId> | undefined): SessionId | undefined {
  return owners?.get(runId)
}

/**
 * Render the runs page.
 * @param props - shell props plus the selected run and topology controls.
 * @returns the run history table, topology window, and node detail.
 */
export function RunsPage(props: RunsPageProps): ReactNode {
  const { t, view, run } = props
  // The detail pane still reads the run view: an unstarted document node has
  // no recorded execution, so it selects nothing while still rendering on
  // the graph.
  const selected = run.nodes.find((node) => node.nodeId === props.selectedNodeId)
  const layout = layoutWorkflow(graphNodesOf(props.catalogWorkflow, run), graphEdgesOf(props.catalogWorkflow, run))
  const graphScrollRef = useGraphZoom(props.graphZoom, props.onGraphZoomChange)
  // The runs window opens expanded — the table is the page's working view —
  // and the page keeps its collapsed choice locally, like the preview
  // windows keep theirs.
  const [collapsed, setCollapsed] = useState(false)
  // The run id whose copy confirmation is up. One shared flag, because only
  // the most recent copy can still be confirming.
  const [copiedRunId, setCopiedRunId] = useState<string | undefined>(undefined)
  useEffect(() => {
    if (copiedRunId === undefined) return undefined
    const timer = setTimeout(() => { setCopiedRunId(undefined) }, COPIED_RESET_MS)
    return () => { clearTimeout(timer) }
  }, [copiedRunId])
  const bodyId = useId()
  // Column filters: the workflow and status heads double as dropdowns whose
  // column-name option means "no filter"; both default to showing every run.
  const [workflowFilter, setWorkflowFilter] = useState('all')
  const [statusFilter, setStatusFilter] = useState('all')
  const workflowOptions = useMemo(() => {
    const seen = new Set<string>()
    for (const candidate of view.runs) seen.add(candidate.workflowId)
    return Array.from(seen).sort()
  }, [view.runs])
  const statusOptions = useMemo(
    () => Array.from(new Set(view.runs.map((candidate) => candidate.status))),
    [view.runs],
  )
  const visibleRuns = useMemo(
    () => view.runs.filter((candidate) =>
      (workflowFilter === 'all' || candidate.workflowId === workflowFilter)
      && (statusFilter === 'all' || candidate.status === statusFilter)),
    [view.runs, workflowFilter, statusFilter],
  )
  const filtered = workflowFilter !== 'all' || statusFilter !== 'all'
  return (
    <>
      <ResizableBlock
        id="runs.table"
        ariaLabel={t('resizeBlock', { name: t('runsListAria') })}
        hint={t('resizeBlockHint')}
        bodyClassName={css.runWindow}
        header={(
          <>
            <button
              type="button"
              className={css.runWindowHead}
              aria-expanded={!collapsed}
              aria-controls={bodyId}
              onClick={() => { setCollapsed((open) => !open) }}
            >
              <span className={css.runWindowHeadLabel}>{t('runsListAria')}</span>
              <span className={css.runWindowHeadPeek}>
                {filtered
                  ? t('runCountFilteredCaption', { count: visibleRuns.length, total: view.runs.length })
                  : t('runCountCaption', { count: view.runs.length })}
              </span>
              <svg
                className={collapsed ? css.previewChevron : `${css.previewChevron} ${css.previewChevronOpen}`}
                width="12"
                height="12"
                viewBox="0 0 12 12"
                aria-hidden="true"
                focusable="false"
              >
                <path d="M2.5 4.5 L6 8 L9.5 4.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>
            {collapsed ? null : <div className={css.runWindowHeadRule} aria-hidden="true" />}
          </>
        )}
        collapsed={collapsed}
        bodyId={bodyId}
      >
          <div className={css.runHead}>
            <div className={css.runHeadLabels}>
              <span className={workflowFilter === 'all' ? css.runHeadFilter : `${css.runHeadFilter} ${css.runHeadFilterActive}`}>
                <select
                  className={css.runFilterSelect}
                  aria-label={t('runFilterWorkflowAria')}
                  value={workflowFilter}
                  onChange={(event) => { setWorkflowFilter(event.target.value) }}
                >
                  <option value="all">{t('catalogWorkflowsHeading')}</option>
                  {workflowOptions.map((workflowId) => (
                    <option key={workflowId} value={workflowId}>{workflowId}</option>
                  ))}
                </select>
              </span>
              <span className={statusFilter === 'all' ? css.runHeadFilter : `${css.runHeadFilter} ${css.runHeadFilterActive}`}>
                <select
                  className={css.runFilterSelect}
                  aria-label={t('runFilterStatusAria')}
                  value={statusFilter}
                  onChange={(event) => { setStatusFilter(event.target.value) }}
                >
                  <option value="all">{t('detailKeyStatus')}</option>
                  {statusOptions.map((status) => (
                    <option key={status} value={status}>{t(RUN_STATUS_KEYS[status])}</option>
                  ))}
                </select>
              </span>
              <span>{t('detailKeyId')}</span>
              <span className={css.runHeadNum}>{t('detailKeyDuration')}</span>
              <span className={css.runHeadNum}>{t('colMemory')}</span>
              <span className={css.runHeadNum}>{t('artifactsHeading')}</span>
            </div>
            <span className={css.sessionAction} aria-hidden="true" />
          </div>
          <ul className={css.runList} aria-label={t('runsListAria')}>
            {visibleRuns.map((candidate) => (
              <li key={candidate.runId} className={css.runRow}>
                {/* The select button is an overlay UNDER the cell grid (see
                    .runRowCells): clicks on cell text fall through to it, while
                    the id cell's copy button — the row's one other interactive
                    control, a sibling above the overlay — stays clickable
                    without a button ever nesting inside another. */}
                <button
                  type="button"
                  className={candidate.runId === run.runId ? `${css.runRowButton} ${css.runRowActive}` : css.runRowButton}
                  aria-current={candidate.runId === run.runId ? 'true' : undefined}
                  aria-label={t('runRowAria', { id: candidate.runId.slice(0, 8) })}
                  onClick={() => { props.onSelectRun(candidate.runId) }}
                />
                <div className={css.runRowCells}>
                  <span className={`${css.runCell} ${css.runCellId}`}>{candidate.workflowId}</span>
                  <RunStatus status={candidate.status} waiting={askWaitingOf(candidate)}>
                    {t(RUN_STATUS_KEYS[candidate.status])}
                    {askWaitingOf(candidate) ? ` ${t('askWaitingTail')}` : ''}
                  </RunStatus>
                  <span className={`${css.runCell} ${css.runCellId} ${css.runIdCell}`}>
                    <span className={css.runIdText}>{candidate.runId.slice(0, 8)}</span>
                    <button
                      type="button"
                      className={css.runIdCopy}
                      aria-label={copiedRunId === candidate.runId
                        ? t('copiedRunIdAria', { id: candidate.runId })
                        : t('copyRunIdAria', { id: candidate.runId })}
                      title={t('copyRunIdAria', { id: candidate.runId })}
                      onClick={() => {
                        void copyText(candidate.runId).then((done) => {
                          if (done) setCopiedRunId(candidate.runId)
                        })
                      }}
                    >
                      {copiedRunId === candidate.runId ? RUN_ID_COPIED_GLYPH : RUN_ID_COPY_GLYPH}
                    </button>
                  </span>
                  <span className={`${css.runCell} ${css.runCellNum}`}>
                    {candidate.totalDurationMs !== undefined ? t('durationValue', { ms: candidate.totalDurationMs }) : '—'}
                  </span>
                  <span className={`${css.runCell} ${css.runCellNum}`}>
                    {candidate.memoryBytes !== undefined ? t('byteSize', { bytes: candidate.memoryBytes }) : '—'}
                  </span>
                  <span className={`${css.runCell} ${css.runCellNum}`}>{t('artifactsCount', { count: artifactCountOf(candidate) })}</span>
                </div>
                <div className={css.sessionAction}>
                  <RunDeleteControl
                    runId={candidate.runId}
                    ownerSessionId={deletableOwnerOf(candidate.runId, props.runOwners)}
                    onArchive={props.onDeleteRun}
                    t={t}
                  />
                </div>
              </li>
            ))}
          </ul>
          {filtered && visibleRuns.length === 0
            ? <EmptyState>{t('runFilterEmpty')}</EmptyState>
            : null}
      </ResizableBlock>

      <ResizableBlock
        id="runs.cards"
        ariaLabel={t('resizeBlock', { name: t('runsCardsHeading') })}
        hint={t('resizeBlockHint')}
        className={css.runCardsFrame}
        bodyClassName={css.runCardsBody}
      >
        <CardSplit
          id="runs.cards.split"
          ariaLabel={t('runsCardsSplitAria')}
          hint={t('runsCardsSplitHint')}
          left={
            <>
              <div className={css.runCardHead}>{t('artifactsHeading')}</div>
              <RunBoard run={run} t={t} onOpen={props.openArtifact} />
            </>
          }
          right={
            <>
              <div className={css.runCardHead}>{t('timelineHeading')}</div>
              <RunTimeline run={run} t={t} />
            </>
          }
        />
      </ResizableBlock>

      <div className={css.heading}>{t('topologyHeading')}</div>
      <ResizableBlock
        id="graph"
        ariaLabel={t('resizeGraph')}
        hint={t('resizeBlockHint')}
        defaultHeight={GRAPH_WINDOW_DEFAULT_HEIGHT}
        minHeight={GRAPH_WINDOW_MIN_HEIGHT}
        maxHeight={GRAPH_WINDOW_MAX_HEIGHT}
        className={css.graphWindow}
        bodyClassName={css.graphScroll}
        bodyRef={graphScrollRef}
      >
        <WorkflowGraph
          layout={layout}
          zoom={props.graphZoom}
          ariaLabel={t('topologyAriaLabel')}
          truncatedMark={t('truncatedMark')}
          nodeAriaLabel={(node, status) => t('graphNodeAria', {
            id: node.id,
            kind: node.kind,
            status: status === undefined ? t('runStatus.idle') : t(NODE_STATUS_KEYS[status]),
          })}
          nodeStatuses={nodeStatusesOf(run)}
          edgeStates={edgeStatesOf(run)}
          selectedNodeId={selected?.nodeId}
          onSelectNode={props.onSelectNode}
        />
      </ResizableBlock>

      <div className={css.heading}>{t('detailHeading')}</div>
      <ResizableBlock
        id="runs.detail"
        ariaLabel={t('resizeBlock', { name: t('detailHeading') })}
        hint={t('resizeBlockHint')}
        className={selected === undefined ? undefined : css.runCardsFrame}
        bodyClassName={selected === undefined ? css.blockPad : css.runCardsBody}
      >
        {selected === undefined
          ? <EmptyState>{t('noNodeSelected')}</EmptyState>
          : <NodeDetail node={selected} t={t} onOpen={props.openArtifact} />}
      </ResizableBlock>
    </>
  )
}
