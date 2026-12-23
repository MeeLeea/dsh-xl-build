/**
 * Catalog page: the registered subagents and the saved workflows, each in a
 * drag-resizable block. The agent block tiles every subagent as a square
 * card (the grid wraps by the block's width); activating a card opens the
 * agent's system prompt in the panel's side column (the panel shell mounts
 * the lazy column over the read-only CodeMirror editor the file viewer
 * shares), so no prompt panel takes page space.
 * The workflow block tiles the saved workflows as a wrapping grid of
 * landscape cards; a card carries only the workflow's name and its node and
 * edge counts, and selects the structure preview below, whose canvas pins
 * the Mermaid export to its top-right corner and marks each agent node with
 * its agent id.
 */
import type { ReactNode } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { layoutWorkflow } from '../graph/layout.ts'
import { WorkflowGraph } from '../graph/render.tsx'
import type { XlBuildView } from '../wire.ts'
import { EmptyState } from './EmptyState.tsx'
import { ExportMermaid } from './ExportMermaid.tsx'
import { GRAPH_WINDOW_DEFAULT_HEIGHT, GRAPH_WINDOW_MAX_HEIGHT, GRAPH_WINDOW_MIN_HEIGHT } from './graphWindow.ts'
import { ResizableBlock } from './ResizableBlock.tsx'
import { useGraphZoom } from './useGraphZoom.ts'
import css from './panel.module.css'

/** One agent entry of the wire catalog. */
type CatalogAgentView = XlBuildView['catalog']['agents'][number]

/**
 * Warm the column chunk before a card is activated: the editor is ready by
 * the time the click lands, so the first prompt opens without a wait.
 */
function warmAgentPromptColumn(): void {
  void import('./AgentPromptColumn.tsx')
}

/** Props the panel shell passes to the catalog page. */
export type CatalogPageProps =
  PropsLocale<'xl-build'> & {
    /** Wire view carrying the catalog to render. */
    readonly view: XlBuildView
    /** Id of the agent whose prompt column is open, if any. */
    readonly promptAgentId: string | undefined
    /** Opens the system-prompt column for one agent. */
    readonly onOpenAgent: (agentId: string) => void
    /** Workflow selected for the structure preview, if any. */
    readonly selectedWorkflowId: string | undefined
    /** Selects a workflow for the structure preview. */
    readonly onSelectWorkflow: (workflowId: string) => void
    /** Shared graph zoom scale. */
    readonly graphZoom: number
    /** Changes the shared graph zoom scale. */
    readonly onGraphZoomChange: (zoom: number) => void
  }

/** Grid order: the CModel family leads, then every other agent, each alphabetical by id. */
function compareAgentTileOrder(a: CatalogAgentView, b: CatalogAgentView): number {
  const rank = (id: string): number => (id.startsWith('cmodel-') ? 0 : 1)
  return rank(a.id) - rank(b.id) || a.id.localeCompare(b.id)
}

/** Small stroke glyph for one agent id; the CModel family shares a die icon. */
function agentGlyph(id: string): ReactNode {
  switch (id) {
    case 'architect': return (<>
      <rect x="3" y="3" width="10" height="10" rx="1" />
      <path d="M3 8h10M8 3v10" />
    </>)
    case 'manager': return (<>
      <circle cx="3.5" cy="8" r="1.5" />
      <circle cx="12.5" cy="4.5" r="1.5" />
      <circle cx="12.5" cy="11.5" r="1.5" />
      <path d="M5 7.5 11 4.7M5 8.5 11 11.3" />
    </>)
    case 'memory-curator': return (<>
      <ellipse cx="8" cy="4" rx="4.5" ry="1.8" />
      <path d="M3.5 4v8a4.5 1.8 0 0 0 9 0V4M3.5 8a4.5 1.8 0 0 0 9 0" />
    </>)
    case 'reviewer': return (<>
      <circle cx="6.5" cy="6.5" r="3.5" />
      <path d="M9 9l4.2 4.2" />
    </>)
    case 'rtl-designer': return (<path d="M2.5 11.5V5h3v4.5h4.5V5h3.5" />)
    case 'rtl-verification': return (<>
      <rect x="3" y="3" width="10" height="10" rx="1.5" />
      <path d="M5.5 8.4l2.2 2.2 4-4.6" />
    </>)
    case 'scripting-engineer': return (<>
      <rect x="2.5" y="3.5" width="11" height="9" rx="1" />
      <path d="M5 6.8l2 1.7-2 1.7M8.7 10.5h3" />
    </>)
    case 'worker': return (<>
      <circle cx="8" cy="8" r="2.2" />
      <path d="M8 2.5v2M8 11.5v2M2.5 8h2M11.5 8h2M4.3 4.3l1.4 1.4M10.3 10.3l1.4 1.4M11.7 4.3l-1.4 1.4M5.7 10.3l-1.4 1.4" />
    </>)
    default: return (<>
      <rect x="4.5" y="4.5" width="7" height="7" rx="1" />
      <rect x="7" y="7" width="2" height="2" />
      <path d="M2.5 6.5h2M2.5 9.5h2M11.5 6.5h2M11.5 9.5h2M6.5 2.5v2M9.5 2.5v2M6.5 11.5v2M9.5 11.5v2" />
    </>)
  }
}

