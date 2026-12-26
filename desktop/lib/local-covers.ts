import { enqueueHeicObjectUrl, isHeicFilename } from '../../app/lib/heic'
import { coverSourceEntryId } from '../../native/lib/thumbs'
import { readLibraryRecord, writeLibraryRecord, type LibraryVault } from '../../native/lib/library-record'

/**
 * Vaulted covers for local galleries.
 *
 * A local gallery's bytes live in the owner's folder — but the folder can
 * be away: an external drive unplugged, a card ejected. Without a vaulted
 * cover the Library's compact tile is a hole exactly when the owner most
 * needs to recognise the gallery. The cover is derived once — while the
 * source is attached — encrypted into the vault like a cloud cover, and
 * painted from then on whether or not the source is in reach.
 *
 * Boundaries, matching the cloud cover contract:
 * - A cover is display cache, never the gallery. `isCoverEntryId` keeps it
 *   out of completeness accounting; the headroom gate in the store keeps it
 *   from ever evicting a kept gallery's bytes.
 * - One cover per gallery, keyed `cover:gallery` inside a per-record vault
 *   scope, so the entry id is computable from the record id alone — the
 *   offline surface can find it without knowing anything about items.
 * - The stamp names the cover ITEM the bytes were derived from. A reorder
 *   or rescan that changes the first visible item reads as a miss and
 *   re-derives. A file edited in place under the same name does NOT — the
 *   cover is a recognition aid, not a byte-fidelity promise, and no scan
 *   metadata exists to cheaply prove content identity. That is the honest,
 *   documented limit of the cache.
 * - Never upscale during derivation (invariant 13): a small original
 *   yields a small cover.
 */

export const LOCAL_COVER_ENTRY_ID = 'cover:gallery'
export const LOCAL_COVER_GALLERY_PREFIX = 'local-cover:'
export const LOCAL_COVER_MAX_EDGE_PX = 1024
export const LOCAL_COVER_JPEG_QUALITY = 0.85

export const localCoverGalleryId = (recordId: string): string =>
  `${LOCAL_COVER_GALLERY_PREFIX}${recordId}`

export const isLocalCoverGalleryId = (galleryId: string): boolean =>
  galleryId.startsWith(LOCAL_COVER_GALLERY_PREFIX)

export const localCoverIdentity = (itemId: string): string => `local-item:${itemId}`

/** The frame the derived cover occupies: the source shrunk so its long
 *  edge fits `maxEdge`, never enlarged, never fractional. */
export const coverTargetSize = (
  width: number,
  height: number,
  maxEdge: number = LOCAL_COVER_MAX_EDGE_PX,
): { width: number; height: number } => {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new Error('Invalid source dimensions')
  }
  const scale = Math.min(1, maxEdge / Math.max(width, height))
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  }
}

const mimeTypeForName = (name: string): string => {
  const dot = name.lastIndexOf('.')
  const ext = dot < 0 ? '' : name.slice(dot).toLowerCase()
  switch (ext) {
    case '.png': return 'image/png'
    case '.webp': return 'image/webp'
    case '.avif': return 'image/avif'
    case '.heic': case '.heif': return 'image/heic'
    default: return 'image/jpeg'
  }
}

/** The browser seam — isolated so the orchestration is testable without a
 *  DOM and the decode cost story is readable in one place. */
export type LocalCoverDeriver = (input: {
  bytes?: Uint8Array
  assetUrl: string
  name: string
  maxEdge?: number
}) => Promise<{ bytes: Uint8Array; width: number; height: number } | null>

/** Serialized derivation: one decode at a time. A library of local
 *  originals can mean 50 MB files — concurrent full decodes are how a
 *  cover feature becomes a memory problem. Misses do not queue a retry;
 *  the session attempt-set in the store already dedupes. */
let deriveChain: Promise<unknown> = Promise.resolve()

const serialized = <T>(job: () => Promise<T>): Promise<T> => {
  const run = deriveChain.then(job, job)
  deriveChain = run.catch(() => undefined)
  return run
}

