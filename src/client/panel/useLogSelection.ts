/**
 * Selection tracking for the Sim log preview. The log renders as the shared
 * CodeBlock (one `.line` span per source line), so the native DOM selection
 * maps back to global log line numbers through the current page offset. The
 * floating quote action reads this anchor; it never re-renders the log.
 */
import { useEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'

/** One live log selection and the host-relative spot for its floating action. */
export interface LogSelectionAnchor {
  /** Selected text, trimmed; never empty. */
  readonly text: string
  /** First selected global line number (1-based, page offset applied). */
  readonly startLine: number
  /** Last selected global line number (1-based, inclusive). */
  readonly endLine: number
  /** Host-relative horizontal center of the selection, in px. */
  readonly x: number
  /** Host-relative vertical position just above the selection, in px. */
  readonly y: number
}

/** 1-based line index of a selection endpoint within the CodeBlock line spans. */
function lineIndexOf(lines: readonly HTMLElement[], node: Node | null): number {
  const element = node instanceof Element ? node : node?.parentElement
  const line = element?.closest('.line')
  return line === null || line === undefined ? -1 : lines.indexOf(line as HTMLElement)
}

/**
 * Read the current selection as a log anchor.
 * @param host - element wrapping the log CodeBlock.
 * @param selection - the window selection, when one exists.
 * @param offset - global line number of the page's first line (1-based).
 * @returns the anchor, or null for a collapsed, empty, or outside selection.
 */
export function readLogSelection(host: HTMLElement, selection: Selection | null, offset: number): LogSelectionAnchor | null {
  if (selection === null || selection.rangeCount === 0 || selection.isCollapsed) return null
  const range = selection.getRangeAt(0)
  if (!host.contains(range.commonAncestorContainer)) return null
  const text = selection.toString().trim()
  if (text === '') return null
  const lines = Array.from(host.querySelectorAll<HTMLElement>('.line'))
  let startLine = offset
  let endLine = offset
  if (lines.length > 0) {
    const start = lineIndexOf(lines, range.startContainer)
    const end = lineIndexOf(lines, range.endContainer)
    if (start >= 0 && end >= 0) {
      startLine = offset + Math.min(start, end)
      endLine = offset + Math.max(start, end)
    }
  }
  // jsdom ranges have no layout: tests still get the text and line range,
  // only the floating position falls back to the host's corner.
  const rect = typeof range.getBoundingClientRect === 'function' ? range.getBoundingClientRect() : undefined
  const hostRect = host.getBoundingClientRect()
  return {
    text,
    startLine,
    endLine,
    x: rect === undefined ? 8 : Math.max(8, rect.left - hostRect.left + rect.width / 2),
    y: rect === undefined ? 4 : Math.max(4, rect.top - hostRect.top - 34),
  }
}

/**
 * Track the selection inside one log page.
 * @param hostRef - wrapper around the log CodeBlock.
 * @param pageKey - job/log/page identity; a change hides the action.
 * @param offset - global line number of the page's first line (1-based).
 * @returns the live anchor, or null while nothing quotable is selected.
 */
export function useLogSelection(
  hostRef: RefObject<HTMLElement | null>,
  pageKey: string,
  offset: number,
): LogSelectionAnchor | null {
  const [anchor, setAnchor] = useState<LogSelectionAnchor | null>(null)
  const offsetRef = useRef(offset)
  offsetRef.current = offset
  useEffect(() => { setAnchor(null) }, [pageKey])
  useEffect(() => {
    const update = (): void => {
      const host = hostRef.current
      if (host === null) {
        setAnchor(null)
        return
      }
      setAnchor(readLogSelection(host, host.ownerDocument.getSelection(), offsetRef.current))
    }
    document.addEventListener('selectionchange', update)
    window.addEventListener('resize', update)
    window.addEventListener('scroll', update, true)
    return () => {
      document.removeEventListener('selectionchange', update)
      window.removeEventListener('resize', update)
      window.removeEventListener('scroll', update, true)
    }
  }, [hostRef])
  return anchor
}
