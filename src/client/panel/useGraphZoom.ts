/**
 * Shared Ctrl+wheel zoom for the graph scroll containers. Ctrl+wheel (and the
 * trackpad pinch, which browsers synthesize as Ctrl+wheel) scales the board
 * around the cursor; plain wheel keeps its default page scrolling. The wheel
 * handler parks the cursor anchor and the layout effect applies the scroll
 * correction after the resized SVG renders, so the pointed-at content stays
 * under the pointer.
 */
import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react'

/** Inclusive zoom bounds. */
const GRAPH_ZOOM_MIN = 0.25
const GRAPH_ZOOM_MAX = 4

/**
 * Attach Ctrl+wheel zoom to the graph scroll container.
 * @param zoom - the current shared zoom scale.
 * @param onZoomChange - publishes the next scale; the anchor correction applies once the resized SVG renders.
 * @returns the ref to attach to the scroll container.
 */
export function useGraphZoom(zoom: number, onZoomChange: (next: number) => void): RefObject<HTMLDivElement> {
  const scrollRef = useRef<HTMLDivElement | null>(null)
  // The wheel listener reads the latest scale without resubscribing on every
  // zoom change.
  const zoomRef = useRef(zoom)
  zoomRef.current = zoom
  const pendingAnchor = useRef<{ px: number, py: number, ratio: number } | undefined>(undefined)
  useLayoutEffect(() => {
    const pending = pendingAnchor.current
    const node = scrollRef.current
    if (pending === undefined || node === null) return
    pendingAnchor.current = undefined
    node.scrollLeft = (node.scrollLeft + pending.px) * pending.ratio - pending.px
    node.scrollTop = (node.scrollTop + pending.py) * pending.ratio - pending.py
  }, [zoom])
  useEffect(() => {
    const node = scrollRef.current
    if (node === null) return
    const wheel = (event: WheelEvent): void => {
      if (!event.ctrlKey) return
      // React registers wheel passively at the root, so blocking the browser's
      // page zoom on the same gesture needs this direct non-passive listener.
      event.preventDefault()
      const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16
        : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? node.clientHeight : 1
      const delta = Math.max(-40, Math.min(40, event.deltaY * unit))
      const previous = zoomRef.current
      const next = Math.min(GRAPH_ZOOM_MAX, Math.max(GRAPH_ZOOM_MIN, previous * Math.exp(-delta * 0.01)))
      if (next === previous) return
      const bounds = node.getBoundingClientRect()
      pendingAnchor.current = {
        px: event.clientX - bounds.left,
        py: event.clientY - bounds.top,
        ratio: next / previous,
      }
      onZoomChange(next)
    }
    node.addEventListener('wheel', wheel, { passive: false })
    return () => { node.removeEventListener('wheel', wheel) }
  }, [onZoomChange])
  return scrollRef
}
