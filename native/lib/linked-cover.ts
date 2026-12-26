import { LOCAL_COVER_MAX_EDGE_PX, vaultLocalCover, type LocalCoverDeriver, type LocalCoverStore } from '../../desktop/lib/local-covers'
import type { EventPhoto } from './event-clustering'
import type { EventAssetRequest } from '../../packages/core/event-clustering'

/**
 * Covers for linked Camera Roll galleries.
 *
 * A linked gallery owns no bytes: its items name members of the photo
 * library. The cover invariant still holds for it — the Library must be
 * able to show the gallery when the photo library is out of reach — so its
 * first visible photograph is asked for once, as the platform's own
 * rendition bounded to the cover size, and stored in the Vault like any
 * other local cover. Nothing is asked of the network and nothing prompts:
 * the plugin answers only for a Camera Roll the owner has already declared,
 * and a photograph still in the cloud simply has no cover yet.
 *
 * A linked item carries no dimensions, and the wall needs the cover's shape
 * before any pixel arrives. The shape is remembered beside the catalogue:
 * two numbers per gallery, never image data.
 */

const SIZES_KEY = 'manorama.linked-cover-size.v1'

export type LinkedCoverSize = { itemId: string; width: number; height: number }

type ImagesClient = { images(request: EventAssetRequest): Promise<EventPhoto[]> }

const validSize = (value: unknown): value is LinkedCoverSize => {
  if (!value || typeof value !== 'object') return false
  const size = value as Record<string, unknown>
  return typeof size.itemId === 'string' && size.itemId.length > 0
    && Number.isFinite(size.width) && Number(size.width) > 0
    && Number.isFinite(size.height) && Number(size.height) > 0
}

export const readLinkedCoverSizes = (): Record<string, LinkedCoverSize> => {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(SIZES_KEY) ?? '{}')
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, LinkedCoverSize] => validSize(entry[1])))
  } catch {
    return {}
  }
}

const writeSizes = (sizes: Record<string, LinkedCoverSize>) => {
  try { localStorage.setItem(SIZES_KEY, JSON.stringify(sizes)) } catch { /* storage unavailable */ }
}

export const forgetLinkedCoverSize = (recordId: string): void => {
  const sizes = readLinkedCoverSizes()
  if (!(recordId in sizes)) return
  delete sizes[recordId]
  writeSizes(sizes)
}

/** Store the linked gallery's cover and return its shape, or null when the
 *  photograph cannot be read on this device right now. */
export const vaultLinkedCover = async (options: {
  store: LocalCoverStore
  client: ImagesClient
  recordId: string
  item: { id: string }
  readBytes?: (url: string) => Promise<Uint8Array>
  derive?: LocalCoverDeriver
}): Promise<LinkedCoverSize | null> => {
  const { store, client, recordId, item } = options
  // Taken before the photo library is asked: a gallery removed while it
  // answers must not get its cover, or its shape, back.
  const since = store.libraryVault?.epoch()
  const [photo] = await client.images({ ids: [item.id], purpose: 'thumbnail', maxPixelSize: LOCAL_COVER_MAX_EDGE_PX })
  if (!photo?.src || photo.state !== 'ready') return null
  // The platform rendition is a JPEG whatever the original was, so the
  // cover derives through the decodable path, never the HEIC one.
  await vaultLocalCover({
    store, recordId, item: { id: item.id, name: 'cover.jpg' }, path: photo.src, assetUrl: photo.src,
    readBytes: options.readBytes, derive: options.derive, since,
  })
  if (!(photo.width > 0 && photo.height > 0)) return null
  const size = { itemId: item.id, width: photo.width, height: photo.height }
  writeSizes({ ...readLinkedCoverSizes(), [recordId]: size })
  return size
}
