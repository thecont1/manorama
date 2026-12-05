import type { D1Database } from '@cloudflare/workers-types'
import type { DeviceGallery, DeviceGalleryInput } from '../../packages/core/device-gallery'
import { assertAccountGalleryCreation, getStoredGallery, reconcileAccountGalleries } from './gallery-repository'
import { assertGalleryEditable, GalleryPolicyError } from './gallery-policy'

export type DeviceGalleryEnv = { DB?: D1Database }

const runtimeDeviceGalleries = new Map<string, Map<string, DeviceGallery>>()

/** Internal dev-store seam for the combined account reconciliation. */
export const memoryDeviceGalleries = (ownerId: string): Map<string, DeviceGallery> => {
  let store = runtimeDeviceGalleries.get(ownerId)
  if (!store) {
    store = new Map()
    runtimeDeviceGalleries.set(ownerId, store)
  }
  return store
}

export const dropOwnerDeviceGalleries = (ownerId: string): void => { runtimeDeviceGalleries.delete(ownerId) }
export const resetDeviceGalleryStore = (): void => { runtimeDeviceGalleries.clear() }

type DeviceGalleryRow = {
  id: string
  title: string
  source_kind: string
  item_count: number
  device_id: string
  public_gallery_slug: string | null
  hidden: number | null
  updated_at: string
  created_at: string
  read_only: number
}

const rowToDeviceGallery = (row: DeviceGalleryRow): DeviceGallery => ({
  id: row.id,
  title: row.title,
  sourceKind: row.source_kind === 'card' ? 'card' : 'folder',
  itemCount: row.item_count,
  deviceId: row.device_id,
  updatedAt: row.updated_at,
  createdAt: row.created_at || row.updated_at,
  readOnly: Boolean(row.read_only),
  ...(row.public_gallery_slug ? { publicGallerySlug: row.public_gallery_slug } : {}),
  ...(row.hidden ? { hidden: true } : {}),
})

// Read-only public galleries still exist and still serve their URLs. Only a
// missing gallery conceals the link; an old slug cannot bind to its successor.
const DEVICE_GALLERY_SELECT = `SELECT d.id, d.title, d.source_kind, d.item_count, d.device_id, d.hidden,
  CASE WHEN g.slug IS NOT NULL THEN d.public_gallery_slug ELSE NULL END AS public_gallery_slug,
  d.updated_at, d.created_at, d.read_only
  FROM device_galleries d
  LEFT JOIN galleries g ON g.owner_id = d.owner_id AND g.slug = d.public_gallery_slug`

const publicMemoryRecord = async (ownerId: string, row: DeviceGallery): Promise<DeviceGallery> => {
  const copy = { ...row }
  if (copy.publicGallerySlug && !await getStoredGallery(ownerId, copy.publicGallerySlug)) delete copy.publicGallerySlug
  return copy
}

export const listDeviceGalleries = async (ownerId: string, env?: DeviceGalleryEnv): Promise<DeviceGallery[]> => {
  if (env?.DB) {
    const result = await env.DB.prepare(`${DEVICE_GALLERY_SELECT} WHERE d.owner_id = ? ORDER BY d.updated_at DESC, d.id ASC`)
      .bind(ownerId).all<DeviceGalleryRow>()
    return (result.results ?? []).map(rowToDeviceGallery)
  }
  return Promise.all([...memoryDeviceGalleries(ownerId).values()]
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id))
    .map((row) => publicMemoryRecord(ownerId, row)))
}

const storedDeviceGallery = async (ownerId: string, id: string, env?: DeviceGalleryEnv): Promise<DeviceGallery | null> => {
  if (env?.DB) {
    const row = await env.DB.prepare(`${DEVICE_GALLERY_SELECT} WHERE d.owner_id = ? AND d.id = ?`)
      .bind(ownerId, id).first<DeviceGalleryRow>()
    return row ? rowToDeviceGallery(row) : null
  }
  const row = memoryDeviceGalleries(ownerId).get(id)
  return row ? { ...row } : null
}

const assertDeviceIdentity = (current: DeviceGallery | null, deviceId: string): void => {
  // IDs are generated per device catalogue. Reusing another device's UUID
  // must not replace its mirror or turn two account slots into one.
  if (current && current.deviceId !== deviceId) {
    throw new GalleryPolicyError('DEVICE_GALLERY_CONFLICT', 'That gallery belongs to a different device. Sync it with a new gallery ID.')
  }
}

const assertLinkEditable = async (ownerId: string, slug: string | undefined, env?: DeviceGalleryEnv): Promise<void> => {
  if (!slug) return
  const linked = await getStoredGallery(ownerId, slug, env)
  if (linked) assertGalleryEditable(linked)
}

