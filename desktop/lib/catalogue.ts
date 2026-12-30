import { parseDeviceGalleryInput, type DeviceGalleryInput } from '../../packages/core/device-gallery'
import { MAX_GALLERY_ITEMS } from '../../packages/core/imagesource'
import { GALLERY_READ_ONLY_MESSAGE } from '../../packages/core/account'

/** Pinning is display only. All other edits must use the latest sync flag,
 * not the snapshot an editor captured before a downgrade. */
export const assertCatalogueMutation = (current: LocalCatalogue, next: LocalCatalogue): void => {
  for (const record of current.galleries) {
    if (!record.readOnly) continue
    const updated = next.galleries.find((candidate) => candidate.id === record.id)
    const managed = ({ pinnedAt: _pin, ...fields }: LocalGalleryRecord) => fields
    if (!updated || JSON.stringify(managed(record)) !== JSON.stringify(managed(updated))) {
      throw new Error(GALLERY_READ_ONLY_MESSAGE)
    }
  }
}
import type { LocalGalleryItem } from './local-scan'

/**
 * The local gallery catalogue — the on-device record of every root the
 * user has opened. It lives in `catalogue.json` inside the app config dir
 * (written by the private-store commands at 0600) and is the ONLY place
 * paths exist. The sync payload is built by `deviceGalleryInput`, which
 * emits exactly the fields the server parses — paths and file lists can
 * never leak into it because they are not part of the shape.
 */

export const LOCAL_CATALOGUE_VERSION = 1

export type LocalGalleryRecord = {
  /** UUID — becomes the row id in PUT /api/device-galleries/:id. */
  id: string
  title: string
  readOnly?: boolean
  /** Client observation time for readOnly; never sent to the Worker. */
  readOnlyObservedAt?: number
  /** Monotonic catalogue generation that observed readOnly; unlike the
   *  wall-clock stamp, this cannot move backwards across reloads. */
  readOnlyObservedGeneration?: number
  /** Catalogue generation of the last local hide/unhide write — the
   *  per-record invalidation stamp for stale hidden adoption. */
  hiddenEditGeneration?: number
  createdAt?: string
  creationSource?: 'camera-roll'
  /** Absolute path of the picked root. Local-only by contract. */
  rootPath: string
  sourceKind: 'folder' | 'card'
  /** Volume root (e.g. /Volumes/CARD) when the source is a mounted card. */
  mountPoint?: string
  itemCount: number
  /** The display order — the array order IS the persisted order, like a
   *  cloud manifest. A rescan merges into it (survivors keep position,
   *  new files append in scan order) rather than replacing it. */
  items: LocalGalleryItem[]
  /** Item ids concealed from every surface but Edit mode — the same
   *  draft a cloud gallery's `hidden` set carries. Optional because
   *  pre-feature catalogues have no field to read. */
  hidden?: string[]
  /** Display choice like a cloud gallery's pin — adds a strip in
   *  "Pinned galleries" while the card keeps its compact slot in the Local
   *  section. Device-local: the sync projection has no slot for it and
   *  other devices keep their own pinning. */
  pinnedAt?: string | null
  /** Concealed from the Library, account-wide: the flag rides the sync
   *  payload so this Mac's other devices hide the mirror too. Clearing it
   *  restores the card exactly where it was — order, pin, and items never
   *  moved. */
  hiddenAt?: string | null
  /** Stamp of the last dims-backfill attempt — folders whose images never
   *  yield readable dimensions are not re-probed on every launch; a
   *  manual rescan always can. */
  dimsScannedAt?: string | null
  /** Marks the record as scan-referenced — the "Keep linked" outcome of
   *  event creation. The record owns no bytes: item ids and paths are
   *  scan-member ids verbatim, resolved against the current declared scan
   *  at serve time, and `rootPath` is a creation-time hint (empty on
   *  mobile, where no filesystem root exists) that serving never reads.
   *  `isReferencedRecord` in `referenced-gallery.ts` is the one question
   *  every path-interpreting consumer asks first. */
  reference?: { kind: 'event-scan'; roots?: Record<string, string> }
  /** The owner's manual rank inside the Library section the record is
   *  arranged in — for a pinned record that is the strip section alone;
   *  home sections ignore it and keep arrival order, mirroring the cloud
   *  gallery's `position` column. Device-local like the pin: the sync
   *  projection has no slot for it. */
  position?: number | null
  /** A line about the gallery — the cloud manifest's caption, kept
   *  device-local until a publish flow reads it. */
  caption?: string
  addedAt: string
  lastSeenAt: string
}

