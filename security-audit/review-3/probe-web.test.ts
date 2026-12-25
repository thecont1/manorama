/**
 * Review-3 audit probes — the boundaries this pass tried to break.
 *
 * Everything here runs against the in-memory repositories (no D1) except the
 * device-gallery block, which needs the real schema. The point of each test is
 * stated above it: a failure names a broken boundary, not a broken UI.
 *
 * Run from the mirrored test root:
 *   bun run test:unit -- security-audit/review-3
 */
import { beforeAll, describe, expect, test } from 'bun:test'
import { createManoramaApi } from '../../app/api'
import { createGallery, getStoredGallery, resetGalleryStore } from '../../app/lib/gallery-repository'
import type { GalleryImage } from '../../app/lib/imagesource'
import { resetUserStore, setUserTier } from '../../app/lib/user-repository'
import { seedTestUser, sessionCookieFor, TEST_OWNER, TEST_SESSION_SECRET } from '../../app/lib/test-fixtures'

const env = { HOST_API_JWT_SECRET: TEST_SESSION_SECRET }
const SECOND = { accountId: 'dbid:AAAauditstranger', displayName: 'Audit Stranger' }

const api = createManoramaApi()

const image = (id: string, extra: Partial<GalleryImage> = {}): GalleryImage => ({
  id,
  filename: `${id}.jpg`,
  src: `/api/dropbox/file?sourceUrl=x&filename=${id}.jpg`,
  width: 1200,
  height: 800,
  alt: id,
  c2pa: false,
  placeholder: '',
  ...extra,
})

const json = (body: unknown, cookie?: string) => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
  body: JSON.stringify(body),
})

let ownerCookie = ''
let strangerCookie = ''

beforeAll(async () => {
  resetUserStore()
  resetGalleryStore()
  await seedTestUser()
  await seedTestUser(SECOND)
  ownerCookie = await sessionCookieFor(TEST_OWNER.accountId)
  strangerCookie = await sessionCookieFor(SECOND.accountId)

  await createGallery(TEST_OWNER.accountId, {
    slug: 'alpha',
    title: 'Alpha',
    caption: 'A caption',
    date: '',
    sourceUrl: 'https://www.dropbox.com/scl/fo/abc?rlkey=secret&dl=0',
    createdAt: '2026-11-01T00:00:00.000Z',
    images: [image('one'), image('two', { hidden: true }), image('three')],
  })
  await createGallery(TEST_OWNER.accountId, {
    slug: 'alpha-temp',
    title: 'Temporary',
    caption: '',
    date: '',
    sourceUrl: 'https://www.dropbox.com/scl/fo/temp?rlkey=t&dl=0',
    createdAt: '2026-11-01T00:00:00.000Z',
    images: [image('temp-one')],
  })
})

describe('cross-owner object access', () => {
  const mutations: [string, string, object][] = [
    ['PATCH', '/api/galleries/alpha', { title: 'Stolen' }],
    ['PATCH', '/api/galleries/alpha/pin', { pinned: true }],
    ['PATCH', '/api/galleries/alpha/hide', { hidden: true }],
    ['DELETE', '/api/galleries/alpha', {}],
    ['POST', '/api/galleries/alpha/swap', {}],
    ['POST', '/api/galleries/alpha/refresh', {}],
    ['POST', '/api/galleries/alpha/probe', { force: true }],
    ['PUT', '/api/galleries/alpha/key', { wrappedSource: 'AAAA', nonce: 'BBBB', expectedUpdatedAt: null }],
  ]

  for (const [method, path, body] of mutations) {
    test(`a stranger's ${method} ${path} never reaches the owner's row`, async () => {
      const response = await api.request(path, {
        method,
        headers: { 'Content-Type': 'application/json', Cookie: strangerCookie },
        body: JSON.stringify(body),
      }, env)
      expect([403, 404, 422]).toContain(response.status)
    })
  }

  test('the owner row survived every stranger request', async () => {
    const stored = await getStoredGallery(TEST_OWNER.accountId, 'alpha')
    expect(stored?.title).toBe('Alpha')
    expect(stored?.images.map((entry) => entry.id)).toEqual(['one', 'two', 'three'])
    expect(stored?.images[1]?.hidden).toBe(true)
    expect(stored?.hiddenAt ?? null).toBeNull()
    expect(stored?.pinnedAt ?? null).toBeNull()
  })

  test('the stranger can still read the public manifest (public is not a hole)', async () => {
    const response = await api.request('/api/gallery/test-owner/alpha', {}, env)
    expect(response.status).toBe(200)
  })
})

