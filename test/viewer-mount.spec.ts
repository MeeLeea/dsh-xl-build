// @vitest-environment jsdom
/**
 * The embedded file viewer registers through the client's public extension points —
 * the preview registry, the `xl-build.file-view` factory and its keyed document
 * slot, two dictionaries and the editor's find shortcut — and withdraws all of
 * them when the plugin scope ends.
 */
import type { ReactNode } from 'react'
import { Context, Service } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import { ArtifactView } from '../src/client/viewer/ArtifactView.tsx'
import type { ArtifactViewInjected } from '../src/client/viewer/ArtifactView.tsx'
import { CODE_BODY_ID } from '../src/client/viewer/code/index.ts'
import type {} from '../src/client/viewer/contract.ts'
import { applyViewer } from '../src/client/viewer/index.ts'
import { zh as sourceZh } from '../src/client/viewer/source/locales.ts'
import { SourceBody } from '../src/client/viewer/source/SourceBody.tsx'
import { zh as viewZh } from '../src/client/viewer/locales.ts'
import { TextBody } from '../src/client/viewer/text/TextBody.tsx'
import { PLAIN_BODY_ID } from '../src/client/viewer/text/index.ts'

// The npm primitives bundle pulls undeclared third-party deps that fail in a
// test loader; the viewer only forwards these names to React at render time,
// which never happens here, so stubs suffice.
vi.mock('@deepseek-ai/dsh-client-ui-primitives/client', () => {
  const icon = (): null => null
  return {
    CODE_HIGHLIGHT_EXTENSIONS: ['ts', 'tsx'],
    FileTypeIcon: icon,
    IconCheckOutlineRegular: icon,
    IconCloseOutlineRegular: icon,
    IconCopyOutlineRegular: icon,
    IconEditOutlineRegular: icon,
    IconEyeOutlineRegular: icon,
    IconNowrapFillRegular: icon,
    IconPauseOutlineRegular: icon,
    IconPlayOutlineRegular: icon,
    IconRefreshOutlineRegular: icon,
    IconSaveOutlineRegular: icon,
    IconSearchOutlineRegular: icon,
    IconWrapFillRegular: icon,
    PathLabel: icon,
    StateDot: icon,
    Menu: Object.assign(icon, { Item: icon }),
    Tooltip: (_props: { children?: ReactNode }): null => null,
    classifyFileType: () => 'text',
    languageForPath: () => null,
    writeClipboard: () => Promise.resolve(),
  }
})

type Dict = Record<string, string>

/** Minimal locale service: stores dictionaries, resolves keys from zh, reports presence. */
class FakeLocale extends Service {
  private readonly dicts = new Map<string, Dict>()

  constructor(ctx: Context) {
    super(ctx, 'locale')
  }

  register(ns: string, dict: { zh: Dict }): () => void {
    this.dicts.set(ns, dict.zh)
    return () => { this.dicts.delete(ns) }
  }

  bind(ns: string): (key: string) => string {
    return (key) => this.dicts.get(ns)?.[key] ?? key
  }

  has(ns: string): boolean {
    return this.dicts.has(ns)
  }
}

interface Registration {
  readonly options: Record<string, unknown>
  readonly component: unknown
  readonly inject: ((...args: never[]) => unknown) | undefined
}

/** Minimal slot registry: records keyed registrations and factories for assertions. */
class FakeSlots extends Service {
  private readonly keyed = new Map<string, Registration[]>()
  private readonly factories = new Map<string, Registration[]>()

  constructor(ctx: Context) {
    super(ctx, 'slots')
  }

  inject(_name: string, callback: () => (() => void) | void): (() => void) | void {
    return this.ctx.effect(callback, 'fake slots.inject')
  }

  register(options: Record<string, unknown>, component: unknown): () => void {
    return this.add(this.keyed, options, component)
  }

  registerFactory(options: Record<string, unknown>, component: unknown): () => void {
    return this.add(this.factories, options, component)
  }

  entries(name: string): readonly Registration[] {
    return this.keyed.get(name) ?? []
  }

  factoryEntries(name: string): readonly Registration[] {
    return this.factories.get(name) ?? []
  }

  private add(table: Map<string, Registration[]>, options: Record<string, unknown>, component: unknown): () => void {
    const name = String(options.name)
    const list = table.get(name) ?? []
    list.push({ options, component, inject: options.inject as Registration['inject'] })
    table.set(name, list)
    return () => {
      const current = table.get(name) ?? []
      const index = current.findIndex((entry) => entry.options === options)
      if (index >= 0) current.splice(index, 1)
    }
  }
}

/** Minimal Remote face: records the whole-file reads the viewer hands the Host. */
class FakeRemote extends Service {
  readonly readBytes = vi.fn<(...args: unknown[]) => Promise<unknown>>()

  constructor(ctx: Context) {
    super(ctx, 'remote')
  }

  get workspaceFiles(): { readBytes: typeof this.readBytes } {
    return { readBytes: this.readBytes }
  }
}

/** The resource service, present but unused by registration. */
class FakeResources extends Service {
  constructor(ctx: Context) {
    super(ctx, 'resources')
  }
}

/** Minimal shortcut registry: answers the find binding and records fixed commands. */
class FakeShortcuts extends Service {
  /** Whether the application declares a primary-F binding. */
  declaresFind = true

  /** Fixed commands the viewer registered, with their disposal state. */
  readonly registered: { id: unknown; disposed: boolean }[] = []

  constructor(ctx: Context) {
    super(ctx, 'shortcuts')
  }

