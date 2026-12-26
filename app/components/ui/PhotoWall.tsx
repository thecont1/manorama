import { useLayoutEffect, useRef } from 'hono/jsx'
import type { Child } from 'hono/jsx/dom'
import { deviceImageDpr } from '../../../packages/core/image-staging'
import { largerRenditions } from '../../../packages/core/thumbnail-rendition'
import { layoutWall, pickerWallOptions, wallAspect } from '../../../packages/core/photo-wall'

const DEFAULT_ROW_DVH = 12

const place = (element: HTMLElement, name: string, value: string) => {
  if (element.style.getPropertyValue(name) !== value) element.style.setProperty(name, value)
}

const MAX_LARGER_READS = 4
const LARGER_ATTEMPTS = 3
const LARGER_RETRY_MS = 2000

const SHARPEN_MS = 280

const stillMotion = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false

/** Replaces a small picture with its larger copy without the tile ever going
 *  blank. An image given a new address drops what it was showing until the new
 *  bytes are decoded, so the decoded copy is laid over it first, comes up in
 *  place, and leaves once the picture underneath has caught up. */
const revealLarger = async (shown: HTMLImageElement, larger: HTMLImageElement, next: string) => {
  const small = shown.src
  // It may still be fading in from its own arrival.
  await Promise.all((shown.getAnimations?.() ?? []).map((animation) => animation.finished.catch(() => undefined)))
  // A dimmed photograph would show through its own copy.
  const covered = getComputedStyle(shown).opacity === '1'
  if (covered) {
    larger.className = shown.className
    larger.dataset.arrived = ''
    larger.alt = ''
    larger.draggable = false
    larger.setAttribute('aria-hidden', 'true')
    larger.style.setProperty('--bitmap-w', `${larger.naturalWidth}px`)
    larger.style.setProperty('--bitmap-h', `${larger.naturalHeight}px`)
    larger.style.pointerEvents = 'none'
    shown.parentNode?.insertBefore(larger, shown.nextSibling)
    if (!stillMotion()) await larger.animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: SHARPEN_MS, easing: 'ease-out' }).finished.catch(() => undefined)
  }
  // The renderer may have given the tile another photograph meanwhile.
  if (shown.isConnected && shown.src === small) {
    shown.src = next
    await shown.decode?.().catch(() => { if (!shown.naturalWidth) shown.src = small })
    // One frame for the decoded picture to paint before it is uncovered.
    await new Promise((resolve) => setTimeout(resolve, 34))
  }
  larger.remove()
}

/** The proportions a tile hangs at, read back by the wall that holds it.
 *  `thumb` is the provider's own thumbnail URL, which the wall uses to ask
 *  for a larger copy when the tile paints more pixels than it has; `still` is
 *  the photograph's source, for the providers whose next size up is that. */
export const wallTile = (width: number, height: number, thumb?: string, still?: string) => ({
  'data-wall-aspect': String(wallAspect(width, height)),
  'data-wall-height': String(height),
  'data-wall-thumb': thumb && !/^(?:data|blob):/.test(thumb) ? thumb : undefined,
  'data-wall-still': still || undefined,
})

/** Hangs a gallery's photographs as the Library's wall. Each direct child is
 *  one tile and spreads `wallTile(width, height)`; tiles stay in source order
 *  in the DOM and only their boxes are placed. The row height it aims for is
 *  the picker's `--picker-item-h`, so the size slider re-hangs the wall as it
 *  is dragged without a render. Until the pane can be measured the
 *  stylesheet's plain wrapping rows stand in. */
