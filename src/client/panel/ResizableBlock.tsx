/**
 * A drag-resizable page block: the block's content in a framed scroll box
 * whose height the bottom resize strip controls. Every block on every page
 * is one of these — the run tables, the agent browser, the workflow list,
 * the node detail, the artifact board, the timeline blocks, and the two
 * topology windows — so the pages share one mechanism with the preview
 * windows.
 *
 * Until the user drags, a block sizes to its content, capped at its
 * `autoMaxHeight`: a short block stays short, a long one scrolls inside
 * instead of pushing the blocks below out of reach. A block with a
 * `defaultHeight` opens at that height instead. The first drag adopts the
 * height the block has on screen, so the strip never jumps, and from then
 * on the height is explicit. A double-click on the strip returns the block
 * to its opening height.
 *
 * Heights are layout preferences, not run state. The shell owns them
 * through `useBlockLayoutStore` and provides the store, so a block keeps
 * its height across tab switches, where every page unmounts; without a
 * provider the block keeps its height locally. The same store also
 * carries the runs page's card split — `CardSplit` reads it through
 * `useBlockLayout` the same way.
 *
 * A block with a `header` pins it above the scroll body — the runs table's
 * dropdown title bar. Pairing `header` with `collapsed` turns the block into
 * a dropdown window: collapsed, the frame keeps only the header row and the
 * stored height waits for the reopen.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode, Ref } from 'react'
import { ResizeHandle } from './ResizeHandle.tsx'
import css from './panel.module.css'

/** Inclusive height bounds of a block without bounds of its own, in px. */
const BLOCK_MIN_HEIGHT = 72
const BLOCK_MAX_HEIGHT = 1200
/** Content-sized cap of a block without a cap of its own: longer content scrolls inside. */
const BLOCK_AUTO_MAX_HEIGHT = 'min(400px, 42vh)'

/** Layout slots of one panel shell: heights and card splits, one entry per slot id. */
export interface BlockLayoutStore {
  /** The explicit height of one block in px; undefined while it keeps its opening height. */
  readonly heightOf: (id: string) => number | undefined
  /** Sets one block's explicit height, or clears it so the block returns to its opening height. */
  readonly setHeight: (id: string, height: number | undefined) => void
  /** The explicit left-card width of one split in percent; undefined while it keeps its half opening. */
  readonly splitOf: (id: string) => number | undefined
  /** Sets one split's explicit percent, or clears it so the split returns to half. */
  readonly setSplit: (id: string, percent: number | undefined) => void
}

/**
 * The panel shell's layout store: block heights and card splits.
 * @returns the store the shell provides to its pages.
 */
export function useBlockLayoutStore(): BlockLayoutStore {
  const [heights, setHeights] = useState<ReadonlyMap<string, number>>(() => new Map())
  const [splits, setSplits] = useState<ReadonlyMap<string, number>>(() => new Map())
  const heightOf = useCallback((id: string): number | undefined => heights.get(id), [heights])
  const setHeight = useCallback((id: string, height: number | undefined): void => {
    setHeights((previous) => {
      const next = new Map(previous)
      if (height === undefined) next.delete(id)
      else next.set(id, height)
      return next
    })
  }, [])
  const splitOf = useCallback((id: string): number | undefined => splits.get(id), [splits])
  const setSplit = useCallback((id: string, percent: number | undefined): void => {
    setSplits((previous) => {
      const next = new Map(previous)
      if (percent === undefined) next.delete(id)
      else next.set(id, percent)
      return next
    })
  }, [])
  return useMemo(() => ({ heightOf, setHeight, splitOf, setSplit }), [heightOf, setHeight, splitOf, setSplit])
}

const BlockLayoutContext = createContext<BlockLayoutStore | undefined>(undefined)

/**
 * The layout store the panel shell provides, or none outside a provider:
 * sibling layout consumers (the card split) read it without re-creating it.
 * @returns the store from context, or undefined for purely local layout state.
 */
export function useBlockLayout(): BlockLayoutStore | undefined {
  return useContext(BlockLayoutContext)
}

/**
 * Provide the shell's block height store to the pages below.
 * @param props - the store and the page tree that reads it.
 * @returns the context provider over the children.
 */
export function BlockLayoutProvider(props: { readonly store: BlockLayoutStore, readonly children: ReactNode }): ReactNode {
  return <BlockLayoutContext.Provider value={props.store}>{props.children}</BlockLayoutContext.Provider>
}

