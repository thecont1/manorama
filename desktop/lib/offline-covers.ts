import { coverEntryId, coverSourceEntryId } from '../../native/lib/thumbs'
import { METADATA_ENTRY_ID, offlineGalleryId, type OfflineGalleryStore } from '../../native/lib/offline-gallery'
import { LOCAL_COVER_ENTRY_ID, localCoverGalleryId, localCoverIdentity } from './local-covers'
import { readOfflineCardDetail } from './offline-card-details'
import type { SavedRow } from './offline-library'
import { readLibraryRecord, type LibraryVault } from '../../native/lib/library-record'
import { libraryIdentityFor } from '../../native/lib/library-acquisition'

/**
 * Cover resolution for the offline Library grid.
 *
 * The grid paints one small cover per saved row without ever touching the
 * network, the bearer token, or a kept original's full bytes — a Library of
 * fifteen rows cannot afford to decode fifteen originals into memory just
 * to paint tiles. What it reads instead is display cache the online
 * Library already warms:
 *
 * - Cloud rows: the provider-preview `cover:` entry the online grid vaulted
 *   for the same gallery scope, chosen by the committed metadata's own
 *   manifest order — the first item the owner has not concealed, exactly
 *   the frame the gallery would open on.
 * - Local and mirror rows: the derived JPEG lane-1 vaulting writes under
 *   the row's per-record scope, keyed by the record id the row already is.
 *
 * Every read is read-only and scoped to the one row being painted. A miss
 * is not a hole in the layout — the tile stays, honestly unpainted, and
 * the next online visit warms what was missing. Corrupt or unexpected
 * bytes are never fatal: a cover is recognition, not evidence, so every
 * failure mode degrades to the same quiet unpainted tile. An unreadable
 * current record is a miss too, so the earlier cover still gets its turn.
 */

export type OfflineCover = { bytes: Uint8Array; mimeType: string }

type ReadOnlyStore = Pick<OfflineGalleryStore, 'readThumbnail'> & { libraryVault?: LibraryVault }

/** Vaulted covers are JPEG either way — derived locally at exactly that
 *  type, or provider previews and decrypted renditions the vaulting paths
 *  encode as JPEG. The blob type only seeds the decode hint; the frame's
 *  own bytes are what the browser decodes. */
const COVER_MIME_TYPE = 'image/jpeg'

/** The minimal shape a cover lookup needs from the committed metadata:
 *  manifest order, per-item concealment, and the index-aligned cache ids.
 *  Anything unexpected is simply no cover — this is display cache, and the
 *  strict validation of the same record already ran when the copy proved
 *  itself complete. */
const coverImageFromMetadata = (bytes: Uint8Array) => {
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    return undefined
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  const record = parsed as { manifest?: unknown; images?: unknown }
  const manifest = record.manifest as { images?: unknown } | undefined
  if (!manifest || !Array.isArray(manifest.images) || !Array.isArray(record.images) ||
      record.images.length !== manifest.images.length) return undefined
  for (let index = 0; index < manifest.images.length; index += 1) {
    const item = manifest.images[index] as (Parameters<typeof libraryIdentityFor>[0] & { hidden?: unknown }) | undefined
    const cached = record.images[index] as { id?: unknown } | undefined
    if (!item || item.hidden === true) continue
    if (typeof item.id === 'string' && item.id && cached?.id === item.id) return item
  }
  return undefined
}

export const resolveOfflineCover = async (
  store: ReadOnlyStore,
  row: SavedRow,
): Promise<OfflineCover | undefined> => {
  if (row.kind === 'cloud') {
    const galleryId = await offlineGalleryId({ owner: row.owner, slug: row.slug })
    const metadataBytes = await store.readThumbnail(galleryId, METADATA_ENTRY_ID, { readOnly: true })
    if (!metadataBytes) return undefined
    const image = coverImageFromMetadata(metadataBytes)
    metadataBytes.fill(0)
    if (!image) return undefined
    const identity = store.libraryVault && typeof image.src === 'string' ? libraryIdentityFor(image) : undefined
    const current = store.libraryVault && identity ? await readLibraryRecord(store.libraryVault, galleryId, identity).catch(() => undefined) : undefined
    const bytes = current ?? await store.readThumbnail(galleryId, coverEntryId(image.id), { readOnly: true })
    return bytes ? { bytes, mimeType: COVER_MIME_TYPE } : undefined
  }
  // A folder cover paints only when its stamp names the row's CURRENT
  // first visible item — the same validation the online probe applies.
  // Offline there is no scan to compare against, but there is something
  // better than nothing: the detail entry, warmed by the same online
  // visits that derive covers, carries the item the online grid itself
  // selected. A cover whose stamp disagrees is stale — reordered away or,
  // the case that must never paint, concealing the very photograph the
  // cover shows. Missing pieces degrade to the honest unpainted tile.
  const scope = localCoverGalleryId(row.id)
  if (store.libraryVault) {
    const detail = await readOfflineCardDetail(store, row).catch(() => undefined)
    if (detail?.coverItemId) {
      const current = await readLibraryRecord(store.libraryVault, scope, localCoverIdentity(detail.coverItemId)).catch(() => undefined)
      if (current) return { bytes: current, mimeType: COVER_MIME_TYPE }
    }
  }
  const [bytes, stamp, detail] = await Promise.all([
    store.readThumbnail(scope, LOCAL_COVER_ENTRY_ID, { readOnly: true }),
    store.readThumbnail(scope, coverSourceEntryId(LOCAL_COVER_ENTRY_ID), { readOnly: true }),
    readOfflineCardDetail(store, row).catch(() => undefined),
  ])
  if (!bytes || !stamp || !detail?.coverItemId) {
    bytes?.fill(0)
    stamp?.fill(0)
    return undefined
  }
  const stamped = new TextDecoder().decode(stamp)
  stamp.fill(0)
  if (stamped !== localCoverIdentity(detail.coverItemId)) {
    bytes.fill(0)
    return undefined
  }
  return { bytes, mimeType: COVER_MIME_TYPE }
}