const canvasEncode = (
  source: CanvasImageSource,
  width: number,
  height: number,
  targetWidth: number,
  targetHeight: number,
): Promise<Uint8Array | null> =>
  new Promise((resolve) => {
    try {
      const canvas = document.createElement('canvas')
      canvas.width = targetWidth
      canvas.height = targetHeight
      const context = canvas.getContext('2d')
      if (!context) { resolve(null); return }
      context.drawImage(source, 0, 0, width, height, 0, 0, targetWidth, targetHeight)
      canvas.toBlob((blob) => {
        if (!blob) { resolve(null); return }
        void blob.arrayBuffer().then((buffer) => resolve(new Uint8Array(buffer)), () => resolve(null))
      }, 'image/jpeg', LOCAL_COVER_JPEG_QUALITY)
    } catch {
      resolve(null)
    }
  })

/** Derive a preview-grade JPEG from a browser-decodable original. The
 *  resize options are a memory optimisation where the engine honors them
 *  (decode-time downscaling); engines that ignore them decode full-size
 *  and the canvas scale still produces honest dimensions. EXIF rotation
 *  is applied by the bitmap decode, so the cover matches what the owner
 *  sees in the viewer. */
const deriveFromDecodable = async (
  bytes: Uint8Array,
  mimeType: string,
  maxEdge: number,
): Promise<{ bytes: Uint8Array; width: number; height: number } | null> => {
  if (typeof createImageBitmap !== 'function' || typeof document === 'undefined') return null
  try {
    // Copy: the blob must own its bytes — a pooled caller buffer must not
    // be neutered beneath the decode, and we wipe ours when done.
    const owned = new Uint8Array(bytes)
    const blob = new Blob([owned], { type: mimeType })
    const bitmap = await createImageBitmap(blob).catch(() => null)
    owned.fill(0)
    if (!bitmap) return null
    try {
      const target = coverTargetSize(bitmap.width, bitmap.height, maxEdge)
      const derived = await canvasEncode(bitmap, bitmap.width, bitmap.height, target.width, target.height)
      if (!derived) return null
      return { bytes: derived, width: target.width, height: target.height }
    } finally {
      bitmap.close()
    }
  } catch {
    return null
  }
}

/** The HEIC path reuses the stage's libheif queue — the same downscaled
 *  JPEG the viewer already pays to produce, extracted as bytes for the
 *  vault instead of painted and dropped. */
const deriveFromHeic = async (
  assetUrl: string,
  maxEdge: number,
): Promise<{ bytes: Uint8Array; width: number; height: number } | null> => {
  const objectUrl = await enqueueHeicObjectUrl(assetUrl, maxEdge)
  if (!objectUrl) return null
  try {
    const response = await fetch(objectUrl).catch(() => null)
    if (!response?.ok) return null
    const bytes = new Uint8Array(await response.arrayBuffer())
    if (bytes.length === 0) return null
    // The libheif rendition is already honestly bounded; its dimensions
    // are read back rather than assumed.
    const probe = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' })).catch(() => null)
    if (!probe) { bytes.fill(0); return null }
    const dims = { width: probe.width, height: probe.height }
    probe.close()
    return { bytes, ...dims }
  } finally {
    URL.revokeObjectURL(objectUrl)
  }
}

/** The unsynchronized core. Callers composing derivation into a larger
 *  serialized operation (the vault write's read–derive–wipe) use this so
 *  the queue is acquired exactly once — a job that re-enqueued onto the
 *  chain it already holds could never run. */
const deriveLocalCoverCore: LocalCoverDeriver = ({ bytes, assetUrl, name, maxEdge = LOCAL_COVER_MAX_EDGE_PX }) => {
  if (isHeicFilename(name)) return deriveFromHeic(assetUrl, maxEdge)
  if (!bytes || bytes.length === 0) return Promise.resolve(null)
  return deriveFromDecodable(bytes, mimeTypeForName(name), maxEdge)
}

/** The production deriver. `bytes` is required for browser-decodable
 *  originals and unread for HEIC, which decodes through the asset URL. */
export const deriveLocalCover: LocalCoverDeriver = (input) =>
  serialized(() => deriveLocalCoverCore(input))

export type LocalCoverStore = {
  libraryVault?: LibraryVault
  ensureCoverBytes?(options: {
    galleryId: string
    entryId: string
    load: () => Promise<Uint8Array | null>
    mimeType: string
    itemId?: string
    identity?: string
    signal?: AbortSignal
  }): Promise<void>
  readThumbnail(galleryId: string, entryId: string, options?: { readOnly?: boolean }): Promise<Uint8Array | undefined>
}

