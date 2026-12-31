import { useEffect, useRef, useState } from 'hono/jsx'
import { createPortal } from 'hono/jsx/dom'
import type { EventClusteringClient, EventPhoto } from '../lib/event-clustering'
import { GallerySelection } from '../../app/components/events/GalleryMarks'

function Print({ id, client, offset }: { id: string; client: EventClusteringClient; offset: number }) {
  const [photo, setPhoto] = useState<EventPhoto | null>(null)
  useEffect(() => {
    let live = true
    const load = (retry: boolean) => {
      void client.images({ ids: [id], purpose: 'thumbnail', maxPixelSize: 512 }).then(([item]) => {
        if (live) setPhoto(item ?? null)
      }).catch(() => {
        // Closing a viewer retires its generation, including in-flight thumbnails.
        if (live && retry) load(false)
      })
    }
    load(true)
    return () => { live = false }
  }, [client, id])
  const scale = Math.max(1, window.devicePixelRatio || 1)
  return <span class="basket-print" style={{ transform: `translateX(${offset * 23}px) rotate(${offset * 9}deg)` }}>
    {photo?.src && photo.width && photo.height ? <img alt="" draggable={false} src={photo.src}
      style={{maxInlineSize: `min(118px, ${photo.width / scale}px)`,maxBlockSize: `min(calc(var(--fan-h) * .66), ${photo.height / scale}px)`}} /> : null}
  </span>
}

export function GalleryBasket({ ids, client, review, clear, create }: {
  ids: ReadonlySet<string>; client: EventClusteringClient; review: () => void; clear: () => void; create: () => void
}) {
  const [rail, setRail] = useState<HTMLElement | null>(null)
  useEffect(() => { setRail(document.getElementById('roll-basket')) }, [])
  // Arrival order describes the handful in the rail, not the gallery's
  // source order. Never request a thumbnail for every mark in a large set.
  const last = [...ids].slice(-4)
  return <>
    {rail ? createPortal(<section class="gallery-basket" aria-label="Gallery basket">
      <button type="button" class="basket-review" onClick={review}
        aria-label={`Review ${ids.size} marked ${ids.size === 1 ? 'photograph' : 'photographs'}`}>
        <span class="basket-fan" aria-hidden="true">
          {last.map((id,i) => <Print key={id} client={client} id={id} offset={i - (last.length - 1)/2} />)}
        </span>
        <span aria-live="polite">Basket ({ids.size})</span>
      </button>
      <div class="basket-actions">
        <button type="button" class="admin-button" onClick={clear}>Clear</button>
        <button type="button" class="admin-button admin-button--solid" onClick={create}>Create gallery</button>
      </div>
    </section>,rail) : null}
    <GallerySelection count={ids.size} review={review} clear={clear} create={create} />
  </>
}

// Intercept the shortcut before the button opens a group or the stage
// toggles its chrome. A click on an exposed neighbour in Strip must use
// the actual frame under the pointer, not the current position.
export function useBasketShortcut(toggle: (id: string) => void) {
  const ref = useRef<HTMLElement | null>(null)
  const action = useRef(toggle)
  action.current = toggle
  useEffect(() => {
    const root = ref.current
    if (!root) return
    // The viewer normally captures the pointer for panning. Reserve just
    // a Command-click before capture can retarget it to the whole stage.
    let held: { id: string; pointer: number; x: number; y: number } | null = null
    let handled = false
    const down = (e: PointerEvent) => {
      held = null
      handled = false
      if (!e.metaKey || e.button !== 0) return
      const target = e.target as HTMLElement
      const stage = target.closest('[data-stage]')
      if (!stage || target.closest('button, a, input, video')) return
      const frame = target.closest<HTMLElement>('[data-image-id]') ??
        stage.querySelector<HTMLElement>('.viewer-frame[aria-current="true"]')
      if (!frame?.dataset.imageId) return
      held = { id: frame.dataset.imageId, pointer: e.pointerId, x: e.clientX, y: e.clientY }
      e.stopPropagation()
    }
    const up = (e: PointerEvent) => {
      if (!held || held.pointer !== e.pointerId) return
      const start = held
      held = null
      handled = true
      e.stopPropagation()
      if (e.type === 'pointerup' && Math.hypot(e.clientX - start.x, e.clientY - start.y) < 6)
        action.current(start.id)
    }
    const pick = (e: MouseEvent) => {
      if (!e.metaKey || e.button !== 0 || e.defaultPrevented) return
      const target = e.target as HTMLElement
      if (handled && target.closest('[data-stage]')) {
        e.preventDefault()
        e.stopPropagation()
        return
      }
      const tile = target.closest('.roll-open, .event-card-open, .event-curation-open')
      const mark = tile?.parentElement?.querySelector<HTMLButtonElement>('.roll-bookmark, .event-cell-action[aria-pressed]')
      const frame = target.closest<HTMLElement>('[data-stage] [data-image-id]')?.dataset.imageId
      if (!mark && !frame) return
      e.stopPropagation()
      e.preventDefault()
      if (mark) mark.click()
      else if (frame) action.current(frame)
    }
    root.addEventListener('pointerdown', down, true)
    root.addEventListener('pointerup', up, true)
    root.addEventListener('pointercancel', up, true)
    root.addEventListener('click', pick, true)
    return () => {
      root.removeEventListener('pointerdown', down, true)
      root.removeEventListener('pointerup', up, true)
      root.removeEventListener('pointercancel', up, true)
      root.removeEventListener('click', pick, true)
    }
  }, [])
  return ref
}