describe('public manifest shape', () => {
  test('hidden items are omitted for everyone but the owner', async () => {
    const visitor = await api.request('/api/gallery/test-owner/alpha', {}, env)
    const visitorBody = await visitor.json() as { manifest: { images: { id: string }[] } }
    expect(visitorBody.manifest.images.map((entry) => entry.id)).toEqual(['one', 'three'])

    const owner = await api.request('/api/gallery/test-owner/alpha?includeHidden=1', { headers: { Cookie: ownerCookie } }, env)
    const ownerBody = await owner.json() as { manifest: { images: { id: string }[] } }
    expect(ownerBody.manifest.images.map((entry) => entry.id)).toEqual(['one', 'two', 'three'])

    const stranger = await api.request('/api/gallery/test-owner/alpha?includeHidden=1', { headers: { Cookie: strangerCookie } }, env)
    const strangerBody = await stranger.json() as { manifest: { images: { id: string }[] } }
    expect(strangerBody.manifest.images.map((entry) => entry.id)).toEqual(['one', 'three'])
  })

  test('the public manifest does not carry the share capability URL', async () => {
    const response = await api.request('/api/gallery/test-owner/alpha', {}, env)
    const body = await response.json() as { manifest: Record<string, unknown> }
    expect(body.manifest.sourceUrl).toBeUndefined()
  })
})

describe('read-only boundaries', () => {
  test('legacy read-only rows remain protected independently of tier', async () => {
    const account = { accountId: 'dbid:AAAauditreadonly', displayName: 'Read Only Owner' }
    await seedTestUser(account)
    await setUserTier(account.accountId, 'pro')
    for (let index = 0; index < 10; index++) {
      await createGallery(account.accountId, {
        slug: `gallery-${index}`, title: `Gallery ${index}`, caption: '', date: '',
        createdAt: new Date(Date.UTC(2025, 0, index + 1)).toISOString(),
        images: [image(`${index}-one`)],
      })
    }
    await setUserTier(account.accountId, 'free')
    const cookie = await sessionCookieFor(account.accountId)
    const { memoryGalleries } = await import('../../app/lib/gallery-repository')
    expect((await getStoredGallery(account.accountId, 'gallery-9'))?.readOnly).toBe(false)
    memoryGalleries(account.accountId).get('gallery-9')!.readOnly = true
    expect((await getStoredGallery(account.accountId, 'gallery-9'))?.readOnly).toBe(true)
    for (const method of ['PATCH', 'DELETE']) {
      const response = await api.request('/api/galleries/gallery-9', {
        method,
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        ...(method === 'PATCH' ? { body: JSON.stringify({ title: 'Changed' }) } : {}),
      }, env)
      expect(response.status).toBe(403)
      expect((await response.json() as { code?: string }).code).toBe('GALLERY_READ_ONLY')
    }
    expect((await api.request('/api/gallery/read-only-owner/gallery-9', {}, env)).status).toBe(200)
    const list = await api.request('/api/galleries', { headers: { Cookie: cookie } }, env)
    expect((await list.json() as { galleries: unknown[] }).galleries).toHaveLength(10)
    await setUserTier(account.accountId, 'pro', undefined, '2027-12-05T00:00:00.000Z')
    expect((await getStoredGallery(account.accountId, 'gallery-9'))?.readOnly).toBe(true)
  })

  test('old galleries never expire and ordinary owner deletion still works', async () => {
    const account = { accountId: 'dbid:AAAauditold', displayName: 'Old Owner' }
    await seedTestUser(account)
    await createGallery(account.accountId, {
      slug: 'old', title: 'Old gallery', caption: '', date: '',
      createdAt: '2020-01-01T00:00:00.000Z', images: [image('old-one')],
    })
    expect((await api.request('/api/gallery/old-owner/old', {}, env)).status).toBe(200)
    const cookie = await sessionCookieFor(account.accountId)
    const list = await api.request('/api/galleries', { headers: { Cookie: cookie } }, env)
    expect((await list.json() as { galleries: { slug: string }[] }).galleries.map((entry) => entry.slug)).toContain('old')
    expect((await api.request('/api/galleries/old', { method: 'DELETE', headers: { Cookie: cookie } }, env)).status).toBe(200)
  })
})
