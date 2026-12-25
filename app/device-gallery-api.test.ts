import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { getPlatformProxy } from 'wrangler'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { D1Database } from '@cloudflare/workers-types'
import { createManoramaApi } from './api'
import { createNativeHandoffToken, createSessionToken, SESSION_COOKIE } from './lib/session'
import { setUserTier, upsertUser } from './lib/user-repository'
import { GALLERY_READ_ONLY_MESSAGE, trialEndsAtFor } from '../packages/core/account'
import { deleteGallery, updateGallerySlug } from './lib/gallery-repository'
import { TEST_SESSION_SECRET } from './lib/test-fixtures'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))

const applyMigration = async (db: D1Database, name: string) => {
  const sql = readFileSync(`${repoRoot}/migrations/${name}`, 'utf8')
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
  for (const statement of sql.split(';')) {
    const trimmed = statement.trim()
    if (trimmed) await db.prepare(trimmed).run()
  }
}

const api = createManoramaApi()

let proxy: Awaited<ReturnType<typeof getPlatformProxy<{ DB: D1Database }>>> | null = null
let db: D1Database

const env = () => ({ DB: db, HOST_API_JWT_SECRET: TEST_SESSION_SECRET })

beforeAll(async () => {
  proxy = await getPlatformProxy<{ DB: D1Database }>({
    configPath: `${repoRoot}/wrangler.toml`,
    persist: false,
  })
  db = proxy.env.DB
  await applyMigration(db, '0001_users_and_galleries.sql')
  await applyMigration(db, '0002_gallery_retention.sql')
  await applyMigration(db, '0003_revenuecat_event_ordering.sql')
  await applyMigration(db, '0004_ad_suppressions.sql')
  await applyMigration(db, '0005_provider_neutral_accounts.sql')
  await applyMigration(db, '0006_auth_flows.sql')
  await applyMigration(db, '0007_device_galleries.sql')
  await applyMigration(db, '0009_user_disabled.sql')
  await applyMigration(db, '0012_gallery_pinned.sql')
  await applyMigration(db, '0013_gallery_identity_and_manifest_version.sql')
  await applyMigration(db, '0014_encrypted_key_retirement.sql')
  await applyMigration(db, '0016_gallery_hidden.sql')
  await applyMigration(db, '0017_device_gallery_hidden.sql')
  await applyMigration(db, '0020_gallery_source_check.sql')
  await applyMigration(db, '0021_devices.sql')
  await applyMigration(db, '0022_device_label_drop.sql')
  await applyMigration(db, '0024_gallery_position.sql')
  await applyMigration(db, '0027_account_tiers.sql')
  await applyMigration(db, '0028_account_activity_days.sql')
  await applyMigration(db, '0029_owner_events.sql')
  await applyMigration(db, '0030_signup_attribution.sql')
  await applyMigration(db, '0032_camera_roll_activation.sql')
}, 15_000)

afterAll(async () => {
  await proxy?.dispose()
  proxy = null
})

let ownerSeq = 0
// Pro seeds leave ample room for validation and ownership tests; the shared
// Free allowance and downgrade behavior are exercised separately below.
const seedOwner = async (displayName = 'Device Owner', tier: 'free' | 'pro' = 'pro') => {
  ownerSeq += 1
  const id = `dbid:AAATESTdevgal${ownerSeq}`
  const slug = `devgal-${ownerSeq}`
  await db
    .prepare('INSERT INTO users (account_id, owner_slug, display_name, tier) VALUES (?, ?, ?, ?)')
    .bind(id, slug, displayName, tier)
    .run()
  const token = await createSessionToken(id, TEST_SESSION_SECRET)
  return { id, slug, bearer: `Bearer ${token}`, cookie: `${SESSION_COOKIE}=${token}` }
}

