import { useLayoutEffect, useRef } from 'hono/jsx'
import type { Child } from 'hono/jsx/dom'

/** CSS owns row-major placement. Keep sequence metadata independent of
 *  decode, aspect ratio and viewport changes. */
export const NativeLibraryGrid = ({ children, id }: { children?: Child; id?: string }) => {
  const listRef = useRef<HTMLUListElement>(null)
  useLayoutEffect(() => {
    const items = listRef.current?.children
    if (!items) return
    const size = String(items.length)
    for (const [index, item] of Array.from(items).entries()) {
      const tile = item as HTMLElement
      const position = String(index + 1)
      if (tile.dataset.posinset === position && tile.dataset.setsize === size) continue
      tile.dataset.posinset = position
      tile.dataset.setsize = size
      tile.setAttribute('aria-posinset', position)
      tile.setAttribute('aria-setsize', size)
    }
  }, [children])
  return <ul ref={listRef} id={id} class="native-gallery-list native-library-grid">{children}</ul>
}