export type LocalCatalogue = {
  version: number
  /** Install-stable UUID for the deviceId field of every sync record. */
  deviceId: string
  deviceLabel: string
  /** Orders mirror reconciliations against syncs already in flight. Optional
   * only so in-memory callers from before the field remain compatible; the
   * persisted codec always writes it and reads a missing value as zero. */
  syncGeneration?: number
  galleries: LocalGalleryRecord[]
}

export type GalleryAvailability = 'available' | 'unavailable'

export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export const newCatalogue = (deviceId: string, deviceLabel: string): LocalCatalogue => ({
  version: LOCAL_CATALOGUE_VERSION,
  deviceId,
  deviceLabel,
  syncGeneration: 0,
  galleries: [],
})

const parseItem = (value: unknown): LocalGalleryItem | null => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const item = value as Record<string, unknown>
  if (typeof item.id !== 'string' || !item.id) return null
  if (typeof item.name !== 'string' || !item.name) return null
  if (typeof item.path !== 'string' || !item.path) return null
  return {
    id: item.id,
    name: item.name,
    path: item.path,
    ...(typeof item.width === 'number' && item.width > 0 ? { width: item.width } : {}),
    ...(typeof item.height === 'number' && item.height > 0 ? { height: item.height } : {}),
  }
}

