import { useEffect, useRef, useState } from 'hono/jsx'
import type { EventAssetDimensions } from '../../../packages/core/event-clustering'
import type { EventAssetClient, EventAssetPhoto } from './asset-window'

const GUESSED_WIDTH = 1200
const GUESSED_HEIGHT = 800

/**
 * One filmstrip cell over the lease transport. The thumbnail arrives lazily —
 * an IntersectionObserver arms the request only when the cell scrolls near,
 * because a picker of three hundred frames must cost three hundred lease
 * round-trips only for the rows anyone actually looks at. Never upscale:
 * the bitmap floats at its intrinsic size inside the aspect box (invariant
 * 13 applies to thumbnails exactly as it applies to the stage).
 *
 * Cells are purely navigational everywhere — the curation matrix keeps the
 * production picker's clean cells and marking lives in the strip viewer,
 * while a referenced gallery's membership was fixed at creation.
 */
export function EventAssetPickerPhoto({ id, active, client, scanDimensions, onOpen }: {
  id: string
  active: boolean
  client: EventAssetClient
  scanDimensions: Readonly<Record<string, EventAssetDimensions>>
  onOpen: () => void
}) {
  const [photo, setPhoto] = useState<EventAssetPhoto | null>(null)
  const ref = useRef<HTMLSpanElement | null>(null)
  useEffect(() => {
    let alive = true
    let requested = false
    const load = () => {
      if (requested) return
      requested = true
      void client.images({ ids: [id], purpose: 'thumbnail', maxPixelSize: 512 })
        .then(([item]) => { if (alive) setPhoto(item) })
        .catch(() => {})
    }
    const observer = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) { load(); observer?.disconnect() }
    }, { rootMargin: '240px' })
    if (observer && ref.current) observer.observe(ref.current)
    else load()
    return () => { alive = false; observer?.disconnect() }
  }, [id, client])
  const dims = photo && photo.width > 0 && photo.height > 0
    ? { width: photo.width, height: photo.height }
    : scanDimensions[id] ?? { width: GUESSED_WIDTH, height: GUESSED_HEIGHT }
  const dpr = typeof window === 'undefined' ? 1 : Math.max(1, window.devicePixelRatio || 1)
  return <span ref={ref} class={`viewer-filmstrip-item event-curation-cell${active ? ' is-active' : ''}`}
    style={{ aspectRatio: `${dims.width} / ${dims.height}` }}>
    <button type="button" class="event-curation-open" aria-label={active ? 'Current photograph' : 'Inspect photograph'}
      aria-current={active ? 'true' : 'false'} onClick={onOpen}>
      {photo?.src ? <img src={photo.src} alt="" loading="lazy" width={photo.width} height={photo.height}
        class={photo.src ? 'is-loaded' : ''}
        style={{ maxInlineSize: `min(100%, ${photo.width / dpr}px)`, maxBlockSize: `min(100%, ${photo.height / dpr}px)` }} />
        : <span class="event-curation-placeholder" aria-hidden="true" />}
    </button>
  </span>
}
