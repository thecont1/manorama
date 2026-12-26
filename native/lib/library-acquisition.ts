import type { GallerySummary } from '../../app/lib/gallery-repository'
import { acquireEncryptedDisplay, MissingDisplayKey } from '../../app/lib/encrypted-display'
import { reportCoverCounts } from './library-metrics'
import { probeImageDimensions } from '../../packages/core/image-dims'
import { cacheFillRegistry } from './cache-fill'
import { gridPreviewSrcFor, mimeTypeForItem, railCoverIdentityFor, railPreviewSrcFor, type LibraryMediaLoader } from './library-media'
import { libraryScope } from './vault'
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

// CloudKit names derivatives by field, while legacy streams bind each
// rendition to an opaque checksum. Never invent a checksum, substitute
// resOriginalRes or use a video's src in place of a poster.
export function iCloudCoverCandidates(image: Image): string[] {
  const thumb = image.variants?.[0]?.src
  if (!thumb || 'poster' in image || image.media?.kind === 'encrypted' ||
      image.variants?.[0]?.media?.kind === 'encrypted') return []
  const base = 'https://relative.invalid'
  try {
    const url = new URL(thumb, base)
    if (url.pathname !== '/api/icloud/image' || !url.searchParams.get('album') ||
        !url.searchParams.get('photo') || !url.searchParams.get('c')) return []
    if (url.searchParams.get('v') === 'ck') {
      if (url.searchParams.get('c') !== 'resJPEGThumbRes') return []
      return ['resJPEGMedRes', 'resJPEGLargeRes'].map(field => {
        url.searchParams.set('c', field)
        return thumb.startsWith('/') && !thumb.startsWith('//') ? url.pathname + url.search : url.href
      })
    }
    const display = new URL(image.src, base)
    if (image.fidelity === 'original' || url.searchParams.has('v') || display.searchParams.has('v') ||
        display.origin !== url.origin || display.pathname !== url.pathname ||
        !display.searchParams.get('c') || display.searchParams.get('c') === url.searchParams.get('c') ||
        ['album', 'photo'].some(key => display.searchParams.get(key) !== url.searchParams.get(key))) return []
    return [image.src]
  } catch { return [] }
}

// Cover the long edge of a two-column phone tile, including high-DPR
// displays. The smaller rendition remains usable offline during the fetch.
const coverTarget = 768
const smallCover = 384

/** Larger copies worth one attempt over a cover already held. Dropbox can
 *  answer a first request with its smallest thumbnail, so a small one is asked
 *  for again, unless the photograph itself is no bigger. */
export function coverUpgradeCandidates(image: Image, existingEdge: number): string[] {
  if (existingEdge >= coverTarget) return []
  const larger = iCloudCoverCandidates(image)
  if (larger.length || !existingEdge || existingEdge > smallCover || image.media?.kind === 'encrypted' ||
      image.variants?.[0]?.media?.kind === 'encrypted' ||
      image.width && image.height && Math.max(image.width, image.height) <= existingEdge) return larger
  const src = railPreviewSrcFor(image)
  return src.includes('/api/dropbox/thumbnail?') ? [src] : []
}

// Never request an encrypted original in the background. In particular,
// MEGA without a preview handle interprets even a preview call as original.
export async function acquirePreview(image: Image, galleryId: string | undefined, signal: AbortSignal,
  acquire = acquireEncryptedDisplay, request = fetch, existingEdge = 0): Promise<Uint8Array | undefined> {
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
  for (const candidate of coverUpgradeCandidates(image, existingEdge)) {
    if (signal.aborted) return
    const preview = await read(candidate).catch(() => undefined)
    if (!preview) continue
    const dims = probeImageDimensions(preview)
    if (dims && Math.max(dims.width, dims.height) > Math.max(existingEdge, variant?.width ?? 0)) {
      // A valid JPEG header alone cannot prove that a transfer completed.
      // Decode offscreen before replacing an already usable cover.
      try {
        if (typeof createImageBitmap === 'function') {
          const bitmap = await createImageBitmap(new Blob([preview.slice().buffer]))
          bitmap.close()
        }
        return preview
      } catch { /* try the next derivative */ }
    }
    preview.fill(0)
  }
  if (existingEdge || signal.aborted) return
  const bytes = await read(remote)
  if (!bytes || !remote.includes('/api/dropbox/thumbnail?')) return bytes
  const dims = probeImageDimensions(bytes)
  if (!dims || Math.max(dims.width, dims.height) > smallCover) return bytes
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
        // A gallery removed since these rows were read keeps no cover. The
        // rest go on; the next account list brings its own fresh rows.
        if (vault.clearedSince?.(libraryScope(cell.galleryId), initial)) {
          pending.delete(cell)
          report(cell, 'removed')
          return
        }
        const src = gridPreviewSrcFor(work.image)
        const provider = work.image.media?.kind === 'encrypted' ? 'encrypted'
          : /\/api\/(drive|dropbox|icloud|gphotos)\//.exec(src)?.[1] ?? 'other'
        const hit = await readLibraryRecord(vault, cell.galleryId, cell.identity)
        let existingEdge = 0
        if (hit) {
          const dims = probeImageDimensions(hit)
          hit.fill(0)
          existingEdge = dims ? Math.max(dims.width, dims.height) : 0
          if (!coverUpgradeCandidates(work.image, existingEdge).length) {
            pending.delete(cell)
            report(cell, provider + (existingEdge < 400 ? ':small' : ':ready'))
            return
          }
        }
        if (signal.aborted) return
        let bytes: Uint8Array | undefined
        try { bytes = await acquirePreview(work.image, work.serverId, signal, acquireEncryptedDisplay, fetch, existingEdge) }
        catch (error) {
          report(cell, provider + (error instanceof MissingDisplayKey ? ':noKey' : ':failed'))
          return
        }
        if (!bytes) {
          // Don't poll a provider for a missing rendition on a timer. Keep the
          // existing photograph and reconsider it at the next discovery.
          if (existingEdge) pending.delete(cell)
          report(cell, provider + (existingEdge ? ':small' : ':noPreview'))
          return
        }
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
