/**
 * Runs page: the run history table — one row per run, click to select —
 * above the selected run's topology window and node detail, each block drag
 * resizable. The table sits in a sliding window that scrolls inside itself
 * with the header pinned, so long histories never push the boards below out
 * of reach. The Mermaid export stays on this page, bound to the catalog entry
 * of the selected run's workflow.
 */
import type { ReactNode } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { layoutWorkflow, type LayoutEdgeInput, type LayoutNodeInput } from '../graph/layout.ts'
import { WorkflowGraph, type GraphEdgeState, type GraphNodeStatus } from '../graph/render.tsx'
import { NODE_STATUS_KEYS, RUN_STATUS_KEYS } from '../status.ts'
import type { XlBuildRunView, XlBuildView } from '../wire.ts'
import { ExportMermaid } from './ExportMermaid.tsx'
import { EmptyState } from './EmptyState.tsx'
import { NodeDetail } from './NodeDetail.tsx'
import { RunStatus, askWaitingOf } from './RunStatus.tsx'
import { GRAPH_WINDOW_DEFAULT_HEIGHT, GRAPH_WINDOW_MAX_HEIGHT, GRAPH_WINDOW_MIN_HEIGHT } from './graphWindow.ts'
import { ResizableBlock } from './ResizableBlock.tsx'
import { useGraphZoom } from './useGraphZoom.ts'
import css from './panel.module.css'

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
 * predates the structural projection.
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
  return (
    <>
      <ResizableBlock
        id="runs.table"
        ariaLabel={t('resizeBlock', { name: t('runsListAria') })}
        hint={t('resizeBlockHint')}
        bodyClassName={css.runWindow}
      >
          <div className={css.runHead}>
            <span>{t('catalogWorkflowsHeading')}</span>
            <span>{t('detailKeyStatus')}</span>
            <span>{t('detailKeyId')}</span>
            <span className={css.runHeadNum}>{t('detailKeyDuration')}</span>
            <span className={css.runHeadNum}>{t('colMemory')}</span>
            <span className={css.runHeadNum}>{t('artifactsHeading')}</span>
          </div>
          <ul className={css.runList} aria-label={t('runsListAria')}>
            {view.runs.map((candidate) => (
              <li key={candidate.runId} className={css.runRow}>
                <button
                  type="button"
                  className={candidate.runId === run.runId ? `${css.runRowButton} ${css.runRowActive}` : css.runRowButton}
                  aria-current={candidate.runId === run.runId ? 'true' : undefined}
                  aria-label={t('runRowAria', { id: candidate.runId.slice(0, 8) })}
                  onClick={() => { props.onSelectRun(candidate.runId) }}
                >
                  <span className={`${css.runCell} ${css.runCellId}`}>{candidate.workflowId}</span>
                  <RunStatus status={candidate.status} waiting={askWaitingOf(candidate)}>
                    {t(RUN_STATUS_KEYS[candidate.status])}
                    {askWaitingOf(candidate) ? ` ${t('askWaitingTail')}` : ''}
                  </RunStatus>
                  <span className={`${css.runCell} ${css.runCellId}`}>{candidate.runId.slice(0, 8)}</span>
                  <span className={`${css.runCell} ${css.runCellNum}`}>
                    {candidate.totalDurationMs !== undefined ? t('durationValue', { ms: candidate.totalDurationMs }) : '—'}
                  </span>
                  <span className={`${css.runCell} ${css.runCellNum}`}>
                    {candidate.memoryBytes !== undefined ? t('byteSize', { bytes: candidate.memoryBytes }) : '—'}
                  </span>
                  <span className={`${css.runCell} ${css.runCellNum}`}>{t('artifactsCount', { count: artifactCountOf(candidate) })}</span>
                </button>
              </li>
            ))}
          </ul>
      </ResizableBlock>
      <div className={css.runWindowCaption}>
        <span>{t('runCountCaption', { count: view.runs.length })}</span>
      </div>

      <div className={css.headingRow}>
        <div className={css.heading}>{t('topologyHeading')}</div>
        {props.catalogWorkflow !== undefined && (
          <ExportMermaid
            mermaid={props.catalogWorkflow.mermaid}
            filename={props.catalogWorkflow.id + '.mmd'}
            t={t}
          />
        )}
      </div>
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
        bodyClassName={css.blockPad}
      >
        {selected === undefined
          ? <EmptyState>{t('noNodeSelected')}</EmptyState>
          : <NodeDetail node={selected} t={t} onOpen={props.openArtifact} />}
      </ResizableBlock>
    </>
  )
}