/** Vault the gallery's cover if the store does not already hold a current
 *  one. All dedupe — in-flight, per-session, across sessions via the stamp
 *  — lives in the store's cover machinery; this composes it. The load
 *  wipes the source bytes whether or not derivation succeeds. */
export const vaultLocalCover = async (options: {
  store: LocalCoverStore
  recordId: string
  item: { id: string; name: string }
  /** The item's resolved filesystem path — the caller owns reference-record
   *  resolution; this module never interprets record shapes. */
  path: string
  assetUrl: string
  readBytes?: (path: string) => Promise<Uint8Array>
  derive?: LocalCoverDeriver
  /** The Vault's epoch when the caller's own work began, for a caller that
   *  waits on something else before it gets here. */
  since?: ReturnType<LibraryVault['epoch']>
}): Promise<void> => {
  const { store, recordId, item, path, assetUrl } = options
  if (!store.ensureCoverBytes || !recordId || !item.id) return
  const readBytes = options.readBytes
  const derive = options.derive ?? deriveLocalCoverCore
  const started = options.since
  const ensure: NonNullable<LocalCoverStore['ensureCoverBytes']> = async options => {
    const vault = store.libraryVault
    if (!vault || !options.identity) return store.ensureCoverBytes!(options)
    const since = started ?? vault.epoch()
    const hit = await readLibraryRecord(vault, options.galleryId, options.identity)
    if (hit) { hit.fill(0); return }
    const bytes = await options.load()
    if (!bytes) return
    try {
      await writeLibraryRecord(vault, options.galleryId, options.identity, bytes, since)
    } finally { bytes.fill(0) }
  }
  await ensure({
    galleryId: localCoverGalleryId(recordId),
    entryId: LOCAL_COVER_ENTRY_ID,
    itemId: item.id,
    identity: localCoverIdentity(item.id),
    mimeType: 'image/jpeg',
    load: () => serialized(async () => {
      // The queue covers the COMPLETE read–derive–wipe: the original's own
      // bytes are the memory cost the serialization exists to bound, so a
      // read outside it would admit exactly the concurrent 50 MB decodes
      // the chain forbids. Derivation uses the unsynchronized core — the
      // job already holds the queue.
      const heic = isHeicFilename(item.name)
      let sourceBytes: Uint8Array | undefined
      try {
        if (!heic) {
          if (!readBytes) return null
          sourceBytes = await readBytes(path).catch(() => undefined)
          if (!sourceBytes || sourceBytes.length === 0) return null
        }
        const derived = await derive({ bytes: sourceBytes, assetUrl, name: item.name })
        if (!derived) return null
        return derived.bytes
      } finally {
        sourceBytes?.fill(0)
      }
    }),
  })
}

/** Read the vaulted cover bytes for the gallery's CURRENT cover item —
 *  undefined when nothing is vaulted or the stamp names another item (a
 *  reorder or rescan changed the cover since derivation). The probe is
 *  read-only: a paint must never rewrite the vault index, and covers are
 *  the vault's intended eviction fodder — untouched entries yield first,
 *  ahead of any kept gallery's bytes. */
export const probeLocalCover = async (options: {
  store: Pick<LocalCoverStore, 'readThumbnail' | 'libraryVault'> & {
    readThumbnail(galleryId: string, entryId: string, options?: { readOnly?: boolean }): Promise<Uint8Array | undefined>
  }
  recordId: string
  itemId: string
}): Promise<Uint8Array | undefined> => {
  const { store, recordId, itemId } = options
  const galleryId = localCoverGalleryId(recordId)
  if (store.libraryVault) {
    const current = await readLibraryRecord(store.libraryVault, galleryId, localCoverIdentity(itemId)).catch(() => undefined)
    if (current) return current
  }
  const [bytes, stamp] = await Promise.all([
    store.readThumbnail(galleryId, LOCAL_COVER_ENTRY_ID, { readOnly: true }).catch(() => undefined),
    store.readThumbnail(galleryId, coverSourceEntryId(LOCAL_COVER_ENTRY_ID), { readOnly: true }).catch(() => undefined),
  ])
  if (!bytes || bytes.length === 0) { bytes?.fill(0); return undefined }
  const stored = stamp ? new TextDecoder().decode(stamp) : undefined
  stamp?.fill(0)
  if (stored !== localCoverIdentity(itemId)) { bytes.fill(0); return undefined }
  return bytes
}
