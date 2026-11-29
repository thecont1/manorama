import { useRef, useState } from 'hono/jsx'
import type { EventAssetImage, EventAssetRequest } from '../../../packages/core/event-clustering'

/**
 * The lease-window engine shared by every viewer that opens scan members.
 *
 * Scan-member originals are scarce on every platform for different reasons:
 * desktop leases pin file descriptors in the shell, mobile leases are real
 * byte copies in the container. No viewer may hold more than a small moving
 * window of them, and no viewer gets to forget that releasing is its own
 * job — a lease held open after the user has moved on is a resource the
 * shell cannot reclaim on some platforms and must evict blindly on others.
 *
 * The engine's contract:
 *  - `requestWindow(index)` hydrates viewer originals around a position,
 *    keeping a ±4 window and releasing whatever scrolls out of it.
 *  - thumbnails are NOT part of this map — they ride the per-cell lazy
 *    loader (`useEventAssetThumbnail`), because a filmstrip of originals
 *    is exactly the leak the window exists to prevent.
 *  - `close()` is the teardown: in-flight requests cancel generation-wise,
 *    and the client's own close runs exactly once. Callers own their
 *    overlay chrome; the engine owns the leases.
 */

export type EventAssetPhoto = EventAssetImage & { src: string | null }

/** The small lease surface every scan-member viewer needs. Desktop and
 *  mobile clients both already satisfy it; the structural type keeps the
 *  engine platform-free while the shells keep their own transport rules. */
export type EventAssetClient = {
  images(request: EventAssetRequest): Promise<EventAssetPhoto[]>
  reveal?(id: string): Promise<unknown>
  release?(urls: string[]): Promise<unknown>
  close(): unknown
}

export type EventAssetWindow = {
  /** Viewer-original leases currently held, keyed by member id. Absent ids
   *  have never been requested in the live generation; entries whose state
   *  is not `ready` carry the honest availability answer. */
  photos: Readonly<Record<string, EventAssetPhoto>>
  /** Synchronous read of the same map, for seams the render pass cannot
   *  reach — the metadata reader runs outside the state cycle. */
  photoFor(id: string): EventAssetPhoto | undefined
  /** True while a batch is in flight. */
  busy: boolean
  /** Hydrate the viewer originals around `index`: the position itself, one
   *  neighbour each side for the swipe that is probably next, within a
   *  retained ±4 window. No-op when everything in range is already held. */
  requestWindow(index: number): Promise<void>
  /** Forget entries whose bytes changed underneath a ready lease — the
   *  raw dump's one write (rotation) is exactly that act. The next
   *  requestWindow then re-asks the shell instead of deduping against the
   *  stale ready state. */
  invalidate(ids: readonly string[]): void
  /** Mark one batch as failed, truthfully, so the stage can offer the
   *  retry rather than spin forever on a shell that already said no. */
  // Retry re-runs requestWindow; there is no separate reset because the
  // failed entries are exactly what the next request replaces.
  /** Release every lease the window holds and cancel in-flight work. The
   *  viewer's overlay close calls this exactly once; it is idempotent. */
  closeWindow(): void
}

/** Release what can be released. Desktop clients implement no release —
 *  their leases are shell-reaped tokens — so the missing method is a
 *  no-op rather than an error. */
export const releaseEventAssetPhotos = (client: EventAssetClient, items: readonly EventAssetPhoto[]) => {
  const urls = items.flatMap((item) => item.url ? [item.url] : [])
  if (urls.length && client.release) void client.release(urls).catch(() => {})
}

export const useEventAssetWindow = (
  client: EventAssetClient,
  itemIds: readonly string[],
): EventAssetWindow & {
  /** Internal live-generation guard exposed for the viewers' own async
   *  seams: work started in one generation must never land in the next. */
  isLive(): boolean
} => {
  const [photos, setPhotos] = useState<Record<string, EventAssetPhoto>>({})
  const photosRef = useRef<Record<string, EventAssetPhoto>>({})
  const [busy, setBusy] = useState(false)
  const live = useRef(true)
  const generation = useRef(0)
  const closed = useRef(false)

  const isLive = () => live.current && !closed.current

  const requestWindow = async (index: number) => {
    if (!itemIds.length) return
    const start = Math.max(0, index - 1)
    const ids = itemIds.slice(start, Math.min(itemIds.length, index + 2))
    const missing = ids.filter((id) => photosRef.current[id]?.state !== 'ready')
    // Nothing to fetch is nothing superseded: the generation only advances
    // when a fetch actually starts, or a no-op call would stale the token
    // an in-flight request is about to answer against.
    if (!missing.length) return
    const token = ++generation.current
    setBusy(true)
    try {
      const items = await client.images({ ids: missing, purpose: 'viewer' })
      if (!isLive() || generation.current !== token) {
        releaseEventAssetPhotos(client, items)
        return
      }
      const merged = { ...photosRef.current }
      for (const item of items) merged[item.id] = item
      // Viewer originals are the expensive lease. Keep a small moving window;
      // thumbnails have their own transport and are not part of this map.
      const keep = new Set(itemIds.slice(Math.max(0, index - 4), Math.min(itemIds.length, index + 5)))
      const dropped: EventAssetPhoto[] = []
      for (const [id, item] of Object.entries(merged)) {
        if (!keep.has(id)) {
          dropped.push(item)
          delete merged[id]
        }
      }
      photosRef.current = merged
      releaseEventAssetPhotos(client, dropped)
      setPhotos(merged)
    } catch {
      if (isLive() && generation.current === token) {
        const failed = { ...photosRef.current }
        for (const id of missing) failed[id] = { id, url: null, src: null, width: 0, height: 0, state: 'failed' }
        photosRef.current = failed
        setPhotos(failed)
      }
    } finally {
      if (isLive() && generation.current === token) setBusy(false)
    }
  }

  const invalidate = (ids: readonly string[]) => {
    if (!ids.length) return
    const next = { ...photosRef.current }
    let changed = false
    for (const id of ids) {
      if (id in next) { delete next[id]; changed = true }
    }
    if (!changed) return
    photosRef.current = next
    setPhotos(next)
  }

  const closeWindow = () => {
    if (closed.current) return
    closed.current = true
    live.current = false
    generation.current++
    // No per-photo release here: the URLs may still be painted while the
    // close animates, and the client's own close is the bulk teardown —
    // mobile releases every lease it owns there, desktop's tokens are
    // shell-reaped. Anything more eager would flash broken frames for
    // the sake of a symmetry the platforms do not need.
    void client.close()
  }

  return {
    photos,
    invalidate,
    photoFor: (id) => photosRef.current[id],
    busy,
    requestWindow,
    closeWindow,
    isLive,
  }
}