  describeBinding(binding: { code: string; modifiers: readonly string[] }): { keys: string[]; binding: null | { modifiers: readonly string[] } } {
    return this.declaresFind ? { keys: ['Control', binding.code], binding } : { keys: [], binding: null }
  }

  registerFixed(command: { id: unknown }): () => void {
    const record = { id: command.id, disposed: false }
    this.registered.push(record)
    return () => { record.disposed = true }
  }
}

/** The services the viewer reads at registration time; the shortcut registry is optional. */
function host(ctx: Context): { locale: FakeLocale; slots: FakeSlots; remote: FakeRemote } {
  return {
    locale: new FakeLocale(ctx),
    slots: new FakeSlots(ctx),
    remote: new FakeRemote(ctx),
  }
}

it('registers the preview registry, the file-view factory, its renderers and dictionaries, and withdraws them on disposal', async () => {
  const ctx = new Context()
  const { locale, slots, remote } = host(ctx)
  new FakeResources(ctx)
  const fiber = ctx.plugin({ apply: (pluginCtx) => applyViewer(pluginCtx) })
  await fiber
  try {
    // The registry is a client-wide service: code files match the editor, and the
    // plain-text body is the in-component fallback rather than an extension match.
    const previews = ctx.xlBuildFilePreviews
    expect(previews.candidates('src/main.ts').map((definition) => definition.id)).toEqual([CODE_BODY_ID])
    expect(previews.candidates('notes.txt')).toEqual([])
    expect(previews.getSnapshot().map((definition) => definition.id).sort()).toEqual([CODE_BODY_ID, PLAIN_BODY_ID].sort())

    // The session-scoped factory owns both keyed children the renderers register into.
    const [factory, ...extraFactories] = slots.factoryEntries('xl-build.file-view')
    expect(extraFactories).toEqual([])
    expect(factory?.component).toBe(ArtifactView)
    expect(factory?.options.scope).toBe('session')
    expect(factory?.options.locale).toBe('xlBuildFileView')
    expect(Object.keys(factory?.options.children as object)).toEqual([
      'xl-build.file-view.document',
      'xl-build.file-view.document.action',
    ])

    const bodies = slots.entries('xl-build.file-view.document').map((entry) => ({
      key: entry.options.key,
      locale: entry.options.locale,
      component: entry.component,
    }))
    expect(bodies).toContainEqual({ key: CODE_BODY_ID, locale: 'xlBuildFileViewSource', component: SourceBody })
    expect(bodies).toContainEqual({ key: PLAIN_BODY_ID, locale: undefined, component: TextBody })
    expect(bodies).toHaveLength(2)

    expect(locale.has('xlBuildFileView')).toBe(true)
    expect(locale.has('xlBuildFileViewSource')).toBe(true)
    expect(locale.bind('xlBuildFileView')('viewer.text')).toBe(viewZh['viewer.text'])
    expect(locale.bind('xlBuildFileViewSource')('search')).toBe(sourceZh.search)

    // The factory's occurrence sees the live registry and reads whole files under
    // the file's own Session.
    const injected = factory?.inject?.('session-1', {} as never) as ArtifactViewInjected
    expect(injected.hooks.xlBuildFilePreviews.getSnapshot()).toBe(previews.getSnapshot())
    remote.readBytes.mockResolvedValue({ ok: true, value: { bytes: new Uint8Array(), version: 'v1' } })
    const signal = new AbortController().signal
    await injected.readDocumentBytes({ sessionId: 'session-1', path: 'out/one.md' }, signal)
    expect(remote.readBytes).toHaveBeenCalledExactlyOnceWith('session-1', 'out/one.md', {}, signal)
  } finally {
    await fiber.dispose()
  }

  expect(ctx.xlBuildFilePreviews).toBeUndefined()
  expect(slots.factoryEntries('xl-build.file-view')).toEqual([])
  expect(slots.entries('xl-build.file-view.document')).toEqual([])
  expect(locale.has('xlBuildFileView')).toBe(false)
  expect(locale.has('xlBuildFileViewSource')).toBe(false)
  await ctx.fiber.dispose()
})

it('follows the application find binding for the editor, and withdraws the command on disposal', async () => {
  const ctx = new Context()
  host(ctx)
  new FakeResources(ctx)
  const shortcuts = new FakeShortcuts(ctx)
  const fiber = ctx.plugin({ apply: (pluginCtx) => applyViewer(pluginCtx) })
  await fiber
  await vi.waitFor(() => { expect(shortcuts.registered).toHaveLength(1) })
  expect(shortcuts.registered[0]?.id).toBe('xl-build.file-view.source.find')
  expect(shortcuts.registered[0]?.disposed).toBe(false)
  await fiber.dispose()
  expect(shortcuts.registered[0]?.disposed).toBe(true)
  await ctx.fiber.dispose()
})

it('registers the editor without a find command when the application declares no primary-F binding', async () => {
  const ctx = new Context()
  const { slots } = host(ctx)
  new FakeResources(ctx)
  const shortcuts = new FakeShortcuts(ctx)
  shortcuts.declaresFind = false
  const fiber = ctx.plugin({ apply: (pluginCtx) => applyViewer(pluginCtx) })
  await fiber
  await new Promise((resolve) => setTimeout(resolve, 20))
  try {
    expect(shortcuts.registered).toEqual([])
    expect(slots.entries('xl-build.file-view.document').map((entry) => entry.options.key)).toContain(CODE_BODY_ID)
  } finally {
    await fiber.dispose()
  }
  await ctx.fiber.dispose()
})