const parseRecord = (value: unknown): LocalGalleryRecord | null => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (typeof record.id !== 'string' || !UUID_PATTERN.test(record.id)) return null
  if (typeof record.title !== 'string' || !record.title) return null
  // The reference marker parses before the root check because it decides
  // what the root means: a folder record without a path is nonsense, while
  // a referenced one may honestly have none (mobile scans have no
  // filesystem root). An unknown reference kind fails closed — a record
  // this build cannot interpret must never be served as something it is
  // not, and the catalogue's defensive strictness treats it like any
  // other corruption.
  let reference: { kind: 'event-scan'; roots?: Record<string, string> } | undefined
  if (record.reference !== undefined) {
    const marker = record.reference as Record<string, unknown> | null
    if (!marker || typeof marker !== 'object' || Array.isArray(marker) || marker.kind !== 'event-scan') return null
    const roots: Record<string, string> = {}
    if (marker.roots !== undefined) {
      if (!marker.roots || typeof marker.roots !== 'object' || Array.isArray(marker.roots)) return null
      for (const [namespace, path] of Object.entries(marker.roots as Record<string, unknown>)) {
        if (!namespace || namespace.length > 64 || /[\u0000-\u001f\\:]/.test(namespace)
          || typeof path !== 'string' || !path || path.length > 4096 || /[\u0000-\u001f]/.test(path)) return null
        roots[namespace] = path
      }
    }
    reference = { kind: 'event-scan', ...(Object.keys(roots).length ? { roots } : {}) }
  }
  if (typeof record.rootPath !== 'string' || (!reference && !record.rootPath)) return null
  if (record.sourceKind !== 'folder' && record.sourceKind !== 'card') return null
  if (!Array.isArray(record.items)) return null
  const items = record.items.map(parseItem)
  if (items.some((item) => item === null)) return null
  const count = typeof record.itemCount === 'number' && Number.isInteger(record.itemCount) && record.itemCount >= 0
    ? record.itemCount
    : items.length
  return {
    id: record.id,
    title: record.title,
    ...(typeof record.readOnly === 'boolean' ? { readOnly: record.readOnly } : {}),
    ...(typeof record.readOnlyObservedAt === 'number' && Number.isSafeInteger(record.readOnlyObservedAt) && record.readOnlyObservedAt >= 0 ? { readOnlyObservedAt: record.readOnlyObservedAt } : {}),
    ...(typeof record.readOnlyObservedGeneration === 'number' && Number.isSafeInteger(record.readOnlyObservedGeneration) && record.readOnlyObservedGeneration >= 0 ? { readOnlyObservedGeneration: record.readOnlyObservedGeneration } : {}),
    ...(typeof record.hiddenEditGeneration === 'number' && Number.isSafeInteger(record.hiddenEditGeneration) && record.hiddenEditGeneration >= 0 ? { hiddenEditGeneration: record.hiddenEditGeneration } : {}),
    ...(typeof record.createdAt === 'string' ? { createdAt: record.createdAt } : {}),
    ...(record.creationSource === 'camera-roll' ? { creationSource: 'camera-roll' as const } : {}),
    rootPath: record.rootPath,
    sourceKind: record.sourceKind,
    ...(typeof record.mountPoint === 'string' && record.mountPoint ? { mountPoint: record.mountPoint } : {}),
    itemCount: count,
    items: items as LocalGalleryItem[],
    ...(Array.isArray(record.hidden) ? { hidden: record.hidden.filter((id): id is string => typeof id === 'string') } : {}),
    ...(reference ? { reference } : {}),
    ...(typeof record.pinnedAt === 'string' && record.pinnedAt ? { pinnedAt: record.pinnedAt } : {}),
    ...(typeof record.hiddenAt === 'string' && record.hiddenAt ? { hiddenAt: record.hiddenAt } : {}),
    ...(typeof record.dimsScannedAt === 'string' && record.dimsScannedAt ? { dimsScannedAt: record.dimsScannedAt } : {}),
    ...(typeof record.position === 'number' && Number.isFinite(record.position) ? { position: record.position } : {}),
    ...(typeof record.caption === 'string' && record.caption ? { caption: record.caption } : {}),
    addedAt: typeof record.addedAt === 'string' ? record.addedAt : '',
    lastSeenAt: typeof record.lastSeenAt === 'string' ? record.lastSeenAt : '',
  }
}

/** Defensive deserialize: a corrupt catalogue degrades to an empty one
 *  rather than failing the launch — the folders are still on disk and a
 *  re-pick rebuilds the record. */
export const parseLocalCatalogue = (value: unknown): LocalCatalogue | null => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const body = value as Record<string, unknown>
  if (body.version !== LOCAL_CATALOGUE_VERSION) return null
  if (typeof body.deviceId !== 'string' || !UUID_PATTERN.test(body.deviceId)) return null
  if (typeof body.deviceLabel !== 'string' || !body.deviceLabel) return null
  const syncGeneration = body.syncGeneration === undefined ? 0 : body.syncGeneration
  if (typeof syncGeneration !== 'number' || !Number.isSafeInteger(syncGeneration) || syncGeneration < 0) return null
  if (!Array.isArray(body.galleries)) return null
  const galleries = body.galleries.map(parseRecord)
  if (galleries.some((gallery) => gallery === null)) return null
  // The old quota policy could lock a gallery indefinitely on an offline
  // device. Migrate only pre-cutover observations, never a fresh server lock.
  if (body.mirrorPolicyVersion === undefined) {
    for (const gallery of galleries) {
      if (!gallery) continue
      delete gallery.readOnly
      delete gallery.readOnlyObservedAt
      delete gallery.readOnlyObservedGeneration
    }
  }
  return {
    version: LOCAL_CATALOGUE_VERSION,
    deviceId: body.deviceId,
    deviceLabel: body.deviceLabel,
    syncGeneration,
    galleries: galleries as LocalGalleryRecord[],
  }
}

