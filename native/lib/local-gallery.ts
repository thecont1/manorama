import { Capacitor, registerPlugin } from '@capacitor/core'
import { Directory, Encoding, Filesystem } from '@capacitor/filesystem'
import {
  deserializeLocalCatalogue,
  newCatalogue,
  serializeLocalCatalogue,
  visibleItemsFor,
  type LocalCatalogue,
  type LocalGalleryRecord,
} from '../../desktop/lib/catalogue'
import { isReferencedRecord } from '../../desktop/lib/referenced-gallery'
import {
  DESKTOP_IMAGE_EXTENSIONS,
  galleryTitleForRoot,
  toGalleryMediaItem,
  type LocalGalleryItem,
} from '../../desktop/lib/local-scan'
import { applyCatalogueSync, removeDeviceGallery, syncDeviceGalleries } from '../../desktop/lib/sync'
import { GALLERY_READ_ONLY_MESSAGE } from '../../packages/core/account'
import { requireCreationAccess } from './api'
import { MAX_GALLERY_TITLE_LENGTH } from '../../packages/core/device-gallery'
import { MAX_GALLERY_ITEMS, type GalleryManifest } from '../../packages/core/imagesource'
import { nativeDeviceId } from './device-identity'
import { nativeDeviceLabel } from './device-label'
import { createGalleryOperationQueue, galleryOperations } from './gallery-operations'
import { getSessionToken } from './session'

// Remote work stays independent per gallery; only the shared JSON document's
// read-modify-write commits need one more boundary to prevent cross-id clobbers.
const catalogueOperations = createGalleryOperationQueue()
export const commitCatalogueOperation = <T>(operation: () => Promise<T>): Promise<T> =>
  catalogueOperations.enqueue('local-catalogue', operation)

/**
 * Local galleries on the phone: a picked folder's photographs are copied
 * into the app container (bytes verbatim — never re-encoded, invariant 2)
 * and catalogued exactly like the desktop model. Record paths are relative
 * to the LocalGalleries root — the app container moves between launches —
 * and are resolved at read time. The record's paths are device-only by
 * contract; the sync payload is `deviceGalleryInput`'s shape — title, kind,
 * count, deviceId — so no filename or path can leak.
 */

export type LocalFolderImportResult = {
  cancelled?: boolean
  galleryId?: string
  title?: string
  rootPath?: string
  sourceKind?: 'folder' | 'card'
  items?: Array<{ id: string; name: string; path: string; width?: number; height?: number }>
  truncated?: number
}

/** The plugin seam — the Swift side owns the picker and the copy; tests
 *  inject a stub. */
export type LocalGalleryBridge = {
  importFolder(options: { extensions: string[]; maxItems: number }): Promise<LocalFolderImportResult>
  removeGallery(options: { path: string }): Promise<void>
  exists(options: { path: string }): Promise<{ exists: boolean }>
}

export type LocalCatalogueStore = {
  load(): Promise<string | null>
  save(contents: string): Promise<void>
}

const CATALOGUE_FILE = 'local-catalogue.json'

/** A missing file is not a failure — the strict reader mints a fresh
 *  catalogue for it. Anything else that broke the read propagates. */
const isMissingFileError = (error: unknown): boolean =>
  error instanceof Error && /not exist|no such file|not found/i.test(error.message)

const filesystemStore: LocalCatalogueStore = {
  async load() {
    try {
      const read = await Filesystem.readFile({ path: CATALOGUE_FILE, directory: Directory.Data, encoding: Encoding.UTF8 })
      const data = read.data
      return typeof data === 'string' ? data : await data.text()
    } catch (error) {
      if (isMissingFileError(error)) return null
      throw error
    }
  },
  async save(contents) {
    await Filesystem.writeFile({ path: CATALOGUE_FILE, directory: Directory.Data, encoding: Encoding.UTF8, recursive: true, data: contents })
  },
}

/** The shared extension list — the same formats the first desktop build
 *  displays; passed into the plugin so the filter's source of truth stays
 *  here, not duplicated in Swift. */
const pickExtensions = [...DESKTOP_IMAGE_EXTENSIONS]

const productionBridge = (): LocalGalleryBridge => localGalleryBridgeFor(Capacitor.getPlatform())

const LOCAL_GALLERIES_PATH = 'Application Support/LocalGalleries'

export type LocalGalleryFilesystem = Pick<typeof Filesystem, 'stat' | 'rmdir'>

/** Android registers no LocalGallery plugin. Its local galleries are Camera
 *  Roll copies the EventClustering plugin writes under the same
 *  LocalGalleries root, so removal needs only the filesystem. Like the iOS
 *  plugin, it refuses any path that is not one folder inside that root. */
