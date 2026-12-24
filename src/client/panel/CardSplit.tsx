/**
 * Two side-by-side framed cards with a draggable seam between them: the
 * left card's width is a percent of the row that the seam's pointer drag
 * (or Arrow/Home/End keys) sets, and the right card takes the rest. The
 * row fills the frameless window that hosts it, so the window's single
 * resize strip sets both cards' height — stretching the bottom grows the
 * two frames together, and each card's content scrolls inside its own
 * frame. The seam's grab pill rides centered in the gap between the
 * frames — the card borders already draw the boundary, so the seam
 * paints no divider of its own. The left
 * card's percent is the separator's value, so assistive tech sees the
 * same split the drag controls, and a double-click on the seam returns
 * the cards to their opening split. The seam clamps so neither card collapses
 * to a sliver, and its invisible layer widens the hit area like the
 * blocks' bottom strips.
 *
 * The split is a layout preference like a block height: it lives in the
 * shell's layout store keyed by `id`, so it survives tab switches where
 * every page unmounts; without a provider the split stays local. Below
 * the panel's narrow breakpoint the row stacks and the seam hides, since
 * there is no width to divide.
 */
import { useCallback, useRef, useState } from 'react'
import type { KeyboardEvent, PointerEvent, ReactNode } from 'react'
import { useBlockLayout } from './ResizableBlock.tsx'
import css from './panel.module.css'

/** Inclusive bounds of the left card's width, in percent of the row. */
const SPLIT_MIN = 15
const SPLIT_MAX = 85
/** Left-card width change per Arrow key press, in percent. */
const KEY_STEP = 2
/** Page-key multiplier over the Arrow step, mirroring the block strips. */
const PAGE_MULTIPLIER = 5
/** The opening split: both cards equal. */
const SPLIT_DEFAULT = 50

/** Props the runs page passes to its two cards and their seam. */
export interface CardSplitProps {
  /** Layout slot of the split, stable across mounts and tab switches (e.g. 'runs.cards.split'). */
  readonly id: string
  /** Localized accessible name of the seam. */
  readonly ariaLabel: string
  /** Localized tooltip of the seam: the drag gesture and its double-click reset. */
  readonly hint: string
  /** Optional row class for a page-specific presentation of the split. */
  readonly className?: string | undefined
  /** Opening left-card width in percent; defaults to half and half. */
  readonly defaultSplit?: number
  /** Left card content: a head label over the card's body. */
  readonly left: ReactNode
  /** Right card content. */
  readonly right: ReactNode
}

/** Clamp a percent to the inclusive split bounds, rounding to whole percents. */
function clamp(raw: number): number {
  return Math.min(SPLIT_MAX, Math.max(SPLIT_MIN, Math.round(raw)))
}

/**
 * Render the split row.
 * @param props - the layout slot, the seam's labels, and both cards.
 * @returns the left card, the seam, and the right card in one row.
 */
export function CardSplit(props: CardSplitProps): ReactNode {
  const { id, ariaLabel, hint, className, left, right, defaultSplit = SPLIT_DEFAULT } = props
  const store = useBlockLayout()
  const [localSplit, setLocalSplit] = useState<number | undefined>(undefined)
  const split = store === undefined ? localSplit : store.splitOf(id)
  // The local setter takes only the percent; the store keys it by split id.
  const setSplit = useCallback((next: number | undefined): void => {
    if (store === undefined) setLocalSplit(next)
    else store.setSplit(id, next)
  }, [store, id])
  const rowRef = useRef<HTMLDivElement>(null)
  const percent = split ?? clamp(defaultSplit)
  const rowWidth = useCallback(
    (): number => {
      const width = rowRef.current?.getBoundingClientRect().width
      // A host without layout (or a hidden row) reports 0; a drag from
      // nothing would jump, so the seam ignores it instead.
      return width !== undefined && width > 0 ? width : 0
    },
    [],
  )
  return (
    <div ref={rowRef} className={className === undefined ? css.runCardsRow : `${css.runCardsRow} ${className}`}>
      <div className={css.runCard} style={{ width: percent + '%', flex: '0 0 auto' }}>{left}</div>
      <Seam
        ariaLabel={ariaLabel}
        title={hint}
        value={percent}
        rowWidth={rowWidth}
        onChange={(next) => { setSplit(next) }}
        onReset={() => { setSplit(undefined) }}
      />
      <div className={`${css.runCard} ${css.runCardGrow}`}>{right}</div>
    </div>
  )
}

