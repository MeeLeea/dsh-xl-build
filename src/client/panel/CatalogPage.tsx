/**
 * Catalog page: the registered subagents and the saved workflows. The agent
 * block is a rail of navigation cards (fixed width, own vertical scroll) plus a
 * bordered code panel that shows the selected agent's full system prompt
 * verbatim, with headings, directive lines, and plain prose visually separated.
 * Each workflow card carries its own Mermaid export and selects the structure
 * preview — the catalog graph in the shared resizable window.
 */
import type { ReactNode } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { layoutWorkflow } from '../graph/layout.ts'
import { WorkflowGraph } from '../graph/render.tsx'
import type { XlBuildView } from '../wire.ts'
import { EmptyState } from './EmptyState.tsx'
import { ExportMermaid } from './ExportMermaid.tsx'
import { ResizeHandle } from './ResizeHandle.tsx'
import { useGraphZoom } from './useGraphZoom.ts'
import css from './panel.module.css'

/** One agent entry of the wire catalog. */
type CatalogAgentView = XlBuildView['catalog']['agents'][number]

/** Props the panel shell passes to the catalog page. */
export type CatalogPageProps =
  PropsLocale<'xl-build'> & {
    /** Wire view carrying the catalog to render. */
    readonly view: XlBuildView
    /** Agent selected in the rail, if any; the page falls back to the first agent. */
    readonly selectedAgentId: string | undefined
    /** Selects an agent for the prompt panel. */
    readonly onSelectAgent: (agentId: string) => void
    /** Workflow selected for the structure preview, if any. */
    readonly selectedWorkflowId: string | undefined
    /** Selects a workflow for the structure preview. */
    readonly onSelectWorkflow: (workflowId: string) => void
    /** Shared graph window height, in px. */
    readonly graphHeight: number
    /** Changes the shared graph window height. */
    readonly onGraphHeightChange: (height: number) => void
    /** Inclusive graph window height bounds, in px. */
    readonly graphMinHeight: number
    readonly graphMaxHeight: number
    /** Shared graph zoom scale. */
    readonly graphZoom: number
    /** Changes the shared graph zoom scale. */
    readonly onGraphZoomChange: (zoom: number) => void
  }

/** Rail order: the CModel family leads, then every other agent, each alphabetical by id. */
function compareAgentRailOrder(a: CatalogAgentView, b: CatalogAgentView): number {
  const rank = (id: string): number => (id.startsWith('cmodel-') ? 0 : 1)
  return rank(a.id) - rank(b.id) || a.id.localeCompare(b.id)
}

/**
 * Visual class of one prompt line. Markdown-style headings and directive
 * bullets (the instruction text) read as structure; plain description prose
 * reads dimmed; blank lines keep the original spacing through min-height.
 */
function promptLineClass(line: string): string | undefined {
  const trimmed = line.trimStart()
  if (trimmed.startsWith('#')) return css.agentPromptHeadingLine
  if (/^(?:[-*+]|\d+[.)])\s/.test(trimmed)) return css.agentPromptDirective
  return css.agentPromptText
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

