import { useEffect, useRef } from 'hono/jsx'
import type { RefObject } from 'hono/jsx'
import type { Child } from 'hono/jsx/dom'
import { deviceImageDpr } from '../../packages/core/image-staging'
import {
  LIBRARY_MASONRY_COLUMNS,
  LIBRARY_MASONRY_GAP,
  LIBRARY_PHONE_GRID_MAX_WIDTH,
  LIBRARY_PANORAMA_ASPECT,
  placeLibraryMasonry,
  type LibraryMasonryInput,
} from '../lib/library-masonry'
import { LIBRARY_AD_BREAK_CLEARANCE, LIBRARY_AD_SLOT_HEIGHT } from '../lib/library-ad-breaks'

/** The compact card's phone chrome is the one-line 44px title row plus its
 *  small top gap. Real Chrome is measured once layout exists; this fallback
 *  only keeps non-layout DOMs deterministic. */
const FALLBACK_TILE_CHROME = 48
const MIN_TILE_ACTIVATION_HEIGHT = 44

const measuredChromeHeight = (card: HTMLElement): number => {
  const cardHeight = card.getBoundingClientRect().height
  const coverHeight = card.querySelector<HTMLElement>('.native-library-cover')?.getBoundingClientRect().height ?? 0
  return cardHeight > 0 && coverHeight > 0 ? Math.max(0, cardHeight - coverHeight) : 0
}

/** Measure one grid item without ever letting the bitmap's box exceed its
 *  honest CSS-pixel size. The cover dimensions in the data attributes are
 *  manifest pixels; dividing by DPR is the same ceiling RailCell applies
 *  after decode, so a small source floats inside its column instead of
 *  being upscaled to fill it. */
const masonryInputFor = (
  item: HTMLElement,
  contentWidth: number,
  columnWidth: number,
  dpr: number,
): LibraryMasonryInput => {
  if (item.hasAttribute('data-library-ad-break')) {
    // The item itself stretches to whatever grid rows the last pass gave it;
    // measuring it would grow the break by one row quantum on every layout.
    // Its aside remains intrinsic, and the 24px clearances live in padding.
    const slotHeight = item.querySelector<HTMLElement>('.native-account-ad')?.getBoundingClientRect().height ?? 0
    return {
      height: slotHeight > 0 ? slotHeight + LIBRARY_AD_BREAK_CLEARANCE * 2 : LIBRARY_AD_SLOT_HEIGHT,
      fullSpan: true,
    }
  }
  const card = item.querySelector<HTMLElement>('.native-library-compact-card') ?? item
  const sourceWidth = Number(card.dataset.coverWidth)
  const sourceHeight = Number(card.dataset.coverHeight)
  if (!(sourceWidth > 0) || !(sourceHeight > 0)) {
    return { height: card.getBoundingClientRect().height || item.getBoundingClientRect().height || 1 }
  }
  const aspect = sourceWidth / sourceHeight
  const tileWidth = aspect >= LIBRARY_PANORAMA_ASPECT ? contentWidth : columnWidth
  const honestWidth = Math.max(1, sourceWidth / dpr)
  const renderWidth = Math.max(1, Math.min(tileWidth, honestWidth))
  const coverHeight = Math.max(MIN_TILE_ACTIVATION_HEIGHT, renderWidth / aspect)
  return {
    aspect,
    height: coverHeight + (measuredChromeHeight(card) || FALLBACK_TILE_CHROME),
  }
}

/** Applies the phone-only masonry to one native Library grid. The container
 *  query owns the same ≤560px breakpoint in CSS; this hook measures the
 *  grid's own width rather than the viewport so narrow Duo panes follow the
 *  same rule. Above the breakpoint every inline placement is removed and the
 *  pre-existing two/three-column rules are byte-for-byte in charge. */