/** Props the split row passes to its seam. */
interface SeamProps {
  /** Localized accessible name of the control. */
  readonly ariaLabel: string
  /** Current left-card width in percent, echoed to `aria-valuenow`. */
  readonly value: number
  /** Width of the split row at drag start, read off the layout. */
  readonly rowWidth: () => number
  /** Reports the next clamped percent. */
  readonly onChange: (percent: number) => void
  /** Tooltip naming the gesture; the seam has no visible text of its own. */
  readonly title: string
  /** Reports a double-click on the seam: the row restores its half split. */
  readonly onReset: () => void
}

/**
 * Render the seam between the two cards.
 * @param props - bounds, the current percent, and the change callback.
 * @returns the separator-styled drag strip.
 */
function Seam(props: SeamProps): ReactNode {
  const { ariaLabel, value, rowWidth, onChange, title, onReset } = props
  const drag = useRef<{ pointerId: number, startX: number, startValue: number, rowWidth: number } | undefined>(undefined)
  const [dragging, setDragging] = useState(false)

  const onPointerDown = useCallback((event: PointerEvent<HTMLDivElement>): void => {
    // Non-primary buttons never resize; touch and pen carry button 0 anyway.
    if (event.button !== undefined && event.button !== 0) return
    event.preventDefault()
    // preventDefault also suppresses the implicit mousedown focus, so focus
    // explicitly: Arrow/Home/End keep working right after a mouse grab.
    event.currentTarget.focus()
    drag.current = { pointerId: event.pointerId, startX: event.clientX, startValue: value, rowWidth: rowWidth() }
    setDragging(true)
    // Pointer capture keeps the drag alive after the cursor leaves the seam;
    // environments without it simply stop at the boundary.
    if (typeof event.currentTarget.setPointerCapture === 'function') {
      try {
        event.currentTarget.setPointerCapture(event.pointerId)
      } catch {
        // Capture is advisory; losing it only shortens the drag.
      }
    }
  }, [value, rowWidth])

  const onPointerMove = useCallback((event: PointerEvent<HTMLDivElement>): void => {
    const state = drag.current
    if (state === undefined || state.pointerId !== event.pointerId) return
    // Without a row width the percent per pixel is unknowable: keep the split.
    if (state.rowWidth <= 0) return
    onChange(clamp(state.startValue + (event.clientX - state.startX) / state.rowWidth * 100))
  }, [onChange])

  const onPointerEnd = useCallback((event: PointerEvent<HTMLDivElement>): void => {
    if (drag.current?.pointerId !== event.pointerId) return
    drag.current = undefined
    setDragging(false)
  }, [])

  const onKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>): void => {
    let next: number | undefined
    switch (event.key) {
      case 'ArrowLeft': next = value - KEY_STEP; break
      case 'ArrowRight': next = value + KEY_STEP; break
      case 'PageUp': next = value - KEY_STEP * PAGE_MULTIPLIER; break
      case 'PageDown': next = value + KEY_STEP * PAGE_MULTIPLIER; break
      case 'Home': next = SPLIT_MIN; break
      case 'End': next = SPLIT_MAX; break
      default: return
    }
    event.preventDefault()
    onChange(clamp(next))
  }, [value, onChange])

  return (
    <div
      className={dragging ? `${css.runCardsSplit} ${css.runCardsSplitActive}` : css.runCardsSplit}
      role="separator"
      aria-orientation="vertical"
      aria-label={ariaLabel}
      aria-valuenow={value}
      aria-valuemin={SPLIT_MIN}
      aria-valuemax={SPLIT_MAX}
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