const seedGallery = async (ownerId: string, slug: string, options: { readOnly?: boolean; createdAt?: string; hidden?: boolean } = {}) => {
  await db
    .prepare('INSERT INTO galleries (slug, owner_id, title, read_only, created_at, hidden_at) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(slug, ownerId, 'Seeded Gallery', Number(Boolean(options.readOnly)), options.createdAt ?? '2020-01-01T00:00:00.000Z', options.hidden ? '2020-01-02T00:00:00.000Z' : null)
    .run()
}

const deviceInput = (overrides: Record<string, unknown> = {}) => ({
  title: 'Studio Laptop',
  sourceKind: 'folder',
  itemCount: 12,
  deviceId: crypto.randomUUID(),
  ...overrides,
})

const listAs = (bearer: string, headers: Record<string, string> = {}) =>
  api.request('/api/device-galleries', { headers: { Authorization: bearer, ...headers } }, env())

const putAs = (bearer: string, id: string, body: unknown, headers: Record<string, string> = {}) =>
  api.request(`/api/device-galleries/${id}`, {
    method: 'PUT',
    headers: { Authorization: bearer, 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  }, env())

const deleteAs = (bearer: string, id: string, headers: Record<string, string> = {}) =>
  api.request(`/api/device-galleries/${id}`, {
    method: 'DELETE',
    headers: { Authorization: bearer, ...headers },
  }, env())

type ListedGallery = { id: string; title: string } & Record<string, unknown>
const galleriesOf = async (response: Response) => (await response.json() as { galleries?: ListedGallery[] }).galleries ?? []

describe('device catalogue session gate', () => {
  test('anonymous and handoff-bearer requests are refused; an account cookie reads the feed', async () => {
    const owner = await seedOwner()
    expect((await api.request('/api/device-galleries', {}, env())).status).toBe(401)
    const handoff = await createNativeHandoffToken(owner.id, TEST_SESSION_SECRET)
    expect((await api.request('/api/device-galleries', {
      headers: { Authorization: `Bearer ${handoff}` },
    }, env())).status).toBe(401)
    expect((await deleteAs(`Bearer ${handoff}`, crypto.randomUUID())).status).toBe(401)
    // The collection read is session-shaped like every other account read —
    // the web Library lists the same metadata-only mirrors the desktops do.
    const cookieRead = await api.request('/api/device-galleries', { headers: { Cookie: owner.cookie } }, env())
    expect(cookieRead.status).toBe(200)
    expect(await galleriesOf(cookieRead)).toEqual([])
  })

  test('a cookie session still cannot write the device feed', async () => {
    const owner = await seedOwner()
    const id = crypto.randomUUID()
    const cookieWrite = await api.request(`/api/device-galleries/${id}`, {
      method: 'PUT',
      headers: { Cookie: owner.cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify(deviceInput({ title: 'Written as a cookie' })),
    }, env())
    expect(cookieWrite.status).toBe(401)
    const cookieDelete = await api.request(`/api/device-galleries/${id}`, {
      method: 'DELETE',
      headers: { Cookie: owner.cookie },
    }, env())
    expect(cookieDelete.status).toBe(401)
    const cookiePatch = await api.request(`/api/device-galleries/${id}`, {
      method: 'PATCH',
      headers: { Cookie: owner.cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ hidden: true }),
    }, env())
    expect(cookiePatch.status).toBe(401)
  })

  test('a supplied bearer wins over an ambient session cookie', async () => {
    const a = await seedOwner('Owner A')
    const b = await seedOwner('Owner B')
    const id = crypto.randomUUID()
    expect((await putAs(a.bearer, id, deviceInput({ title: 'A catalogue' }))).status).toBe(200)
    const response = await api.request('/api/device-galleries', {
      headers: { Authorization: a.bearer, Cookie: b.cookie },
    }, env())
    expect(response.status).toBe(200)
    const galleries = await galleriesOf(response)
    expect(galleries.map((gallery) => gallery.id)).toEqual([id])
    const other = await api.request('/api/device-galleries', {
      headers: { Authorization: b.bearer, Cookie: a.cookie },
    }, env())
    expect((await galleriesOf(other)).map((gallery) => gallery.id)).toEqual([])
    const staleCookie = await api.request('/api/device-galleries', {
      headers: { Authorization: a.bearer, Cookie: `${SESSION_COOKIE}=expired-or-invalid` },
    }, env())
    expect(staleCookie.status).toBe(200)
    expect((await galleriesOf(staleCookie)).map((gallery) => gallery.id)).toEqual([id])
    expect((await api.request('/api/device-galleries', {
      headers: { Authorization: 'Bearer not-a-jwt', Cookie: a.cookie },
    }, env())).status).toBe(401)
    // The same cookie that once answered 401 reads the feed now — the
    // account cookie is a full session everywhere else in the API.
    const cookieOnly = await api.request('/api/device-galleries', {
      headers: { Cookie: a.cookie },
    }, env())
    expect(cookieOnly.status).toBe(200)
    expect((await galleriesOf(cookieOnly)).map((gallery) => gallery.id)).toEqual([id])
  })

  test('a write under bearer A cannot be steered by an ambient cookie for B', async () => {
    const a = await seedOwner('Writer A')
    const b = await seedOwner('Writer B')
    const id = crypto.randomUUID()
    const response = await api.request(`/api/device-galleries/${id}`, {
      method: 'PUT',
      headers: { Authorization: a.bearer, Cookie: b.cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify(deviceInput({ title: 'Written as A' })),
    }, env())
    expect(response.status).toBe(200)
    expect((await galleriesOf(await listAs(a.bearer))).map((gallery) => gallery.id)).toEqual([id])
    expect(await galleriesOf(await listAs(b.bearer))).toEqual([])
    const row = await db.prepare('SELECT owner_id FROM device_galleries WHERE id = ?').bind(id).first<{ owner_id: string }>()
    expect(row?.owner_id).toBe(a.id)
  })

  test('every response is private, no-store', async () => {
    const owner = await seedOwner()
    const response = await listAs(owner.bearer)
    expect(response.headers.get('Cache-Control')).toBe('private, no-store')
    const denied = await api.request('/api/device-galleries', {}, env())
    expect(denied.headers.get('Cache-Control')).toBe('private, no-store')
  })
})

describe('device catalogue ownership', () => {
  test('two owners can hold the same catalogue id without leaking rows', async () => {
    const a = await seedOwner('Owner A')
    const b = await seedOwner('Owner B')
    const shared = crypto.randomUUID()
    expect((await putAs(a.bearer, shared, deviceInput({ title: 'A private' }))).status).toBe(200)
    expect(await galleriesOf(await listAs(b.bearer))).toEqual([])
    expect((await deleteAs(b.bearer, shared)).status).toBe(404)
    expect((await putAs(b.bearer, shared, deviceInput({ title: 'B private' }))).status).toBe(200)
    const aGalleries = await galleriesOf(await listAs(a.bearer))
    expect(aGalleries).toHaveLength(1)
    expect(aGalleries[0].title).toBe('A private')
    const bGalleries = await galleriesOf(await listAs(b.bearer))
    expect(bGalleries).toHaveLength(1)
    expect(bGalleries[0].title).toBe('B private')
  })

  test('the list returns only catalogue fields and never owner internals', async () => {
    const owner = await seedOwner()
    const id = crypto.randomUUID()
    const created = await putAs(owner.bearer, id, deviceInput())
    expect(created.status).toBe(200)
    const { gallery } = await created.json() as { gallery: Record<string, unknown> }
    expect(Object.keys(gallery).sort()).toEqual(['createdAt', 'deviceId', 'id', 'itemCount', 'readOnly', 'sourceKind', 'title', 'updatedAt'])
    expect(gallery.id).toBe(id)
    expect(typeof gallery.updatedAt).toBe('string')
    const galleries = await galleriesOf(await listAs(owner.bearer))
    expect(galleries).toHaveLength(1)
    expect(Object.keys(galleries[0]).sort()).toEqual(['createdAt', 'deviceId', 'id', 'itemCount', 'readOnly', 'sourceKind', 'title', 'updatedAt'])
    expect(galleries[0]).not.toHaveProperty('owner_id')
    expect(galleries[0]).not.toHaveProperty('ownerId')
  })

  test('a build that still sends the machine name is accepted and the name is dropped', async () => {
    const owner = await seedOwner()
    const id = crypto.randomUUID()
    const created = await putAs(owner.bearer, id, deviceInput({ deviceLabel: 'Mahesh’s MacBook Pro' }))
    expect(created.status).toBe(200)
    const { gallery } = await created.json() as { gallery: Record<string, unknown> }
    expect(gallery).not.toHaveProperty('deviceLabel')
    // The column is gone from the table too — the name never reaches a row.
    const row = await db.prepare('SELECT * FROM device_galleries WHERE id = ?').bind(id).first<Record<string, unknown>>()
    expect(row).not.toBeNull()
    expect(Object.keys(row ?? {})).not.toContain('device_label')
    const listed = await galleriesOf(await listAs(owner.bearer))
    expect(listed[0]).not.toHaveProperty('deviceLabel')
  })

  test('a put upserts idempotently and a delete removes only that row', async () => {
    const owner = await seedOwner()
    const id = crypto.randomUUID()
    const deviceId = crypto.randomUUID()
    expect((await putAs(owner.bearer, id, deviceInput({ deviceId, title: 'First' }))).status).toBe(200)
    const second = await putAs(owner.bearer, id, deviceInput({ deviceId, title: 'Second', sourceKind: 'card', itemCount: 3 }))
    expect(second.status).toBe(200)
    const { gallery } = await second.json() as { gallery: { title: string; sourceKind: string; itemCount: number } }
    expect(gallery.title).toBe('Second')
    expect(gallery.sourceKind).toBe('card')
    expect(gallery.itemCount).toBe(3)
    expect(await galleriesOf(await listAs(owner.bearer))).toHaveLength(1)
    expect((await deleteAs(owner.bearer, id)).status).toBe(200)
    expect((await deleteAs(owner.bearer, id)).status).toBe(404)
    expect(await galleriesOf(await listAs(owner.bearer))).toEqual([])
    expect((await deleteAs(owner.bearer, 'not-a-uuid')).status).toBe(404)
    const rows = await db.prepare('SELECT COUNT(*) AS count FROM device_galleries WHERE owner_id = ?').bind(owner.id).first<{ count: number }>()
    expect(rows?.count).toBe(0)
  })

  test('a sync-shaped put keeps the linked public slug; an incoming slug still applies', async () => {
    const owner = await seedOwner()
    const id = crypto.randomUUID()
    await seedGallery(owner.id, 'linked-gallery')
    await seedGallery(owner.id, 'relinked-gallery')
    const deviceId = crypto.randomUUID()
    expect((await putAs(owner.bearer, id, deviceInput({ deviceId, publicGallerySlug: 'linked-gallery' }))).status).toBe(200)
    // The desktop sync projection omits publicGallerySlug — the link must
    // survive every routine upsert instead of being nulled back out, and
    // the PUT answers the stored row so the preserved slug is echoed too.
    const synced = await putAs(owner.bearer, id, deviceInput({ deviceId, title: 'Rescanned' }))
    expect(synced.status).toBe(200)
    const { gallery: stored } = await synced.json() as { gallery: { publicGallerySlug?: string } }
    expect(stored.publicGallerySlug).toBe('linked-gallery')
    let row = (await galleriesOf(await listAs(owner.bearer)))[0]
    expect(row?.publicGallerySlug).toBe('linked-gallery')
    expect(row?.title).toBe('Rescanned')
    expect((await putAs(owner.bearer, id, deviceInput({ deviceId, publicGallerySlug: 'relinked-gallery' }))).status).toBe(200)
    row = (await galleriesOf(await listAs(owner.bearer)))[0]
    expect(row?.publicGallerySlug).toBe('relinked-gallery')
  })

  test('a deleted gallery loses its link but read-only and legacy expiry rows keep theirs', async () => {
    const owner = await seedOwner()
    const gone = crypto.randomUUID()
    const dying = crypto.randomUUID()
    await seedGallery(owner.id, 'gone-gallery')
    await seedGallery(owner.id, 'dying-gallery')
    expect((await putAs(owner.bearer, gone, deviceInput({ publicGallerySlug: 'gone-gallery' }))).status).toBe(200)
    expect((await putAs(owner.bearer, dying, deviceInput({ publicGallerySlug: 'dying-gallery' }))).status).toBe(200)
    await db.prepare('DELETE FROM galleries WHERE owner_id = ? AND slug = ?').bind(owner.id, 'gone-gallery').run()
    await db.prepare(`UPDATE galleries SET read_only = 1, retention = 'pipeline', expires_at = '2000-01-01T00:00:00.000Z' WHERE owner_id = ? AND slug = ?`).bind(owner.id, 'dying-gallery').run()
    const rows = await galleriesOf(await listAs(owner.bearer))
    expect(rows.find((row) => row.id === gone)?.publicGallerySlug).toBeUndefined()
    expect(rows.find((row) => row.id === dying)?.publicGallerySlug).toBe('dying-gallery')
  })

  test('a link dies with its gallery — a replacement never inherits the slug', async () => {
    const owner = await seedOwner()
    const id = crypto.randomUUID()
    await seedGallery(owner.id, 'season-gallery')
    expect((await putAs(owner.bearer, id, deviceInput({ publicGallerySlug: 'season-gallery' }))).status).toBe(200)
    // Deleting through the repository clears the stored link outright.
    await deleteGallery(owner.id, 'season-gallery', env())
    const stored = await db
      .prepare('SELECT public_gallery_slug FROM device_galleries WHERE owner_id = ? AND id = ?')
      .bind(owner.id, id)
      .first<{ public_gallery_slug: string | null }>()
    expect(stored?.public_gallery_slug).toBeNull()
    // A different gallery landing the same slug cannot claim the link —
    // re-linking is always the explicit publish-time PUT.
    await seedGallery(owner.id, 'season-gallery')
    const rows = await galleriesOf(await listAs(owner.bearer))
    expect(rows.find((row) => row.id === id)?.publicGallerySlug).toBeUndefined()
  })

  test('renaming a gallery carries its device link to the new slug', async () => {
    const owner = await seedOwner()
    const id = crypto.randomUUID()
    await seedGallery(owner.id, 'old-name')
    expect((await putAs(owner.bearer, id, deviceInput({ publicGallerySlug: 'old-name' }))).status).toBe(200)
    await updateGallerySlug(owner.id, 'old-name', 'new-name', env())
    const rows = await galleriesOf(await listAs(owner.bearer))
    expect(rows.find((row) => row.id === id)?.publicGallerySlug).toBe('new-name')
  })
})

describe('device catalogue validation', () => {
  test('rejects a non-UUID catalogue id and a non-JSON content type', async () => {
    const owner = await seedOwner()
    expect((await putAs(owner.bearer, 'not-a-uuid', deviceInput())).status).toBe(400)
    const wrongType = await api.request(`/api/device-galleries/${crypto.randomUUID()}`, {
      method: 'PUT',
      headers: { Authorization: owner.bearer, 'Content-Type': 'text/plain' },
      body: JSON.stringify(deviceInput()),
    }, env())
    expect(wrongType.status).toBe(415)
  })

  test('rejects malformed bodies and out-of-range fields', async () => {
    const owner = await seedOwner()
    const id = () => crypto.randomUUID()
    const malformed = await api.request(`/api/device-galleries/${id()}`, {
      method: 'PUT',
      headers: { Authorization: owner.bearer, 'Content-Type': 'application/json' },
      body: '{broken json',
    }, env())
    expect(malformed.status).toBe(400)
    for (const body of [null, [1, 2], 42, 'text', true]) {
      expect((await putAs(owner.bearer, id(), body)).status).toBe(400)
    }
    const invalid = [
      { itemCount: -1 },
      { itemCount: 1.5 },
      { itemCount: 1001 },
      { itemCount: '12' },
      { itemCount: null },
      { title: '' },
      { title: '   ' },
      { title: 'x'.repeat(121) },
      { title: 42 },
      { deviceLabel: '' },
      { deviceLabel: 'y'.repeat(81) },
      { deviceId: 'not-a-uuid' },
      { deviceId: crypto.randomUUID().toUpperCase() },
      { sourceKind: 'album' },
      { publicGallerySlug: 'Not A Slug' },
      { publicGallerySlug: 'a'.repeat(49) },
      { publicGallerySlug: 7 },
      { path: '/Users/x/Photos' },
      { bookmark: 'bookmark-data' },
      { images: [] },
      { src: '/local/file.jpg' },
      { sourceUrl: 'https://example.com' },
      { ownerId: 'dbid:AAATESTspoof' },
      { updatedAt: '2026-01-01T00:00:00.000Z' },
      { createdAt: '2020-01-01T00:00:00.000Z' },
      { readOnly: false },
      { creationSource: 'folder' },
    ]
    for (const overrides of invalid) {
      expect((await putAs(owner.bearer, id(), deviceInput(overrides))).status).toBe(400)
    }
  })

  test('accepts item counts of 0 and 1000 and trims user labels', async () => {
    const owner = await seedOwner()
    const zero = await putAs(owner.bearer, crypto.randomUUID(), deviceInput({ itemCount: 0 }))
    expect(zero.status).toBe(200)
    const max = await putAs(owner.bearer, crypto.randomUUID(), deviceInput({ itemCount: 1000, title: '  Padded Title  ' }))
    expect(max.status).toBe(200)
    const { gallery } = await max.json() as { gallery: { itemCount: number; title: string } }
    expect(gallery.itemCount).toBe(1000)
    expect(gallery.title).toBe('Padded Title')
  })

  test('rejects a body beyond the 8 KiB bound', async () => {
    const owner = await seedOwner()
    const oversized = JSON.stringify(deviceInput({ title: 'x'.repeat(9000) }))
    const response = await api.request(`/api/device-galleries/${crypto.randomUUID()}`, {
      method: 'PUT',
      headers: { Authorization: owner.bearer, 'Content-Type': 'application/json' },
      body: oversized,
    }, env())
    expect(response.status).toBe(413)
  })
})

describe('device catalogue public gallery link', () => {
  test('accepts the owner’s own live gallery and echoes the slug', async () => {
    const owner = await seedOwner()
    await seedGallery(owner.id, 'linked-gallery')
    const response = await putAs(owner.bearer, crypto.randomUUID(), deviceInput({ publicGallerySlug: 'linked-gallery' }))
    expect(response.status).toBe(200)
    const { gallery } = await response.json() as { gallery: { publicGallerySlug?: string } }
    expect(gallery.publicGallerySlug).toBe('linked-gallery')
  })

  test('rejects foreign and missing gallery references', async () => {
    const owner = await seedOwner()
    const other = await seedOwner('Other Owner')
    await seedGallery(other.id, 'foreign-gallery')
    for (const slug of ['foreign-gallery', 'missing-gallery']) {
      expect((await putAs(owner.bearer, crypto.randomUUID(), deviceInput({ publicGallerySlug: slug }))).status).toBe(400)
    }
  })

  test('a catalogue entry never appears on public gallery surfaces', async () => {
    const owner = await seedOwner()
    const id = crypto.randomUUID()
    await putAs(owner.bearer, id, deviceInput({ title: 'DeviceOnlyTitle' }))
    const list = await api.request('/api/galleries', { headers: { Cookie: owner.cookie } }, env())
    expect(list.status).toBe(200)
    const { galleries } = await list.json() as { galleries: { slug: string; title: string }[] }
    expect(galleries.some((gallery) => gallery.title === 'DeviceOnlyTitle' || gallery.slug === id)).toBe(false)
    const manifest = await api.request(`/api/gallery/${owner.slug}/${id}`, {}, env())
    expect(manifest.status).toBe(404)
  })

  test('deleting a catalogue entry keeps its public gallery and never calls a provider', async () => {
    const owner = await seedOwner()
    await seedGallery(owner.id, 'source-gallery')
    const id = crypto.randomUUID()
    await putAs(owner.bearer, id, deviceInput({ publicGallerySlug: 'source-gallery' }))
    const realFetch = globalThis.fetch
    let fetchCalls = 0
    globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
      fetchCalls += 1
      return realFetch(...args)
    }) as typeof fetch
    try {
      expect((await deleteAs(owner.bearer, id)).status).toBe(200)
      expect(fetchCalls).toBe(0)
    } finally {
      globalThis.fetch = realFetch
    }
    const row = await db.prepare('SELECT COUNT(*) AS count FROM galleries WHERE owner_id = ? AND slug = ?').bind(owner.id, 'source-gallery').first<{ count: number }>()
    expect(row?.count).toBe(1)
  })
})

describe('device catalogue storage failures', () => {
  test('a missing DB binding answers 503 and writes nothing', async () => {
    const id = 'dbid:AAATESTnodbbinding'
    await upsertUser({ accountId: id, displayName: 'No Binding' })
    const bearer = `Bearer ${await createSessionToken(id, TEST_SESSION_SECRET)}`
    const noDb = { HOST_API_JWT_SECRET: TEST_SESSION_SECRET }
    expect((await api.request('/api/device-galleries', { headers: { Authorization: bearer } }, noDb)).status).toBe(503)
    const put = await api.request(`/api/device-galleries/${crypto.randomUUID()}`, {
      method: 'PUT',
      headers: { Authorization: bearer, 'Content-Type': 'application/json' },
      body: JSON.stringify(deviceInput()),
    }, noDb)
    expect(put.status).toBe(503)
  })

  test('an unmigrated database answers 503 rather than falling back', async () => {
    const id = 'dbid:AAATESTstaledb'
    await db
      .prepare(`INSERT INTO users (account_id, owner_slug, display_name, tier) VALUES (?, ?, ?, 'pro')`)
      .bind(id, 'stale-db', 'Stale DB')
      .run()
    const bearer = `Bearer ${await createSessionToken(id, TEST_SESSION_SECRET)}`
    const staleEnv = { DB: db, HOST_API_JWT_SECRET: TEST_SESSION_SECRET }
    await db.prepare('ALTER TABLE device_galleries RENAME TO unavailable_device_galleries').run()
    try {
      const list = await api.request('/api/device-galleries', { headers: { Authorization: bearer } }, staleEnv)
      expect(list.status).toBe(503)
      const put = await api.request(`/api/device-galleries/${crypto.randomUUID()}`, {
        method: 'PUT',
        headers: { Authorization: bearer, 'Content-Type': 'application/json' },
        body: JSON.stringify(deviceInput()),
      }, staleEnv)
      expect(put.status).toBe(503)
      // Account allowance must not silently undercount when local storage is unavailable.
      const account = await api.request('/api/account', { headers: { Authorization: bearer } }, staleEnv)
      expect(account.status).toBe(503)
      const access = await api.request('/api/galleries/creation-access', {
        method: 'POST', headers: { Authorization: bearer, 'Content-Type': 'application/json' }, body: '{}',
      }, staleEnv)
      expect(access.status).toBe(200) // Ordinary creation needs no quota lookup.
      const leftover = await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'device_galleries'").first()
      expect(leftover).toBeNull()
    } finally {
      await db.prepare('ALTER TABLE unavailable_device_galleries RENAME TO device_galleries').run()
    }
  })
})

describe('device catalogue CORS', () => {
  const preflight = (origin: string | null, method = 'GET') =>
    api.request('/api/device-galleries', {
      method: 'OPTIONS',
      headers: {
        ...(origin !== null ? { Origin: origin } : {}),
        'Access-Control-Request-Method': method,
        'Access-Control-Request-Headers': 'Authorization, Content-Type',
      },
    }, env())

  test('the exact Tauri and Capacitor origins and PUT preflight are allowed', async () => {
    const tauri = await preflight('tauri://localhost', 'PUT')
    expect(tauri.status).toBe(204)
    expect(tauri.headers.get('Access-Control-Allow-Origin')).toBe('tauri://localhost')
    expect(tauri.headers.get('Access-Control-Allow-Methods')).toContain('PUT')
    expect(tauri.headers.get('Vary')).toBe('Origin')
    const capacitor = await preflight('capacitor://localhost')
    expect(capacitor.headers.get('Access-Control-Allow-Origin')).toBe('capacitor://localhost')
    const android = await preflight('https://localhost')
    expect(android.headers.get('Access-Control-Allow-Origin')).toBe('https://localhost')
    const dev = await preflight('http://localhost:5173')
    expect(dev.headers.get('Access-Control-Allow-Origin')).toBe('http://localhost:5173')
  })

  test('lookalike origins get no allow-origin but still carry Vary', async () => {
    for (const origin of [
      'tauri://localhost.evil',
      'tauri://localhost/',
      'https://tauri.localhost',
      'http://tauri.localhost',
      'null',
      'https://localhost.evil',
    ]) {
      const response = await preflight(origin)
      expect(response.status).toBe(204)
      expect(response.headers.get('Access-Control-Allow-Origin')).toBeNull()
      expect(response.headers.get('Vary')).toBe('Origin')
    }
    const refused = await api.request('/api/device-galleries', {
      headers: { Origin: 'https://tauri.localhost' },
    }, env())
    expect(refused.headers.get('Access-Control-Allow-Origin')).toBeNull()
    expect(refused.headers.get('Vary')).toBe('Origin')
    expect(refused.headers.get('Access-Control-Allow-Credentials')).toBeNull()
  })
})

const accessAs = (bearer: string, body: unknown = {}) => api.request('/api/galleries/creation-access', {
  method: 'POST', headers: { Authorization: bearer, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
}, env())
const accountAs = (bearer: string) => api.request('/api/account', { headers: { Authorization: bearer } }, env())
const hideAs = (bearer: string, id: string, hidden: boolean) => api.request(`/api/device-galleries/${id}`, {
  method: 'PATCH', headers: { Authorization: bearer, 'Content-Type': 'application/json' }, body: JSON.stringify({ hidden }),
}, env())

describe('Cloud and Local galleries share the account allowance', () => {
  test('Free can create, list, update, hide and delete local galleries', async () => {
    const owner = await seedOwner('Free Owner', 'free')
    const id = crypto.randomUUID()
    const deviceId = crypto.randomUUID()
    expect((await putAs(owner.bearer, id, deviceInput({ deviceId }))).status).toBe(200)
    expect((await putAs(owner.bearer, id, deviceInput({ deviceId, title: 'Updated' }))).status).toBe(200)
    expect((await hideAs(owner.bearer, id, true)).status).toBe(200)
    expect(await galleriesOf(await listAs(owner.bearer))).toMatchObject([{ id, title: 'Updated', hidden: true, readOnly: false }])
    expect(await (await accountAs(owner.bearer)).json()).toMatchObject({ tier: 'free', galleryCount: 1 })
    expect((await deleteAs(owner.bearer, id)).status).toBe(200)
    expect(await galleriesOf(await listAs(owner.bearer))).toEqual([])
  })

  for (const [tier, limit] of [['free', 9], ['pro', 99]] as const) {
    test(`${tier} counts hidden cloud rows and one mirror per device without imposing a cap`, async () => {
      const owner = await seedOwner(`Mixed ${tier}`, tier)
      for (let index = 0; index < limit - 2; index++) await seedGallery(owner.id, `cloud-${index}`, { hidden: true })
      const ids = [crypto.randomUUID(), crypto.randomUUID()]
      const input = deviceInput({ title: 'Same folder', hidden: true })
      expect((await putAs(owner.bearer, ids[0], input)).status).toBe(200)
      expect(await (await accessAs(owner.bearer)).json()).toEqual({ ok: true })
      expect((await putAs(owner.bearer, ids[1], deviceInput({ title: 'Same folder' }))).status).toBe(200)
      expect(await (await accountAs(owner.bearer)).json()).toMatchObject({ tier, galleryCount: limit })
      for (const response of [await accessAs(owner.bearer), await putAs(owner.bearer, crypto.randomUUID(), deviceInput())]) {
        expect(response.status).toBe(200)
      }
      expect((await putAs(owner.bearer, ids[0], { ...input, title: 'Rescanned' })).status).toBe(200)
      expect(await galleriesOf(await listAs(owner.bearer))).toHaveLength(3)
    })
  }

  test('demotion preserves every mirror and permits edits, relinking and deletion', async () => {
    const owner = await seedOwner('Demoted Owner')
    for (let index = 0; index < 8; index++) await seedGallery(owner.id, `old-${index}`, { hidden: index === 0 })
    const oldestId = crypto.randomUUID()
    expect((await putAs(owner.bearer, oldestId, deviceInput())).status).toBe(200)
    await db.prepare('UPDATE device_galleries SET created_at = ? WHERE owner_id = ? AND id = ?')
      .bind('2020-02-01T00:00:00.000Z', owner.id, oldestId).run()
    const lockedId = crypto.randomUUID()
    const input = deviceInput({ title: 'Keep my catalogue', hidden: true, publicGallerySlug: 'old-0' })
    expect((await putAs(owner.bearer, lockedId, input)).status).toBe(200)
    const before = (await galleriesOf(await listAs(owner.bearer))).find((row) => row.id === lockedId)!
    await setUserTier(owner.id, 'free', env())
    const rows = await galleriesOf(await listAs(owner.bearer))
    expect(rows).toHaveLength(2)
    expect(rows.find((row) => row.id === oldestId)?.readOnly).toBe(false)
    expect(rows.find((row) => row.id === lockedId)).toEqual(before)
    const synced = await putAs(owner.bearer, lockedId, { ...input, title: 'Overwrite', itemCount: 999, hidden: false })
    expect(synced.status).toBe(200)
    expect(await synced.json()).toMatchObject({ gallery: { title: 'Overwrite', readOnly: false } })
    const changedLink = await putAs(owner.bearer, lockedId, { ...input, publicGallerySlug: 'old-1' })
    expect(changedLink.status).toBe(200)
    expect((await hideAs(owner.bearer, lockedId, true)).status).toBe(200)
    expect((await hideAs(owner.bearer, lockedId, false)).status).toBe(200)
    expect((await deleteAs(owner.bearer, lockedId)).status).toBe(200)
  })

  test('an editable mirror re-sending its stored link syncs even when that cloud gallery is read-only', async () => {
    const owner = await seedOwner()
    for (let index = 0; index < 10; index++) await seedGallery(owner.id, `cloud-${index}`, { createdAt: `2021-01-${String(index + 1).padStart(2, '0')}T00:00:00.000Z` })
    const mirrorId = crypto.randomUUID()
    const input = deviceInput({ title: 'Mirror', publicGallerySlug: 'cloud-8' })
    expect((await putAs(owner.bearer, mirrorId, input)).status).toBe(200)
    await db.prepare('UPDATE device_galleries SET created_at = ? WHERE owner_id = ? AND id = ?')
      .bind('2020-01-01T00:00:00.000Z', owner.id, mirrorId).run()
    await db.prepare("UPDATE galleries SET read_only = 1 WHERE owner_id = ? AND slug IN ('cloud-8','cloud-9')").bind(owner.id).run()
    const rows = await galleriesOf(await listAs(owner.bearer))
    expect(rows.find((row) => row.id === mirrorId)?.readOnly).toBe(false)
    const locked = await db.prepare('SELECT read_only FROM galleries WHERE owner_id = ? AND slug = ?').bind(owner.id, 'cloud-8').first<{ read_only: number }>()
    expect(locked?.read_only).toBe(1)
    // Echoing the stored slug is a no-op retry, not a publish: the sync and
    // its metadata lands. Changing the link is still refused.
    const echoed = await putAs(owner.bearer, mirrorId, { ...input, title: 'Retitled mirror', itemCount: 42 })
    expect(echoed.status).toBe(200)
    expect(await echoed.json()).toMatchObject({ gallery: { title: 'Retitled mirror', itemCount: 42, publicGallerySlug: 'cloud-8', readOnly: false } })
    const changed = await putAs(owner.bearer, mirrorId, { ...input, publicGallerySlug: 'cloud-9' })
    expect(changed.status).toBe(403)
    await setUserTier(owner.id, 'pro', env())
  })

  test('a writable mirror cannot be republished to a read-only public gallery', async () => {
    const owner = await seedOwner()
    await seedGallery(owner.id, 'locked-public', { readOnly: true })
    const response = await putAs(owner.bearer, crypto.randomUUID(), deviceInput({ publicGallerySlug: 'locked-public' }))
    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({ code: 'GALLERY_READ_ONLY', error: GALLERY_READ_ONLY_MESSAGE })
    expect(await galleriesOf(await listAs(owner.bearer))).toEqual([])
  })

  test('another device cannot overwrite a mirror to evade per-device counting', async () => {
    const owner = await seedOwner()
    const id = crypto.randomUUID()
    expect((await putAs(owner.bearer, id, deviceInput({ title: 'Original device' }))).status).toBe(200)
    const before = await galleriesOf(await listAs(owner.bearer))
    const response = await putAs(owner.bearer, id, deviceInput({ title: 'Other device' }))
    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ code: 'DEVICE_GALLERY_CONFLICT' })
    expect(await galleriesOf(await listAs(owner.bearer))).toEqual(before)
  })
})

