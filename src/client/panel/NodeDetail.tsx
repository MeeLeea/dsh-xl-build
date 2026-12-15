/**
 * The node detail block: identity and progress grid, input/output preview
 * windows, error class with message, the recorded retry refusal, and the node
 * artifact rows. Pure presentation over the wire view; the panel owns
 * selection state and the preview windows own their own collapsed/height
 * state.
 */
import type { ReactNode } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { NODE_STATUS_KEYS, RETRY_REFUSAL_KEYS } from '../status.ts'
import type { XlBuildArtifactView, XlBuildNodeView } from '../wire.ts'
import { PreviewBlock } from './PreviewBlock.tsx'
import css from './panel.module.css'

/** Props the panel passes down: the node view, the panel locale, and the artifact opener. */
export type NodeDetailProps = PropsLocale<'xl-build'> & {
  readonly node: XlBuildNodeView
  /** Opens an artifact's `dsh-resource://file` address in the right Sidebar. */
  readonly onOpen: (address: string) => void
}

/** Artifact rows; display titles when recorded, stable ids otherwise. Each
 * row opens its `dsh-resource://file` address through the injected opener —
 * which tab type claims the address is the Sidebar's decision (`plan.md`
 * §7.3). */
export function ArtifactRows(props: PropsLocale<'xl-build'> & {
  readonly artifacts: readonly XlBuildArtifactView[]
  readonly onOpen: (address: string) => void
}): ReactNode {
  return (
    <ul className={css.artifacts}>
      {props.artifacts.map((artifact) => (
        <li key={artifact.id} className={css.artifactRow}>
          <button
            type="button"
            className={css.artifactOpen}
            title={props.t('openArtifact')}
            onClick={() => props.onOpen(artifact.path)}
          >
            {artifact.title ?? artifact.id}
          </button>
          <span className={css.artifactMeta}>
            {artifact.kind}
            {artifact.bytes !== undefined ? ' · ' + props.t('byteSize', { bytes: artifact.bytes }) : ''}
          </span>
        </li>
      ))}
    </ul>
  )
}

/**
 * Render one node wire view as the detail block.
 * @param props - the node view and the panel locale.
 * @returns identity grid, previews, error rows, and node artifacts.
 */
export function NodeDetail(props: NodeDetailProps): ReactNode {
  const { node, t } = props
  return (
    <div className={css.detailWrap}>
      <div className={css.detail}>
        <span className={css.detailKey}>{t('detailKeyId')}</span>
        <span className={css.detailValue}>{node.nodeId}</span>
        <span className={css.detailKey}>{t('detailKeyKind')}</span>
        <span className={css.detailValue}>{node.kind}</span>
        <span className={css.detailKey}>{t('detailKeyStatus')}</span>
        <span className={css.detailValue}>{t(NODE_STATUS_KEYS[node.status])}</span>
        <span className={css.detailKey}>{t('detailKeyAttempt')}</span>
        <span className={css.detailValue}>{node.attempt}</span>
        {node.durationMs !== undefined && (
          <>
            <span className={css.detailKey}>{t('detailKeyDuration')}</span>
            <span className={css.detailValue}>{t('durationValue', { ms: node.durationMs })}</span>
          </>
        )}
        {node.error !== undefined && (
          <>
            <span className={css.detailKey}>{t('detailKeyError')}</span>
            <span className={css.detailValue}>
              <span className={css.errorClass}>{node.error.class}</span>
              {' ' + node.error.message}
            </span>
            {node.error.refusal !== undefined && (
              <>
                <span className={css.detailKey}>{t('detailKeyNoRetry')}</span>
                <span className={css.detailValue}>{t(RETRY_REFUSAL_KEYS[node.error.refusal])}</span>
              </>
            )}
          </>
        )}
      </div>
      <PreviewBlock
        label={t('detailInput')}
        text={node.inputPreview}
        truncated={node.inputTruncated}
        truncatedMark={t('truncatedMark')}
        toggleLabel={t('previewToggle', { name: t('detailInput') })}
        resizeLabel={t('previewResize', { name: t('detailInput') })}
      />
      <PreviewBlock
        label={t('detailOutput')}
        text={node.outputPreview}
        truncated={node.outputTruncated}
        truncatedMark={t('truncatedMark')}
        toggleLabel={t('previewToggle', { name: t('detailOutput') })}
        resizeLabel={t('previewResize', { name: t('detailOutput') })}
      />
      {node.artifacts.length > 0 && (
        <div className={css.preview}>
          <div className={css.artifactSectionLabel}>{t('detailArtifacts')}</div>
          <ArtifactRows artifacts={node.artifacts} t={t} onOpen={props.onOpen} />
        </div>
      )}
    </div>
  )
}
