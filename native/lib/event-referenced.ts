import { buildReferencedRecord } from '../../desktop/lib/referenced-gallery'
import type { RawDumpScanResult } from '../../packages/core/event-clustering'
import type { LocalGalleryRecord } from '../../desktop/lib/catalogue'
import { MAX_GALLERY_TITLE_LENGTH } from '../../packages/core/device-gallery'
import { applyCatalogueSync, syncDeviceGalleries } from '../../desktop/lib/sync'
import { requireCreationAccess } from './api'
import { galleryOperations } from './gallery-operations'
import {
  commitCatalogueOperation,
  loadLocalCatalogueStrict,
  saveLocalCatalogue,
  type LocalCatalogueStore,
} from './local-gallery'
import { getSessionToken } from './session'

/**
 * The registration tail of a linked creation. Nothing copies: the record
 * is the frozen selection itself — scan ids in the user's arrangement —
 * and serving resolves them through the lease window when the gallery
 * opens (WS6 mounts that viewer; the catalogue row is identical either
 * way).
 *
 * Mobile scan metadata carries no filenames: PhotoKit and MediaStore both
 * keep them behind per-asset lookups the scan never performs. The record's
 * names are positional — "Photo 3" — which is honest about what the
 * platform knows, and the arrangement the user made is what the position
 * refers to. Harvesting original filenames at creation time is a possible
 * later refinement, not a correctness gap: nothing here pretends a name
 * the scan never had.
 */
export const addReferencedEventGallery = async (
  apiBase: string,
  input: {
    ids: string[]
    title: string
    scan: RawDumpScanResult
  },
  deps: {
    store?: LocalCatalogueStore
    fetcher?: typeof fetch
  } = {},
): Promise<{ kind: 'added'; record: LocalGalleryRecord } | { kind: 'empty' }> => {
  const title = input.title.trim().slice(0, MAX_GALLERY_TITLE_LENGTH).trim()
  if (!input.ids.length || !title) throw new Error('Invalid referenced registration')
  await requireCreationAccess(apiBase, true, deps.fetcher)
  const record = buildReferencedRecord({
    id: crypto.randomUUID().toLowerCase(),
    title,
    entries: input.ids.map((id, index) => ({ id, name: `Photo ${index + 1}` })),
    scan: input.scan,
    rootPath: input.scan.rootPath ?? '',
    now: new Date().toISOString(),
  })
  if (!record) return { kind: 'empty' }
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
  return { kind: 'added', record }
}
