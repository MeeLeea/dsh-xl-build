/**
 * The embedded file viewer: an IDE-style document pane published as the
 * session-scoped Component Factory `xl-build.file-view`.
 *
 * The board's artifact column embeds it with `renderFactorySlot('xl-build.file-view', { address })`
 * from a component rendered inside a Session binding; the occurrence inherits
 * that Session. The factory owns the text store, the preview face and its two
 * renderer children (`xl-build.file-view.document`, `xl-build.file-view.document.action`);
 * the file-extension renderers register into those children by extension.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from './contract.ts'
import { ArtifactView } from './ArtifactView.tsx'
import type { ArtifactViewInjected } from './ArtifactView.tsx'
import { documentActionTabInfoFactory, documentTabInfoFactory } from './document/contract.ts'
import { DocumentPreviewRegistry } from './document/registry.ts'
import { textFace } from './face.ts'
import { en, ja, es, fr, de, ru, pt, zh } from './locales.ts'
import { createReadPage } from './rpc.ts'
import { createTextStore } from './store.ts'
import { apply as registerCode } from './code/index.ts'
import { apply as registerText } from './text/index.ts'

/** This viewer's copy namespace. */
const NS = 'xlBuildFileView'

/**
 * Register the viewer factory, its dictionaries and its renderers inside the
 * plugin's client scope. Browser services used: the slot registry, copy, the
 * workspace-files Remote for paged and whole-file reads, and the resource service.
 * @param ctx - client context carrying the registry, slots, copy and file readers.
 */
export function applyViewer(ctx: Context): void {
  const previews = new DocumentPreviewRegistry()
  const disposePreviews = ctx.reflect.provide('xlBuildFilePreviews', previews)
  ctx.effect(() => disposePreviews)
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'xl-build.file-view: dictionaries')

  const store = createTextStore()
  const readDocumentBytes = (file: Parameters<ArtifactViewInjected['readDocumentBytes']>[0], signal: AbortSignal) =>
    ctx.remote.workspaceFiles.readBytes(file.sessionId, file.path, {}, signal)
  const face = textFace(createReadPage(ctx.remote), readDocumentBytes, ctx.resources)
  const source = { getSnapshot: previews.getSnapshot, subscribe: previews.subscribe }
  const sourceT = ctx.locale.bind('xlBuildFileViewSource') as TranslateNS<'xlBuildFileViewSource'>
  ctx.effect(() => ctx.slots.registerFactory(
    {
      name: 'xl-build.file-view', scope: 'session', locale: NS, store,
      children: {
        'xl-build.file-view.document': { kind: 'keyed', scope: 'session', inject: { hooks: { tabInfo: documentTabInfoFactory } } },
        'xl-build.file-view.document.action': { kind: 'keyed', scope: 'session', inject: { hooks: { tabInfo: documentActionTabInfoFactory } } },
      },
      inject: (sessionId, actions): ArtifactViewInjected => ({
        ...face(sessionId, actions),
        hooks: { xlBuildFilePreviews: source },
        readDocumentBytes,
        editorLocale: { t: sourceT },
      }),
    },
    ArtifactView,
  ), 'xl-build.file-view: factory')
  registerText(ctx)
  registerCode(ctx)
}
