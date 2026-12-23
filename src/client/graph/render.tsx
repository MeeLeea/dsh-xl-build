/**
 * SVG renderer for the run board topology: one shape per node keyed by node
 * kind, one color class per run status, and edge labels carrying the wire
 * format, size, and truncation mark. The renderer draws the coordinates its
 * layout hands it; it never reads run state beyond the status maps given.
 * Agent nodes carry their agent spec id as a bottom-right corner mark.
 */
import type { ReactElement } from 'react'
import { NODE_WIDTH, type PlacedEdge, type PlacedNode, type WorkflowLayout } from './layout.ts'
import styles from './graph.module.css'

/** Class-name lookup result: a CSS module key may be absent. */
type Css = string | undefined

/** Node run status; absent entries render idle. */
export type GraphNodeStatus = 'running' | 'completed' | 'failed' | 'skipped' | 'cancelled'

/** Wire state of one edge; absent entries render idle. */
export interface GraphEdgeState {
  readonly status: 'idle' | 'transferred' | 'truncated'
  readonly format: string
  readonly bytes?: number
}

/** Props of the topology board. */
export interface WorkflowGraphProps {
  readonly layout: WorkflowLayout
  /** Localized accessible name of the topology; required so the board is never unlabeled. */
  readonly ariaLabel: string
  /** Per-node accessible name; falls back to the node id. */
  readonly nodeAriaLabel?: ((node: PlacedNode, status?: GraphNodeStatus) => string) | undefined
  /** Localized mark appended to a truncated edge label. */
  readonly truncatedMark?: string | undefined
  /** Run status per node id. */
  readonly nodeStatuses?: Readonly<Record<string, GraphNodeStatus>>
  /** Wire state per edge id. */
  readonly edgeStates?: Readonly<Record<string, GraphEdgeState>>
  /** Node shown as selected; absent selection deselects. */
  readonly selectedNodeId?: string | undefined
  /** Node click handler; omitting it removes the pointer affordance. */
  readonly onSelectNode?: ((nodeId: string) => void) | undefined
  /** Display scale: the rendered size scales by it while the viewBox keeps layout coordinates. */
  readonly zoom?: number | undefined
}

const STATUS_CLASS: Record<GraphNodeStatus, Css> = {
  running: styles.nodeStatusRunning,
  completed: styles.nodeStatusCompleted,
  failed: styles.nodeStatusFailed,
  skipped: styles.nodeStatusSkipped,
  cancelled: styles.nodeStatusCancelled,
}

const EDGE_STATUS_CLASS: Record<GraphEdgeState['status'], Css> = {
  idle: styles.edgeIdle,
  transferred: styles.edgeTransferred,
  truncated: styles.edgeTruncated,
}

/**
 * Join CSS class candidates, dropping absent and empty names.
 * @param names - class candidates.
 * @returns the joined class attribute value.
 */
function cls(...names: readonly Css[]): string {
  return names.filter((name) => name !== undefined && name !== '').join(' ')
}

/** Notch width of the join shape, cut into its left edge. */
const JOIN_NOTCH = 14

/** Inset between a node edge and its label clip, in layout units. */
const LABEL_INSET = 4

/** Approximate advance width of one label glyph at the node font size. */
const LABEL_CHAR_WIDTH = 8

/** Characters that fit inside one node box after the label inset. */
export const NODE_LABEL_BUDGET = Math.max(1, Math.floor((NODE_WIDTH - LABEL_INSET * 2) / LABEL_CHAR_WIDTH))

/** Approximate advance width of one agent-mark glyph at the corner font size. */
const AGENT_CHAR_WIDTH = 6.5

/** Characters that fit inside one node box for the agent corner mark. */
export const AGENT_LABEL_BUDGET = Math.max(1, Math.floor((NODE_WIDTH - LABEL_INSET * 2) / AGENT_CHAR_WIDTH))

/** Vertical gap between edge labels that share a midpoint. */
const EDGE_LABEL_STAGGER = 8

/**
 * Clip-path id of the node at one display index; the index is stable for a
 * given layout, so the id is deterministic.
 * @param index - node index in layout order.
 * @returns the fragment id the node label references.
 */
function nodeClipId(index: number): string {
  return 'xl-node-clip-' + index
}

