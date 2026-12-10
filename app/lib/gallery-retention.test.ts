import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { getPlatformProxy } from 'wrangler'
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { D1Database, D1PreparedStatement } from '@cloudflare/workers-types'
import {
  assertAccountGalleryCreation, countGalleries, createGallery, createGalleryWithinLimit, deleteGallery,
  getGallery, getStoredGallery, listGalleries, markGallerySourceChecked, reconcileAccountGalleries,
  resetGalleryStore, setGalleryHidden, setGalleryPinned, setGalleryPositions, toSummary,
  updateGalleryHidden, updateGalleryImages, updateGalleryMetadata, updateGalleryOrder,
  updateGalleryRecord, updateGallerySlug, type GalleryEnv, type GalleryRecord,
} from './gallery-repository'
import {
  deleteDeviceGallery, listDeviceGalleries, memoryDeviceGalleries, putDeviceGallery,
  resetDeviceGalleryStore, setDeviceGalleryHidden,
} from './device-gallery-repository'
import { deleteAccount, getUserByAccountId, resetUserStore, setUserTier, upsertUser } from './user-repository'
import { GalleryPolicyError } from './gallery-policy'
import { getGalleryKey, putGalleryKey } from './key-vault-repository'
import { GALLERY_READ_ONLY_MESSAGE } from '../../packages/core/account'
import type { GalleryImage } from './imagesource'
import { parseDeviceGalleryInput, type DeviceGalleryInput } from '../../packages/core/device-gallery'

const repoRoot = fileURLToPath(new URL('../..', import.meta.url))
const OWNER = 'acct_gallery_budget'
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const image = (id: string): GalleryImage => ({
  id, filename: `${id}.jpg`, src: `/images/${id}.jpg`, width: 4, height: 3,
  alt: 'a photograph', c2pa: false, placeholder: '',
})
const gallery = (slug: string, extra: Partial<GalleryRecord> = {}): GalleryRecord => ({
  slug, title: slug, caption: '', date: '', images: [image(slug)],
  createdAt: '2026-01-01T00:00:00.000Z', ...extra,
})
const mirrorInput = (extra: Partial<DeviceGalleryInput> = {}): DeviceGalleryInput => ({
  title: 'Local folder', sourceKind: 'folder', itemCount: 3, deviceId: uuid(999), ...extra,
})
const applyMigration = async (db: D1Database, name: string) => {
  const sql = readFileSync(`${repoRoot}/migrations/${name}`, 'utf8')
    .split('\n').filter((line) => !line.trim().startsWith('--')).join('\n')
  for (const statement of sql.split(';')) if (statement.trim()) await db.prepare(statement.trim()).run()
}

let proxy: Awaited<ReturnType<typeof getPlatformProxy<{ DB: D1Database }>>>
let migrationCloud: Array<{ read_only: number; retention: string; expires_at: string | null }>
let migrationMirrors: Array<{ read_only: number; created_at: string; updated_at: string }>
beforeAll(async () => {
  proxy = await getPlatformProxy<{ DB: D1Database }>({ configPath: `${repoRoot}/wrangler.toml`, persist: false })
  const db = proxy.env.DB
  for (const name of readdirSync(`${repoRoot}/migrations`).filter((name) => name.endsWith('.sql')).sort()) {
    if (name >= '0027') continue
    await applyMigration(db, name)
  }
  for (const [owner, tier] of [['legacy-free', 'free'], ['legacy-pro', 'pro']]) {
    await db.prepare('INSERT INTO users (account_id, owner_slug, display_name, tier) VALUES (?, ?, ?, ?)').bind(owner, owner, owner, tier).run()
  }
  // Nine hidden mirrors precede an already-expired cloud row: hidden mirrors
  // count, expired rows survive, and the old sweeper has nothing left to reap.
  for (let i = 0; i < 9; i++) {
    await db.prepare(`INSERT INTO device_galleries (owner_id, id, title, source_kind, item_count, device_id, hidden, updated_at)
      VALUES ('legacy-free', ?, 'folder', 'folder', 1, ?, 1, '2020-01-01T00:00:00.000Z')`).bind(uuid(i), uuid(999)).run()
  }
  await db.prepare(`INSERT INTO galleries (owner_id, slug, title, created_at, retention, expires_at, images_json)
    VALUES ('legacy-free', 'expired', 'expired', '2021-01-01T00:00:00.000Z', 'pipeline', '2021-02-01T00:00:00.000Z', '[]')`).run()
  for (let i = 0; i < 100; i++) {
    await db.prepare(`INSERT INTO device_galleries (owner_id, id, title, source_kind, item_count, device_id, updated_at)
      VALUES ('legacy-pro', ?, 'folder', 'folder', 1, ?, '2020-01-01T00:00:00.000Z')`).bind(uuid(i), uuid(999)).run()
  }
  await applyMigration(db, '0027_account_tiers.sql')
  await applyMigration(db, '0028_account_activity_days.sql')
  await applyMigration(db, '0029_owner_events.sql')
  await applyMigration(db, '0030_signup_attribution.sql')
  migrationCloud = (await db.prepare('SELECT read_only, retention, expires_at FROM galleries').all<typeof migrationCloud[number]>()).results
  migrationMirrors = (await db.prepare("SELECT read_only, created_at, updated_at FROM device_galleries WHERE owner_id = 'legacy-pro' ORDER BY id").all<typeof migrationMirrors[number]>()).results
}, 30_000)
afterAll(async () => { await proxy?.dispose() })

test('0027 preserves legacy rows, backfills stable mirror arrival, disarms expiry, and ranks both tiers', () => {
  expect(migrationCloud).toEqual([{ read_only: 1, retention: 'retained', expires_at: null }])
  expect(migrationMirrors).toHaveLength(100)
  expect(migrationMirrors.every((row) => row.created_at === row.updated_at)).toBe(true)
  expect(migrationMirrors.slice(0, 99).every((row) => row.read_only === 0)).toBe(true)
  expect(migrationMirrors[99].read_only).toBe(1)
})

