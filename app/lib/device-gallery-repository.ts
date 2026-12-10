import type { D1Database } from '@cloudflare/workers-types'
import type { DeviceGallery, DeviceGalleryInput } from '../../packages/core/device-gallery'
import { accountGalleryReconciliationStatements, assertAccountGalleryCreation, getStoredGallery, reconcileAccountGalleries } from './gallery-repository'
import { assertGalleryEditable, cameraRollRequiredError, GalleryPolicyError } from './gallery-policy'
import { getUserByAccountId } from './user-repository'
import { canUseCameraRoll, trialEndsAtFor } from '../../packages/core/account'
import { noteOwnerEvent } from './owner-events'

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

export const storedDeviceGallery = async (ownerId: string, id: string, env?: DeviceGalleryEnv): Promise<DeviceGallery | null> => {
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

const assertLinkEditable = async (ownerId: string, slug: string | undefined, storedSlug: string | undefined, env?: DeviceGalleryEnv): Promise<void> => {
  // An echo of the link already stored is a no-op retry, not a publish —
  // the same exemption readOnlySyncResult states. Only a link CHANGE onto
  // a read-only cloud gallery is refused.
  if (!slug || slug === storedSlug) return
  const linked = await getStoredGallery(ownerId, slug, env)
  if (linked) assertGalleryEditable(linked)
}

const readOnlySyncResult = (current: DeviceGallery, input: DeviceGalleryInput): DeviceGallery => {
  // A routine retry may echo the link already stored. A different link is a
  // publish mutation, not sync, and must not succeed with the stale slug.
  if (input.publicGallerySlug !== undefined && input.publicGallerySlug !== current.publicGallerySlug) {
    assertGalleryEditable(current)
  }
  return current
}

export const putDeviceGallery = async (ownerId: string, id: string, input: DeviceGalleryInput, env?: DeviceGalleryEnv): Promise<DeviceGallery> => {
  if (env?.DB) {
    const db = env.DB
    // An update can miss because its mirror vanished; an insert can conflict
    // because another writer created it. Re-read and take the opposite path
    // once, never looping indefinitely on a persistently racing row.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const current = await storedDeviceGallery(ownerId, id, env)
      assertDeviceIdentity(current, input.deviceId)
      // Sync propagates the server's refusal without rejecting an entire
      // batch. No content, timestamp, or public link changes on read-only.
      if (current?.readOnly) return readOnlySyncResult(current, input)
      if (!current) await assertAccountGalleryCreation(ownerId, env, {
        cameraRoll: input.creationSource === 'camera-roll',
        onLimit: () => noteOwnerEvent({ accountId: ownerId, kind: 'cap_reached', detail: 'limit' }, env),
      })
      await assertLinkEditable(ownerId, input.publicGallerySlug, current?.publicGallerySlug, env)
      const updatedAt = new Date().toISOString()
      const cameraRollInsert = !current && input.creationSource === 'camera-roll'
      const cameraRollUser = cameraRollInsert ? await getUserByAccountId(ownerId, env) : null
      const cameraRollTrialEndsAt = cameraRollUser?.cameraRollTrialRevokedAt ? null : trialEndsAtFor(cameraRollUser?.createdAt)
      const write = current
        ? db.prepare(`UPDATE device_galleries SET
            title = ?, source_kind = ?, item_count = ?,
            public_gallery_slug = COALESCE(?, public_gallery_slug),
            hidden = COALESCE(?, hidden), updated_at = ?,
            created_at = COALESCE(NULLIF(created_at, ''), updated_at)
            WHERE owner_id = ? AND id = ? AND read_only = 0 AND device_id = ?
              AND (? IS NULL
                OR ? = (SELECT public_gallery_slug FROM device_galleries WHERE owner_id = ? AND id = ?)
                OR NOT EXISTS (SELECT 1 FROM galleries WHERE owner_id = ? AND slug = ? AND read_only = 1))`)
          .bind(input.title, input.sourceKind, input.itemCount, input.publicGallerySlug ?? null,
            input.hidden === undefined ? null : Number(input.hidden), updatedAt,
            ownerId, id, input.deviceId,
            input.publicGallerySlug ?? null, input.publicGallerySlug ?? null, ownerId, id,
            ownerId, input.publicGallerySlug ?? null)
        : db.prepare(`INSERT INTO device_galleries
            (owner_id, id, title, source_kind, item_count, device_id, public_gallery_slug, hidden, updated_at, created_at, read_only)
            SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0
            WHERE NOT EXISTS (SELECT 1 FROM galleries WHERE owner_id = ? AND slug = ? AND read_only = 1)
              AND (? = 0 OR EXISTS (
                SELECT 1 FROM users WHERE account_id = ?
                  AND (tier = 'pro' OR (camera_roll_trial_revoked_at IS NULL AND datetime(?) > datetime('now')))
              ))`)
          .bind(ownerId, id, input.title, input.sourceKind, input.itemCount, input.deviceId,
            input.publicGallerySlug ?? null, input.hidden === undefined ? null : Number(input.hidden), updatedAt, updatedAt,
            ownerId, input.publicGallerySlug ?? null,
            cameraRollInsert ? 1 : 0, ownerId, cameraRollTrialEndsAt)
      let changes = 0
      try {
        const [result] = await db.batch(current
          ? [write]
          : [write, ...accountGalleryReconciliationStatements(ownerId, db)])
        changes = result.meta.changes ?? 0
      } catch (error) {
        if (!current && attempt === 0 && String(error).includes('UNIQUE')) continue
        throw error
      }
      if (changes > 0) {
        const stored = await storedDeviceGallery(ownerId, id, env)
        assertDeviceIdentity(stored, input.deviceId)
        if (!stored) throw new Error('Device gallery could not be stored')
        if (!current) {
          noteOwnerEvent({
            accountId: ownerId, kind: 'gallery_created', provider: 'local',
            detail: input.sourceKind === 'card' ? 'card' : 'folder',
          }, env)
        }
        return stored
      }

      const latest = await storedDeviceGallery(ownerId, id, env)
      if (latest) {
        assertDeviceIdentity(latest, input.deviceId)
        if (latest.readOnly) return readOnlySyncResult(latest, input)
        // A conflicting insert restarts on the row that won the race.
        if (!current && attempt === 0) continue
      } else if (current && attempt === 0) {
        // The update-only write proved the preflight row disappeared. The
        // next pass performs the full creation cap check before inserting.
        continue
      }
      // Zero changes can also be the linked cloud row's SQL read-only guard,
      // or a Camera Roll trial revoked while this admitted insert was in flight.
      // Validate the actual post-write state rather than trusting preflight.
      await assertLinkEditable(ownerId, input.publicGallerySlug, current?.publicGallerySlug, env)
      if (cameraRollInsert) {
        const latestUser = await getUserByAccountId(ownerId, env)
        const latestTrial = latestUser?.cameraRollTrialRevokedAt ? null : trialEndsAtFor(latestUser?.createdAt)
        if (!canUseCameraRoll(latestUser?.tier ?? 'free', latestTrial)) throw cameraRollRequiredError()
      }
      if (!latest && !current && attempt === 0) continue
      throw new Error('Device gallery could not be stored')
    }
    throw new Error('Device gallery could not be stored')
  }

  const current = await storedDeviceGallery(ownerId, id, env)
  assertDeviceIdentity(current, input.deviceId)
  if (current?.readOnly) return readOnlySyncResult(current, input)
  if (!current) await assertAccountGalleryCreation(ownerId, env, {
    cameraRoll: input.creationSource === 'camera-roll',
    onLimit: () => noteOwnerEvent({ accountId: ownerId, kind: 'cap_reached', detail: 'limit' }, env),
  })
  await assertLinkEditable(ownerId, input.publicGallerySlug, current?.publicGallerySlug, env)
  const updatedAt = new Date().toISOString()
  const store = memoryDeviceGalleries(ownerId)
  const latest = store.get(id) ?? null
  assertDeviceIdentity(latest, input.deviceId)
  if (latest?.readOnly) return { ...readOnlySyncResult(latest, input) }
  store.set(id, {
    id, title: input.title, sourceKind: input.sourceKind, itemCount: input.itemCount, deviceId: input.deviceId,
    updatedAt, createdAt: latest?.createdAt ?? updatedAt, readOnly: latest?.readOnly ?? false,
    ...(input.publicGallerySlug ?? latest?.publicGallerySlug ? { publicGallerySlug: input.publicGallerySlug ?? latest?.publicGallerySlug } : {}),
    ...((input.hidden ?? latest?.hidden) ? { hidden: true } : {}),
  })
  if (!current) {
    await reconcileAccountGalleries(ownerId, env)
    noteOwnerEvent({
      accountId: ownerId, kind: 'gallery_created', provider: 'local',
      detail: input.sourceKind === 'card' ? 'card' : 'folder',
    }, env)
  }
  return publicMemoryRecord(ownerId, store.get(id)!)
}

