/**
* Drag handle of a resizable window region: pointer drag grows and shrinks the
* region's pixel size between inclusive bounds, and Arrow/Page/Home/End keys do
* the same for keyboard users. `role="separator"` with `aria-valuenow/min/max`
* exposes the control and its value to assistive tech. The default vertical
* ('y') orientation resizes a region's height from a bottom-edge strip; 'x'
* resizes a column's width from a sideways strip whose region sits to its
* right, so a leftward drag widens it. A region that sizes to its content
* supplies `measure`, so a drag starts from the size on screen; `onReset`
* answers a double-click on the strip.
*/
import { useCallback, useRef, useState } from 'react'
import type { KeyboardEvent, PointerEvent, ReactNode } from 'react'
import css from './panel.module.css'

/** Size change per Arrow key press, in px. */
const KEY_STEP = 24
/** Size change per Page key press, in px. */
const PAGE_STEP = KEY_STEP * 5

/** Props the resized region passes to its handle. */
export interface ResizeHandleProps {
  /** Localized accessible name of the control. */
  readonly ariaLabel: string
  /**
   * Resize axis: 'y' for a bottom-edge strip that changes height, 'x' for a
   * sideways strip that changes width. Defaults to 'y'.
   */
  readonly orientation?: 'x' | 'y' | undefined
  /** Current size in px, echoed to `aria-valuenow`. */
  readonly value: number
  /** Inclusive lower bound in px. */
  readonly min: number
  /** Inclusive upper bound in px. */
  readonly max: number
  /** Reports the next clamped size. */
  readonly onChange: (size: number) => void
  /** Tooltip naming the gesture; the strip has no visible text of its own. */
  readonly title?: string | undefined
  /**
   * Size of the resized region at drag start, read off the layout. A region
   * that sizes to its content carries no size of its own, so the drag starts
   * from what is on screen instead of `value`.
   */
  readonly measure?: (() => number) | undefined
  /** Reports a double-click on the strip: the region's owner restores its opening size. */
  readonly onReset?: (() => void) | undefined
}

/** Clamp to the inclusive bounds, rounding to whole pixels. */
function clamp(raw: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(raw)))
}

/**
 * Render the resize handle.
 * @param props - axis, bounds, the current size, and the change callback.
 * @returns the separator-styled drag strip.
 */
export function ResizeHandle(props: ResizeHandleProps): ReactNode {
  const { ariaLabel, orientation = 'y', value, min, max, onChange, title, measure, onReset } = props
  const drag = useRef<{ pointerId: number, start: number, startValue: number } | undefined>(undefined)
  const [dragging, setDragging] = useState(false)

  const onPointerDown = useCallback((event: PointerEvent<HTMLDivElement>): void => {
    // Non-primary buttons never resize; touch and pen carry button 0 anyway.
    if (event.button !== undefined && event.button !== 0) return
    event.preventDefault()
    // preventDefault also suppresses the implicit mousedown focus, so focus
    // explicitly: Arrow/Page/Home/End keep working right after a mouse grab.
    event.currentTarget.focus()
    drag.current = {
      pointerId: event.pointerId,
      start: orientation === 'x' ? event.clientX : event.clientY,
      startValue: measure?.() ?? value,
    }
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
  }, [orientation, value, measure])

  const onPointerMove = useCallback((event: PointerEvent<HTMLDivElement>): void => {
    const state = drag.current
    if (state === undefined || state.pointerId !== event.pointerId) return
    // The sideways strip's column sits to its right, so movement left (a
    // negative delta) widens it; the bottom strip grows with downward movement.
    const delta = (orientation === 'x' ? event.clientX : event.clientY) - state.start
    onChange(clamp(orientation === 'x' ? state.startValue - delta : state.startValue + delta, min, max))
  }, [orientation, min, max, onChange])

  const onPointerEnd = useCallback((event: PointerEvent<HTMLDivElement>): void => {
    if (drag.current?.pointerId !== event.pointerId) return
    drag.current = undefined
    setDragging(false)
  }, [])

  const onKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>): void => {
    const grow = orientation === 'x' ? 'ArrowLeft' : 'ArrowUp'
    const shrink = orientation === 'x' ? 'ArrowRight' : 'ArrowDown'
    let next: number | undefined
    if (event.key === grow) next = value + KEY_STEP
    else if (event.key === shrink) next = value - KEY_STEP
    else if (event.key === 'PageUp') next = value + PAGE_STEP
    else if (event.key === 'PageDown') next = value - PAGE_STEP
    else if (event.key === 'Home') next = min
    else if (event.key === 'End') next = max
    else return
    event.preventDefault()
    onChange(clamp(next, min, max))
  }, [orientation, value, min, max, onChange])

  const baseClass = orientation === 'x' ? css.columnResizeHandle : css.resizeHandle
  const activeClass = orientation === 'x' ? css.columnResizeHandleActive : css.resizeHandleActive
  return (
    <div
      className={dragging ? `${baseClass} ${activeClass}` : baseClass}
      role="separator"
      aria-orientation={orientation === 'x' ? 'vertical' : 'horizontal'}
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
