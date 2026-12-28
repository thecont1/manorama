import { useEffect, useRef, useState } from 'hono/jsx'
import type { EventAssetDimensions } from '../../../packages/core/event-clustering'
import { wallTile } from '../ui/PhotoWall'
import { PhotoChoices, type Explore } from './PhotoChoices'
import { Bookmark } from './GalleryMarks'
import { stackChoices, type StackEditor, type StackGesture } from './StackControls'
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
export function EventAssetPickerPhoto({ id, active, client, scanDimensions, onOpen, marked, onToggleMark, onRotate, rotateBusy, explore, gesture, stackEditor, frameCount = 1, maxPixelSize = 512 }: {
  gesture?: StackGesture
  stackEditor?: StackEditor
  frameCount?: number
  explore?: Explore
  id: string
  active: boolean
  client: EventAssetClient
  scanDimensions: Readonly<Record<string, EventAssetDimensions>>
  onOpen: () => void
  /** The cell stays purely navigational where membership is fixed — a
   *  referenced gallery passes neither prop and renders no actions. Where
   *  the camera roll is gathering a gallery, the mark sits one hover away
   *  instead of a drill-in deep. */
  marked?: boolean
  onToggleMark?: () => void
  /** A clockwise quarter-turn of the original — the raw dump's one write.
   *  Absent where the shell cannot answer it, exactly as the mark is absent
   *  where membership is fixed. */
  onRotate?: () => void
  rotateBusy?: boolean
  /** A wall hung at a larger size asks for enough pixels to fill it. */
  maxPixelSize?: number
}) {
  const [photo, setPhoto] = useState<EventAssetPhoto | null>(null)
  const ref = useRef<HTMLSpanElement | null>(null)
  useEffect(() => {
    let alive = true
    let requested = false
    const load = () => {
      if (requested) return
      requested = true
      void client.images({ ids: [id], purpose: 'thumbnail', maxPixelSize })
        .then(([item]) => { if (alive) setPhoto(item) })
        .catch(() => {})
    }
    const observer = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) { load(); observer?.disconnect() }
    }, { rootMargin: '240px' })
    if (observer && ref.current) observer.observe(ref.current)
    else load()
    return () => { alive = false; observer?.disconnect() }
  }, [id, client, maxPixelSize])
  const dims = photo && photo.width > 0 && photo.height > 0
    ? { width: photo.width, height: photo.height }
    : scanDimensions[id] ?? { width: GUESSED_WIDTH, height: GUESSED_HEIGHT }
  const dpr = typeof window === 'undefined' ? 1 : Math.max(1, window.devicePixelRatio || 1)
  return <span ref={ref} class={`viewer-filmstrip-item event-curation-cell${active ? ' is-active' : ''}`}
    {...wallTile(dims.width, dims.height)}
    style={`aspect-ratio: ${dims.width} / ${dims.height}`}>
    <button type="button" class="event-curation-open" aria-label={active ? 'Current photograph' : 'Inspect photograph'}
      aria-current={active ? 'true' : 'false'} {...(gesture ? gesture(id,onOpen) : {onClick:onOpen})}>
      {photo?.src ? <img src={photo.src} draggable={gesture ? false : undefined} alt="" loading="lazy" width={photo.width} height={photo.height}
        class={photo.src ? 'is-loaded' : ''}
        style={{ maxInlineSize: `min(100%, ${photo.width / dpr}px)`, maxBlockSize: `min(100%, ${photo.height / dpr}px)` }} />
        : <span class="event-curation-placeholder" aria-hidden="true" />}
    </button>
    {frameCount > 1 ? <span class="roll-label"><strong>{frameCount} frames</strong></span> : null}
    {explore ? <PhotoChoices id={id} extra={stackChoices(stackEditor,id)} explore={explore}/> : null}
    {onToggleMark || onRotate ? <span class="event-cell-actions">
      {onRotate ? <button type="button" class="event-cell-action"
        aria-label="Rotate photograph clockwise" title="Rotate photograph clockwise"
        disabled={rotateBusy}
        onClick={(event: MouseEvent) => { event.stopPropagation(); onRotate() }}>
        <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
          <path d="M8 2a6 6 0 1 1-6 6" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
          <path d="M8 5V1L5 3z" fill="currentColor" stroke="currentColor" stroke-width="1" stroke-linejoin="round" />
        </svg>
      </button> : null}
      {onToggleMark ? <Bookmark marked={!!marked} toggle={onToggleMark} styleClass="event-cell-action"
        label={marked ? 'Unmark this photograph' : 'Mark this photograph'} /> : null}
    </span> : null}
  </span>
}
