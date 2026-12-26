import { useLayoutEffect, useRef } from 'hono/jsx'
import type { Child } from 'hono/jsx/dom'
import { deviceImageDpr } from '../../../packages/core/image-staging'
import { layoutWall, pickerWallOptions, wallAspect } from '../../../packages/core/photo-wall'

const DEFAULT_ROW_DVH = 12

const place = (element: HTMLElement, name: string, value: string) => {
  if (element.style.getPropertyValue(name) !== value) element.style.setProperty(name, value)
}

/** The proportions a tile hangs at, read back by the wall that holds it. */
export const wallTile = (width: number, height: number) => ({ 'data-wall-aspect': String(wallAspect(width, height)) })

/** Hangs a gallery's photographs as the Library's wall. Each direct child is
 *  one tile and spreads `wallTile(width, height)`; tiles stay in source order
 *  in the DOM and only their boxes are placed. The row height it aims for is
 *  the picker's `--picker-item-h`, so the size slider re-hangs the wall as it
 *  is dragged without a render. Until the pane can be measured the
 *  stylesheet's plain wrapping rows stand in. */
export const PhotoWall = ({ children, class: className = '', role }: { children?: Child; class?: string; role?: 'list' }) => {
  const ref = useRef<HTMLDivElement>(null)
  const watchPickerRef = useRef<((picker: Element) => void) | null>(null)
  const hang = () => {
    const track = ref.current
    if (!track) return
    const tiles = Array.from(track.children) as HTMLElement[]
    const width = track.getBoundingClientRect().width
    if (!(width > 0)) {
      delete track.dataset.wall
      return
    }
    const picker = track.closest('.viewer-filmstrip')
    if (picker) watchPickerRef.current?.(picker)
    const rowDvh = parseFloat(getComputedStyle(track).getPropertyValue('--picker-item-h')) || DEFAULT_ROW_DVH
    const wall = layoutWall(
      tiles.map((tile) => Number(tile.dataset.wallAspect) || 1),
      width,
      pickerWallOptions(width, window.innerHeight * rowDvh / 100, deviceImageDpr(window.devicePixelRatio)),
    )
    if (!wall) {
      delete track.dataset.wall
      return
    }
    for (const [index, tile] of tiles.entries()) {
      const box = wall.boxes[index]!
      place(tile, '--wall-x', `${box.x}px`)
      place(tile, '--wall-y', `${box.y}px`)
      place(tile, '--wall-w', `${box.width}px`)
      place(tile, '--wall-h', `${box.height}px`)
    }
    place(track, '--wall-height', `${wall.height}px`)
    const rows = String(wall.rows)
    if (track.dataset.wall !== rows) track.dataset.wall = rows
  }
  useLayoutEffect(hang, [children])
  useLayoutEffect(() => {
    const track = ref.current
    if (!track) return
    // The renderer runs this effect before the wall joins the page. A
    // microtask lands after it has and before anything can see or press an
    // unplaced tile.
    if (!track.isConnected) queueMicrotask(hang)
    // A thumbnail with fewer pixels than its tile is told its own size, so
    // it floats rather than being enlarged. A vector stand-in has no pixels
    // to run out of.
    const measure = (image: HTMLImageElement) => {
      if (!image.naturalWidth || image.currentSrc.startsWith('data:image/svg')) return
      place(image, '--bitmap-w', `${image.naturalWidth}px`)
      place(image, '--bitmap-h', `${image.naturalHeight}px`)
    }
    const onLoad = (event: Event) => {
      if ((event.target as Element).tagName === 'IMG') measure(event.target as HTMLImageElement)
    }
    track.addEventListener('load', onLoad, true)
    for (const image of track.querySelectorAll('img')) if (image.complete) measure(image)
    const resized = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(hang)
    resized?.observe(track)
    // A tile may learn its true proportions only when its bytes arrive, and
    // the slider writes its size straight onto the picker.
    const changed = typeof MutationObserver === 'undefined' ? null : new MutationObserver(hang)
    changed?.observe(track, { childList: true, subtree: true, attributeFilter: ['data-wall-aspect'] })
    // For the same reason the picker around it is found by the first
    // measurement that has a width.
    watchPickerRef.current = (picker) => {
      watchPickerRef.current = null
      changed?.observe(picker, { attributeFilter: ['style'] })
    }
    window.addEventListener('resize', hang)
    return () => {
      track.removeEventListener('load', onLoad, true)
      resized?.disconnect()
      changed?.disconnect()
      window.removeEventListener('resize', hang)
    }
  }, [])
  return <div ref={ref} class={`photo-wall ${className}`.trim()} role={role}>{children}</div>
}