/** Props a page passes to one of its blocks. */
export interface ResizableBlockProps {
  /** Height slot of the block, stable across mounts and tab switches (e.g. 'runs.table'). */
  readonly id: string
  /** Localized accessible name of the resize strip. */
  readonly ariaLabel: string
  /** Localized tooltip of the strip: the drag gesture and its double-click reset. */
  readonly hint: string
  /** Opening height in px; a block without one opens sized to its content. */
  readonly defaultHeight?: number | undefined
  /** Inclusive height bounds in px; a block without them uses the shared block bounds. */
  readonly minHeight?: number | undefined
  readonly maxHeight?: number | undefined
  /** Content-sized cap while the block keeps its opening height, as a CSS length. */
  readonly autoMaxHeight?: string | undefined
  /** Classes of the framed root, e.g. the topology window's platform surface. */
  readonly className?: string | undefined
  /** Classes of the scroll box, e.g. its row layout or the graph scroll rules. */
  readonly bodyClassName?: string | undefined
  /** Ref to the scroll box: the topology zoom listens for wheel events there. */
  readonly bodyRef?: Ref<HTMLDivElement> | undefined
  /** Header row pinned above the scroll body: a dropdown window's title bar. */
  readonly header?: ReactNode | undefined
  /** Collapsed state: hides the scroll body and resize strip, leaving the header. */
  readonly collapsed?: boolean | undefined
  /** Id for the scroll body, so the header's aria-controls can point at it. */
  readonly bodyId?: string | undefined
  readonly children: ReactNode
}

/**
 * Render one resizable block.
 * @param props - the height slot, the strip's labels, and the content.
 * @returns the framed scroll box over its resize strip.
 */
export function ResizableBlock(props: ResizableBlockProps): ReactNode {
  const {
    id, ariaLabel, hint, defaultHeight, className, bodyClassName, bodyRef, children,
    header, collapsed = false, bodyId,
    minHeight = BLOCK_MIN_HEIGHT, maxHeight = BLOCK_MAX_HEIGHT, autoMaxHeight = BLOCK_AUTO_MAX_HEIGHT,
  } = props
  const store = useBlockLayout()
  const [localHeight, setLocalHeight] = useState<number | undefined>(undefined)
  const height = store === undefined ? localHeight : store.heightOf(id)
  // The local setter takes only the height; the store keys it by block id.
  const setHeight = useCallback((next: number | undefined): void => {
    if (store === undefined) setLocalHeight(next)
    else store.setHeight(id, next)
  }, [store, id])
  const rootRef = useRef<HTMLDivElement>(null)
  // The height a content-sized block has on screen, so the strip reports and
  // steps from what the user sees; it stays undefined where no observer exists.
  const [measured, setMeasured] = useState<number | undefined>(undefined)
  useEffect(() => {
    const element = rootRef.current
    if (height !== undefined || element === null || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => { setMeasured(element.getBoundingClientRect().height) })
    observer.observe(element)
    return () => { observer.disconnect() }
  }, [height])
  // A drag starts from the height on screen: a content-sized block carries
  // no height of its own, so reading the layout keeps the first move jump-free.
 const measure = useCallback(
    (): number => {
      const height = rootRef.current?.getBoundingClientRect().height
      // A host without layout (or a hidden block) reports 0; fall back rather
      // than start the drag from nothing.
      return height !== undefined && height > 0 ? height : defaultHeight ?? minHeight
    },
    [defaultHeight, minHeight],
  )
  const shown = height
    ?? (measured === undefined ? undefined : Math.min(maxHeight, Math.max(minHeight, measured)))
    ?? defaultHeight
    ?? minHeight
  const root = [css.block, className].filter(Boolean).join(' ')
  const body = [css.blockBody, bodyClassName].filter(Boolean).join(' ')
  // A collapsed window shows only its header: the frame returns to its
  // content height and the stored height waits for the reopen.
  const style = collapsed ? { height: 'auto' } : height === undefined ? { maxHeight: autoMaxHeight } : { height }
  return (
    <div ref={rootRef} className={root} style={style}>
      {header}
      {!collapsed && (
        <>
          <div id={bodyId} ref={bodyRef} className={body}>{children}</div>
          <ResizeHandle
            ariaLabel={ariaLabel}
            title={hint}
            value={shown}
            min={minHeight}
            max={maxHeight}
            measure={measure}
            onChange={setHeight}
            onReset={() => { setHeight(undefined) }}
          />
        </>
      )}
    </div>
  )
}