/** Link cleanup follows a deleted/renamed cloud identity, not an owner edit
 *  of the mirror's catalogue. It must also reach read-only mirrors. */
export const clearDeviceGalleryLink = (db: D1Database, ownerId: string, slug: string) =>
  db.prepare(`UPDATE device_galleries SET public_gallery_slug = NULL
    WHERE owner_id = ? AND public_gallery_slug = ?
      AND NOT EXISTS (SELECT 1 FROM galleries WHERE owner_id = ? AND slug = ?)`)
    .bind(ownerId, slug, ownerId, slug)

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
    const deletion = env.DB.prepare('DELETE FROM device_galleries WHERE owner_id = ? AND id = ? AND read_only = 0')
      .bind(ownerId, id)
    const [result] = await env.DB.batch([
      deletion,
      ...accountGalleryReconciliationStatements(ownerId, env.DB),
    ])
    if (!result.meta.changes) await assertStoredEditable(ownerId, id, env)
    removed = (result.meta.changes ?? 0) > 0
  } else {
    const current = memoryDeviceGalleries(ownerId).get(id)
    if (current) assertGalleryEditable(current)
    removed = memoryDeviceGalleries(ownerId).delete(id)
    if (removed) await reconcileAccountGalleries(ownerId, env)
  }
  return removed
}