const useLibraryMasonry = (listRef: RefObject<HTMLUListElement | null>) => {
  useEffect(() => {
    const list = listRef.current
    if (!list?.isConnected || typeof window === 'undefined') return

    const clear = () => {
      delete list.dataset.masonry
      list.style.removeProperty('--native-library-cols')
      for (const item of Array.from(list.children)) {
        if (!(item instanceof HTMLElement)) continue
        item.style.removeProperty('grid-column')
        item.style.removeProperty('grid-row')
      }
    }

    const layout = () => {
      const width = list.getBoundingClientRect().width
      const items = Array.from(list.children).filter((item): item is HTMLElement => item instanceof HTMLElement)
      const tileCount = items.filter((item) => !item.hasAttribute('data-library-ad-break')).length
      let tileIndex = 0
      for (const item of items) {
        if (item.hasAttribute('data-library-ad-break')) {
          delete item.dataset.posinset
          delete item.dataset.setsize
          item.removeAttribute('aria-posinset')
          item.removeAttribute('aria-setsize')
          continue
        }
        tileIndex += 1
        const position = String(tileIndex)
        const size = String(tileCount)
        item.dataset.posinset = position
        item.dataset.setsize = size
        item.setAttribute('aria-posinset', position)
        item.setAttribute('aria-setsize', size)
      }
      if (!(width > 0) || width > LIBRARY_PHONE_GRID_MAX_WIDTH) {
        clear()
        return
      }
      const columns = LIBRARY_MASONRY_COLUMNS
      const gap = LIBRARY_MASONRY_GAP
      const columnWidth = Math.max(1, (width - gap * (columns - 1)) / columns)
      const dpr = deviceImageDpr(window.devicePixelRatio)
      const placements = placeLibraryMasonry(
        items.map((item) => masonryInputFor(item, width, columnWidth, dpr)),
        columns,
        gap,
      )
      list.style.setProperty('--native-library-cols', String(columns))
      items.forEach((item, index) => {
        const placement = placements[index]!
        item.style.gridColumn = placement.columnSpan === columns ? '1 / -1' : `${placement.column} / span 1`
        item.style.gridRow = `${placement.rowStart} / span ${placement.span}`
      })
      list.dataset.masonry = 'on'
    }

    let frame = 0
    const schedule = () => {
      if (frame) return
      const run = () => {
        frame = 0
        layout()
      }
      frame = typeof window.requestAnimationFrame === 'function'
        ? window.requestAnimationFrame(run)
        : window.setTimeout(run, 0)
    }

    const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule)
    resize?.observe(list)
    // Pinning, refreshing or unhiding can change the tiles under the same
    // <ul>. Those writes do not resize it, so placement also follows child
    // and manifest-aspect mutations; this hook's own data/style writes are
    // outside the filter and cannot feed back into the observer.
    const mutations = typeof MutationObserver === 'undefined' ? null : new MutationObserver(schedule)
    mutations?.observe(list, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-cover-width', 'data-cover-height'],
    })
    // Decode can lower a cover beneath its honest-pixel ceiling without a
    // React render. `load` does not bubble; capture on the list still sees it.
    list.addEventListener('load', schedule, true)
    schedule()

    return () => {
      if (frame) {
        if (typeof window.cancelAnimationFrame === 'function') window.cancelAnimationFrame(frame)
        else window.clearTimeout(frame)
      }
      resize?.disconnect()
      mutations?.disconnect()
      list.removeEventListener('load', schedule, true)
    }
  }, [])
}

/** The shared native Library cover grid. Keeping the hook inside the list
 *  component means every home section — Cloud, Saved-on-device and Hidden —
 *  gets the same phone masonry without hooks in conditional render paths. */
export const NativeLibraryGrid = ({ children, id }: { children?: Child; id?: string }) => {
  const listRef = useRef<HTMLUListElement>(null)
  useLibraryMasonry(listRef)
  return <ul ref={listRef} id={id} class="native-gallery-list native-library-grid">{children}</ul>
}
