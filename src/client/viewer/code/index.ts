/**
 * The code renderer: source files open in a read-only CodeMirror 6 editor (line
 * numbers, syntax highlighting, in-file search) registered through the public
 * document extension points, and the editor's find shortcut follows the
 * application's registered binding.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ShortcutCommandId } from '@deepseek-ai/dsh-client-shortcuts/client'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { CODE_HIGHLIGHT_EXTENSIONS } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {} from '../contract.ts'
import { SourceBody } from '../source/SourceBody.tsx'
import type { FindShortcut, SourceInjected } from '../source/SourceBody.tsx'
import { en, ja, es, fr, de, ru, pt, zh } from '../source/locales.ts'

/** Stable code implementation identity within this package. */
export const CODE_BODY_ID = 'dsh-xl-build/code'
const NS = 'xlBuildFileViewSource'
const FIND = { code: 'KeyF', modifiers: ['primary'] } as const

/**
 * Register the CodeMirror code body and, when the application declares the find
 * binding, publish that binding to the editor.
 * @param ctx - Client context.
 */
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }))
  const t = ctx.locale.bind(NS)
  ctx.effect(() => ctx.xlBuildFilePreviews.register({
    id: CODE_BODY_ID,
    extensions: CODE_HIGHLIGHT_EXTENSIONS,
    priority: 'builtin',
    title: () => t('editor'),
    loading: 'text-pages',
    wrap: true,
    sourceLines: true,
  }))
  const findShortcut = createSnapshotStore<FindShortcut | undefined>(undefined, { flush: 'sync' })
  ctx.effect(() => ctx.slots.inject('xl-build.file-view.document', () => ctx.slots.register(
    {
      name: 'xl-build.file-view.document', key: CODE_BODY_ID, locale: NS,
      inject: (): SourceInjected => ({ hooks: { findShortcut } }),
    },
    SourceBody,
  )), 'xl-build.file-view: code body')
  ctx.inject(['shortcuts'], (scope) => {
    const described = scope.shortcuts.describeBinding(FIND)
    /* v8 ignore next -- the primary modifier always resolves to one physical modifier. */
    if (described.binding === null) return
    const { keys, binding } = described
    scope.effect(() => {
      const dispose = scope.shortcuts.registerFixed({
        id: 'xl-build.file-view.source.find' as ShortcutCommandId, label: () => t('search'),
        keys, bindings: [FIND], group: 'application',
      })
      findShortcut.set({ keys, modifier: binding.modifiers.includes('meta') ? 'meta' : 'control' })
      return () => {
        findShortcut.set(undefined)
        dispose()
      }
    }, 'xl-build.file-view: source find shortcut')
  })
}