export const putDeviceGallery = async (ownerId: string, id: string, input: DeviceGalleryInput, env?: DeviceGalleryEnv): Promise<DeviceGallery> => {
  const current = await storedDeviceGallery(ownerId, id, env)
  assertDeviceIdentity(current, input.deviceId)
  // Sync propagates the server's refusal without rejecting an entire batch.
  // No content, timestamp, or public link is changed on a read-only row.
  if (current?.readOnly) return current
  if (!current) await assertAccountGalleryCreation(ownerId, env, { cameraRoll: input.creationSource === 'camera-roll' })
  await assertLinkEditable(ownerId, input.publicGallerySlug, env)
  const updatedAt = new Date().toISOString()
  if (env?.DB) {
    await env.DB.prepare(`INSERT INTO device_galleries
      (owner_id, id, title, source_kind, item_count, device_id, public_gallery_slug, hidden, updated_at, created_at, read_only)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0
      WHERE NOT EXISTS (SELECT 1 FROM galleries WHERE owner_id = ? AND slug = ? AND read_only = 1)
      ON CONFLICT(owner_id, id) DO UPDATE SET
        title = excluded.title, source_kind = excluded.source_kind, item_count = excluded.item_count,
        public_gallery_slug = COALESCE(excluded.public_gallery_slug, device_galleries.public_gallery_slug),
        hidden = COALESCE(excluded.hidden, device_galleries.hidden), updated_at = excluded.updated_at,
        created_at = COALESCE(NULLIF(device_galleries.created_at, ''), device_galleries.updated_at)
      WHERE device_galleries.read_only = 0 AND device_galleries.device_id = excluded.device_id`)
      .bind(ownerId, id, input.title, input.sourceKind, input.itemCount, input.deviceId,
        input.publicGallerySlug ?? null, input.hidden === undefined ? null : Number(input.hidden), updatedAt, updatedAt,
        ownerId, input.publicGallerySlug ?? null).run()
    const stored = await storedDeviceGallery(ownerId, id, env)
    assertDeviceIdentity(stored, input.deviceId)
    if (!stored?.readOnly) await assertLinkEditable(ownerId, input.publicGallerySlug, env)
    if (!stored) throw new Error('Device gallery could not be stored')
    // Reconcile only a creation: an update does not allocate another slot.
    if (!current) await reconcileAccountGalleries(ownerId, env)
    return (await storedDeviceGallery(ownerId, id, env))!
  }
  const store = memoryDeviceGalleries(ownerId)
  const latest = store.get(id) ?? null
  assertDeviceIdentity(latest, input.deviceId)
  if (latest?.readOnly) return { ...latest }
  store.set(id, {
    id, title: input.title, sourceKind: input.sourceKind, itemCount: input.itemCount, deviceId: input.deviceId,
    updatedAt, createdAt: latest?.createdAt ?? updatedAt, readOnly: latest?.readOnly ?? false,
    ...(input.publicGallerySlug ?? latest?.publicGallerySlug ? { publicGallerySlug: input.publicGallerySlug ?? latest?.publicGallerySlug } : {}),
    ...((input.hidden ?? latest?.hidden) ? { hidden: true } : {}),
  })
  if (!current) await reconcileAccountGalleries(ownerId, env)
  return publicMemoryRecord(ownerId, store.get(id)!)
}

/** Link cleanup follows a deleted/renamed cloud identity, not an owner edit
 *  of the mirror's catalogue. It must also reach read-only mirrors. */
export const clearDeviceGalleryLink = async (db: D1Database, ownerId: string, slug: string): Promise<void> => {
  await db.prepare('UPDATE device_galleries SET public_gallery_slug = NULL WHERE owner_id = ? AND public_gallery_slug = ?')
    .bind(ownerId, slug).run()
}

export const renameMemoryDeviceGalleryLink = (ownerId: string, slug: string, nextSlug: string | undefined): void => {
  for (const row of memoryDeviceGalleries(ownerId).values()) {
    if (row.publicGallerySlug === slug) row.publicGallerySlug = nextSlug
  }
}

const assertStoredEditable = async (ownerId: string, id: string, env?: DeviceGalleryEnv): Promise<void> => {
  const current = await storedDeviceGallery(ownerId, id, env)
  if (current) assertGalleryEditable(current)
}

export const setDeviceGalleryHidden = async (ownerId: string, id: string, hidden: boolean, env?: DeviceGalleryEnv): Promise<boolean> => {
  await assertStoredEditable(ownerId, id, env)
  if (env?.DB) {
    const result = await env.DB.prepare('UPDATE device_galleries SET hidden = ? WHERE owner_id = ? AND id = ? AND read_only = 0')
      .bind(Number(hidden), ownerId, id).run()
    if (!result.meta.changes) await assertStoredEditable(ownerId, id, env)
    return (result.meta.changes ?? 0) > 0
  }
  const current = memoryDeviceGalleries(ownerId).get(id)
  if (!current) return false
  assertGalleryEditable(current)
  current.hidden = hidden
  return true
}

export const deleteDeviceGallery = async (ownerId: string, id: string, env?: DeviceGalleryEnv): Promise<boolean> => {
  await assertStoredEditable(ownerId, id, env)
  let removed: boolean
  if (env?.DB) {
    const result = await env.DB.prepare('DELETE FROM device_galleries WHERE owner_id = ? AND id = ? AND read_only = 0')
      .bind(ownerId, id).run()
    if (!result.meta.changes) await assertStoredEditable(ownerId, id, env)
    removed = (result.meta.changes ?? 0) > 0
  } else {
    const current = memoryDeviceGalleries(ownerId).get(id)
    if (current) assertGalleryEditable(current)
    removed = memoryDeviceGalleries(ownerId).delete(id)
  }
  if (removed) await reconcileAccountGalleries(ownerId, env)
  return removed
}