type Backend = { env?: GalleryEnv }
const openBackend = async (name: 'memory' | 'd1'): Promise<Backend> => {
  resetUserStore(); resetGalleryStore(); resetDeviceGalleryStore()
  if (name === 'memory') return {}
  const db = proxy.env.DB
  // Full schema also exercises account deletion, rather than a reduced mock.
  await deleteAccount(OWNER, { DB: db })
  return { env: { DB: db } }
}
const seedUser = async (b: Backend, tier: 'free' | 'pro' = 'free') => {
  await upsertUser({ accountId: OWNER, displayName: 'Budget owner' }, b.env)
  if (tier === 'pro') await setUserTier(OWNER, tier, b.env)
}
const stampMirror = async (b: Backend, id: string, at: string) => {
  if (b.env?.DB) await b.env.DB.prepare('UPDATE device_galleries SET created_at = ? WHERE owner_id = ? AND id = ?').bind(at, OWNER, id).run()
  else memoryDeviceGalleries(OWNER).get(id)!.createdAt = at
}
const seedCombined = async (b: Backend) => {
  await seedUser(b, 'pro')
  // Interleave row types by arrival; the ninth is cloud-8, the tenth mirror-9.
  for (let i = 0; i < 12; i++) {
    const createdAt = `2020-01-${String(i + 1).padStart(2, '0')}T00:00:00.000Z`
    if (i % 2 === 0) await createGallery(OWNER, gallery(`cloud-${i}`, { id: uuid(i), createdAt }), b.env)
    else {
      await putDeviceGallery(OWNER, uuid(i), mirrorInput(), b.env)
      await stampMirror(b, uuid(i), createdAt)
    }
  }
}
const policyError = async (promise: Promise<unknown>, code: GalleryPolicyError['code']) => {
  try { await promise } catch (error) {
    expect(error).toBeInstanceOf(GalleryPolicyError)
    expect((error as GalleryPolicyError).code).toBe(code)
    if (code === 'GALLERY_READ_ONLY') expect((error as Error).message).toBe(GALLERY_READ_ONLY_MESSAGE)
    return
  }
  throw new Error(`Expected ${code}`)
}
const withBackend = (name: 'memory' | 'd1', fn: (b: Backend) => Promise<void>) => async () => fn(await openBackend(name))

