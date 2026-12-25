import type { GallerySummary } from '../../app/lib/gallery-repository'
import { acquireEncryptedDisplay, MissingDisplayKey } from '../../app/lib/encrypted-display'
import { reportCoverCounts } from './library-metrics'
import { probeImageDimensions } from '../../packages/core/image-dims'
import { cacheFillRegistry } from './cache-fill'
import { gridPreviewSrcFor, mimeTypeForItem, railCoverIdentityFor, railPreviewSrcFor, type LibraryMediaLoader } from './library-media'
import { MAX_COVER_BYTES, readLibraryRecord, writeLibraryRecord, type LibraryVault } from './library-record'
import { coverEntryId } from './thumbs'
import { startCoverWarmup, type CoverWarmupCell, type CoverWarmupOptions } from './library-cover-warmup'

type Image = GallerySummary['images'][number]
type CoverInput = Pick<Image, 'id' | 'src' | 'media' | 'contentVersion'> & {
  poster?: { src: string }
  variants?: readonly { src: string; media?: Image['media'] }[]
}

export const libraryIdentityFor = (image: CoverInput) => {
  const stamp = railCoverIdentityFor(image, gridPreviewSrcFor(image))
  return stamp ? JSON.stringify([image.id, stamp, image.contentVersion, image.variants?.[0]?.media]) : undefined
}

// Never request an encrypted original in the background. In particular,
// MEGA without a preview handle interprets even a preview call as original.
export async function acquirePreview(image: Image, galleryId: string | undefined, signal: AbortSignal,
  acquire = acquireEncryptedDisplay, request = fetch): Promise<Uint8Array | undefined> {
  const variant = image.variants?.[0]
  const reference = variant?.media
  const read = async (url: string) => {
    const response = await request(url, { signal })
    if (!response.ok || !response.body || Number(response.headers.get('content-length')) > MAX_COVER_BYTES) {
      await response.body?.cancel()
      return
    }
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        chunks.push(value)
        total += value.length
        if (total > MAX_COVER_BYTES || signal.aborted) { await reader.cancel(); return }
      }
      const bytes = new Uint8Array(total)
      let offset = 0
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length }
      return bytes
    } finally {
      reader.releaseLock()
      for (const chunk of chunks) chunk.fill(0)
    }
  }
  if (image.media?.kind === 'encrypted' || reference?.kind === 'encrypted') {
    if (!galleryId || reference?.kind !== 'encrypted' || (reference.provider === 'mega' && !reference.previewId)) return
    const lease = await acquire(galleryId, reference, true)
    try {
      if (!signal.aborted && lease.url.startsWith('blob:')) return await read(lease.url)
    } finally { lease.release() }
    return
  }
  const remote = gridPreviewSrcFor(image)
  if (!remote || !variant && !('poster' in image) && !/\/api\/(dropbox|drive)\/thumbnail\?/.test(remote)) return
  const bytes = await read(remote)
  if (!bytes || !remote.includes('/api/dropbox/thumbnail?')) return bytes
  const dims = probeImageDimensions(bytes)
  if (!dims || Math.max(dims.width, dims.height) > 384) return bytes
  const larger = await read(railPreviewSrcFor(image)).catch(() => undefined)
  const size = larger && probeImageDimensions(larger)
  if (larger && size && size.width * size.height > dims.width * dims.height) {
    bytes.fill(0)
    return larger
  }
  larger?.fill(0)
  return bytes
}

