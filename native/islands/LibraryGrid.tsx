import { useLayoutEffect, useRef } from 'hono/jsx'
import type { Child } from 'hono/jsx/dom'
import { deviceImageDpr } from '../../packages/core/image-staging'
import { layoutWall, wallAspect, wallOptionsFor } from '../../packages/core/photo-wall'

const place = (element: HTMLElement, name: string, value: string) => {
  if (element.style.getPropertyValue(name) !== value) element.style.setProperty(name, value)
}

/** Hangs each section as a wall of justified rows. Geometry comes from the
 *  manifest dimensions each card already carries and the measured pane, so
 *  it is settled before any cover decodes and never changes when one does.
 *  The tiles stay in feed order in the DOM; only their boxes are placed.
 *  Without a measurable pane the list keeps the stylesheet's plain grid.
 *  `paneHeight` is passed only where the gallery pane scrolls inside a fold
 *  region of its own. */
export const NativeLibraryGrid = ({ children, id, paneHeight }: { children?: Child; id?: string; paneHeight?: number }) => {
  const listRef = useRef<HTMLUListElement>(null)
  const paneHeightRef = useRef(paneHeight)
  paneHeightRef.current = paneHeight
  const hang = () => {
    const list = listRef.current
    if (!list) return
    const tiles = Array.from(list.children) as HTMLElement[]
    const size = String(tiles.length)
    for (const [index, tile] of tiles.entries()) {
      const position = String(index + 1)
      if (tile.dataset.posinset === position && tile.dataset.setsize === size) continue
      tile.dataset.posinset = position
      tile.dataset.setsize = size
      tile.setAttribute('aria-posinset', position)
      tile.setAttribute('aria-setsize', size)
    }
    const width = list.getBoundingClientRect().width
    const wall = layoutWall(
      tiles.map((tile) => {
        const card = tile.querySelector<HTMLElement>('[data-cover-width][data-cover-height]')
        return wallAspect(card?.dataset.coverWidth, card?.dataset.coverHeight)
      }),
      width,
      wallOptionsFor(width, deviceImageDpr(typeof window === 'undefined' ? 1 : window.devicePixelRatio), paneHeightRef.current),
    )
    if (!wall) {
      delete list.dataset.wall
      list.style.removeProperty('--wall-height')
      return
    }
    for (const [index, tile] of tiles.entries()) {
      const box = wall.boxes[index]
      place(tile, '--wall-x', `${box.x}px`)
      place(tile, '--wall-y', `${box.y}px`)
      place(tile, '--wall-w', `${box.width}px`)
      place(tile, '--wall-h', `${box.height}px`)
    }
    place(list, '--wall-height', `${wall.height}px`)
    const rows = String(wall.rows)
    if (list.dataset.wall !== rows) list.dataset.wall = rows
  }
  useLayoutEffect(hang, [children, paneHeight])
  useLayoutEffect(() => {
    const list = listRef.current
    if (!list || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(hang)
    observer.observe(list)
    return () => observer.disconnect()
  }, [])
  return <ul ref={listRef} id={id} class="native-gallery-list native-library-grid">{children}</ul>
}
