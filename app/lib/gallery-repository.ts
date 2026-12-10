import type { D1Database, D1PreparedStatement } from '@cloudflare/workers-types'
import { libraryLayout } from '../../packages/core/library-layout'
import { isVideoItem, mediaCountOf, type GalleryMediaItem, type GalleryManifest } from './imagesource'
import { getUserByAccountId } from './user-repository'
import { clearDeviceGalleryLink, memoryDeviceGalleries, renameMemoryDeviceGalleryLink } from './device-gallery-repository'
import { deleteGalleryKey } from './key-vault-repository'
import { assertGalleryEditable, cameraRollRequiredError, GalleryPolicyError, galleryLimitError } from './gallery-policy'
import { canCreateGallery, canUseCameraRoll, galleryLimit, trialEndsAtFor, type AccountTier } from '../../packages/core/account'
import { eventProviderFor, noteOwnerEvent } from './owner-events'

/**
 * Gallery storage. Every gallery belongs to exactly one owner (a Dropbox
 * account ID) — the composite key (owner_id, slug) means two owners can
 * independently use the same gallery slug. Public URLs resolve through
 * the owner first: /<owner_slug>/<gallery_slug>.
 *
 * D1 is the production store. Without the DB binding (vite dev, tests)
 * an in-memory store is used.
 */

export type GalleryRecord = GalleryManifest & {
  /** Random immutable identity for client-held keys; optional only while
   *  reading pre-0013 records and constructing legacy test fixtures. */
  id?: string
  manifestVersion?: number
  sourceUrl?: string
  createdAt?: string
  readOnly?: boolean
  pinnedAt?: string | null
  /** The Library-concealment timestamp — a display choice like the pin,
   *  but account-wide: every device and the web Library hide the gallery
   *  until it is cleared. Never changes its account-wide slot. */
  hiddenAt?: string | null
  keyRetiredAt?: string | null
  migrationDevices?: string[]
  /** The last completed source-freshness probe. Drives the Library-load
   *  check throttle — a manual refresh stamps it too (a rescan IS a read). */
  lastSourceCheckAt?: string | null
  /** The owner's manual rank inside the Library section the gallery is
   *  arranged in — written by a drag reorder. For a pinned gallery that
   *  is the strip section alone; its home card keeps arrival order.
   *  NULL keeps the default order (pin date for strips, arrival for
   *  compact) and sorts after every positioned sibling. */
  position?: number | null
}

type GalleryRow = {
  id: string | null
  manifest_version: number | null
  slug: string
  title: string
  caption: string | null
  date: string | null
  source_url: string | null
  images_json: string | null
  created_at: string | null
  read_only: number
  pinned_at: string | null
  hidden_at: string | null
  key_retired_at: string | null
  migration_devices: string | null
  last_source_check_at: string | null
  position: number | null
}

export type GalleryEnv = { DB?: D1Database }

const runtimeGalleries = new Map<string, Map<string, GalleryRecord>>()

const d1Configured = (env?: GalleryEnv): env is GalleryEnv & { DB: D1Database } =>
  Boolean(env?.DB)

const ownerStore = (ownerId: string) => {
  let store = runtimeGalleries.get(ownerId)
  if (!store) {
    store = new Map<string, GalleryRecord>()
    runtimeGalleries.set(ownerId, store)
  }
  return store
}

const normalizeRecord = (gallery: GalleryRecord): GalleryRecord => ({
  ...gallery,
  readOnly: gallery.readOnly ?? false,
  pinnedAt: gallery.pinnedAt ?? null,
  hiddenAt: gallery.hiddenAt ?? null,
  keyRetiredAt: gallery.keyRetiredAt ?? null,
  migrationDevices: gallery.migrationDevices ?? [],
  lastSourceCheckAt: gallery.lastSourceCheckAt ?? null,
  position: gallery.position ?? null,
})

const rowToRecord = (row: GalleryRow | null): GalleryRecord | null => {
  if (!row || !row.slug) return null
  const gallery: GalleryRecord = {
    id: row.id ?? undefined,
    manifestVersion: row.manifest_version ?? 1,
    slug: row.slug,
    title: row.title || row.slug,
    caption: row.caption ?? '',
    date: row.date ?? '',
    sourceUrl: row.source_url ?? undefined,
    createdAt: row.created_at ?? undefined,
    readOnly: Boolean(row.read_only),
    pinnedAt: row.pinned_at ?? null,
    hiddenAt: row.hidden_at ?? null,
    keyRetiredAt: row.key_retired_at ?? null,
    migrationDevices: JSON.parse(row.migration_devices || '[]') as string[],
    lastSourceCheckAt: row.last_source_check_at ?? null,
    position: row.position ?? null,
    images: [],
  }
  if (row.images_json) {
    try {
      const images = JSON.parse(row.images_json) as GalleryMediaItem[]
      if (Array.isArray(images)) gallery.images = images
    } catch {
      // A malformed images payload yields an empty gallery, not a crash.
    }
  }
  return gallery
}

const GALLERY_COLUMNS = 'id, manifest_version, slug, title, caption, date, source_url, images_json, created_at, read_only, pinned_at, hidden_at, key_retired_at, migration_devices, last_source_check_at, position'

type GalleryInsertRow = {
  id: string
  manifest_version: number
  slug: string
  title: string
  caption: string
  date: string
  source_url: string | null
  images_json: string
  created_at: string
  key_retired_at: string | null
  migration_devices: string
}