// The account list is the durable work list, not a one-shot attempt bit.
// Rebuild it on discovery; after a pass retry only unresolved rows.
export function reconcileLibrary(vault: LibraryVault, loader: LibraryMediaLoader,
  galleries: readonly GallerySummary[], ids: Record<string, string>,
  options: Pick<CoverWarmupOptions, 'metered' | 'yieldControl'> = {}) {
  const pending = new Map<CoverWarmupCell, { image: Image; serverId?: string }>()
  for (const gallery of galleries) {
    const galleryId = ids[gallery.slug]
    const image = gallery.images.find(item => !item.hidden)
    if (!galleryId || !image) continue
    const identity = libraryIdentityFor(image)
    if (!identity) continue
    pending.set({ galleryId, identity, entryId: coverEntryId(image.id, 'grid'),
      remote: 'library', mimeType: mimeTypeForItem({ ...image, filename: image.filename ?? '' }) }, { image, serverId: gallery.id })
  }
  const controller = new AbortController()
  const results = new Map<CoverWarmupCell, string>()
  const total = pending.size
  const report = (cell: CoverWarmupCell, state: string) => {
    if (signal.aborted) return
    results.set(cell, state)
    const counts: Record<string, number> = { total, pending: pending.size }
    for (const key of results.values()) counts[key] = (counts[key] ?? 0) + 1
    reportCoverCounts(counts)
  }
  const { signal } = controller
  const initial = vault.epoch()
  let timer: ReturnType<typeof setTimeout> | undefined
  let paused = false
  let backoff = 15000
  let run: ReturnType<typeof startCoverWarmup> | undefined
  const start = () => {
    if (run || signal.aborted || !pending.size) return
    clearTimeout(timer)
    run = startCoverWarmup([...pending.keys()], {
      ...options,
      waitForIdle: () => loader.whenIdle(),
      online: () => navigator.onLine !== false,
      async ensureCover(cell) {
        const work = pending.get(cell)
        if (!work || !cell.identity || signal.aborted) return
        const since = vault.epoch()
        if (since.clear !== initial.clear) { controller.abort(); return }
        const src = gridPreviewSrcFor(work.image)
        const provider = work.image.media?.kind === 'encrypted' ? 'encrypted'
          : /\/api\/(drive|dropbox|icloud|gphotos)\//.exec(src)?.[1] ?? 'other'
        const hit = await readLibraryRecord(vault, cell.galleryId, cell.identity)
        if (hit) {
          const dims = probeImageDimensions(hit)
          hit.fill(0)
          pending.delete(cell)
          report(cell, provider + (dims && Math.max(dims.width, dims.height) < 400 ? ':small' : ':ready'))
          return
        }
        if (signal.aborted) return
        let bytes: Uint8Array | undefined
        try { bytes = await acquirePreview(work.image, work.serverId, signal) }
        catch (error) {
          report(cell, provider + (error instanceof MissingDisplayKey ? ':noKey' : ':failed'))
          return
        }
        if (!bytes) { report(cell, provider + ':noPreview'); return }
        try {
          const dims = probeImageDimensions(bytes)
          if (signal.aborted || !dims) { report(cell, provider + ':invalid'); return }
          await writeLibraryRecord(vault, cell.galleryId, cell.identity, bytes, since)
          if (signal.aborted) return
          pending.delete(cell)
          report(cell, provider + (Math.max(dims.width, dims.height) < 400 ? ':small' : ':ready'))
          loader.refreshCover(cell.galleryId)
          cacheFillRegistry.publish({ galleryId: cell.galleryId, item: {
            id: work.image.id, entryId: cell.entryId, mimeType: cell.mimeType, index: 0,
          } })
        } finally { bytes.fill(0) }
      },
    })
    if (paused) run.pause()
    void run.finished.then(() => {
      run = undefined
      if (signal.aborted || !pending.size) return
      timer = setTimeout(start, backoff)
      backoff = Math.min(backoff * 2, 300000)
    })
  }
  window.addEventListener('online', start)
  window.addEventListener('focus', start)
  start()
  return {
    pause() { paused = true; run?.pause() },
    resume() { paused = false; run?.resume() },
    cancel() {
      controller.abort()
      clearTimeout(timer)
      run?.cancel()
      window.removeEventListener('online', start)
      window.removeEventListener('focus', start)
    },
  }
}
