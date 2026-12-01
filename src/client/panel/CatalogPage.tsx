/**
 * Catalog page: the saved workflows and the registered subagents. Each
 * workflow card carries its own Mermaid export and selects the structure
 * preview — the catalog graph in the shared resizable window; the agent list
 * mirrors the `@` mention source.
 */
import type { ReactNode } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { layoutWorkflow } from '../graph/layout.ts'
import { WorkflowGraph } from '../graph/render.tsx'
import type { XlBuildView } from '../wire.ts'
import { ExportMermaid } from './ExportMermaid.tsx'
import { ResizeHandle } from './ResizeHandle.tsx'
import css from './panel.module.css'

/** Props the panel shell passes to the catalog page. */
export type CatalogPageProps =
  PropsLocale<'xl-build'> & {
    /** Wire view carrying the catalog to render. */
    readonly view: XlBuildView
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
  }

/**
 * Render the catalog page.
 * @param props - shell props plus the catalog view and preview controls.
 * @returns the catalog page content.
 */
export function CatalogPage(props: CatalogPageProps): ReactNode {
  const { t, view } = props
  const workflows = view.catalog.workflows
  // The preview follows the selection, falling back to the first workflow so
  // the page never opens without a structure.
  const selected = workflows.find((workflow) => workflow.id === props.selectedWorkflowId) ?? workflows[0]
  const layout = selected === undefined ? undefined : layoutWorkflow(
    selected.nodes.map((node) => ({ id: node.id, kind: node.kind, ...node.body !== undefined ? { body: node.body } : {} })),
    selected.edges.map((edge) => ({ id: edge.id, from: edge.from, to: edge.to, kind: edge.kind })),
  )
  return (
    <>
      <div className={css.heading}>{t('mentionSection')}</div>
      {view.catalog.agents.length === 0
        ? <div className={css.empty}>{t('emptyNoAgents')}</div>
        : (
          <ul className={css.catalogList}>
            {view.catalog.agents.map((agent) => (
              <li key={agent.id} className={css.catalogRow}>
                <span className={css.catalogId} title={agent.id}>{agent.id}</span>
                <span className={css.catalogName} title={agent.name}>{agent.name}</span>
                <span className={css.catalogDesc}>{agent.description}</span>
              </li>
            ))}
          </ul>
          )}

      <div className={css.heading}>{t('catalogWorkflowsHeading')}</div>
      {workflows.length === 0
        ? <div className={css.empty}>{t('emptyNoWorkflows')}</div>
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
            <div className={css.graphScroll}>
              <WorkflowGraph
                layout={layout}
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
