/**
 * Vitest stand-in for '@deepseek-ai/dsh-client-ui-primitives/client'.
 *
 * The published `/client` bundle starts with `window.__ModuleLoader__.load(...)`,
 * so importing it in a Node or jsdom test worker throws before any test runs.
 * vitest.config.mjs aliases the specifier here; individual suites can still
 * override it with `vi.mock` when they need specific behavior. Only the pure
 * presentation surface used by src/client is stubbed — icons render nothing,
 * Tooltip/Menu render their children, and the file-type helpers keep their
 * real return shapes so preview branching still works.
 */
import type { ReactNode } from 'react'

const Icon = (): null => null

export const IconCheckOutlineRegular = Icon
export const IconCloseOutlineRegular = Icon
export const IconCopyOutlineRegular = Icon
export const IconEditOutlineRegular = Icon
export const IconEyeOutlineRegular = Icon
export const IconNowrapFillRegular = Icon
export const IconPauseOutlineRegular = Icon
export const IconPlayOutlineRegular = Icon
export const IconPlusOutlineRegular = Icon
export const IconRefreshOutlineRegular = Icon
export const IconSaveOutlineRegular = Icon
export const IconSearchOutlineRegular = Icon
export const IconWrapFillRegular = Icon
export const FileTypeIcon = Icon
export const PathLabel = Icon
export const StateDot = Icon

export function Tooltip({ children }: { children?: ReactNode }): ReactNode {
  return children
}

export function Menu({ children }: { children?: ReactNode }): ReactNode {
  return children
}

/** Closed presentation categories mirror classifyFileType in FileTypeIcon.tsx. */
export function classifyFileType(path: string): string {
  const extension = path.split('.').at(-1)?.toLowerCase() ?? ''
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico'].includes(extension)) return 'image'
  if (extension === 'md' || extension === 'markdown') return 'markdown'
  if (extension === 'pdf') return 'pdf'
  if (['mp4', 'webm', 'mov'].includes(extension)) return 'video'
  if (['v', 'sv', 'vhd', 'vhdl', 'ts', 'tsx', 'js', 'jsx', 'json', 'py', 'c', 'h', 'cpp', 'rs', 'go'].includes(extension)) return 'code'
  return 'other'
}

/** The real helper resolves a CodeMirror language; tests use the plain fallback. */
export function languageForPath(_path: string): undefined {
  return undefined
}

export async function writeClipboard(_text: string): Promise<boolean> {
  return true
}

export const CODE_HIGHLIGHT_EXTENSIONS: unknown[] = []