for (const backend of ['memory', 'd1'] as const) {
  describe(`account-wide accounting (${backend})`, () => {
    for (const [tier, cap] of [['free', 9], ['pro', 99]] as const) {
      test(`${tier} counts hidden cloud rows and mirrors toward ${cap}, with no extra slot for updates`, withBackend(backend, async (b) => {
        await seedUser(b, tier)
        for (let i = 0; i < cap - 1; i++) await createGallery(OWNER, gallery(`g-${i}`), b.env)
        await setGalleryHidden(OWNER, 'g-0', true, b.env)
        const first = await putDeviceGallery(OWNER, uuid(1), mirrorInput({ hidden: true }), b.env)
        expect(await countGalleries(OWNER, b.env)).toBe(cap)
        expect(await createGalleryWithinLimit(OWNER, gallery('over-cap'), b.env)).toEqual({ ok: false, reason: 'limit' })
        await policyError(createGallery(OWNER, gallery('over-wrapper'), b.env), 'GALLERY_LIMIT')
        await policyError(putDeviceGallery(OWNER, uuid(2), mirrorInput(), b.env), 'GALLERY_LIMIT')
        await policyError(assertAccountGalleryCreation(OWNER, b.env), 'GALLERY_LIMIT')
        const updated = await putDeviceGallery(OWNER, uuid(1), mirrorInput({ title: 'Updated', itemCount: 4 }), b.env)
        expect(updated.title).toBe('Updated')
        expect(updated.createdAt).toBe(first.createdAt)
        expect(updated.hidden).toBe(true)
        expect(await countGalleries(OWNER, b.env)).toBe(cap)
      }), 30_000)
    }

    test('readOnly input cannot grant or remove permission; duplicate slugs and sources retain their refusal', withBackend(backend, async (b) => {
      await seedUser(b)
      const sourceUrl = 'https://www.dropbox.com/scl/fo/album'
      const created = await createGallery(OWNER, gallery('one', { sourceUrl, readOnly: true }), b.env)
      expect(created.readOnly).toBe(false)
      expect(await createGalleryWithinLimit(OWNER, gallery('one'), b.env)).toEqual({ ok: false, reason: 'conflict' })
      expect(await createGalleryWithinLimit(OWNER, gallery('two', { sourceUrl }), b.env)).toEqual({ ok: false, reason: 'duplicate-source' })
      expect((await updateGalleryRecord(OWNER, { ...created, readOnly: true }, b.env))?.readOnly).toBe(false)
      expect(toSummary(created)).not.toHaveProperty('retention')
      expect(toSummary(created)).not.toHaveProperty('expiresAt')
      expect(parseDeviceGalleryInput({ ...mirrorInput(), readOnly: false })).toBeNull()
      expect(parseDeviceGalleryInput({ ...mirrorInput(), creationSource: 'camera-roll' })?.creationSource).toBe('camera-roll')
      expect(parseDeviceGalleryInput({ ...mirrorInput(), creationSource: 'spoof' })).toBeNull()
    }))

    test('downgrade reconciles one chronological sequence and revival a year later loses no content', withBackend(backend, async (b) => {
      await seedCombined(b)
      await setGalleryHidden(OWNER, 'cloud-0', true, b.env)
      await setDeviceGalleryHidden(OWNER, uuid(1), true, b.env)
      await setUserTier(OWNER, 'free', b.env, '2026-01-01T00:00:00.000Z')
      expect(await countGalleries(OWNER, b.env)).toBe(12)
      const clouds = await listGalleries(OWNER, b.env)
      expect(clouds).toHaveLength(6)
      expect(clouds.filter((row) => row.readOnly).map((row) => row.slug)).toEqual(['cloud-10'])
      const mirrors = await listDeviceGalleries(OWNER, b.env)
      expect(mirrors).toHaveLength(6)
      expect(mirrors.filter((row) => row.readOnly).map((row) => row.id).sort()).toEqual([uuid(9), uuid(11)])
      expect((await getGallery(OWNER, 'cloud-10', b.env))?.images).toEqual([image('cloud-10')])
      await reconcileAccountGalleries(OWNER, b.env)
      expect((await getGallery(OWNER, 'cloud-10', b.env))?.readOnly).toBe(true)
      await setUserTier(OWNER, 'pro', b.env, '2027-01-01T00:00:00.000Z')
      expect((await listGalleries(OWNER, b.env)).every((row) => !row.readOnly)).toBe(true)
      expect((await listDeviceGalleries(OWNER, b.env)).every((row) => !row.readOnly)).toBe(true)
      expect((await updateGalleryMetadata(OWNER, 'cloud-10', { title: 'Back' }, b.env))?.title).toBe('Back')
      expect((await putDeviceGallery(OWNER, uuid(11), mirrorInput({ title: 'Back' }), b.env)).title).toBe('Back')
      expect((await getStoredGallery(OWNER, 'cloud-0', b.env))?.hiddenAt).toBeTruthy()
    }))

    test('equal timestamps use stable type/id order, never title, pin, or sync recency', withBackend(backend, async (b) => {
      await seedUser(b, 'pro')
      const at = '2020-01-01T00:00:00.000Z'
      for (let i = 7; i >= 0; i--) await createGallery(OWNER, gallery(`cloud-${i}`, { id: uuid(i), createdAt: at }), b.env)
      for (const i of [12, 11, 10]) {
        await putDeviceGallery(OWNER, uuid(i), mirrorInput(), b.env)
        await stampMirror(b, uuid(i), at)
      }
      await setGalleryPinned(OWNER, 'cloud-7', true, b.env)
      await putDeviceGallery(OWNER, uuid(10), mirrorInput({ title: 'Latest sync' }), b.env)
      await setUserTier(OWNER, 'free', b.env)
      expect((await listGalleries(OWNER, b.env)).every((row) => !row.readOnly)).toBe(true)
      expect((await listDeviceGalleries(OWNER, b.env)).filter((row) => !row.readOnly).map((row) => row.id)).toEqual([uuid(10)])
    }))

    test('all owner content mutations refuse, while read-only pin/unpin and public reads remain available', withBackend(backend, async (b) => {
      await seedCombined(b)
      await putDeviceGallery(OWNER, uuid(11), mirrorInput({ publicGallerySlug: 'cloud-0' }), b.env)
      await setUserTier(OWNER, 'free', b.env)
      const stored = (await getStoredGallery(OWNER, 'cloud-10', b.env))!
      const mutations = [
        () => updateGalleryRecord(OWNER, { ...stored, title: 'No', readOnly: false }, b.env),
        () => updateGalleryRecord(OWNER, { ...stored, migrationDevices: ['device'], keyRetiredAt: '2026-01-01' }, b.env, { migrationDevices: [] }),
        () => updateGalleryImages(OWNER, stored.slug, [image('no')], b.env),
        () => updateGalleryMetadata(OWNER, stored.slug, { title: 'No' }, b.env),
        () => updateGalleryMetadata(OWNER, stored.slug, {}, b.env),
        () => updateGallerySlug(OWNER, stored.slug, 'no', b.env),
        () => updateGallerySlug(OWNER, stored.slug, stored.slug, b.env),
        () => updateGalleryOrder(OWNER, stored.slug, [], b.env),
        () => updateGalleryHidden(OWNER, stored.slug, ['cloud-10.jpg'], b.env),
        () => setGalleryHidden(OWNER, stored.slug, true, b.env),
        () => setGalleryPositions(OWNER, { [stored.slug]: 0 }, b.env),
        () => markGallerySourceChecked(OWNER, stored.slug, b.env),
        () => deleteGallery(OWNER, stored.slug, b.env),
      ]
      for (const mutation of mutations) await policyError(mutation(), 'GALLERY_READ_ONLY')
      expect((await getStoredGallery(OWNER, 'cloud-0', b.env))?.position).toBeNull()
      await setGalleryPositions(OWNER, { 'cloud-0': 10, [stored.slug]: 0 }, b.env)
      expect((await getStoredGallery(OWNER, 'cloud-0', b.env))?.position).toBe(10)
      expect(await getStoredGallery(OWNER, stored.slug, b.env)).toEqual(stored)
      expect((await setGalleryPinned(OWNER, stored.slug, true, b.env))?.pinnedAt).toBeTruthy()
      expect((await setGalleryPinned(OWNER, stored.slug, false, b.env))?.pinnedAt).toBeNull()
      expect((await getGallery(OWNER, stored.slug, b.env))?.readOnly).toBe(true)
      const mirror = (await listDeviceGalleries(OWNER, b.env)).find((row) => row.id === uuid(11))!
      expect(await putDeviceGallery(OWNER, uuid(11), mirrorInput({ title: 'No', itemCount: 1, publicGallerySlug: 'cloud-0', hidden: true }), b.env)).toEqual(mirror)
      await policyError(putDeviceGallery(OWNER, uuid(11), mirrorInput({ publicGallerySlug: 'cloud-2' }), b.env), 'GALLERY_READ_ONLY')
      await policyError(setDeviceGalleryHidden(OWNER, uuid(11), true, b.env), 'GALLERY_READ_ONLY')
      await policyError(deleteDeviceGallery(OWNER, uuid(11), b.env), 'GALLERY_READ_ONLY')
      // An editable mirror cannot use its link field to republish a locked cloud row.
      await policyError(putDeviceGallery(OWNER, uuid(1), mirrorInput({ publicGallerySlug: stored.slug }), b.env), 'GALLERY_READ_ONLY')
      expect(await deleteAccount(OWNER, b.env)).toBe(true)
      expect(await countGalleries(OWNER, b.env)).toBe(0)
    }))

    test('different devices cannot overwrite one mirror; two UUIDs count twice', withBackend(backend, async (b) => {
      await seedUser(b)
      await putDeviceGallery(OWNER, uuid(1), mirrorInput(), b.env)
      await policyError(putDeviceGallery(OWNER, uuid(1), mirrorInput({ deviceId: uuid(998), title: 'Hijack' }), b.env), 'DEVICE_GALLERY_CONFLICT')
      await putDeviceGallery(OWNER, uuid(2), mirrorInput({ deviceId: uuid(998) }), b.env)
      expect(await countGalleries(OWNER, b.env)).toBe(2)
      expect((await listDeviceGalleries(OWNER, b.env)).every((row) => row.title === 'Local folder')).toBe(true)
    }))

    test('billing events are ordered, replay-safe, non-destructive, and revoke only an actual demotion trial', withBackend(backend, async (b) => {
      await seedCombined(b)
      await setUserTier(OWNER, 'free', b.env, '2026-01-01', { timestampMs: 200, eventId: 'b' })
      const snapshot = await listDeviceGalleries(OWNER, b.env)
      expect(await setUserTier(OWNER, 'pro', b.env, '2026-01-02', { timestampMs: 100, eventId: 'z' })).toBeNull()
      expect(await setUserTier(OWNER, 'pro', b.env, '2026-01-02', { timestampMs: 200, eventId: 'a' })).toBeNull()
      expect(await setUserTier(OWNER, 'pro', b.env, '2026-01-02', { timestampMs: 200, eventId: 'b' })).toBeNull()
      expect(await listDeviceGalleries(OWNER, b.env)).toEqual(snapshot)
      const user = await getUserByAccountId(OWNER, b.env)
      expect(user?.cameraRollTrialRevokedAt).toBe('2026-01-01')
      await setUserTier(OWNER, 'free', b.env, '2026-01-03', { timestampMs: 201, eventId: 'c' })
      expect((await getUserByAccountId(OWNER, b.env))?.cameraRollTrialRevokedAt).toBe('2026-01-01')
      await setUserTier(OWNER, 'pro', b.env, '2027-01-01', { timestampMs: 202, eventId: 'd' })
      expect((await listDeviceGalleries(OWNER, b.env)).every((row) => !row.readOnly)).toBe(true)
      expect((await getUserByAccountId(OWNER, b.env))?.cameraRollTrialRevokedAt).toBe('2026-01-01')
    }))

    test('racing billing batches end at the newest event and reconcile both catalogues', withBackend(backend, async (b) => {
      await seedCombined(b)
      await Promise.all([
        setUserTier(OWNER, 'pro', b.env, undefined, { timestampMs: 100, eventId: 'old' }),
        setUserTier(OWNER, 'free', b.env, undefined, { timestampMs: 200, eventId: 'new' }),
      ])
      expect((await getUserByAccountId(OWNER, b.env))?.tier).toBe('free')
      expect((await getStoredGallery(OWNER, 'cloud-10', b.env))?.readOnly).toBe(true)
      expect((await listDeviceGalleries(OWNER, b.env)).filter((row) => row.readOnly)).toHaveLength(2)
      await Promise.all([
        setUserTier(OWNER, 'pro', b.env, undefined, { timestampMs: 400, eventId: 'newer' }),
        setUserTier(OWNER, 'free', b.env, undefined, { timestampMs: 300, eventId: 'older' }),
      ])
      expect((await getUserByAccountId(OWNER, b.env))?.tier).toBe('pro')
      expect((await listGalleries(OWNER, b.env)).every((row) => !row.readOnly)).toBe(true)
      expect((await listDeviceGalleries(OWNER, b.env)).every((row) => !row.readOnly)).toBe(true)
    }))

    test('camera-roll graduation uses trial or pro; updates and ordinary folders do not restart or require a trial', withBackend(backend, async (b) => {
      await seedUser(b)
      await setUserTier(OWNER, 'free', b.env)
      expect((await getUserByAccountId(OWNER, b.env))?.cameraRollTrialRevokedAt).toBeUndefined()
      await assertAccountGalleryCreation(OWNER, b.env, { cameraRoll: true })
      await putDeviceGallery(OWNER, uuid(1), mirrorInput({ creationSource: 'camera-roll' }), b.env)
      // Simulate an account older than the calendar-month trial, without timers.
      if (b.env?.DB) await b.env.DB.prepare("UPDATE users SET created_at = '2020-01-31 12:00:00' WHERE account_id = ?").bind(OWNER).run()
      else (await getUserByAccountId(OWNER))!.createdAt = '2020-01-31T12:00:00.000Z'
      await policyError(assertAccountGalleryCreation(OWNER, b.env, { cameraRoll: true }), 'CAMERA_ROLL_REQUIRED')
      await policyError(putDeviceGallery(OWNER, uuid(2), mirrorInput({ creationSource: 'camera-roll' }), b.env), 'CAMERA_ROLL_REQUIRED')
      expect((await putDeviceGallery(OWNER, uuid(1), mirrorInput({ creationSource: 'camera-roll', title: 'Existing' }), b.env)).title).toBe('Existing')
      await putDeviceGallery(OWNER, uuid(2), mirrorInput(), b.env)
      await setUserTier(OWNER, 'pro', b.env)
      await putDeviceGallery(OWNER, uuid(3), mirrorInput({ creationSource: 'camera-roll' }), b.env)
      await setUserTier(OWNER, 'free', b.env)
      // Even a corrected/recent signup date cannot resurrect a revoked trial.
      if (b.env?.DB) await b.env.DB.prepare("UPDATE users SET created_at = datetime('now') WHERE account_id = ?").bind(OWNER).run()
      else (await getUserByAccountId(OWNER))!.createdAt = new Date().toISOString()
      await policyError(assertAccountGalleryCreation(OWNER, b.env, { cameraRoll: true }), 'CAMERA_ROLL_REQUIRED')
      expect(await countGalleries(OWNER, b.env)).toBe(3)
    }))

    test('concurrent creations keep completed insertions and return reconciled flags', withBackend(backend, async (b) => {
      await seedUser(b)
      for (let i = 0; i < 8; i++) await createGallery(OWNER, gallery(`base-${i}`), b.env)
      const [cloud, mirror] = await Promise.all([
        createGalleryWithinLimit(OWNER, gallery('race-cloud', { createdAt: '2025-01-01' }), b.env),
        putDeviceGallery(OWNER, uuid(1), mirrorInput(), b.env).catch((error: unknown) => error),
      ])
      // Timing may let the later preflight see the full account. A refused
      // cloud create must be the allowance refusal specifically — never a
      // slug conflict the test accidentally seeded.
      if (cloud.ok) expect(cloud.gallery.readOnly).toBe((await getStoredGallery(OWNER, 'race-cloud', b.env))?.readOnly)
      else expect(cloud).toEqual({ ok: false, reason: 'limit' })
      if (mirror instanceof GalleryPolicyError) expect(mirror.code).toBe('GALLERY_LIMIT')
      else expect(mirror).toMatchObject({ id: uuid(1) })
      // Each successful write batch reconciles itself. Check the stored flags
      // before the repair pass below so this test cannot hide a missing batch.
      const storedBeforeRepair = [...await listGalleries(OWNER, b.env), ...await listDeviceGalleries(OWNER, b.env)]
      expect(storedBeforeRepair.filter((row) => !row.readOnly)).toHaveLength(9)
      await reconcileAccountGalleries(OWNER, b.env)
      const all = [...await listGalleries(OWNER, b.env), ...await listDeviceGalleries(OWNER, b.env)]
      expect(all.filter((row) => !row.readOnly)).toHaveLength(9)
      expect(all.length).toBeGreaterThanOrEqual(9)
    }))
  })
}

