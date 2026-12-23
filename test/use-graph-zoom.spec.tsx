// @vitest-environment jsdom
/** Ctrl+wheel zoom of the graph scroll container: the exponential factor, plain-wheel pass-through, and the inclusive bounds. */
import type { ReactNode } from 'react'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useGraphZoom } from '../src/client/panel/useGraphZoom.ts'

/** Minimal harness mounting the hook on a scroll container around an svg. */
function ZoomHarness(props: { zoom: number, onZoomChange: (next: number) => void }): ReactNode {
  const ref = useGraphZoom(props.zoom, props.onZoomChange)
  return <div ref={ref}><svg /></div>
}

afterEach(cleanup)

describe('useGraphZoom', () => {
  it('zooms on Ctrl+wheel by the exponential factor', () => {
    const onZoomChange = vi.fn<(next: number) => void>()
    const { container } = render(<ZoomHarness zoom={1} onZoomChange={onZoomChange} />)
    const node = container.firstElementChild
    if (node === null) throw new Error('missing harness node')
    fireEvent.wheel(node, { ctrlKey: true, deltaY: -40 })
    expect(onZoomChange).toHaveBeenCalledTimes(1)
    expect(onZoomChange.mock.calls[0]?.[0]).toBeCloseTo(Math.exp(0.4), 12)
  })

  it('leaves the plain wheel alone', () => {
    const onZoomChange = vi.fn<(next: number) => void>()
    const { container } = render(<ZoomHarness zoom={1} onZoomChange={onZoomChange} />)
    const node = container.firstElementChild
    if (node === null) throw new Error('missing harness node')
    fireEvent.wheel(node, { deltaY: -40 })
    fireEvent.wheel(node, { shiftKey: true, deltaY: 40 })
    expect(onZoomChange).not.toHaveBeenCalled()
  })

  it('clamps at the inclusive bounds without publishing a same-scale call', () => {
    const onMax = vi.fn<(next: number) => void>()
    const max = render(<ZoomHarness zoom={4} onZoomChange={onMax} />)
    const maxNode = max.container.firstElementChild
    if (maxNode === null) throw new Error('missing harness node')
    fireEvent.wheel(maxNode, { ctrlKey: true, deltaY: -40 })
    expect(onMax).not.toHaveBeenCalled()
    cleanup()
    const onMin = vi.fn<(next: number) => void>()
    const min = render(<ZoomHarness zoom={0.25} onZoomChange={onMin} />)
    const minNode = min.container.firstElementChild
    if (minNode === null) throw new Error('missing harness node')
    fireEvent.wheel(minNode, { ctrlKey: true, deltaY: 40 })
    expect(onMin).not.toHaveBeenCalled()
  })
})