/** One navigation-card icon: a 16-unit stroke glyph rendered at 14px. */
function AgentGlyph(props: { id: string }): ReactNode {
  return (
    <svg
      className={css.agentCardIcon}
      viewBox="0 0 16 16"
      width="14"
      height="14"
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
  // The rail leads with the CModel family, then the remaining agents; each
  // group is alphabetical by id.
  const agents = [...view.catalog.agents].sort(compareAgentRailOrder)
  // The prompt panel follows the rail selection, falling back to the first
  // agent so the panel never opens empty.
  const selectedAgent = agents.find((agent) => agent.id === props.selectedAgentId) ?? agents[0]
  const promptLines = selectedAgent?.prompt === undefined ? undefined : selectedAgent.prompt.split('\n')
  // The preview follows the selection, falling back to the first workflow so
  // the page never opens without a structure.
  const selected = workflows.find((workflow) => workflow.id === props.selectedWorkflowId) ?? workflows[0]
  const layout = selected === undefined ? undefined : layoutWorkflow(
    selected.nodes.map((node) => ({ id: node.id, kind: node.kind, ...node.body !== undefined ? { body: node.body } : {} })),
    selected.edges.map((edge) => ({ id: edge.id, from: edge.from, to: edge.to, kind: edge.kind })),
  )
  const graphScrollRef = useGraphZoom(props.graphZoom, props.onGraphZoomChange)
  return (
    <>
      <div className={css.heading}>{t('mentionSection')}</div>
      {agents.length === 0
        ? <EmptyState>{t('emptyNoAgents')}</EmptyState>
        : selectedAgent !== undefined && (
          <div className={css.agentBrowser}>
            <ul className={css.agentRail} aria-label={t('agentRailAria')}>
              {agents.map((agent) => (
                <li key={agent.id}>
                  <button
                    type="button"
                    className={agent.id === selectedAgent.id
                      ? `${css.agentCard} ${css.agentCardActive}`
                      : css.agentCard}
                    aria-pressed={agent.id === selectedAgent.id}
                    aria-label={t('agentCardAria', { name: agent.name })}
                    title={agent.description}
                    onClick={() => { props.onSelectAgent(agent.id) }}
                  >
                    <AgentGlyph id={agent.id} />
                    <span className={css.agentCardName}>{agent.name}</span>
                    <span className={css.agentCardDesc}>{agent.description}</span>
                  </button>
                </li>
              ))}
            </ul>
            <div className={css.agentDetail}>
              <div className={css.agentDetailHead}>
                <span className={css.agentDetailTitle} title={selectedAgent.name}>
                  {t('agentPromptHeading')} · {selectedAgent.id}
                </span>
                {promptLines !== undefined && (
                  <span className={css.agentDetailMeta}>{t('agentPromptMeta', { count: promptLines.length })}</span>
                )}
              </div>
              {promptLines === undefined
                ? <div className={css.agentPromptEmpty}>{t('agentPromptEmpty')}</div>
                : (
                  <div className={css.agentPromptBody}>
                    {promptLines.map((line, index) => (
                      <div key={index} className={promptLineClass(line)}>{line}</div>
                    ))}
                  </div>
                )}
            </div>
          </div>
        )}

      <div className={css.heading}>{t('catalogWorkflowsHeading')}</div>
      {workflows.length === 0
        ? <EmptyState>{t('emptyNoWorkflows')}</EmptyState>
        : (
          <ul className={css.catalogList}>
            {workflows.map((workflow) => (
              <li
                key={workflow.id}
                className={workflow.id === selected?.id ? `${css.catalogCard} ${css.catalogCardActive}` : css.catalogCard}
              >
                <div className={css.catalogCardHead}>
                  <button
                    type="button"
                    className={css.catalogCardButton}
                    aria-pressed={workflow.id === selected?.id}
                    aria-label={t('catalogWorkflowAria', { name: workflow.name })}
                    onClick={() => { props.onSelectWorkflow(workflow.id) }}
                  >
                    <span className={css.catalogCardName}>{workflow.name}</span>
                    <span className={css.catalogCardMeta}>
                      {workflow.id} · {t('cardMemberCount', { count: workflow.nodes.length })} · {t('catalogEdgeCount', { count: workflow.edges.length })}
                    </span>
                  </button>
                  <ExportMermaid mermaid={workflow.mermaid} filename={workflow.id + '.mmd'} t={t} />
                </div>
              </li>
            ))}
          </ul>
        )}

      {selected !== undefined && layout !== undefined && (
        <>
          <div className={css.heading}>{t('catalogStructureHeading')}</div>
          <div className={css.graphWindow} style={{ height: props.graphHeight }}>
            <div className={css.graphScroll} ref={graphScrollRef}>
              <WorkflowGraph
                layout={layout}
                zoom={props.graphZoom}
                ariaLabel={t('topologyAriaLabel')}
                truncatedMark={t('truncatedMark')}
              />
            </div>
            <ResizeHandle
              ariaLabel={t('resizeGraph')}
              value={props.graphHeight}
              min={props.graphMinHeight}
              max={props.graphMaxHeight}
              onChange={props.onGraphHeightChange}
            />
          </div>
        </>
      )}
    </>
  )
}