/** One tile icon: a 16-unit stroke glyph rendered at 18px inside its chip. */
function AgentGlyph(props: { id: string }): ReactNode {
  return (
    <svg
      className={css.agentTileGlyph}
      viewBox="0 0 16 16"
      width="18"
      height="18"
      aria-hidden="true"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >{agentGlyph(props.id)}</svg>
  )
}

/**
 * Render the catalog page.
 * @param props - shell props plus the catalog view and preview controls.
 * @returns the catalog page content.
 */
export function CatalogPage(props: CatalogPageProps): ReactNode {
  const { t, view } = props
  const workflows = view.catalog.workflows
  // The grid leads with the CModel family, then the remaining agents; each
  // group is alphabetical by id.
  const agents = [...view.catalog.agents].sort(compareAgentTileOrder)
  // The preview follows the selection, falling back to the first workflow so
  // the page never opens without a structure.
  const selected = workflows.find((workflow) => workflow.id === props.selectedWorkflowId) ?? workflows[0]
  const layout = selected === undefined ? undefined : layoutWorkflow(
    selected.nodes.map((node) => ({
      id: node.id,
      kind: node.kind,
      ...node.body !== undefined ? { body: node.body } : {},
      ...node.agent !== undefined ? { agent: node.agent } : {},
    })),
    selected.edges.map((edge) => ({ id: edge.id, from: edge.from, to: edge.to, kind: edge.kind })),
  )
  const graphScrollRef = useGraphZoom(props.graphZoom, props.onGraphZoomChange)
  return (
    <>
      <div className={css.heading}>{t('mentionSection')}</div>
      {agents.length === 0
        ? <EmptyState>{t('emptyNoAgents')}</EmptyState>
        : (
          <ResizableBlock
            id="catalog.agents"
            ariaLabel={t('resizeBlock', { name: t('mentionSection') })}
            hint={t('resizeBlockHint')}
            bodyClassName={`${css.blockPad} ${css.agentBrowser}`}
          >
            <ul className={css.agentGrid} aria-label={t('agentGridAria')}>
              {agents.map((agent) => {
                const open = agent.id === props.promptAgentId
                return (
                  <li key={agent.id} className={css.agentTileItem}>
                    <button
                      type="button"
                      className={open ? `${css.agentTile} ${css.agentTileOpen}` : css.agentTile}
                      aria-expanded={open}
                      aria-label={t('agentCardAria', { name: agent.name })}
                      title={agent.description}
                      onPointerEnter={warmAgentPromptColumn}
                      onFocus={warmAgentPromptColumn}
                      onClick={() => { props.onOpenAgent(agent.id) }}
                    >
                      <span className={css.agentTileIcon} aria-hidden="true"><AgentGlyph id={agent.id} /></span>
                      <span className={css.agentTileName}>{agent.name}</span>
                      <span className={css.agentTileDesc}>{agent.description}</span>
                    </button>
                  </li>
                )
              })}
            </ul>
          </ResizableBlock>
        )}
      <div className={css.heading}>{t('catalogWorkflowsHeading')}</div>
      {workflows.length === 0
        ? <EmptyState>{t('emptyNoWorkflows')}</EmptyState>
        : (
          <ResizableBlock
            id="catalog.workflows"
            ariaLabel={t('resizeBlock', { name: t('catalogWorkflowsHeading') })}
            hint={t('resizeBlockHint')}
            bodyClassName={css.blockPad}
          >
            <ul className={css.catalogList}>
              {workflows.map((workflow) => (
                <li
                  key={workflow.id}
                  className={workflow.id === selected?.id ? `${css.catalogCard} ${css.catalogCardActive}` : css.catalogCard}
                >
                  <button
                    type="button"
                    className={css.catalogCardButton}
                    aria-pressed={workflow.id === selected?.id}
                    aria-label={t('catalogWorkflowAria', { name: workflow.name })}
                    onClick={() => { props.onSelectWorkflow(workflow.id) }}
                  >
                    <span className={css.catalogCardName}>{workflow.name}</span>
                    <span className={css.catalogCardMeta}>
                      {t('cardMemberCount', { count: workflow.nodes.length })} · {t('catalogEdgeCount', { count: workflow.edges.length })}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </ResizableBlock>
        )}

      {selected !== undefined && layout !== undefined && (
        <>
          <div className={css.heading}>{t('catalogStructureHeading')}</div>
          <div className={css.graphBlockWrap}>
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
              />
            </ResizableBlock>
            {/* The Mermaid export rides the canvas's top-right corner — one
                overlay for the selected workflow, pinned while the graph
                scrolls underneath it. */}
            <div className={css.graphTools}>
              <ExportMermaid mermaid={selected.mermaid} filename={selected.id + '.mmd'} t={t} />
            </div>
          </div>
        </>
      )}
    </>
  )
}