export const PhotoWall = ({ children, class: className = '', role }: { children?: Child; class?: string; role?: 'list' }) => {
  const ref = useRef<HTMLDivElement>(null)
  const watchPickerRef = useRef<((picker: Element) => void) | null>(null)
  const settledRef = useRef<(() => void) | null>(null)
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
    settledRef.current?.()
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
    // Only tiles on screen ask for more, a few at a time, and the small
    // picture stays up until a larger one has arrived. Each answer is judged
    // by its own pixels and remembered, so a refused size is asked for once.
    // A request that fails outright may only have been hurried, and is tried
    // again after a pause before the small picture is left to stand.
    const onScreen = new Set<HTMLElement>()
    const reading = new Set<HTMLElement>()
    const revealing = new Set<HTMLElement>()
    const widths = new Map<string, number>()
    const failures = new Map<string, number>()
    const retries = new Set<ReturnType<typeof setTimeout>>()
    const sweep = () => { for (const tile of onScreen) sharpen(tile) }
    let live = true
    const sharpen = (tile: HTMLElement) => {
      const thumb = tile.dataset.wallThumb
      const image = tile.querySelector('img')
      if (!live || !thumb || !image?.complete || !image.naturalWidth || reading.has(tile) || revealing.has(tile) || reading.size >= MAX_LARGER_READS) return
      const dpr = deviceImageDpr(window.devicePixelRatio)
      const need = { width: tile.offsetWidth * dpr, height: tile.offsetHeight * dpr }
      if (image.naturalWidth * 1.1 >= need.width || image.naturalHeight * 1.1 >= need.height) return
      const next = largerRenditions(thumb, tile.dataset.wallStill, need, Number(tile.dataset.wallHeight) || Infinity)
        .find((src) => (widths.get(src) ?? Infinity) > image.naturalWidth)
      if (!next) return
      reading.add(tile)
      const larger = new Image()
      const settled = (width: number) => {
        reading.delete(tile)
        widths.set(next, width)
        if (!live) return
        const shown = tile.querySelector('img')
        if (shown && tile.dataset.wallThumb === thumb && width > shown.naturalWidth) {
          revealing.add(tile)
          void revealLarger(shown, larger, next).then(() => {
            revealing.delete(tile)
            sharpen(tile)
          })
        }
        sweep()
      }
      larger.onload = () => {
        const { naturalWidth } = larger
        void (larger.decode?.() ?? Promise.resolve()).catch(() => undefined).then(() => settled(naturalWidth))
      }
      larger.onerror = () => {
        const failed = (failures.get(next) ?? 0) + 1
        failures.set(next, failed)
        if (failed < LARGER_ATTEMPTS && live) {
          const retry = setTimeout(() => {
            retries.delete(retry)
            widths.delete(next)
            sweep()
          }, LARGER_RETRY_MS * failed)
          retries.add(retry)
        }
        settled(0)
      }
      larger.src = next
    }
    const sight = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver((entries) => {
      for (const entry of entries) {
        const tile = entry.target as HTMLElement
        if (!entry.isIntersecting) onScreen.delete(tile)
        else {
          onScreen.add(tile)
          sharpen(tile)
        }
      }
    })
    let settling: ReturnType<typeof setTimeout> | undefined
    const settle = () => {
      if (!sight) return
      for (const tile of Array.from(track.children)) sight.observe(tile)
      // The slider re-hangs the wall many times a second; the sizes it only
      // passes through are not worth asking for.
      clearTimeout(settling)
      settling = setTimeout(sweep, 200)
    }
    settledRef.current = settle
    settle()
    const onLoad = (event: Event) => {
      const image = event.target as HTMLImageElement
      if (image.tagName !== 'IMG') return
      measure(image)
      // The stylesheet holds a photograph back until this, then brings it up
      // out of its tile. A fade started here instead would come after the
      // first painted frame, and read as a flash.
      image.dataset.arrived = ''
      for (const tile of onScreen) if (tile.contains(image)) sharpen(tile)
    }
    track.addEventListener('load', onLoad, true)
    for (const image of track.querySelectorAll('img')) if (image.complete) {
      measure(image)
      if (image.naturalWidth) image.dataset.arrived = ''
    }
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
      live = false
      settledRef.current = null
      clearTimeout(settling)
      for (const retry of retries) clearTimeout(retry)
      sight?.disconnect()
      track.removeEventListener('load', onLoad, true)
      resized?.disconnect()
      changed?.disconnect()
      window.removeEventListener('resize', hang)
    }
  }, [])
  return <div ref={ref} class={`photo-wall ${className}`.trim()} role={role}>{children}</div>
}