/**
 * Middle-ellipsise an id to fit an approximate character budget, keeping the
 * head and tail and replacing the middle with one ellipsis. Ids within budget
 * pass through unchanged.
 * @param id - the node id.
 * @param budget - maximum visible character count.
 * @returns the id, shortened in the middle when it exceeds the budget.
 */
export function middleEllipsis(id: string, budget: number): string {
  if (budget <= 0) return ''
  if (budget === 1) return '\u2026'
  if (id.length <= budget) return id
  const kept = budget - 1
  const head = Math.ceil(kept / 2)
  const tail = kept - head
  return id.slice(0, head) + '\u2026' + (tail > 0 ? id.slice(id.length - tail) : '')
}

/**
 * Stable ordinal of each edge among the edges sharing its rounded horizontal
 * midpoint, so labels drawn at the same x separate instead of stacking.
 * @param edges - placed edges in display order.
 * @returns the ordinal per edge, in input order.
 */
function edgeLabelOrdinals(edges: readonly PlacedEdge[]): number[] {
  const seen = new Map<number, number>()
  return edges.map((edge) => {
    const key = Math.round((edge.fromPoint.x + edge.toPoint.x) / 2)
    const ordinal = seen.get(key) ?? 0
    seen.set(key, ordinal + 1)
    return ordinal
  })
}

/**
 * Render the workflow topology board.
 * @param props - layout plus optional run-state overlays and selection.
 * @returns the SVG element.
 */
export function WorkflowGraph(props: WorkflowGraphProps): ReactElement {
  const { layout, ariaLabel, nodeAriaLabel, truncatedMark, nodeStatuses, edgeStates, selectedNodeId, onSelectNode } = props
  const zoom = props.zoom ?? 1
  const labelOffsets = edgeLabelOrdinals(layout.edges)
  return (
    <svg
      className={styles.graph}
      width={layout.width * zoom}
      height={layout.height * zoom}
      viewBox={'0 0 ' + layout.width + ' ' + layout.height}
      role="group"
      aria-label={ariaLabel}
    >
      <defs>
        <marker id="xl-edge-arrow" markerWidth="7" markerHeight="7" refX="6" refY="3.5" orient="auto">
          <path d="M0 0 L7 3.5 L0 7 Z" className={cls(styles.edgeArrow)} />
        </marker>
        {layout.nodes.map((node, index) => (
          <clipPath key={'clip-' + node.id} id={nodeClipId(index)}>
            <rect
              x={node.x + LABEL_INSET}
              y={node.y + LABEL_INSET}
              width={node.width - LABEL_INSET * 2}
              height={node.height - LABEL_INSET * 2}
            />
          </clipPath>
        ))}
      </defs>
      {layout.loops.map((box) => (
        <rect
          key={'loop-' + box.loopId}
          className={styles.loopBox}
          x={box.x}
          y={box.y}
          width={box.width}
          height={box.height}
          rx={12}
        />
      ))}
      {layout.edges.map((edge, index) => (
        <EdgePath
          key={edge.id}
          edge={edge}
          state={edgeStates?.[edge.id]}
          truncatedMark={truncatedMark}
          labelOffset={(labelOffsets[index] ?? 0) * EDGE_LABEL_STAGGER}
        />
      ))}
      {layout.nodes.map((node, index) => (
        <NodeGroup
          key={node.id}
          node={node}
          clipId={nodeClipId(index)}
          status={nodeStatuses?.[node.id]}
          selected={selectedNodeId === node.id}
          clickable={onSelectNode !== undefined}
          onSelect={onSelectNode}
          nodeAriaLabel={nodeAriaLabel}
        />
      ))}
    </svg>
  )
}

/**
 * One edge: its path follows the layout anchors, and its label carries the
 * wire format, byte size, and truncation mark when the run recorded them.
 * @param edge - placed edge.
 * @param state - wire state, undefined while the edge is idle.
 * @returns the edge path and label elements.
 */
