/**
* Bottom-edge drag handle of a resizable window region: pointer drag grows and
* shrinks the region's pixel height between inclusive bounds, and Arrow/Page/
* Home/End keys do the same for keyboard users. `role="separator"` with
* `aria-valuenow/min/max` exposes the control and its value to assistive tech.
 * A region that sizes to its content supplies `measure`, so a drag starts from
 * the height on screen; `onReset` answers a double-click on the strip.
*/
import { useCallback, useRef, useState } from 'react'
import type { KeyboardEvent, PointerEvent, ReactNode } from 'react'
import css from './panel.module.css'

/** Height change per Arrow key press, in px. */
const KEY_STEP = 24
/** Height change per Page key press, in px. */
const PAGE_STEP = KEY_STEP * 5

/** Props the resized region passes to its handle. */
export interface ResizeHandleProps {
  /** Localized accessible name of the control. */
  readonly ariaLabel: string
  /** Current height in px, echoed to `aria-valuenow`. */
  readonly value: number
  /** Inclusive lower bound in px. */
  readonly min: number
  /** Inclusive upper bound in px. */
  readonly max: number
  /** Reports the next clamped height. */
  readonly onChange: (height: number) => void
  /** Tooltip naming the gesture; the strip has no visible text of its own. */
  readonly title?: string | undefined
  /**
   * Height of the resized region at drag start, read off the layout. A region
   * that sizes to its content carries no height of its own, so the drag starts
   * from what is on screen instead of `value`.
   */
  readonly measure?: (() => number) | undefined
  /** Reports a double-click on the strip: the region's owner restores its opening height. */
  readonly onReset?: (() => void) | undefined
}

/** Clamp to the inclusive bounds, rounding to whole pixels. */
function clamp(raw: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(raw)))
}

/**
 * Render the resize handle.
 * @param props - bounds, the current height, and the change callback.
 * @returns the separator-styled drag strip.
 */
export function ResizeHandle(props: ResizeHandleProps): ReactNode {
  const { ariaLabel, value, min, max, onChange, title, measure, onReset } = props
  const drag = useRef<{ pointerId: number, startY: number, startValue: number } | undefined>(undefined)
  const [dragging, setDragging] = useState(false)

  const onPointerDown = useCallback((event: PointerEvent<HTMLDivElement>): void => {
    // Non-primary buttons never resize; touch and pen carry button 0 anyway.
    if (event.button !== undefined && event.button !== 0) return
    event.preventDefault()
    // preventDefault also suppresses the implicit mousedown focus, so focus
    // explicitly: Arrow/Page/Home/End keep working right after a mouse grab.
    event.currentTarget.focus()
    drag.current = { pointerId: event.pointerId, startY: event.clientY, startValue: measure?.() ?? value }
    setDragging(true)
    // Pointer capture keeps the drag alive after the cursor leaves the strip;
    // environments without it simply stop at the boundary.
    if (typeof event.currentTarget.setPointerCapture === 'function') {
      try {
        event.currentTarget.setPointerCapture(event.pointerId)
      } catch {
        // Capture is advisory; losing it only shortens the drag.
      }
    }
  }, [value, measure])

  const onPointerMove = useCallback((event: PointerEvent<HTMLDivElement>): void => {
    const state = drag.current
    if (state === undefined || state.pointerId !== event.pointerId) return
    onChange(clamp(state.startValue + event.clientY - state.startY, min, max))
  }, [min, max, onChange])

  const onPointerEnd = useCallback((event: PointerEvent<HTMLDivElement>): void => {
    if (drag.current?.pointerId !== event.pointerId) return
    drag.current = undefined
    setDragging(false)
  }, [])

  const onKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>): void => {
    let next: number | undefined
    switch (event.key) {
      case 'ArrowUp': next = value + KEY_STEP; break
      case 'ArrowDown': next = value - KEY_STEP; break
      case 'PageUp': next = value + PAGE_STEP; break
      case 'PageDown': next = value - PAGE_STEP; break
      case 'Home': next = min; break
      case 'End': next = max; break
      default: return
    }
    event.preventDefault()
    onChange(clamp(next, min, max))
  }, [value, min, max, onChange])

  return (
    <div
      className={dragging ? `${css.resizeHandle} ${css.resizeHandleActive}` : css.resizeHandle}
      role="separator"
      aria-orientation="horizontal"
      aria-label={ariaLabel}
      aria-valuenow={value}
      aria-valuemin={min}
      aria-valuemax={max}
      title={title}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerEnd}
      onPointerCancel={onPointerEnd}
      onDoubleClick={onReset}
      onKeyDown={onKeyDown}
    />
  )
}
