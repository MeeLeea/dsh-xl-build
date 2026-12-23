// @vitest-environment jsdom
/**
 * Interactive shape of the collapsible, drag-resizable preview windows: the
 * toggle discloses the payload, the peek line survives static markup, and the
 * resize strip answers pointer drags and Arrow/Home/End keys. The detail
 * splits into two cards — identity and artifacts left, previews right —
 * around a draggable seam.
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { zh, type XlBuildKey } from '../src/client/locales.ts'
import { NodeDetail } from '../src/client/panel/NodeDetail.tsx'
import { ResizeHandle } from '../src/client/panel/ResizeHandle.tsx'
import type { XlBuildNodeView } from '../src/client/wire.ts'

/** Translate stub resolving `{name}` params from the zh dictionary. */
const t = (key: XlBuildKey, params?: Record<string, unknown>): string =>
  zh[key].replace(/\{(\w+)\}/g, (_all, name: string) => String(params?.[name] ?? '{' + name + '}'))

afterEach(cleanup)

const node: XlBuildNodeView = {
  nodeId: 'designer',
  kind: 'agent',
  attempt: 1,
  status: 'completed',
  startedAt: 1,
  inputPreview: 'in first line\nin second line',
  inputTruncated: true,
  outputPreview: 'out first line\nout second line',
  outputTruncated: false,
  durationMs: 12,
  artifacts: [],
}

describe('preview windows', () => {
  it('render collapsed to a one-line peek and expand through the toggle', () => {
    const { container } = render(<NodeDetail node={node} t={t} />)
    const input = screen.getByRole('button', { name: t('previewToggle', { name: zh.detailInput }) })
    const output = screen.getByRole('button', { name: t('previewToggle', { name: zh.detailOutput }) })
    expect(input.getAttribute('aria-expanded')).toBe('false')
    // Collapsed windows show only the payload's first line.
    expect(container.textContent).toContain('in first line')
    expect(container.textContent).toContain('out first line')
    expect(container.textContent).not.toContain('in second line')
    expect(container.textContent).not.toContain('out second line')
    // The truncation mark travels with the collapsed input label.
    expect(input.textContent).toContain(zh.truncatedMark)
    expect(output.textContent).not.toContain(zh.truncatedMark)
    fireEvent.click(input)
    expect(input.getAttribute('aria-expanded')).toBe('true')
    expect(container.textContent).toContain('in second line')
    expect(container.textContent).not.toContain('out second line')
    fireEvent.click(output)
    expect(container.textContent).toContain('out second line')
    // Collapsing again hides the body.
    fireEvent.click(input)
    expect(input.getAttribute('aria-expanded')).toBe('false')
    expect(container.textContent).not.toContain('in second line')
  })

  it('resize the preview body through the drag strip', () => {
    render(<NodeDetail node={node} t={t} />)
    fireEvent.click(screen.getByRole('button', { name: t('previewToggle', { name: zh.detailInput }) }))
    const handle = screen.getByRole('separator', { name: t('previewResize', { name: zh.detailInput }) })
    expect(handle.getAttribute('aria-valuenow')).toBe('160')
    fireEvent.keyDown(handle, { key: 'ArrowUp' })
    expect(handle.getAttribute('aria-valuenow')).toBe('184')
    fireEvent.keyDown(handle, { key: 'End' })
    expect(handle.getAttribute('aria-valuenow')).toBe('640')
    fireEvent.keyDown(handle, { key: 'Home' })
    expect(handle.getAttribute('aria-valuenow')).toBe('60')
    // Pointer drag: 40px of downward movement grows the 60px window to 100px.
    fireEvent.pointerDown(handle, { pointerId: 1, button: 0, clientY: 300 })
    fireEvent.pointerMove(handle, { pointerId: 1, clientY: 340 })
    fireEvent.pointerUp(handle, { pointerId: 1 })
    expect(handle.getAttribute('aria-valuenow')).toBe('100')
  })

  it('split the detail into two cards around a draggable seam', () => {
    render(<NodeDetail node={node} t={t} />)
    const seam = screen.getByRole('separator', { name: t('detailSplitAria') })
    expect(seam.getAttribute('aria-orientation')).toBe('vertical')
    expect(seam.getAttribute('title')).toBe(t('detailSplitHint'))
    const row = seam.parentElement as HTMLElement
    const left = row.children[0] as HTMLElement
    expect(left.textContent).toContain('designer')
    expect(left.textContent).toContain(zh.detailKeyId)
    const right = row.children[2] as HTMLElement
    expect(right.textContent).toContain(zh.detailInput)
    expect(right.textContent).toContain(zh.detailOutput)
  })
})

describe('ResizeHandle', () => {
  it('clamps pointer drags to the bounds and ignores stray moves', () => {
    const onChange = vi.fn()
    render(<ResizeHandle ariaLabel="resize" value={200} min={100} max={300} onChange={onChange} />)
    const handle = screen.getByRole('separator', { name: 'resize' })
    // A move without a drag changes nothing.
    fireEvent.pointerMove(handle, { pointerId: 1, clientY: 999 })
    expect(onChange).not.toHaveBeenCalled()
    // 500px of drag clamps at the max bound.
    fireEvent.pointerDown(handle, { pointerId: 1, button: 0, clientY: 100 })
    // pointerdown (whose preventDefault suppresses implicit focus) grabs focus
    // itself, so Arrow keys keep working right after a mouse grab.
    expect(document.activeElement).toBe(handle)
    fireEvent.pointerMove(handle, { pointerId: 1, clientY: 600 })
    expect(onChange).toHaveBeenLastCalledWith(300)
    // A pointerup of another id does not end the drag.
    fireEvent.pointerUp(handle, { pointerId: 2 })
    fireEvent.pointerMove(handle, { pointerId: 1, clientY: 700 })
    expect(onChange).toHaveBeenLastCalledWith(300)
  })

  it('ignores non-primary pointer buttons and unknown keys', () => {
    const onChange = vi.fn()
    render(<ResizeHandle ariaLabel="resize" value={200} min={100} max={300} onChange={onChange} />)
    const handle = screen.getByRole('separator', { name: 'resize' })
    fireEvent.pointerDown(handle, { pointerId: 1, button: 2, clientY: 100 })
    fireEvent.pointerMove(handle, { pointerId: 1, clientY: 600 })
    expect(onChange).not.toHaveBeenCalled()
    fireEvent.keyDown(handle, { key: 'Enter' })
    expect(onChange).not.toHaveBeenCalled()
  })
})
