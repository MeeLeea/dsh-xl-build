// @vitest-environment jsdom
/**
 * The runs page's card split: the seam reports the left card's percent of
 * the row, a drag or an Arrow key sets an explicit split clamped to the
 * bounds, a double-click returns the cards to half, and the shell's
 * layout store keeps the split across remounts (tab switches unmount
 * every page).
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ReactElement } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CardSplit } from '../src/client/panel/CardSplit.tsx'
import { BlockLayoutProvider, useBlockLayoutStore } from '../src/client/panel/ResizableBlock.tsx'

afterEach(() => { cleanup(); vi.restoreAllMocks() })

/** The split row that owns one seam. */
const rowOf = (seam: HTMLElement): HTMLElement => seam.parentElement as HTMLElement

/** Pointer drag of the seam by `dx` px (right grows the left card). */
function drag(seam: HTMLElement, fromX: number, dx: number): void {
  fireEvent.pointerDown(seam, { pointerId: 1, button: 0, clientX: fromX })
  fireEvent.pointerMove(seam, { pointerId: 1, clientX: fromX + dx })
  fireEvent.pointerUp(seam, { pointerId: 1 })
}

/** Give the row a width so a drag maps pixels to percents. */
function mockRowWidth(row: HTMLElement, width: number): void {
  vi.spyOn(row, 'getBoundingClientRect').mockReturnValue({ width } as DOMRect)
}

/** Shell owning the store, like WorkflowPanel; `show` unmounts the split. */
function Shell(props: { show: boolean }): ReactElement {
  const store = useBlockLayoutStore()
  return (
    <BlockLayoutProvider store={store}>
      {props.show
        ? <CardSplit id="s" ariaLabel="split" hint="hint" left={<p>left</p>} right={<p>right</p>} />
        : null}
    </BlockLayoutProvider>
  )
}

describe('CardSplit', () => {
  it('opens the cards half and half around a named seam', () => {
    render(<CardSplit id="s" ariaLabel="split a" hint="hint a" left={<p>left</p>} right={<p>right</p>} />)
    const seam = screen.getByRole('separator', { name: 'split a' })
    expect(seam.getAttribute('title')).toBe('hint a')
    // The seam is a vertical divider reporting the left card's percent.
    expect(seam.getAttribute('aria-orientation')).toBe('vertical')
    expect(seam.getAttribute('aria-valuenow')).toBe('50')
    expect(seam.getAttribute('aria-valuemin')).toBe('15')
    expect(seam.getAttribute('aria-valuemax')).toBe('85')
    // The row is left card, seam, right card; both cards carry their content.
    const row = rowOf(seam)
    const left = row.children[0] as HTMLElement
    expect(left.style.width).toBe('50%')
    expect(left.textContent).toBe('left')
    expect((row.children[2] as HTMLElement).textContent).toBe('right')
  })

  it('sets an explicit split on drag, clamps to the bounds, and answers keys', () => {
    render(<CardSplit id="s" ariaLabel="split" hint="hint" left={<p>left</p>} right={<p>right</p>} />)
    const seam = screen.getByRole('separator', { name: 'split' })
    const row = rowOf(seam)
    mockRowWidth(row, 400)
    const left = row.children[0] as HTMLElement
    // 80px right on a 400px row grows the left card by 20%.
    drag(seam, 200, 80)
    expect(left.style.width).toBe('70%')
    expect(seam.getAttribute('aria-valuenow')).toBe('70')
    // A long leftward drag stops at the lower bound.
    drag(seam, 200, -2000)
    expect(left.style.width).toBe('15%')
    // ArrowRight steps the split by 2%; End jumps to the upper bound.
    fireEvent.keyDown(seam, { key: 'ArrowRight' })
    expect(left.style.width).toBe('17%')
    fireEvent.keyDown(seam, { key: 'End' })
    expect(left.style.width).toBe('85%')
    // A move without a drag changes nothing.
    fireEvent.pointerMove(seam, { pointerId: 1, clientX: 900 })
    expect(left.style.width).toBe('85%')
  })

  it('returns to half on a double-click', () => {
    render(<CardSplit id="s" ariaLabel="split" hint="hint" left={<p>left</p>} right={<p>right</p>} />)
    const seam = screen.getByRole('separator', { name: 'split' })
    const row = rowOf(seam)
    mockRowWidth(row, 400)
    const left = row.children[0] as HTMLElement
    drag(seam, 200, 80)
    expect(left.style.width).toBe('70%')
    fireEvent.doubleClick(seam)
    expect(left.style.width).toBe('50%')
    expect(seam.getAttribute('aria-valuenow')).toBe('50')
  })

  it('keeps the split across remounts through the provided store', () => {
    const { rerender } = render(<Shell show />)
    const seam = screen.getByRole('separator', { name: 'split' })
    mockRowWidth(rowOf(seam), 400)
    drag(seam, 200, -80)
    expect((rowOf(seam).children[0] as HTMLElement).style.width).toBe('30%')
    rerender(<Shell show={false} />)
    expect(screen.queryByRole('separator')).toBeNull()
    rerender(<Shell show />)
    const next = screen.getByRole('separator', { name: 'split' })
    expect(next.getAttribute('aria-valuenow')).toBe('30')
    expect((rowOf(next).children[0] as HTMLElement).style.width).toBe('30%')
  })
})