export const localGalleryBridgeFor = (
  platform: string,
  fs: LocalGalleryFilesystem = Filesystem,
): LocalGalleryBridge => {
  if (platform !== 'android') return registerPlugin<LocalGalleryBridge>('LocalGallery')
  const galleryPath = (path: string) => {
    if (!/^[A-Za-z0-9._-]+$/.test(path) || path === '.' || path === '..') {
      throw new Error('Only folders this app copied can be removed')
    }
    return `${LOCAL_GALLERIES_PATH}/${path}`
  }
  return {
    importFolder: async () => { throw new Error('Folder import is not available on this device') },
    exists: async ({ path }) => {
      try {
        await fs.stat({ path: galleryPath(path), directory: Directory.Library })
        return { exists: true }
      } catch (error) {
        if (isMissingFileError(error)) return { exists: false }
        throw error
      }
    },
    removeGallery: async ({ path }) => {
      await fs.rmdir({ path: galleryPath(path), directory: Directory.Library, recursive: true })
    },
  }
}

/** Loads the persisted catalogue, or a fresh one stamped with this phone's
 *  device id — the same id `registerDevice` publishes, so synced rows map
 *  onto the right pill. A corrupt file degrades to empty rather than
 *  breaking the Library. */
export const loadLocalCatalogue = async (store: LocalCatalogueStore = filesystemStore): Promise<LocalCatalogue> => {
  const stored = await store.load().catch(() => null)
  const parsed = deserializeLocalCatalogue(stored)
  if (parsed) return parsed
  return newCatalogue(await nativeDeviceId(), nativeDeviceLabel())
}

export const saveLocalCatalogue = async (catalogue: LocalCatalogue, store: LocalCatalogueStore = filesystemStore): Promise<void> => {
  await store.save(serializeLocalCatalogue(catalogue))
}

/** The strict counterpart for mutation flows: `loadLocalCatalogue` degrades
 *  a corrupt file to empty for display, but a caller about to rewrite the
 *  file must not do that — an empty stand-in would silently drop every
 *  other gallery's record. Confirmed-missing still mints a fresh catalogue;
 *  a read failure or a present-but-unparseable file propagates. */
export const loadLocalCatalogueStrict = async (store: LocalCatalogueStore = filesystemStore): Promise<LocalCatalogue> => {
  const stored = await store.load()
  if (stored === null) return newCatalogue(await nativeDeviceId(), nativeDeviceLabel())
  const parsed = deserializeLocalCatalogue(stored)
  if (!parsed) throw new Error('The local-gallery catalogue could not be parsed.')
  return parsed
}

export type LocalGalleryAdd =
  | { kind: 'added'; record: LocalGalleryRecord }
  | { kind: 'cancelled' }
  | { kind: 'empty' }

/** Pick → copy → catalogue → sync. The catalogue write lands even when the
 *  sync fails — the mirror is best-effort like the desktop's; the next sync
 *  window reconciles. */