/** The items a surface may show — everything but the concealed set, in
 *  the record's persisted order. The viewer manifest, the card rail, and
 *  the publish file list all share this view. */
export const visibleItemsFor = (record: LocalGalleryRecord): LocalGalleryItem[] => {
  if (!record.hidden?.length) return record.items
  const hidden = new Set(record.hidden)
  return record.items.filter((item) => !hidden.has(item.id))
}

/** The cover a Library card wears — the first visible item, or nothing for
 *  an empty record. Shared so a preview (the drop sheet's rows) shows
 *  precisely the frame the card will. */
export const coverItemFor = (record: LocalGalleryRecord): LocalGalleryItem | undefined =>
  visibleItemsFor(record)[0]

export const serializeLocalCatalogue = (catalogue: LocalCatalogue): string =>
  JSON.stringify({ ...catalogue, mirrorPolicyVersion: 2, syncGeneration: catalogue.syncGeneration ?? 0 })

export const deserializeLocalCatalogue = (contents: string | null | undefined): LocalCatalogue | null => {
  if (!contents) return null
  try {
    return parseLocalCatalogue(JSON.parse(contents))
  } catch {
    return null
  }
}

/**
 * Eject/mount transitions. `exists` probes the record's root (and the card
 * mount point when one is known); a missing source flips the record to
 * 'unavailable' and a returning one flips it back — the record itself is
 * never deleted either way.
 */
export const probeAvailability = async (
  record: LocalGalleryRecord,
  exists: (path: string) => Promise<boolean>,
): Promise<GalleryAvailability> => {
  try {
    if (await exists(record.rootPath)) return 'available'
  } catch {
    // A probe error is indistinguishable from an absent source.
  }
  return 'unavailable'
}

export const probeAllAvailability = async (
  records: readonly LocalGalleryRecord[],
  exists: (path: string) => Promise<boolean>,
): Promise<Record<string, GalleryAvailability>> => {
  const result: Record<string, GalleryAvailability> = {}
  for (const record of records) {
    result[record.id] = await probeAvailability(record, exists)
  }
  return result
}

/**
 * The sync projection — the ONLY shape that crosses the network. It has no
 * slot for a path, a filename, or bytes: adding one would fail
 * `parseDeviceGalleryInput` on the server side by design.
 */
export const deviceGalleryInput = (
  record: LocalGalleryRecord,
  catalogue: LocalCatalogue,
): DeviceGalleryInput => ({
  title: record.title,
  sourceKind: record.sourceKind,
  // The record keeps the true local total; only the wire value is capped —
  // `parseDeviceGalleryInput` rejects counts above MAX_GALLERY_ITEMS.
  itemCount: Math.min(record.itemCount, MAX_GALLERY_ITEMS),
  deviceId: catalogue.deviceId,
  // The machine's name is deliberately absent: the account's device list
  // records only the id and the kind, so no owner-chosen name ever leaves
  // this Mac.
  // The hidden flag rides the sync — a hidden local disappears from every
  // device that lists this mirror, same contract as a cloud gallery.
  hidden: Boolean(record.hiddenAt),
  // Creation access is checked before extraction or linking. A persisted
  // gallery's first sync is ordinary mirroring, even after trial expiry.
})

/** The request descriptor for one record — kept pure so tests can assert
 *  the wire shape without a fetch. */
export const deviceGalleryRequest = (
  apiBase: string,
  record: LocalGalleryRecord,
  catalogue: LocalCatalogue,
): { method: 'PUT'; url: string; body: DeviceGalleryInput } => ({
  method: 'PUT',
  url: `${apiBase.replace(/\/+$/, '')}/api/device-galleries/${record.id}`,
  body: deviceGalleryInput(record, catalogue),
})

export { parseDeviceGalleryInput }
