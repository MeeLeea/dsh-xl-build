/** Plain text implementation registered through the same document extension points as other viewers. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '../contract.ts'
import type { DocumentPreviewDefinition } from '../document/registry.ts'
import { TextBody } from './TextBody.tsx'

/** Stable plain-text implementation identity within this package. */
export const PLAIN_BODY_ID = 'dsh-xl-build/text'

/**
 * Describe the plain-text fallback.
 * @param title - locale-owned implementation name.
 * @returns plain-text registration metadata.
 */
export function textBodyDefinition(title: () => string): DocumentPreviewDefinition {
  return { id: PLAIN_BODY_ID, extensions: [], priority: 'builtin', title, loading: 'text-pages', wrap: true, sourceLines: true }
}

/** @param ctx - owning plugin context. Register the fallback metadata and keyed body. */
export function apply(ctx: Context): void {
  const t = ctx.locale.bind('xlBuildFileView')
  ctx.effect(() => ctx.xlBuildFilePreviews.register(textBodyDefinition(() => t('viewer.text'))))
  ctx.effect(() => ctx.slots.inject('xl-build.file-view.document', () => ctx.slots.register(
    { name: 'xl-build.file-view.document', key: PLAIN_BODY_ID }, TextBody,
  )))
}