function EdgePath(props: {
  readonly edge: PlacedEdge
  readonly state?: GraphEdgeState | undefined
  readonly truncatedMark?: string | undefined
  /** Vertical separation applied so labels sharing a midpoint do not stack. */
  readonly labelOffset: number
}): ReactElement {
  const { edge, state, truncatedMark, labelOffset } = props
  const className = cls(styles.edge, state === undefined ? undefined : EDGE_STATUS_CLASS[state.status])
  const d = edge.kind === 'loop-back'
    ? loopBackPath(edge.fromPoint, edge.toPoint)
    : 'M' + edge.fromPoint.x + ' ' + edge.fromPoint.y + ' L' + edge.toPoint.x + ' ' + edge.toPoint.y
  const midX = (edge.fromPoint.x + edge.toPoint.x) / 2
  const label = edgeLabel(state, truncatedMark)
  const labelY = (edge.kind === 'loop-back'
    ? Math.max(edge.fromPoint.y, edge.toPoint.y) + 18
    : (edge.fromPoint.y + edge.toPoint.y) / 2 - 6) + labelOffset
  return (
    <g data-edge-id={edge.id}>
      <path className={className} d={d} markerEnd="url(#xl-edge-arrow)" />
      {label !== undefined && (
        <text className={styles.edgeLabel} x={midX} y={labelY} textAnchor="middle">{label}</text>
      )}
    </g>
  )
}

/**
 * Wire label of one edge: the format alone while idle, the format and byte
 * size once transferred, and the truncation mark when the payload was cut.
 * @param state - wire state, undefined while the edge is idle.
 * @param mark - localized truncation mark; absent leaves the size unmarked.
 * @returns the label text, or nothing when the edge has no state.
 */
function edgeLabel(state?: GraphEdgeState | undefined, mark?: string): string | undefined {
  if (state === undefined) return undefined
  const size = state.bytes === undefined ? state.format : state.format + ' \u00b7 ' + state.bytes + 'B'
  return state.status === 'truncated' && mark !== undefined ? size + ' ' + mark : size
}

/**
 * Path of one loop-back edge: a curve dipping under both endpoint nodes.
 * @param from - source anchor.
 * @param to - target anchor.
 * @returns the SVG path command.
 */
function loopBackPath(
  from: { readonly x: number, readonly y: number },
  to: { readonly x: number, readonly y: number },
): string {
  const dip = Math.max(from.y, to.y) + 24
  return 'M' + from.x + ' ' + from.y
    + ' C' + from.x + ' ' + dip + ', ' + to.x + ' ' + dip + ', ' + to.x + ' ' + to.y
}

/**
 * One node: its kind shape, its run-status classes on the group (so the shape
 * inherits the status stroke), and the node id label. A clickable node is a
 * real button for keyboard and assistive technology; a static node stays a
 * plain group.
 * @param node - placed node.
 * @param status - run status, undefined while idle.
 * @param selected - whether the node is the selected one.
 * @param clickable - whether node clicks are wired.
 * @param onSelect - click and key handler.
 * @param nodeAriaLabel - accessible name builder; falls back to the node id.
 * @param clipId - clip-path id bounding the label to the node rect.
 * @returns the node group element.
 */
function NodeGroup(props: {
  readonly node: PlacedNode
  readonly status?: GraphNodeStatus | undefined
  readonly selected: boolean
  readonly clickable: boolean
  readonly onSelect?: ((nodeId: string) => void) | undefined
  readonly nodeAriaLabel?: ((node: PlacedNode, status?: GraphNodeStatus) => string) | undefined
  readonly clipId: string
}): ReactElement {
  const { node, status, selected, clickable, onSelect, nodeAriaLabel, clipId } = props
  const className = cls(
    styles.nodeGroup,
    status === undefined ? styles.nodeIdle : STATUS_CLASS[status],
    selected ? styles.nodeSelected : undefined,
    clickable ? styles.nodeClickable : undefined,
  )
  const label = nodeAriaLabel === undefined ? node.id : nodeAriaLabel(node, status)
  if (!clickable || onSelect === undefined) {
    return (
      <g className={className} data-node-id={node.id}>
        <title>{node.id}</title>
        {shapeFor(node)}
        {selectionRing(node, selected)}
        {nodeLabel(node, clipId)}
        {agentLabel(node, clipId)}
      </g>
    )
  }
  return (
    <g
      className={className}
      data-node-id={node.id}
      role="button"
      tabIndex={0}
      aria-label={label}
      aria-pressed={selected}
      onClick={() => onSelect(node.id)}
      onKeyDown={(event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return
        if (event.key === ' ') event.preventDefault()
        onSelect(node.id)
      }}
    >
      <title>{node.id}</title>
      {shapeFor(node)}
      {selectionRing(node, selected)}
      {nodeLabel(node, clipId)}
      {agentLabel(node, clipId)}
    </g>
  )
}