/** D1's row ceiling is the real constraint — the 1,000-item cap alone
 *  allows ~33 MB of worst-case exif/placeholder. 1.8 MB leaves headroom
 *  under the ~2 MB row limit for the row's other columns. */
export const MANIFEST_IMAGES_MAX_BYTES = 1_800_000
const manifestImagesJson = (images: readonly GalleryMediaItem[]): string => {
  const json = JSON.stringify(images)
  // D1's row limit is in UTF-8 bytes — json.length undercounts multibyte
  // metadata and would let an oversized row through.
  if (new TextEncoder().encode(json).byteLength > MANIFEST_IMAGES_MAX_BYTES) {
    throw new GalleryPolicyError('MANIFEST_TOO_LARGE', 'That manifest is too large to store — reduce the number of items or their metadata')
  }
  return json
}

const recordToRow = (gallery: GalleryRecord): GalleryInsertRow => ({
  id: gallery.id ?? crypto.randomUUID(),
  manifest_version: gallery.manifestVersion ?? 1,
  slug: gallery.slug,
  title: gallery.title,
  caption: gallery.caption ?? '',
  date: gallery.date ?? '',
  source_url: gallery.sourceUrl ?? null,
  images_json: manifestImagesJson(gallery.images),
  created_at: new Date(gallery.createdAt || Date.now()).toISOString(),
  key_retired_at: gallery.keyRetiredAt ?? null,
  migration_devices: JSON.stringify(gallery.migrationDevices ?? []),
})

const sortRecent = (galleries: GalleryRecord[]) => galleries.sort((a, b) => {
  const aTime = a.createdAt ? Date.parse(a.createdAt) : 0
  const bTime = b.createdAt ? Date.parse(b.createdAt) : 0
  return bTime - aTime || a.title.localeCompare(b.title)
})

/** Lists all of an owner's galleries, including hidden and read-only rows. */
export const listGalleries = async (ownerId: string, env?: GalleryEnv): Promise<GalleryRecord[]> => {
  if (d1Configured(env)) {
    const result = await env.DB
      .prepare(`SELECT ${GALLERY_COLUMNS} FROM galleries WHERE owner_id = ?`)
      .bind(ownerId).all<GalleryRow>()
    return sortRecent((result.results ?? []).map(rowToRecord).filter((item): item is GalleryRecord => item !== null))
  }
  return sortRecent([...ownerStore(ownerId).values()].map(normalizeRecord))
}

/** Account state never hides a gallery from its audience. */
export const getGallery = async (ownerId: string, slug: string, env?: GalleryEnv): Promise<GalleryRecord | null> => {
  const gallery = await getStoredGallery(ownerId, slug, env)
  return d1Configured(env) && !gallery?.images.length ? null : gallery
}

/** Reads the stored gallery, regardless of its editing permission. */
export const getStoredGallery = async (ownerId: string, slug: string, env?: GalleryEnv): Promise<GalleryRecord | null> => {
  if (d1Configured(env)) {
    const row = await env.DB
      .prepare(`SELECT ${GALLERY_COLUMNS} FROM galleries WHERE owner_id = ? AND slug = ?`)
      .bind(ownerId, slug)
      .first<GalleryRow>()
    return rowToRecord(row)
  }
  const stored = ownerStore(ownerId).get(slug)
  return stored ? normalizeRecord(stored) : null
}

const getStoredGalleryById = async (ownerId: string, id: string, env?: GalleryEnv): Promise<GalleryRecord | null> => {
  if (d1Configured(env)) {
    const row = await env.DB
      .prepare(`SELECT ${GALLERY_COLUMNS} FROM galleries WHERE owner_id = ? AND id = ?`)
      .bind(ownerId, id)
      .first<GalleryRow>()
    return rowToRecord(row)
  }
  const stored = [...ownerStore(ownerId).values()].find((gallery) => gallery.id === id)
  return stored ? normalizeRecord(stored) : null
}

// SQL may refuse a row demoted after the preflight. Report the same typed
// refusal rather than turning an account-state race into a missing gallery.
const galleryMutationMiss = async (ownerId: string, slug: string, env?: GalleryEnv): Promise<null> => {
  const latest = await getStoredGallery(ownerId, slug, env)
  if (latest) assertGalleryEditable(latest)
  return null
}

export type CreateWithinLimitResult =
  | { readonly ok: true; readonly gallery: GalleryRecord }
  | { readonly ok: false; readonly reason: 'limit' | 'conflict' | 'duplicate-source' }

/** The same preflight serves every cloud and local creation path. Updates
 *  never consume another slot. Camera Roll is checked only on graduation. */
export const assertAccountGalleryCreation = async (
  ownerId: string,
  env?: GalleryEnv,
  options?: { cameraRoll?: boolean; count?: number; onLimit?: () => void },
): Promise<void> => {
  const user = await getUserByAccountId(ownerId, env)
  const tier = user?.tier ?? 'free'
  const trialEndsAt = user?.cameraRollTrialRevokedAt ? null : trialEndsAtFor(user?.createdAt)
  if (options?.cameraRoll && !canUseCameraRoll(tier, trialEndsAt)) throw cameraRollRequiredError()
  if (!canCreateGallery(tier, await countGalleries(ownerId, env), options?.count ?? 1)) {
    // Only real creation attempts pass onLimit — the allowance probe must
    // not mint cap_reached events for owners who never tried to create.
    options?.onLimit?.()
    throw galleryLimitError(tier)
  }
}

