// @vitest-environment jsdom
/**
 * Drag-resizable page blocks: the strip reports the block height, a drag or an
 * Arrow key sets an explicit height on the framed root, a double-click returns
 * the block to its opening height, and a provided store keeps heights across
 * remounts (tab switches unmount every page).
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ReactElement } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BlockLayoutProvider, ResizableBlock, useBlockLayoutStore } from '../src/client/panel/ResizableBlock.tsx'
import css from '../src/client/panel/panel.module.css'

afterEach(() => { cleanup(); vi.restoreAllMocks() })

/** The framed root above one resize strip. */
const rootOf = (handle: HTMLElement): HTMLElement => handle.parentElement as HTMLElement

/** Pointer drag of the strip by `dy` px (down grows, up shrinks). */
function drag(handle: HTMLElement, fromY: number, dy: number): void {
  fireEvent.pointerDown(handle, { pointerId: 1, button: 0, clientY: fromY })
  fireEvent.pointerMove(handle, { pointerId: 1, clientY: fromY + dy })
  fireEvent.pointerUp(handle, { pointerId: 1 })
}

/** Shell owning the store, like WorkflowPanel; `show` unmounts the block. */
function Shell(props: { show: boolean }): ReactElement {
  const store = useBlockLayoutStore()
  return (
    <BlockLayoutProvider store={store}>
      {props.show
        ? (
          <ResizableBlock id="a" ariaLabel="resize" hint="hint" defaultHeight={200}>
            <p>content</p>
          </ResizableBlock>
        )
        : null}
    </BlockLayoutProvider>
  )
}

describe('ResizableBlock', () => {
  it('opens content-sized under the auto cap and exposes a named strip', () => {
    render(
      <ResizableBlock id="a" ariaLabel="resize a" hint="hint a" className="extra" bodyClassName="body-extra">
        <p>content</p>
      </ResizableBlock>,
    )
    const handle = screen.getByRole('separator', { name: 'resize a' })
    expect(handle.getAttribute('title')).toBe('hint a')
    // No explicit height before the first drag: content-sized, capped by the auto maximum.
    const root = rootOf(handle)
    expect(root.style.height).toBe('')
    expect(root.style.maxHeight).toBe('min(400px, 42vh)')
    expect(root.className.split(' ')).toEqual(expect.arrayContaining([css.block, 'extra']))
    const body = handle.previousElementSibling as HTMLElement
    expect(body.className.split(' ')).toEqual(expect.arrayContaining([css.blockBody, 'body-extra']))
    expect(body.textContent).toBe('content')
    // jsdom lays nothing out, so the strip reports the shared block minimum.
    expect(handle.getAttribute('aria-valuenow')).toBe('72')
    expect(handle.getAttribute('aria-valuemin')).toBe('72')
    expect(handle.getAttribute('aria-valuemax')).toBe('1200')
  })

  it('sets an explicit height on drag, clamps to the bounds, and answers keys', () => {
    render(
      <ResizableBlock id="a" ariaLabel="resize" hint="hint" defaultHeight={200} minHeight={100} maxHeight={300}>
        <p>content</p>
      </ResizableBlock>,
    )
    const handle = screen.getByRole('separator', { name: 'resize' })
    expect(handle.getAttribute('aria-valuenow')).toBe('200')
    // 40px down grows the 200px block to 240px; the height becomes explicit.
    drag(handle, 300, 40)
    expect(rootOf(handle).style.height).toBe('240px')
    expect(rootOf(handle).style.maxHeight).toBe('')
    expect(handle.getAttribute('aria-valuenow')).toBe('240')
    // A long upward drag stops at the minimum.
    drag(handle, 300, -500)
    expect(rootOf(handle).style.height).toBe('100px')
    // ArrowUp steps up by 24px; End jumps to the maximum.
    fireEvent.keyDown(handle, { key: 'ArrowUp' })
    expect(rootOf(handle).style.height).toBe('124px')
    fireEvent.keyDown(handle, { key: 'End' })
    expect(rootOf(handle).style.height).toBe('300px')
    // A move without a drag changes nothing.
    fireEvent.pointerMove(handle, { pointerId: 1, clientY: 900 })
    expect(rootOf(handle).style.height).toBe('300px')
  })

  it('starts a content-sized drag from the height on screen', () => {
    render(
      <ResizableBlock id="a" ariaLabel="resize" hint="hint">
        <p>long content</p>
      </ResizableBlock>,
    )
    const handle = screen.getByRole('separator', { name: 'resize' })
    const root = rootOf(handle)
    // The layout reports a 333px block; the first move continues from there.
    vi.spyOn(root, 'getBoundingClientRect').mockReturnValue({ height: 333 } as DOMRect)
    drag(handle, 300, 20)
    expect(root.style.height).toBe('353px')
  })

  it('returns to its opening height on a double-click', () => {
    render(
      <ResizableBlock id="a" ariaLabel="resize" hint="hint" defaultHeight={200}>
        <p>content</p>
      </ResizableBlock>,
    )
    const handle = screen.getByRole('separator', { name: 'resize' })
    drag(handle, 300, 40)
    expect(rootOf(handle).style.height).toBe('240px')
    fireEvent.doubleClick(handle)
    expect(rootOf(handle).style.height).toBe('')
    expect(rootOf(handle).style.maxHeight).toBe('min(400px, 42vh)')
    expect(handle.getAttribute('aria-valuenow')).toBe('200')
  })

  it('keeps heights separate per block without a store', () => {
    render(
      <>
        <ResizableBlock id="a" ariaLabel="resize a" hint="hint" defaultHeight={200}>
          <p>a</p>
        </ResizableBlock>
        <ResizableBlock id="b" ariaLabel="resize b" hint="hint" defaultHeight={200}>
          <p>b</p>
        </ResizableBlock>
      </>,
    )
    drag(screen.getByRole('separator', { name: 'resize a' }), 300, 40)
    expect(rootOf(screen.getByRole('separator', { name: 'resize a' })).style.height).toBe('240px')
    expect(rootOf(screen.getByRole('separator', { name: 'resize b' })).style.height).toBe('')
  })

  it('keeps the height across remounts through the provided store', () => {
    const { rerender } = render(<Shell show />)
    drag(screen.getByRole('separator', { name: 'resize' }), 300, 40)
    rerender(<Shell show={false} />)
    expect(screen.queryByRole('separator')).toBeNull()
    rerender(<Shell show />)
    const handle = screen.getByRole('separator', { name: 'resize' })
    expect(handle.getAttribute('aria-valuenow')).toBe('240')
    expect(rootOf(handle).style.height).toBe('240px')
  })
})
