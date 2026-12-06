import type { EventAssetDimensions } from '../../packages/core/event-clustering'
import type { LocalGalleryRecord } from '../../desktop/lib/catalogue'
import type { LocalGalleryItem } from '../../desktop/lib/local-scan'
import { MAX_GALLERY_TITLE_LENGTH } from '../../packages/core/device-gallery'
import { applyCatalogueSync, syncDeviceGalleries } from '../../desktop/lib/sync'
import { requireCreationAccess } from './api'
import { galleryOperations } from './gallery-operations'
import { eventClusteringClient, type EventClusteringClient } from './event-clustering'
import {
  commitCatalogueOperation,
  loadLocalCatalogueStrict,
  saveLocalCatalogue,
  type LocalCatalogueStore,
} from './local-gallery'
import { getSessionToken } from './session'

/**
 * The registration tail of a mobile extraction. Unlike a folder import —
 * which copies first and then must enumerate what arrived — an extraction
 * already knows exactly what it copied: the reply's `renamed` map is the
 * filename every member landed under, in a folder the app itself just
 * minted. The record is built from that knowledge directly, in the user's
 * selection order, because creation order is a copy gallery's ordering
 * until the owner rearranges it.
 *
 * The destination folder is the gallery id, exactly as the import flow
 * lays it out: nothing user-visible exists inside the container, so the
 * opaque name costs nothing and the removal guard's root validation
 * already covers it.
 */

export type EventExtractionAdd =
  | { kind: 'added'; record: LocalGalleryRecord; failed: string[] }
  | { kind: 'empty' }

export const addExtractedEventGallery = async (
  apiBase: string,
  input: {
    ids: string[]
    title: string
    /** Scan-time displayed dims keyed by scan member id — the honest pixel
     *  box the viewer lays out before the first lease resolves. */
    dimensions?: Readonly<Record<string, EventAssetDimensions>>
  },
  deps: {
    client?: EventClusteringClient
    store?: LocalCatalogueStore
    fetcher?: typeof fetch
  } = {},
): Promise<EventExtractionAdd> => {
  const client = deps.client ?? eventClusteringClient()
  const title = input.title.trim().slice(0, MAX_GALLERY_TITLE_LENGTH).trim()
  if (!input.ids.length || !title) throw new Error('Invalid extraction registration')
  const galleryId = crypto.randomUUID().toLowerCase()
  // folderName is the id, not the title: the container layout belongs to
  // the app, and the import flow's removal guard validates against this
  // root exactly as written.
  await requireCreationAccess(apiBase, true, deps.fetcher)
  const copy = await client.copyAssets({ ids: input.ids, folderName: galleryId })
  // Selection order is the arrangement; members that failed to copy drop
  // out of the record but are reported, never hidden.
  const copiedIds = input.ids.filter((id) => copy.renamed[id])
  if (!copiedIds.length) return { kind: 'empty' }
  const failed = input.ids.filter((id) => !copy.renamed[id])
  const items: LocalGalleryItem[] = copiedIds.map((id) => {
    const dims = input.dimensions?.[id]
    return {
      id: copy.renamed[id],
      name: copy.renamed[id],
      path: copy.renamed[id],
      ...(dims && dims.width > 0 ? { width: dims.width } : {}),
      ...(dims && dims.height > 0 ? { height: dims.height } : {}),
    }
  })
  const now = new Date().toISOString()
  const record: LocalGalleryRecord = {
    id: galleryId,
    title,
    rootPath: galleryId,
    sourceKind: 'folder',
    creationSource: 'camera-roll',
    itemCount: items.length,
    items,
    addedAt: now,
    lastSeenAt: now,
  }
  const catalogue = await commitCatalogueOperation(async () => {
    const latest = await loadLocalCatalogueStrict(deps.store)
    latest.galleries = [...latest.galleries.filter((gallery) => gallery.id !== record.id), record]
    await saveLocalCatalogue(latest, deps.store)
    return latest
  })
  const token = await getSessionToken()
  if (token) {
    try {
      await galleryOperations.enqueue(record.id, async () => {
        const result = await syncDeviceGalleries(apiBase, token, { ...catalogue, galleries: [record] }, deps.fetcher)
        await commitCatalogueOperation(async () => {
          const latest = await loadLocalCatalogueStrict(deps.store)
          const ownResult = {
            ...result,
            adoptedHidden: result.adoptedHidden.filter((id) => id === record.id),
            states: result.states[record.id] ? { [record.id]: result.states[record.id] } : {},
          }
          await saveLocalCatalogue(applyCatalogueSync(latest, ownResult), deps.store)
        })
      })
    } catch {
      // The gallery is already committed locally. A mirror failure must not
      // masquerade as a creation failure — the caller would keep a completed
      // gallery hidden and invite a duplicate retry.
    }
  }
  return { kind: 'added', record, failed }
}