export const addLocalGallery = async (
  apiBase: string,
  deps: {
    bridge?: LocalGalleryBridge
    store?: LocalCatalogueStore
    fetcher?: typeof fetch
  } = {},
): Promise<LocalGalleryAdd> => {
  const bridge = deps.bridge ?? productionBridge()
  const store = deps.store ?? filesystemStore
  await requireCreationAccess(apiBase, false, deps.fetcher)
  const imported = await bridge.importFolder({ extensions: pickExtensions, maxItems: MAX_GALLERY_ITEMS })
  if (imported.cancelled || !imported.galleryId || !imported.rootPath || !imported.title) return { kind: 'cancelled' }
  const items = (imported.items ?? []).map((item): LocalGalleryItem => ({
    id: item.id,
    name: item.name,
    path: item.path,
    ...(item.width && item.width > 0 ? { width: item.width } : {}),
    ...(item.height && item.height > 0 ? { height: item.height } : {}),
  }))
  if (!items.length) return { kind: 'empty' }

  const now = new Date().toISOString()
  const record: LocalGalleryRecord = {
    id: imported.galleryId,
    title: imported.title.trim().slice(0, MAX_GALLERY_TITLE_LENGTH).trim() || galleryTitleForRoot(imported.rootPath),
    rootPath: imported.rootPath,
    sourceKind: imported.sourceKind ?? 'folder',
    itemCount: imported.truncated ?? items.length,
    items,
    addedAt: now,
    lastSeenAt: now,
  }

  const catalogue = await commitCatalogueOperation(async () => {
    const latest = await loadLocalCatalogue(store)
    latest.galleries = [...latest.galleries.filter((gallery) => gallery.id !== record.id), record]
    await saveLocalCatalogue(latest, store)
    return latest
  })

  const token = await getSessionToken()
  if (token) {
    try {
      await galleryOperations.enqueue(record.id, async () => {
        const result = await syncDeviceGalleries(apiBase, token, { ...catalogue, galleries: [record] }, deps.fetcher)
        await commitCatalogueOperation(async () => {
          const latest = await loadLocalCatalogue(store)
          const ownResult = {
            ...result,
            adoptedHidden: result.adoptedHidden.filter((id) => id === record.id),
            states: result.states[record.id] ? { [record.id]: result.states[record.id] } : {},
          }
          await saveLocalCatalogue(applyCatalogueSync(latest, ownResult), store)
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

/** Sync one mirror and reconcile only a record that still exists when the
 *  operation reaches the catalogue. Removal uses the same per-id queue, so a
 *  queued stale sync cannot PUT an already-removed mirror back into being. */
export const syncLocalGalleryMirror = async (
  apiBase: string,
  token: string,
  galleryId: string,
  deps: {
    store?: LocalCatalogueStore
    fetcher?: typeof fetch
  } = {},
): Promise<LocalCatalogue | null> => galleryOperations.enqueue(galleryId, async () => {
  const store = deps.store ?? filesystemStore
  const local = await loadLocalCatalogue(store)
  const record = local.galleries.find((gallery) => gallery.id === galleryId)
  if (!record) return null
  const result = await syncDeviceGalleries(apiBase, token, { ...local, galleries: [record] }, deps.fetcher)
  return commitCatalogueOperation(async () => {
    const latest = await loadLocalCatalogue(store)
    if (!latest.galleries.some((gallery) => gallery.id === galleryId)) return null
    const ownResult = {
      ...result,
      adoptedHidden: result.adoptedHidden.filter((id) => id === galleryId),
      states: result.states[galleryId] ? { [galleryId]: result.states[galleryId] } : {},
    }
    const reconciled = applyCatalogueSync(latest, ownResult)
    await saveLocalCatalogue(reconciled, store)
    return reconciled
  })
})

/** Removes the copied originals, the catalogue record, and — best-effort —
 *  the synced mirror row. The catalogue is validated before the folder is
 *  touched: a corrupt or unreadable file propagates so the native copy
 *  survives with every record, and the catalogue record is dropped only
 *  when the folder was removed or was already absent. The entire operation
 *  shares the background sync's per-gallery queue, so DELETE cannot overtake
 *  an in-flight PUT and leave an orphan mirror behind. */
export const removeLocalGallery = (
  apiBase: string,
  record: LocalGalleryRecord,
  deps: {
    bridge?: LocalGalleryBridge
    store?: LocalCatalogueStore
    fetcher?: typeof fetch
  } = {},
): Promise<void> => galleryOperations.enqueue(record.id, async () => {
  const bridge = deps.bridge ?? productionBridge()
  const store = deps.store ?? filesystemStore
  const catalogue = await loadLocalCatalogueStrict(store)
  const latest = catalogue.galleries.find((gallery) => gallery.id === record.id) ?? record
  if (latest.readOnly) throw new Error(GALLERY_READ_ONLY_MESSAGE)
  const token = await getSessionToken()
  if (token) await removeDeviceGallery(apiBase, token, latest, deps.fetcher)
  if (!isReferencedRecord(record)) {
    const { exists } = await bridge.exists({ path: record.rootPath })
    if (exists) await bridge.removeGallery({ path: record.rootPath })
  }
  await commitCatalogueOperation(async () => {
    const latestCatalogue = await loadLocalCatalogueStrict(store)
    latestCatalogue.galleries = latestCatalogue.galleries.filter((gallery) => gallery.id !== record.id)
    await saveLocalCatalogue(latestCatalogue, store)
  })
})

/** The LocalGalleries root's file URI, resolved fresh — the app container
 *  moves between launches, so nothing absolute is ever persisted. */
export const localGalleriesRootUri = async (): Promise<string> => {
  const { uri } = await Filesystem.getUri({ path: LOCAL_GALLERIES_PATH, directory: Directory.Library })
  return uri.replace(/\/+$/, '')
}

/** Joins a catalogue-relative path onto the root URI — each segment is
 *  encoded so spaces and # in filenames survive the URL round-trip. */
const joinFileUri = (rootUri: string, galleryId: string, path: string): string =>
  `${rootUri.replace(/\/+$/, '')}/${encodeURIComponent(galleryId)}/${path.split('/').map(encodeURIComponent).join('/')}`

/** The manifest the shared Viewer consumes — originals addressed through
 *  the app's file scheme so bytes never leave the device. Relative record
 *  paths resolve under `rootUri` (`localGalleriesRootUri`); a leading slash
 *  marks a legacy absolute record, used as written. */
export const localGalleryManifest = (record: LocalGalleryRecord, rootUri: string): GalleryManifest => ({
  slug: record.id,
  title: record.title,
  caption: '',
  date: '',
  images: visibleItemsFor(record).map((item) =>
    toGalleryMediaItem(item, (path) =>
      Capacitor.convertFileSrc(path.startsWith('/') ? path : joinFileUri(rootUri, record.rootPath, path)))),
})