const activate = (bearer: string, body: unknown = { indexed: true }) =>
  api.request('/api/account/camera-roll-trial', {
    method: 'POST', headers: { Authorization: bearer, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }, env())

describe('Camera Roll creation trial', () => {
  test('an old Free account deliberately starts one calendar month across devices', async () => {
    const owner = await seedOwner('Trial Owner', 'free')
    const createdAt = '2020-01-01T00:00:00.000Z'
    await db.prepare('UPDATE users SET created_at = ? WHERE account_id = ?').bind(createdAt, owner.id).run()
    expect(await (await accountAs(owner.bearer)).json()).toEqual({ ownerSlug: owner.slug, tier: 'free', trialEndsAt: null, cameraRollTrialAvailable: true, galleryCount: 0 })
    expect((await activate('', {})).status).toBe(401)
    expect((await activate(owner.bearer, { indexed: false })).status).toBe(400)
    expect((await activate(owner.bearer, { indexed: true, path: 'private' })).status).toBe(400)
    expect((await accessAs(owner.bearer, { cameraRoll: true })).status).toBe(403)
    const responses = await Promise.all([activate(owner.bearer), activate(owner.bearer)])
    const row = await db.prepare('SELECT camera_roll_trial_started_at AS start FROM users WHERE account_id = ?').bind(owner.id).first<{ start: string }>()
    expect(row?.start).toBeTruthy()
    const trialEndsAt = trialEndsAtFor(row!.start)
    for (const response of responses) expect(await response.json()).toEqual({ trialEndsAt })
    expect(await (await accountAs(owner.bearer)).json()).toMatchObject({ trialEndsAt, cameraRollTrialAvailable: false })
    expect(await (await accessAs(owner.bearer, { cameraRoll: true })).json()).toEqual({ ok: true })
    const response = await putAs(owner.bearer, crypto.randomUUID(), deviceInput({ creationSource: 'camera-roll' }))
    expect(response.status).toBe(200)
    const { gallery } = await response.json() as { gallery: Record<string, unknown> }
    expect(gallery).not.toHaveProperty('creationSource')
    expect(gallery).not.toHaveProperty('path')
    expect(gallery).not.toHaveProperty('images')
  })

  test('expired trial refuses graduation but not ordinary folder creation', async () => {
    const owner = await seedOwner('Expired Trial', 'free')
    await db.prepare('UPDATE users SET camera_roll_trial_started_at = ? WHERE account_id = ?').bind('2020-01-31T00:00:00.000Z', owner.id).run()
    expect((await activate(owner.bearer)).status).toBe(403)
    for (const response of [
      await accessAs(owner.bearer, { cameraRoll: true }),
      await putAs(owner.bearer, crypto.randomUUID(), deviceInput({ creationSource: 'camera-roll' })),
    ]) {
      expect(response.status).toBe(403)
      expect(await response.json()).toMatchObject({ code: 'CAMERA_ROLL_REQUIRED' })
    }
    expect(await galleriesOf(await listAs(owner.bearer))).toEqual([])
    expect((await putAs(owner.bearer, crypto.randomUUID(), deviceInput())).status).toBe(200)
    expect(await (await accessAs(owner.bearer, { cameraRoll: false })).json()).toEqual({ ok: true })
  })

  test('downgrading revokes the remaining initial trial; re-upgrading grants tier access, not a reset trial', async () => {
    const owner = await seedOwner('Trial Downgrade', 'free')
    const createdAt = new Date().toISOString()
    await db.prepare('UPDATE users SET created_at = ? WHERE account_id = ?').bind(createdAt, owner.id).run()
    // Repeating Free is not a downgrade and must not consume the trial.
    await setUserTier(owner.id, 'free', env())
    expect((await activate(owner.bearer)).status).toBe(200)
    expect((await accessAs(owner.bearer, { cameraRoll: true })).status).toBe(200)
    await setUserTier(owner.id, 'pro', env())
    await setUserTier(owner.id, 'free', env())
    expect(await (await accountAs(owner.bearer)).json()).toMatchObject({ trialEndsAt: null, tier: 'free' })
    expect((await activate(owner.bearer)).status).toBe(403)
    const denied = await accessAs(owner.bearer, { cameraRoll: true })
    expect(denied.status).toBe(403)
    expect(await denied.json()).toMatchObject({ code: 'CAMERA_ROLL_REQUIRED' })
    const revoked = await db.prepare('SELECT created_at, camera_roll_trial_revoked_at FROM users WHERE account_id = ?')
      .bind(owner.id).first<{ created_at: string; camera_roll_trial_revoked_at: string | null }>()
    expect(revoked?.created_at).toBe(createdAt)
    expect(revoked?.camera_roll_trial_revoked_at).toBeTruthy()
    await setUserTier(owner.id, 'pro', env())
    expect((await accessAs(owner.bearer, { cameraRoll: true })).status).toBe(200)
    expect((await putAs(owner.bearer, crypto.randomUUID(), deviceInput({ creationSource: 'camera-roll' }))).status).toBe(200)
    expect(await (await accountAs(owner.bearer)).json()).toMatchObject({ trialEndsAt: null, tier: 'pro' })
  })
})