/**
 * Inset ring drawn inside a selected node: the selection channel independent
 * of hue and stroke width, so selection is never read as node status.
 * @param node - placed node.
 * @param selected - whether the node is selected.
 * @returns the ring rect for a selected node, otherwise nothing.
 */
function selectionRing(node: PlacedNode, selected: boolean): ReactElement | null {
  if (!selected) return null
  const inset = 3
  return (
    <rect
      className={styles.nodeSelectionRing}
      x={node.x + inset}
      y={node.y + inset}
      width={node.width - inset * 2}
      height={node.height - inset * 2}
      rx={6}
    />
  )
}

/**
 * The visible node id label centered in the node box, middle-ellipsised to the
 * label budget and clipped to the node rect so a long id never crosses the box.
 * @param node - placed node.
 * @param clipId - clip-path id bounding the label to the node rect.
 * @returns the label text element.
 */
function nodeLabel(node: PlacedNode, clipId: string): ReactElement {
  return (
    <text
      className={styles.nodeLabel}
      x={node.x + node.width / 2}
      y={node.y + node.height / 2}
      textAnchor="middle"
      dominantBaseline="central"
      clipPath={'url(#' + clipId + ')'}
    >
      {middleEllipsis(node.id, NODE_LABEL_BUDGET)}
    </text>
  )
}

/**
 * The agent spec id pinned to the node's bottom-right corner: the mark that
 * ties a structural node back to the subagent that runs it. Absent on
 * non-agent nodes; middle-ellipsised to the corner budget and clipped to the
 * node rect like the center label.
 * @param node - placed node.
 * @param clipId - clip-path id bound to the node rect.
 * @returns the corner mark element, or nothing on non-agent nodes.
 */
function agentLabel(node: PlacedNode, clipId: string): ReactElement | null {
  if (node.agent === undefined) return null
  return (
    <text
      className={styles.nodeAgentLabel}
      x={node.x + node.width - LABEL_INSET}
      y={node.y + node.height - 7}
      textAnchor="end"
      clipPath={'url(#' + clipId + ')'}
    >
      {middleEllipsis(node.agent, AGENT_LABEL_BUDGET)}
    </text>
  )
}

/**
 * Shape of one node, keyed by kind: pills for input and output, a diamond for
 * the router, a dashed rect for the loop, a light dashed rect for the note, a
 * left-notched polygon for the join, and a double-edged rect for the
 * subworkflow; every other kind is a rounded rect.
 * @param node - placed node.
 * @returns the shape element.
 */
function shapeFor(node: PlacedNode): ReactElement {
  const { x, y, width: w, height: h } = node
  switch (node.kind) {
    case 'input':
      return <rect x={x} y={y} width={w} height={h} rx={h / 2} />
    case 'output':
      return (
        <>
          <rect x={x} y={y} width={w} height={h} rx={8} />
          <rect className={styles.outputInner} x={x + 4} y={y + 4} width={w - 8} height={h - 8} rx={5} />
        </>
      )
    case 'router': {
      const points = (x + w / 2) + ',' + y + ' ' + (x + w) + ',' + (y + h / 2) + ' '
        + (x + w / 2) + ',' + (y + h) + ' ' + x + ',' + (y + h / 2)
      return <polygon points={points} />
    }
    case 'loop':
      return <rect className={styles.loop} x={x} y={y} width={w} height={h} rx={8} />
    case 'note':
      return <rect className={styles.note} x={x} y={y} width={w} height={h} rx={4} />
    case 'join': {
      const points = x + ',' + y + ' ' + (x + w) + ',' + y + ' ' + (x + w) + ',' + (y + h) + ' '
        + x + ',' + (y + h) + ' ' + (x + JOIN_NOTCH) + ',' + (y + h / 2)
      return <polygon points={points} />
    }
    case 'subworkflow':
      return (
        <>
          <rect x={x} y={y} width={w} height={h} rx={8} />
          <line className={styles.subMarker} x1={x + 5} y1={y + 6} x2={x + 5} y2={y + h - 6} />
        </>
      )
    default:
      return <rect x={x} y={y} width={w} height={h} rx={8} />
  }
}