/** Check-then-act is deliberate: a racing insertion survives, with overflow
 *  reconciled to read-only rather than rejecting a completed sync write. */
export const createGalleryWithinLimit = async (
  ownerId: string,
  gallery: GalleryRecord,
  env?: GalleryEnv,
  executionCtx?: { waitUntil?: (promise: Promise<unknown>) => void },
): Promise<CreateWithinLimitResult> => {
  const row = recordToRow(gallery)
  try {
    await assertAccountGalleryCreation(ownerId, env, {
      onLimit: () => noteOwnerEvent({ accountId: ownerId, kind: 'cap_reached', detail: 'limit' }, env, executionCtx),
    })
  } catch (error) {
    if (error instanceof GalleryPolicyError && error.code === 'GALLERY_LIMIT') return { ok: false, reason: 'limit' }
    throw error
  }
  if (d1Configured(env)) {
    try {
      const insert = env.DB.prepare(
        `INSERT INTO galleries (id, manifest_version, slug, owner_id, title, caption, date, source_url, images_json, created_at, read_only)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
      ).bind(row.id, row.manifest_version, row.slug, ownerId, row.title, row.caption, row.date, row.source_url, row.images_json, row.created_at)
      await env.DB.batch([insert, ...accountGalleryReconciliationStatements(ownerId, env.DB)])
    } catch (error) {
      const message = String(error)
      if (message.includes('galleries.owner_id, galleries.source_url')) return { ok: false, reason: 'duplicate-source' }
      if (message.includes('UNIQUE')) return { ok: false, reason: 'conflict' }
      throw error
    }
  } else {
    const store = ownerStore(ownerId)
    if (store.has(row.slug)) return { ok: false, reason: 'conflict' }
    if (row.source_url && [...store.values()].some((item) => item.sourceUrl === row.source_url)) return { ok: false, reason: 'duplicate-source' }
    store.set(row.slug, normalizeRecord({
      ...gallery, id: row.id, manifestVersion: row.manifest_version,
      sourceUrl: row.source_url ?? undefined, createdAt: row.created_at, readOnly: false,
    }))
    await reconcileAccountGalleries(ownerId, env)
  }
  const inserted = await getStoredGalleryById(ownerId, row.id, env)
  if (!inserted) throw new Error('That gallery could not be stored')
  noteOwnerEvent({
    accountId: ownerId,
    kind: 'gallery_created',
    provider: eventProviderFor(gallery.sourceUrl),
    detail: gallery.manifestVersion === 2 ? 'v2' : 'v1',
  }, env, executionCtx)
  return { ok: true, gallery: inserted }
}

export const createGallery = async (ownerId: string, gallery: GalleryRecord, env?: GalleryEnv): Promise<GalleryRecord> => {
  const result = await createGalleryWithinLimit(ownerId, gallery, env)
  if (result.ok) return result.gallery
  if (result.reason === 'limit') throw galleryLimitError((await getUserByAccountId(ownerId, env))?.tier ?? 'free')
  if (result.reason === 'duplicate-source') throw new Error('A gallery from that link already exists')
  throw new Error('That gallery URL is already in use')
}

/** Updates an existing gallery row in place via an atomic D1 UPDATE (no
 *  create-then-delete). When `expected.migrationDevices` is supplied the
 *  write is conditional on migration_devices still holding that snapshot —
 *  the state the caller's verified-device union was built from — so two
 *  devices migrating concurrently cannot silently drop each other. A
 *  conditional miss returns null like a missing row; callers that need the
 *  distinction re-read before retrying. Returns null when no row matches
 *  and throws a typed read-only error for read-only galleries. */
export const updateGalleryRecord = async (ownerId: string, gallery: GalleryRecord, env?: GalleryEnv, expected?: { migrationDevices?: string[] }): Promise<GalleryRecord | null> => {
  if (d1Configured(env)) {
    const current = await getStoredGallery(ownerId, gallery.slug, env)
    if (!current) return null
    assertGalleryEditable(current)
    const row = recordToRow({
      ...gallery,
      manifestVersion: gallery.manifestVersion ?? current.manifestVersion,
      keyRetiredAt: gallery.keyRetiredAt ?? current.keyRetiredAt,
      migrationDevices: gallery.migrationDevices ?? current.migrationDevices,
    })
    const result = await env.DB.prepare(
      `UPDATE galleries SET manifest_version = ?, title = ?, caption = ?, date = ?, source_url = ?, images_json = ?, key_retired_at = ?, migration_devices = ?
       WHERE owner_id = ? AND slug = ? AND read_only = 0${expected ? ' AND migration_devices = ?' : ''}`,
    ).bind(row.manifest_version, row.title, row.caption, row.date, row.source_url, row.images_json, row.key_retired_at, row.migration_devices, ownerId, gallery.slug, ...(expected ? [JSON.stringify(expected.migrationDevices ?? [])] : [])).run()
    if ((result.meta.changes ?? 0) === 0) return galleryMutationMiss(ownerId, gallery.slug, env)
    return getStoredGallery(ownerId, gallery.slug, env)
  }
  const store = ownerStore(ownerId)
  const current = store.get(gallery.slug)
  if (!current) return null
  assertGalleryEditable(current)
  if (expected && JSON.stringify(current.migrationDevices ?? []) !== JSON.stringify(expected.migrationDevices ?? [])) return null
  const updated: GalleryRecord = {
    ...gallery,
    id: current.id,
    manifestVersion: gallery.manifestVersion ?? current.manifestVersion,
    keyRetiredAt: gallery.keyRetiredAt ?? current.keyRetiredAt ?? null,
    migrationDevices: gallery.migrationDevices ?? current.migrationDevices ?? [],
    createdAt: current.createdAt,
    readOnly: current.readOnly ?? false,
    pinnedAt: current.pinnedAt ?? null,
    hiddenAt: current.hiddenAt ?? null,
    position: current.position ?? null,
    lastSourceCheckAt: current.lastSourceCheckAt ?? null,
  }
  store.set(gallery.slug, updated)
  return updated
}

/** Updates only the images_json column of an existing gallery, leaving
 *  metadata (title, caption, date) untouched. Used by the refresh flow so
 *  a concurrent metadata change is not overwritten with stale read data.
 *  manifestVersion is written only when a caller supplies it — a refresh
 *  that persisted a client-scanned manifest promotes the gallery to it.
 *  Throws a typed read-only error for read-only galleries. */
export const updateGalleryImages = async (ownerId: string, slug: string, images: readonly GalleryMediaItem[], env?: GalleryEnv, manifestVersion?: number, sourceCheckedAt?: string): Promise<GalleryRecord | null> => {
  const imagesJson = manifestImagesJson(images)
  if (d1Configured(env)) {
    const current = await getStoredGallery(ownerId, slug, env)
    if (!current) return null
    assertGalleryEditable(current)
    const sets = `images_json = ?${manifestVersion === undefined ? '' : ', manifest_version = ?'}${sourceCheckedAt ? ', last_source_check_at = ?' : ''}`
    const binds = [imagesJson, ...(manifestVersion === undefined ? [] : [manifestVersion]), ...(sourceCheckedAt ? [sourceCheckedAt] : [])]
    const result = await env.DB.prepare(
      `UPDATE galleries SET ${sets} WHERE owner_id = ? AND slug = ? AND read_only = 0`,
    ).bind(...binds, ownerId, slug).run()
    if ((result.meta.changes ?? 0) === 0) return galleryMutationMiss(ownerId, slug, env)
    return getStoredGallery(ownerId, slug, env)
  }
  const store = ownerStore(ownerId)
  const current = store.get(slug)
  if (!current) return null
  assertGalleryEditable(current)
  const updated = { ...normalizeRecord(current), images: [...images], ...(manifestVersion === undefined ? {} : { manifestVersion }), ...(sourceCheckedAt ? { lastSourceCheckAt: sourceCheckedAt } : {}) }
  store.set(slug, updated)
  return updated
}

/** Applies supplied title or caption fields to an editable gallery. Returns null
 *  when the gallery is missing and throws a typed error when it is read-only. */
export const updateGalleryMetadata = async (ownerId: string, slug: string, patch: { title?: string; caption?: string }, env?: GalleryEnv): Promise<GalleryRecord | null> => {
  if (d1Configured(env)) {
    const current = await getStoredGallery(ownerId, slug, env)
    if (!current) return null
    assertGalleryEditable(current)
    const sets: string[] = []
    const params: unknown[] = []
    if (patch.title !== undefined) { sets.push('title = ?'); params.push(patch.title) }
    if (patch.caption !== undefined) { sets.push('caption = ?'); params.push(patch.caption) }
    if (sets.length === 0) return current
    params.push(ownerId, slug)
    const result = await env.DB.prepare(
      `UPDATE galleries SET ${sets.join(', ')} WHERE owner_id = ? AND slug = ? AND read_only = 0`,
    ).bind(...params).run()
    if ((result.meta.changes ?? 0) === 0) return galleryMutationMiss(ownerId, slug, env)
    return getStoredGallery(ownerId, slug, env)
  }
  const store = ownerStore(ownerId)
  const current = store.get(slug)
  if (!current) return null
  assertGalleryEditable(current)
  const updated: GalleryRecord = {
    ...normalizeRecord(current),
    title: patch.title ?? current.title,
    caption: patch.caption ?? current.caption,
    createdAt: current.createdAt || new Date().toISOString(),
  }
  store.set(slug, updated)
  return updated
}

/** Renames an editable gallery. Returns null when it is missing and throws when
 *  the gallery is read-only or the owner already uses the target slug. */
export const updateGallerySlug = async (ownerId: string, slug: string, nextSlug: string, env?: GalleryEnv): Promise<GalleryRecord | null> => {
  if (d1Configured(env)) {
    const current = await getStoredGallery(ownerId, slug, env)
    if (!current) return null
    assertGalleryEditable(current)
    if (slug === nextSlug) return current
    try {
      const result = await env.DB.prepare(
        `UPDATE galleries SET slug = ? WHERE owner_id = ? AND slug = ? AND read_only = 0`,
      ).bind(nextSlug, ownerId, slug).run()
      if ((result.meta.changes ?? 0) === 0) return galleryMutationMiss(ownerId, slug, env)
      // The rename frees the old name: device links follow the gallery to
      // its new slug rather than staying behind for a stranger to inherit.
      await env.DB.prepare(
        `UPDATE device_galleries SET public_gallery_slug = ? WHERE owner_id = ? AND public_gallery_slug = ?`,
      ).bind(nextSlug, ownerId, slug).run()
      return getStoredGallery(ownerId, nextSlug, env)
    } catch (error) {
      // UNIQUE constraint violation on (owner_id, slug) — another gallery
      // already holds the target slug.
      if (String(error).includes('UNIQUE')) throw new Error('That gallery URL is already in use')
      throw error
    }
  }
  const store = ownerStore(ownerId)
  const current = store.get(slug)
  if (!current) return null
  assertGalleryEditable(current)
  if (slug === nextSlug) return normalizeRecord(current)
  if (store.has(nextSlug)) throw new Error('That gallery URL is already in use')
  const nextGallery = { ...normalizeRecord(current), slug: nextSlug }
  store.delete(slug)
  store.set(nextSlug, nextGallery)
  renameMemoryDeviceGalleryLink(ownerId, slug, nextSlug)
  return nextGallery
}

/** Pinning is pure display and remains available for read-only galleries. */
export const setGalleryPinned = async (ownerId: string, slug: string, pinned: boolean, env?: GalleryEnv): Promise<GalleryRecord | null> => {
  const pinnedAt = pinned ? new Date().toISOString() : null
  if (d1Configured(env)) {
    // A pinned entry's `position` is its strip rank; an unpinned one reads
    // it as a home-section rank. Clearing on an actual pinned→unpinned
    // transition keeps a strip reorder from leaping the card into the
    // middle of the home arrangement — it returns to arrival order like
    // any unpositioned card. An already-unpinned card keeps the home rank
    // it holds: the CASE reads the pre-update `pinned_at`, so a redundant
    // unpin call does not erase it.
    const result = await env.DB
      .prepare(`UPDATE galleries SET pinned_at = ?, position = CASE WHEN ? IS NULL AND pinned_at IS NOT NULL THEN NULL ELSE position END WHERE owner_id = ? AND slug = ?`)
      .bind(pinnedAt, pinnedAt, ownerId, slug).run()
    if ((result.meta.changes ?? 0) === 0) return galleryMutationMiss(ownerId, slug, env)
    return getStoredGallery(ownerId, slug, env)
  }
  const store = ownerStore(ownerId)
  const current = store.get(slug)
  if (!current) return null
  const normalized = normalizeRecord(current)
  const updated = { ...normalized, pinnedAt, position: pinnedAt === null && normalized.pinnedAt !== null ? null : normalized.position }
  store.set(slug, updated)
  return updated
}

/** Writes the owner's manual Library ranks in one pass — the drag
 *  reorder's persistence. Positions are per-section ranks, so callers
 *  send dense integers for every card in the section they arranged;
 *  slugs the account does not own simply match no row. */
export const setGalleryPositions = async (ownerId: string, positions: Record<string, number>, env?: GalleryEnv): Promise<void> => {
  const entries = Object.entries(positions).filter(([, position]) => Number.isFinite(position))
  if (!entries.length) return
  if (d1Configured(env)) {
    const json = JSON.stringify(Object.fromEntries(entries))
    const readFlags = async () => (await env.DB.prepare(`SELECT slug, read_only FROM galleries
      WHERE owner_id = ? AND slug IN (SELECT key FROM json_each(?))`)
      .bind(ownerId, json).all<{ slug: string; read_only: number }>()).results ?? []
    // A section map includes locked cards because they still occupy the
    // owner's arrangement. They are fixed points, not a veto: writable rows
    // in the same map still move, while locked rows keep the rank they had.
    const partition = async () => {
      const flags = await readFlags()
      const editableSlugs = new Set(flags.filter((row) => !row.read_only).map((row) => row.slug))
      const lockedSlugs = new Set(flags.filter((row) => row.read_only).map((row) => row.slug))
      return {
        editable: entries.filter(([slug]) => editableSlugs.has(slug)),
        locked: entries.filter(([slug]) => lockedSlugs.has(slug)),
      }
    }
    const initial = await partition()
    // A map aimed only at locked rows is still a read-only mutation attempt.
    // In a mixed map the locked rows are fixed points and the live rows move.
    if (!initial.editable.length && initial.locked.length) assertGalleryEditable({ readOnly: true })
    let targets = initial.editable
    for (let attempt = 0; attempt < 2 && targets.length; attempt += 1) {
      const updateJson = JSON.stringify(Object.fromEntries(targets))
      const result = await env.DB.prepare(`UPDATE galleries
        SET position = (SELECT value FROM json_each(?) WHERE key = galleries.slug)
        WHERE owner_id = ? AND slug IN (SELECT key FROM json_each(?)) AND read_only = 0`)
        .bind(updateJson, ownerId, updateJson).run()
      if ((result.meta.changes ?? 0) >= targets.length) return
      const after = await partition()
      const remaining = after.editable
      if (!remaining.length) {
        if (after.locked.length) assertGalleryEditable({ readOnly: true })
        return
      }
      if (attempt === 0) {
        // The demote/promote race in galleryMutationMiss can otherwise turn
        // a no-op write into a false success. Retry the rows editable now;
        // rows still locked are fixed points and intentionally unsent.
        targets = remaining
        continue
      }
      throw new Error('The library order changed while it was being saved')
    }
    return
  }
  const store = ownerStore(ownerId)
  const existing = entries.map(([slug]) => store.get(slug)).filter((row): row is NonNullable<typeof row> => Boolean(row))
  if (existing.length && existing.every((row) => row.readOnly)) assertGalleryEditable({ readOnly: true })
  for (const [slug, position] of entries) {
    const current = store.get(slug)
    if (current && !current.readOnly) store.set(slug, { ...normalizeRecord(current), position })
  }
}

/** Sets or clears the hidden timestamp — the Library's declutter/privacy
 *  flag. Account-wide like the pin (every device and the web Library honor
 *  it). Read-only rows cannot change their hidden state. */
export const setGalleryHidden = async (ownerId: string, slug: string, hidden: boolean, env?: GalleryEnv): Promise<GalleryRecord | null> => {
  const hiddenAt = hidden ? new Date().toISOString() : null
  if (d1Configured(env)) {
    const current = await getStoredGallery(ownerId, slug, env)
    if (!current) return null
    assertGalleryEditable(current)
    const result = await env.DB
      .prepare(`UPDATE galleries SET hidden_at = ? WHERE owner_id = ? AND slug = ? AND read_only = 0`)
      .bind(hiddenAt, ownerId, slug).run()
    if ((result.meta.changes ?? 0) === 0) return galleryMutationMiss(ownerId, slug, env)
    return getStoredGallery(ownerId, slug, env)
  }
  const store = ownerStore(ownerId)
  const current = store.get(slug)
  if (!current) return null
  assertGalleryEditable(current)
  const updated = { ...normalizeRecord(current), hiddenAt }
  store.set(slug, updated)
  return updated
}

/** Stamps the source-freshness probe: the gallery's provider source was
 *  checked at `at` (now by default). Written on every real probe attempt —
 *  including inconclusive ones, since a failed listing still spent the
 *  provider call the throttle exists to limit — and on a manual refresh,
 *  which is itself a full source read. Returns null like the other
 *  single-flag writers when no row matches. */
export const markGallerySourceChecked = async (ownerId: string, slug: string, env?: GalleryEnv, at = new Date().toISOString()): Promise<GalleryRecord | null> => {
  if (d1Configured(env)) {
    const current = await getStoredGallery(ownerId, slug, env)
    if (!current) return null
    assertGalleryEditable(current)
    const result = await env.DB
      .prepare(`UPDATE galleries SET last_source_check_at = ? WHERE owner_id = ? AND slug = ? AND read_only = 0`)
      .bind(at, ownerId, slug).run()
    if ((result.meta.changes ?? 0) === 0) return galleryMutationMiss(ownerId, slug, env)
    return getStoredGallery(ownerId, slug, env)
  }
  const store = ownerStore(ownerId)
  const current = store.get(slug)
  if (!current) return null
  assertGalleryEditable(current)
  const updated = { ...normalizeRecord(current), lastSourceCheckAt: at }
  store.set(slug, updated)
  return updated
}

/** Order/dedupe key: `ref` when the provider gives a stable item ID
 *  (Drive file ID, iCloud photo GUID), else the filename (Dropbox names
 *  are unique per folder). Identical for images and videos — a mixed
 *  gallery orders and dedupes through exactly one key path. */
const imageKey = (image: GalleryMediaItem) => image.ref ?? image.filename

/** Reorders known items by provider key, appending omitted items in their
 *  existing order. Throws a typed read-only error for read-only galleries. */
export const updateGalleryOrder = async (ownerId: string, slug: string, order: string[], env?: GalleryEnv): Promise<GalleryRecord | null> => {
  const reorder = (current: GalleryRecord) => {
    const byKey = new Map(current.images.map((image) => [imageKey(image), image]))
    const reordered = order.map((key) => byKey.get(key)).filter((image): image is GalleryMediaItem => Boolean(image))
    const seen = new Set(reordered.map(imageKey))
    current.images.forEach((image) => { if (!seen.has(imageKey(image))) reordered.push(image) })
    return reordered
  }
  if (d1Configured(env)) {
    const current = await getStoredGallery(ownerId, slug, env)
    if (!current) return null
    assertGalleryEditable(current)
    const reordered = reorder(current)
    const result = await env.DB.prepare(
      `UPDATE galleries SET images_json = ? WHERE owner_id = ? AND slug = ? AND read_only = 0`,
    ).bind(JSON.stringify(reordered), ownerId, slug).run()
    if ((result.meta.changes ?? 0) === 0) return galleryMutationMiss(ownerId, slug, env)
    return { ...current, images: reordered }
  }
  const store = ownerStore(ownerId)
  const current = store.get(slug)
  if (!current) return null
  assertGalleryEditable(current)
  const reordered = reorder(current)
  const updated = { ...normalizeRecord(current), images: reordered }
  store.set(slug, updated)
  return updated
}

/** Sets the owner-visible `hidden` flag on the given provider keys and
 *  clears it everywhere else. The flag — not removal — is what a source
 *  refresh merges against, so a hidden item stays hidden instead of being
 *  rediscovered and appended. Throws a typed error for read-only
 *  galleries. */
export const updateGalleryHidden = async (ownerId: string, slug: string, hiddenKeys: readonly string[], env?: GalleryEnv): Promise<GalleryRecord | null> => {
  const mark = (current: GalleryRecord) => {
    const keys = new Set(hiddenKeys)
    return current.images.map((image) => {
      const hidden = keys.has(imageKey(image))
      if (hidden === (image.hidden === true)) return image
      const next = { ...image }
      if (hidden) next.hidden = true
      else delete next.hidden
      return next
    })
  }
  if (d1Configured(env)) {
    const current = await getStoredGallery(ownerId, slug, env)
    if (!current) return null
    assertGalleryEditable(current)
    const marked = mark(current)
    const result = await env.DB.prepare(
      `UPDATE galleries SET images_json = ? WHERE owner_id = ? AND slug = ? AND read_only = 0`,
    ).bind(JSON.stringify(marked), ownerId, slug).run()
    if ((result.meta.changes ?? 0) === 0) return galleryMutationMiss(ownerId, slug, env)
    return { ...current, images: marked }
  }
  const store = ownerStore(ownerId)
  const current = store.get(slug)
  if (!current) return null
  assertGalleryEditable(current)
  const marked = mark(current)
  const updated = { ...normalizeRecord(current), images: marked }
  store.set(slug, updated)
  return updated
}

/** The trimmed item shape the admin dashboard receives. Video entries
 *  additionally carry `type`, `durationSeconds` and `poster` so the rail
 *  can badge them; image entries are byte-identical to before — no `type`
 *  key is invented for them. */
const previewImages = (images: readonly GalleryMediaItem[]) => images.map((image) => {
  const { id, ref, filename, src, width, height, alt, placeholder, variants } = image
  const base = {
    id, ref, filename, src, width, height, alt, placeholder, variants,
    ...('media' in image && image.media ? { media: image.media } : {}),
    ...('contentVersion' in image && image.contentVersion ? { contentVersion: image.contentVersion } : {}),
    ...('fidelity' in image && image.fidelity ? { fidelity: image.fidelity } : {}),
    ...('thumbnailFidelity' in image && image.thumbnailFidelity ? { thumbnailFidelity: image.thumbnailFidelity } : {}),
  }
  // `hidden` stays optional like the stored flag — the conditional spread
  // keeps it absent on visible items, so summary shapes are unchanged.
  const flagged = { ...base, ...(image.hidden ? { hidden: true as const } : {}) }
  return isVideoItem(image)
    ? { ...flagged, type: 'video' as const, durationSeconds: image.durationSeconds, poster: image.poster }
    : flagged
})

export const deleteGallery = async (ownerId: string, slug: string, env?: GalleryEnv, executionCtx?: { waitUntil?: (promise: Promise<unknown>) => void }): Promise<boolean> => {
  const current = await getStoredGallery(ownerId, slug, env)
  if (!current) return false
  assertGalleryEditable(current)
  const galleryId = current.id
  if (d1Configured(env)) {
    const deletion = env.DB
      .prepare('DELETE FROM galleries WHERE owner_id = ? AND slug = ? AND read_only = 0')
      .bind(ownerId, slug)
    // The device link bound to this gallery — a different gallery that
    // later takes the slug must not inherit it. The unconditional UPDATE
    // is a no-op when no mirror points at this slug.
    const [result] = await env.DB.batch([
      deletion,
      clearDeviceGalleryLink(env.DB, ownerId, slug),
      ...accountGalleryReconciliationStatements(ownerId, env.DB),
    ])
    const removed = (result.meta.changes ?? 0) > 0
    // Its escrowed key is ciphertext nobody can open for a row that no
    // longer exists — best-effort: a failed sweep must not fail the delete.
    if (removed && galleryId) await deleteGalleryKey(ownerId, galleryId, env).catch(() => undefined)
    if (!removed) await galleryMutationMiss(ownerId, slug, env)
    if (removed) {
      noteOwnerEvent({
        accountId: ownerId, kind: 'gallery_deleted',
        provider: eventProviderFor(current.sourceUrl),
      }, env, executionCtx)
    }
    return removed
  }
  const latest = ownerStore(ownerId).get(slug)
  if (latest) assertGalleryEditable(latest)
  const removed = ownerStore(ownerId).delete(slug)
  if (removed) renameMemoryDeviceGalleryLink(ownerId, slug, undefined)
  if (removed && galleryId) await deleteGalleryKey(ownerId, galleryId, env).catch(() => undefined)
  if (removed) await reconcileAccountGalleries(ownerId, env)
  if (removed) {
    noteOwnerEvent({
      accountId: ownerId, kind: 'gallery_deleted',
      provider: eventProviderFor(current.sourceUrl),
    }, env, executionCtx)
  }
  return removed
}

/** Every cloud row and every device mirror counts, hidden or read-only. */
export const countGalleries = async (ownerId: string, env?: GalleryEnv): Promise<number> => {
  if (d1Configured(env)) {
    const row = await env.DB.prepare(
      `SELECT (SELECT COUNT(*) FROM galleries WHERE owner_id = ?) +
              (SELECT COUNT(*) FROM device_galleries WHERE owner_id = ?) AS count`,
    ).bind(ownerId, ownerId).first<{ count: number }>()
    return row?.count ?? 0
  }
  return ownerStore(ownerId).size + memoryDeviceGalleries(ownerId).size
}

/** Internal batch builder shared with setUserTier. When a target tier is
 *  supplied, run these BEFORE the tier UPDATE in the same D1 batch. That
 *  keeps the billing freshness predicate intact for every statement, so
 *  even a replay racing a newer event cannot mutate gallery permissions. */
export const accountGalleryReconciliationStatements = (
  ownerId: string,
  db: D1Database,
  transition?: { tier: AccountTier; billingEvent?: { timestampMs: number; eventId: string } },
): D1PreparedStatement[] => {
  const event = transition?.billingEvent
  const guard = event ? ` AND EXISTS (SELECT 1 FROM users WHERE account_id = ? AND (
    billing_event_timestamp_ms IS NULL OR billing_event_timestamp_ms < ? OR
    (billing_event_timestamp_ms = ? AND COALESCE(billing_event_id, '') < ?)))` : ''
  const guardBinds = event ? [ownerId, event.timestampMs, event.timestampMs, event.eventId] : []
  const limit = transition ? String(galleryLimit(transition.tier))
    : `CASE WHEN (SELECT tier FROM users WHERE account_id = ?) = 'pro' THEN ${galleryLimit('pro')} ELSE ${galleryLimit('free')} END`
  // Applying the paid tier clears ALL flags, including a rare over-99 race
  // straggler. Repeating the tier application must not undo that revival.
  const revive = transition?.tier === 'pro' ? '1' : '0'
  return (['cloud', 'device'] as const).map((type) => {
    const table = type === 'cloud' ? 'galleries' : 'device_galleries'
    const key = type === 'cloud' ? 'slug' : 'id'
    return db.prepare(`WITH ranked AS (
      SELECT kind, row_key, ROW_NUMBER() OVER (ORDER BY COALESCE(julianday(created_at), 0), kind, stable_id, row_key) AS rank
      FROM (
        SELECT 'cloud' AS kind, slug AS row_key, COALESCE(id, slug) AS stable_id, created_at FROM galleries WHERE owner_id = ?
        UNION ALL
        SELECT 'device', id, id, COALESCE(NULLIF(created_at, ''), updated_at) FROM device_galleries WHERE owner_id = ?
      )
    ) UPDATE ${table} SET read_only = CASE WHEN ${revive} THEN 0 ELSE
      (SELECT rank FROM ranked WHERE kind = '${type}' AND row_key = ${table}.${key}) > ${limit} END
      WHERE owner_id = ?${guard}`)
      .bind(ownerId, ownerId, ...(transition ? [] : [ownerId]), ownerId, ...guardBinds)
  })
}

/** Synchronous counterpart for the dev store: tier and flags move without
 *  an await boundary, matching the D1 batch's all-or-nothing visibility. */
export const reconcileMemoryAccountGalleries = (ownerId: string, tier: AccountTier, revive = false): void => {
  const records = [
    ...[...ownerStore(ownerId).values()].map((row) => ({ row, kind: 'cloud', id: row.id ?? row.slug, key: row.slug })),
    ...[...memoryDeviceGalleries(ownerId).values()].map((row) => ({ row, kind: 'device', id: row.id, key: row.id })),
  ]
  const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0
  const timestamp = (value?: string) => value ? Date.parse(value.includes('T') ? value : `${value.replace(' ', 'T')}Z`) || 0 : 0
  records.sort((a, b) => timestamp(a.row.createdAt) - timestamp(b.row.createdAt)
    || compare(a.kind, b.kind) || compare(a.id, b.id) || compare(a.key, b.key))
  records.forEach(({ row }, index) => { row.readOnly = !revive && index >= galleryLimit(tier) })
}

export const reconcileAccountGalleries = async (ownerId: string, env?: GalleryEnv): Promise<void> => {
  if (d1Configured(env)) {
    await env.DB.batch(accountGalleryReconciliationStatements(ownerId, env.DB))
    return
  }
  const user = await getUserByAccountId(ownerId, env)
  reconcileMemoryAccountGalleries(ownerId, user?.tier ?? 'free')
}

export const toSummary = (gallery: GalleryRecord) => {
  // stills/videos count what the published gallery shows — the route
  // filters `hidden` — while `hidden` carries the concealed total so owner
  // surfaces can state it. `imageCount` stays the full count: the native
  // vault's "Saving n of imageCount" progress reads it.
  const visible = gallery.images.filter((image) => !image.hidden)
  const { stills, videos } = mediaCountOf(visible)
  return { id: gallery.id, manifestVersion: gallery.manifestVersion ?? 1, slug: gallery.slug, title: gallery.title, caption: gallery.caption, date: gallery.date, imageCount: gallery.images.length, mediaCount: { stills, videos, hidden: gallery.images.length - visible.length }, sourceUrl: gallery.sourceUrl, createdAt: gallery.createdAt, readOnly: gallery.readOnly ?? false, pinnedAt: gallery.pinnedAt ?? null, hiddenAt: gallery.hiddenAt ?? null, keyRetiredAt: gallery.keyRetiredAt ?? null, lastSourceCheckAt: gallery.lastSourceCheckAt ?? null, position: gallery.position ?? null, images: previewImages(gallery.images) }
}
export type GallerySummary = ReturnType<typeof toSummary>

/** The Library's payload diet: a gallery with a strip view ships its
 *  whole rail in stored order (hidden items ride along — the owner rail
 *  dims them, and the same summary's compact card finds its cover among
 *  them), every other gallery ships only its first visible item as a
 *  cover, and every summary keeps its real counts. `layout` names the
 *  payload treatment so the Admin island never recomputes it. */
export const toLibrarySummaries = (galleries: readonly GalleryRecord[], tier: AccountTier) => {
  const layout = libraryLayout(galleries, tier)
  const strips = new Set(layout.strips)
  return galleries.map((gallery) => {
    const summary = toSummary(gallery)
    if (strips.has(gallery.slug)) return { ...summary, layout: 'strip' as const }
    return { ...summary, images: summary.images.filter((image) => !image.hidden).slice(0, 1), layout: 'compact' as const }
  })
}
export type LibrarySummary = ReturnType<typeof toLibrarySummaries>[number]

/** Drops one owner's whole in-memory store so the non-D1 branch of
 *  deleteAccount leaves no orphaned gallery records behind. */
export const dropOwnerGalleries = (ownerId: string) => {
  runtimeGalleries.delete(ownerId)
}

/** Test seam: reset the in-memory fallback. Production never calls this. */
export const resetGalleryStore = () => runtimeGalleries.clear()