// Interpose after a mutation preflight but before its SQL write. The real
// statement still runs, proving the SQL guard rather than only the precheck.
const beforeWriteEnv = (db: D1Database, before: () => Promise<void>): GalleryEnv => {
  let fired = false
  const runBefore = async () => { if (!fired) { fired = true; await before() } }
  const wrap = (statement: D1PreparedStatement, write: boolean): D1PreparedStatement => new Proxy(statement, {
    get(target, key) {
      if (key === 'bind') return (...values: unknown[]) => wrap(target.bind(...values), write)
      if (key === 'run' && write) return async () => { await runBefore(); return target.run() }
      const value = Reflect.get(target, key)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  return { DB: new Proxy(db, {
    get(target, key) {
      if (key === 'prepare') return (sql: string) => wrap(target.prepare(sql), /^\s*(?:INSERT|UPDATE|DELETE)/.test(sql))
      if (key === 'batch') return async (statements: D1PreparedStatement[]) => { await runBefore(); return target.batch(statements) }
      const value = Reflect.get(target, key)
      return typeof value === 'function' ? value.bind(target) : value
    },
  }) }
}

test('D1 a refused cloud delete preserves the mirror public link', withBackend('d1', async (b) => {
  await seedCombined(b)
  await putDeviceGallery(OWNER, uuid(20), mirrorInput({ publicGallerySlug: 'cloud-10' }), b.env)
  const env = beforeWriteEnv(b.env!.DB!, async () => { await setUserTier(OWNER, 'free', b.env) })
  await policyError(deleteGallery(OWNER, 'cloud-10', env), 'GALLERY_READ_ONLY')
  expect(await getStoredGallery(OWNER, 'cloud-10', b.env)).not.toBeNull()
  expect((await listDeviceGalleries(OWNER, b.env)).find((row) => row.id === uuid(20))?.publicGallerySlug).toBe('cloud-10')
  await setUserTier(OWNER, 'pro', b.env)
  expect(await deleteGallery(OWNER, 'cloud-10', b.env)).toBe(true)
  expect((await listDeviceGalleries(OWNER, b.env)).find((row) => row.id === uuid(20))?.publicGallerySlug).toBeUndefined()
}))

test('D1 Camera Roll insertion still requires eligibility at commit', withBackend('d1', async (b) => {
  await seedUser(b, 'pro')
  const env = beforeWriteEnv(b.env!.DB!, async () => { await setUserTier(OWNER, 'free', b.env) })
  await policyError(putDeviceGallery(OWNER, uuid(30), mirrorInput({ creationSource: 'camera-roll' }), env), 'CAMERA_ROLL_REQUIRED')
  expect(await listDeviceGalleries(OWNER, b.env)).toEqual([])
}))

test('D1 mutation SQL refuses a demotion racing every cloud preflight', withBackend('d1', async (b) => {
  await seedCombined(b)
  const slug = 'cloud-10'
  const stored = (await getStoredGallery(OWNER, slug, b.env))!
  const mutations: Array<(env: GalleryEnv) => Promise<unknown>> = [
    (env) => updateGalleryRecord(OWNER, { ...stored, title: 'No', migrationDevices: ['device'] }, env),
    (env) => updateGalleryImages(OWNER, slug, [image('no')], env),
    (env) => updateGalleryMetadata(OWNER, slug, { title: 'No' }, env),
    (env) => updateGallerySlug(OWNER, slug, 'no', env),
    (env) => updateGalleryOrder(OWNER, slug, [], env),
    (env) => updateGalleryHidden(OWNER, slug, ['cloud-10.jpg'], env),
    (env) => setGalleryHidden(OWNER, slug, true, env),
    (env) => setGalleryPositions(OWNER, { [slug]: 0 }, env),
    (env) => markGallerySourceChecked(OWNER, slug, env),
    (env) => deleteGallery(OWNER, slug, env),
  ]
  for (const mutation of mutations) {
    await setUserTier(OWNER, 'pro', b.env)
    const env = beforeWriteEnv(b.env!.DB!, async () => { await setUserTier(OWNER, 'free', b.env) })
    await policyError(mutation(env), 'GALLERY_READ_ONLY')
    expect(await getStoredGallery(OWNER, slug, b.env)).toEqual({ ...stored, readOnly: true })
  }
}), 15_000)

test('old-worker mirror inserts during rollout use update time and cannot outrank older rows', async () => {
  const db = proxy.env.DB
  const id = uuid(1001)
  // This is the old repository's INSERT: no new columns are named.
  await db.prepare(`INSERT INTO device_galleries (owner_id, id, title, source_kind, item_count, device_id, updated_at)
    VALUES ('legacy-free', ?, 'Racing mirror', 'folder', 1, ?, '2030-01-01T00:00:00.000Z')`)
    .bind(id, uuid(1000)).run()
  const inserted = await db.prepare("SELECT created_at FROM device_galleries WHERE owner_id = 'legacy-free' AND id = ?").bind(id).first<{ created_at: string }>()
  expect(inserted?.created_at).toBe('')
  // Existing empty stamps from the rollout window also fall back to update time.
  await db.prepare("UPDATE device_galleries SET created_at = '' WHERE owner_id = 'legacy-free' AND id = ?").bind(id).run()
  await reconcileAccountGalleries('legacy-free', { DB: db })
  expect((await db.prepare("SELECT read_only FROM device_galleries WHERE owner_id = 'legacy-free' AND id = ?").bind(id).first<{ read_only: number }>())?.read_only).toBe(1)
  expect((await db.prepare("SELECT read_only FROM galleries WHERE owner_id = 'legacy-free' AND slug = 'expired'").first<{ read_only: number }>())?.read_only).toBe(1)
})

test('D1 mixed library ordering saves live neighbours when demotion races the write', withBackend('d1', async (b) => {
  await seedCombined(b)
  const env = beforeWriteEnv(b.env!.DB!, async () => { await setUserTier(OWNER, 'free', b.env) })
  await setGalleryPositions(OWNER, { 'cloud-0': 1, 'cloud-10': 0 }, env)
  expect((await getStoredGallery(OWNER, 'cloud-0', b.env))?.position).toBe(1)
  expect((await getStoredGallery(OWNER, 'cloud-10', b.env))?.position).toBeNull()
}))

test('D1 gallery-key creation and replacement cannot race a read-only transition', withBackend('d1', async (b) => {
  await seedCombined(b)
  const id = uuid(10)
  const demote = async () => { await setUserTier(OWNER, 'free', b.env) }
  expect(await putGalleryKey(OWNER, id, { wrappedSource: 'first', nonce: 'nonce' }, null, beforeWriteEnv(b.env!.DB!, demote))).toBeNull()
  expect(await getGalleryKey(OWNER, id, b.env)).toBeNull()
  await setUserTier(OWNER, 'pro', b.env)
  const stored = await putGalleryKey(OWNER, id, { wrappedSource: 'first', nonce: 'nonce' }, null, b.env)
  expect(stored).not.toBeNull()
  expect(await putGalleryKey(OWNER, id, { wrappedSource: 'changed', nonce: 'other' }, stored!.updatedAt, beforeWriteEnv(b.env!.DB!, demote))).toBeNull()
  expect(await getGalleryKey(OWNER, id, b.env)).toEqual(stored)
}))

test('D1 device sync, hide, delete and cloud-link writes guard demotion races', withBackend('d1', async (b) => {
  await seedCombined(b)
  const id = uuid(11)
  const original = (await listDeviceGalleries(OWNER, b.env)).find((row) => row.id === id)!
  const demote = async () => { await setUserTier(OWNER, 'free', b.env) }
  const sync = await putDeviceGallery(OWNER, id, mirrorInput({ title: 'No', hidden: true }), beforeWriteEnv(b.env!.DB!, demote))
  expect(sync).toEqual({ ...original, readOnly: true })
  await setUserTier(OWNER, 'pro', b.env)
  await policyError(setDeviceGalleryHidden(OWNER, id, true, beforeWriteEnv(b.env!.DB!, demote)), 'GALLERY_READ_ONLY')
  await setUserTier(OWNER, 'pro', b.env)
  await policyError(deleteDeviceGallery(OWNER, id, beforeWriteEnv(b.env!.DB!, demote)), 'GALLERY_READ_ONLY')
  await setUserTier(OWNER, 'pro', b.env)
  await policyError(putDeviceGallery(OWNER, uuid(1), mirrorInput({ publicGallerySlug: 'cloud-10', title: 'No' }), beforeWriteEnv(b.env!.DB!, demote)), 'GALLERY_READ_ONLY')
  expect((await listDeviceGalleries(OWNER, b.env)).find((row) => row.id === uuid(1))?.publicGallerySlug).toBeUndefined()
  expect((await listDeviceGalleries(OWNER, b.env)).find((row) => row.id === uuid(1))?.title).toBe('Local folder')
}))

test('D1 completed cloud and device inserts survive a demotion between preflight and write', withBackend('d1', async (b) => {
  await seedCombined(b)
  const demote = async () => { await setUserTier(OWNER, 'free', b.env) }
  const cloud = await createGalleryWithinLimit(OWNER, gallery('straggler', { createdAt: '2030-01-01' }), beforeWriteEnv(b.env!.DB!, demote))
  expect(cloud.ok).toBe(true)
  if (cloud.ok) expect(cloud.gallery.readOnly).toBe(true)
  await setUserTier(OWNER, 'pro', b.env)
  const mirror = await putDeviceGallery(OWNER, uuid(100), mirrorInput(), beforeWriteEnv(b.env!.DB!, demote))
  expect(mirror.readOnly).toBe(true)
  expect(await countGalleries(OWNER, b.env)).toBe(14)
}))

test('D1 revival clears even an over-99 legacy/race straggler', withBackend('d1', async (b) => {
  await seedUser(b, 'pro')
  const db = b.env!.DB!
  for (let i = 0; i < 100; i++) {
    await db.prepare(`INSERT INTO device_galleries (owner_id, id, title, source_kind, item_count, device_id, created_at, updated_at)
      VALUES (?, ?, 'folder', 'folder', 1, ?, '2020-01-01', '2020-01-01')`).bind(OWNER, uuid(i), uuid(999)).run()
  }
  await reconcileAccountGalleries(OWNER, b.env)
  expect((await listDeviceGalleries(OWNER, b.env)).filter((row) => row.readOnly)).toHaveLength(1)
  await setUserTier(OWNER, 'free', b.env)
  expect((await listDeviceGalleries(OWNER, b.env)).filter((row) => row.readOnly)).toHaveLength(91)
  await setUserTier(OWNER, 'pro', b.env)
  expect((await listDeviceGalleries(OWNER, b.env)).every((row) => !row.readOnly)).toBe(true)
  expect(await countGalleries(OWNER, b.env)).toBe(100)
  await setUserTier(OWNER, 'pro', b.env)
  expect((await listDeviceGalleries(OWNER, b.env)).every((row) => !row.readOnly)).toBe(true)
}))

// Wrap only batch, keeping real D1 statements and transactions. This forces a
// newer notification to land after the stale call's preflight read.
const interceptBatch = (db: D1Database, before: () => Promise<void>): D1Database => new Proxy(db, {
  get(target, key) {
    if (key === 'batch') return async (statements: D1PreparedStatement[]) => { await before(); return target.batch(statements) }
    const value = Reflect.get(target, key)
    return typeof value === 'function' ? value.bind(target) : value
  },
})

const tierEventDetails = async (db: D1Database, accountId = OWNER) => (
  (await db.prepare(
    'SELECT detail FROM owner_events WHERE account_id = ? AND kind = \'tier_changed\' ORDER BY at ASC, id ASC',
  ).bind(accountId).all<{ detail: string }>()).results ?? []
).map((row) => row.detail)

test('D1 same-direction webhook races record only the actual tier transition', withBackend('d1', async (b) => {
  await seedUser(b)
  const db = b.env!.DB!
  const outer = { DB: interceptBatch(db, async () => {
    await setUserTier(OWNER, 'pro', b.env, '2026-01-01', { timestampMs: 100, eventId: 'inner-older' })
  }) }
  const promoted = await setUserTier(OWNER, 'pro', outer, '2026-01-02', { timestampMs: 200, eventId: 'outer-newer' })
  expect(promoted?.tier).toBe('pro')
  expect(promoted?.billingEventTimestampMs).toBe(200)
  expect(promoted?.billingEventId).toBe('outer-newer')
  expect(await tierEventDetails(db)).toEqual(['free->pro:webhook'])
}))

test('D1 a same-tier preflight still records an intervening transition', withBackend('d1', async (b) => {
  await seedUser(b)
  const db = b.env!.DB!
  const outer = { DB: interceptBatch(db, async () => {
    await setUserTier(OWNER, 'pro', b.env, '2026-01-01', { timestampMs: 100, eventId: 'inner-promotion' })
  }) }
  const demoted = await setUserTier(OWNER, 'free', outer, '2026-01-02', { timestampMs: 200, eventId: 'outer-demotion' })
  expect(demoted?.tier).toBe('free')
  expect(await tierEventDetails(db)).toEqual(['free->pro:webhook', 'pro->free:webhook'])
}))

test('D1 stale promotions, stale demotions, and same-event races cannot change flags after preflight', withBackend('d1', async (b) => {
  await seedCombined(b)
  const db = b.env!.DB!
  const stalePromotion = { DB: interceptBatch(db, async () => {
    await setUserTier(OWNER, 'free', b.env, '2026-01-02', { timestampMs: 200, eventId: 'new' })
  }) }
  expect(await setUserTier(OWNER, 'pro', stalePromotion, '2026-01-01', { timestampMs: 100, eventId: 'old' })).toBeNull()
  expect((await getStoredGallery(OWNER, 'cloud-10', b.env))?.readOnly).toBe(true)
  expect((await listDeviceGalleries(OWNER, b.env)).filter((row) => row.readOnly)).toHaveLength(2)
  const staleDemotion = { DB: interceptBatch(db, async () => {
    await setUserTier(OWNER, 'pro', b.env, '2026-01-04', { timestampMs: 400, eventId: 'newer' })
  }) }
  expect(await setUserTier(OWNER, 'free', staleDemotion, '2026-01-03', { timestampMs: 300, eventId: 'old' })).toBeNull()
  expect((await listGalleries(OWNER, b.env)).every((row) => !row.readOnly)).toBe(true)
  expect((await listDeviceGalleries(OWNER, b.env)).every((row) => !row.readOnly)).toBe(true)
  const replay = { timestampMs: 500, eventId: 'same' }
  const replayEnv = { DB: interceptBatch(db, async () => { await setUserTier(OWNER, 'free', b.env, '2026-01-05', replay) }) }
  expect(await setUserTier(OWNER, 'pro', replayEnv, '2026-01-06', replay)).toBeNull()
  expect((await getStoredGallery(OWNER, 'cloud-10', b.env))?.readOnly).toBe(true)
}))

test('D1 rolls back flags and trial revocation when the ordered tier batch fails', withBackend('d1', async (b) => {
  await seedCombined(b)
  const db = b.env!.DB!
  const broken = new Proxy(db, {
    get(target, key) {
      if (key === 'batch') return (statements: D1PreparedStatement[]) => target.batch([...statements, target.prepare('UPDATE missing_table SET nope = 1')])
      const value = Reflect.get(target, key)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  await expect(setUserTier(OWNER, 'free', { DB: broken })).rejects.toThrow()
  expect((await getUserByAccountId(OWNER, b.env))?.tier).toBe('pro')
  expect((await getUserByAccountId(OWNER, b.env))?.cameraRollTrialRevokedAt).toBeUndefined()
  expect((await listGalleries(OWNER, b.env)).every((row) => !row.readOnly)).toBe(true)
  expect((await listDeviceGalleries(OWNER, b.env)).every((row) => !row.readOnly)).toBe(true)
}))

test('D1 mutation batches roll back their writes when reconciliation fails and preserve constraint mapping', withBackend('d1', async (b) => {
  await seedUser(b, 'pro')
  const db = b.env!.DB!
  const sourceUrl = 'https://www.dropbox.com/scl/fo/atomic'
  const originalCloud = await createGallery(OWNER, gallery('atomic', { sourceUrl }), b.env)
  const originalMirror = await putDeviceGallery(OWNER, uuid(200), mirrorInput({ publicGallerySlug: 'atomic' }), b.env)
  // These are real D1 batch errors, not a mocked constraint classifier.
  expect(await createGalleryWithinLimit(OWNER, gallery('atomic'), b.env)).toEqual({ ok: false, reason: 'conflict' })
  expect(await createGalleryWithinLimit(OWNER, gallery('atomic-copy', { sourceUrl }), b.env)).toEqual({ ok: false, reason: 'duplicate-source' })

  const broken = new Proxy(db, {
    get(target, key) {
      if (key === 'batch') return (statements: D1PreparedStatement[]) => target.batch([...statements, target.prepare('UPDATE missing_table SET nope = 1')])
      const value = Reflect.get(target, key)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  const env = { DB: broken }
  await expect(createGalleryWithinLimit(OWNER, gallery('rolled-back-create'), env)).rejects.toThrow()
  expect(await getStoredGallery(OWNER, 'rolled-back-create', b.env)).toBeNull()

  await expect(deleteGallery(OWNER, 'atomic', env)).rejects.toThrow()
  expect(await getStoredGallery(OWNER, 'atomic', b.env)).toEqual(originalCloud)
  expect((await listDeviceGalleries(OWNER, b.env))[0]?.publicGallerySlug).toBe('atomic')

  await expect(putDeviceGallery(OWNER, uuid(200), mirrorInput({ title: 'Rolled back update' }), env)).rejects.toThrow()
  await expect(putDeviceGallery(OWNER, uuid(201), mirrorInput(), env)).rejects.toThrow()
  await expect(deleteDeviceGallery(OWNER, uuid(200), env)).rejects.toThrow()
  expect(await listDeviceGalleries(OWNER, b.env)).toEqual([originalMirror])
}), 15_000)

test('D1 recreates a mirror that disappears between preflight and its update batch', withBackend('d1', async (b) => {
  await seedUser(b)
  const db = b.env!.DB!
  const id = uuid(202)
  await putDeviceGallery(OWNER, id, mirrorInput({ title: 'Before disappearance' }), b.env)
  const env = beforeWriteEnv(db, async () => {
    await db.prepare('DELETE FROM device_galleries WHERE owner_id = ? AND id = ?').bind(OWNER, id).run()
  })
  const recreated = await putDeviceGallery(OWNER, id, mirrorInput({ title: 'Recreated' }), env)
  expect(recreated.title).toBe('Recreated')
  expect(recreated.deviceId).toBe(uuid(999))
  expect(await listDeviceGalleries(OWNER, b.env)).toEqual([recreated])
  expect(await countGalleries(OWNER, b.env)).toBe(1)
}))

test('D1 sync backfills a legacy creation stamp from the previous update time', withBackend('d1', async (b) => {
  await seedUser(b)
  const db = b.env!.DB!
  const id = uuid(204)
  await putDeviceGallery(OWNER, id, mirrorInput(), b.env)
  const previousUpdate = '2020-01-02T00:00:00.000Z'
  await db.prepare("UPDATE device_galleries SET created_at = '', updated_at = ? WHERE owner_id = ? AND id = ?").bind(previousUpdate, OWNER, id).run()
  const updated = await putDeviceGallery(OWNER, id, mirrorInput({ title: 'Legacy sync repaired' }), b.env)
  expect(updated.createdAt).toBe(previousUpdate)
  expect((await db.prepare('SELECT created_at FROM device_galleries WHERE owner_id = ? AND id = ?').bind(OWNER, id).first<{ created_at: string }>())?.created_at).toBe(previousUpdate)
}))

test('D1 mirror conflict restart is bounded and validates the second write result', withBackend('d1', async (b) => {
  await seedUser(b)
  const db = b.env!.DB!
  const id = uuid(203)
  let batches = 0
  const racing = new Proxy(db, {
    get(target, key) {
      if (key === 'batch') return async (statements: D1PreparedStatement[]) => {
        batches += 1
        if (batches === 1) {
          // Win the creation race after the first pass found no mirror.
          await target.prepare(`INSERT INTO device_galleries
            (owner_id, id, title, source_kind, item_count, device_id, updated_at, created_at)
            VALUES (?, ?, 'Competing writer', 'folder', 1, ?, '2026-01-01', '2026-01-01')`)
            .bind(OWNER, id, uuid(999)).run()
        } else if (batches === 2) {
          // The update restart must not turn a second miss into success.
          await target.prepare('DELETE FROM device_galleries WHERE owner_id = ? AND id = ?').bind(OWNER, id).run()
        }
        return target.batch(statements)
      }
      const value = Reflect.get(target, key)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  await expect(putDeviceGallery(OWNER, id, mirrorInput(), { DB: racing })).rejects.toThrow('Device gallery could not be stored')
  expect(batches).toBe(2)
  expect(await listDeviceGalleries(OWNER, b.env)).toEqual([])
}))
