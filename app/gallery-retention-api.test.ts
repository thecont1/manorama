import { beforeEach, describe, expect, test } from 'bun:test'
import sharp from 'sharp'
import { createManoramaApi } from './api'
import { createGallery, getStoredGallery, listGalleries, resetGalleryStore } from './lib/gallery-repository'
import { getUserByAccountId, resetUserStore, setUserTier } from './lib/user-repository'
import { seedTestUser, sessionCookieFor, TEST_OWNER, TEST_SESSION_SECRET } from './lib/test-fixtures'
import { galleryLimitMessage, GALLERY_READ_ONLY_MESSAGE, trialEndsAtFor } from '../packages/core/account'
import type { GalleryImage } from './lib/imagesource'

const env = { HOST_API_JWT_SECRET: TEST_SESSION_SECRET, PUBLIC_HOST: 'manorama.xyz' }
const api = createManoramaApi()
let cookie: string
let ownerSlug: string

const image = (id: string): GalleryImage => ({
  id, filename: `${id}.jpg`, src: `/images/${id}.jpg`, width: 4, height: 3,
  alt: 'a photograph', c2pa: false, placeholder: '',
})

beforeEach(async () => {
  resetUserStore()
  resetGalleryStore()
  await seedTestUser()
  cookie = await sessionCookieFor(TEST_OWNER.accountId)
  ownerSlug = (await getUserByAccountId(TEST_OWNER.accountId))!.ownerSlug
})

const seedGalleries = async () => {
  await setUserTier(TEST_OWNER.accountId, 'pro')
  for (let index = 0; index < 9; index += 1) {
    await createGallery(TEST_OWNER.accountId, {
      slug: `kept-${index}`, title: `Kept ${index}`, caption: '', date: '', images: [image(`k-${index}`)],
      createdAt: `2020-01-0${index + 1}T00:00:00.000Z`,
    })
  }
  await createGallery(TEST_OWNER.accountId, {
    slug: 'locked', title: 'Locked', caption: '', date: '',
    sourceUrl: 'https://www.dropbox.com/scl/fo/album', images: [image('img-locked')],
    createdAt: '2020-02-01T00:00:00.000Z',
  })
  await createGallery(TEST_OWNER.accountId, {
    slug: 'empty', title: 'Empty', caption: '', date: '', images: [], createdAt: '2020-03-01T00:00:00.000Z',
  })
  await setUserTier(TEST_OWNER.accountId, 'free')
}

const mutate = (path: string, method: string, body?: unknown) => api.request(path, {
  method,
  headers: { 'Content-Type': 'application/json', Cookie: cookie },
  ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
}, env)
const patch = (slug: string, body: object) => mutate(`/api/galleries/${slug}`, 'PATCH', body)
const expectReadOnly = async (response: Response) => {
  expect(response.status).toBe(403)
  expect(await response.json()).toEqual({ code: 'GALLERY_READ_ONLY', error: GALLERY_READ_ONLY_MESSAGE })
}

const withoutProviderAccess = async (run: () => Promise<void>) => {
  const realFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = (async () => { calls++; throw new Error('provider access attempted') }) as typeof fetch
  try { await run() } finally { globalThis.fetch = realFetch }
  expect(calls).toBe(0)
}

describe('downgraded galleries remain viewable but cannot be managed', () => {
  test('every PATCH payload is refused without changing stored state', async () => {
    await seedGalleries()
    const before = await getStoredGallery(TEST_OWNER.accountId, 'locked')
    for (const body of [
      { title: 'Renamed' }, { caption: 'New caption' }, { newSlug: 'renamed' },
      { order: ['img-locked.jpg'] }, { hidden: ['img-locked.jpg'] },
      { sourceUrl: 'https://www.dropbox.com/scl/fo/other' }, { images: [] },
      { settings: { mode: 'vertical' } }, { defaultMode: 'vertical' }, { readOnly: false }, {},
    ]) await expectReadOnly(await patch('locked', body))
    expect(await getStoredGallery(TEST_OWNER.accountId, 'locked')).toEqual(before)
    const response = await api.request('/api/galleries', { headers: { Cookie: cookie } }, env)
    const { galleries } = await response.json() as { galleries: { slug: string; readOnly: boolean }[] }
    expect(galleries).toHaveLength(11)
    expect(galleries.filter((gallery) => !gallery.readOnly)).toHaveLength(9)
    expect(galleries.find((gallery) => gallery.slug === 'locked')?.readOnly).toBe(true)
    expect(galleries.every((gallery) => !('retention' in gallery) && !('expiresAt' in gallery))).toBe(true)
  })

  test('delete, hide, refresh, probe, migration and key writes all fail before provider access', async () => {
    await seedGalleries()
    const before = await getStoredGallery(TEST_OWNER.accountId, 'locked')
    await withoutProviderAccess(async () => {
      for (const [suffix, method, body] of [
        ['', 'DELETE', undefined],
        ['/hide', 'PATCH', { hidden: true }],
        ['/hide', 'PATCH', { hidden: false }],
        ['/refresh', 'POST', {}],
        ['/probe', 'POST', {}],
        ['/migrate', 'POST', { deviceId: crypto.randomUUID(), manifest: {} }],
        ['/key', 'PUT', { wrappedSource: 'ciphertext', nonce: 'nonce' }],
      ] as const) await expectReadOnly(await mutate(`/api/galleries/locked${suffix}`, method, body))
    })
    expect(await getStoredGallery(TEST_OWNER.accountId, 'locked')).toEqual(before)
  })

  test('a mixed library reorder saves live neighbours while the locked card keeps its rank', async () => {
    await seedGalleries()
    const response = await mutate('/api/library/order', 'PUT', { positions: { 'kept-0': 99, locked: 0 } })
    expect(response.status).toBe(200)
    expect((await getStoredGallery(TEST_OWNER.accountId, 'kept-0'))?.position).toBe(99)
    expect((await getStoredGallery(TEST_OWNER.accountId, 'locked'))?.position).toBeNull()
    await expectReadOnly(await mutate('/api/library/order', 'PUT', { positions: { locked: 0 } }))
  })

  test('pins are display-only even on a read-only gallery and consume no allowance', async () => {
    await seedGalleries()
    const before = await getStoredGallery(TEST_OWNER.accountId, 'locked')
    for (const pinned of [true, false]) {
      const response = await mutate('/api/galleries/locked/pin', 'PATCH', { pinned })
      expect(response.status).toBe(200)
      const stored = await getStoredGallery(TEST_OWNER.accountId, 'locked')
      expect(stored?.readOnly).toBe(true)
      expect(Boolean(stored?.pinnedAt)).toBe(pinned)
      expect(stored?.images).toEqual(before?.images)
      expect(stored?.createdAt).toBe(before?.createdAt)
      const account = await api.request('/api/account', { headers: { Cookie: cookie } }, env)
      expect(await account.json()).toMatchObject({ galleryCount: 11, galleryLimit: 9 })
    }
  })

  test('duplicate quick-add and ordinary duplicate still open the same gallery while over cap', async () => {
    await seedGalleries()
    await withoutProviderAccess(async () => {
      for (const quick of [false, true]) {
        const response = await mutate('/api/galleries', 'POST', { url: 'https://www.dropbox.com/scl/fo/album', quick })
        expect(response.status).toBe(quick ? 200 : 409)
        expect(await response.json()).toMatchObject({ galleryUrl: `/${ownerSlug}/locked`, gallery: { readOnly: true } })
      }
    })
  })

  test('years-old read-only galleries remain available to visitors and the owner', async () => {
    await seedGalleries()
    const publicResponse = await api.request(`/api/gallery/${ownerSlug}/locked`, {}, env)
    expect(publicResponse.status).toBe(200)
    expect(await publicResponse.text()).toContain('img-locked')
    const ownerResponse = await api.request('/api/galleries/locked', { headers: { Cookie: cookie } }, env)
    expect(ownerResponse.status).toBe(200)
    expect(await ownerResponse.json()).toMatchObject({ gallery: { title: 'Locked', readOnly: true } })
  })

  test('re-upgrading revives the exact manifest and owner management', async () => {
    await seedGalleries()
    const before = await getStoredGallery(TEST_OWNER.accountId, 'locked')
    await setUserTier(TEST_OWNER.accountId, 'pro')
    expect(await getStoredGallery(TEST_OWNER.accountId, 'locked')).toMatchObject({ ...before, readOnly: false })
    expect((await patch('locked', { title: 'Editable again' })).status).toBe(200)
    expect((await mutate('/api/galleries/locked/hide', 'PATCH', { hidden: true })).status).toBe(200)
    expect((await mutate('/api/galleries/locked', 'DELETE')).status).toBe(200)
    expect((await patch('locked', { title: 'Missing' })).status).toBe(404)
    expect((await mutate('/api/galleries/locked', 'DELETE')).status).toBe(404)
  })
})

describe('account creation allowance', () => {
  for (const [tier, limit] of [['free', 9], ['pro', 99]] as const) {
    test(`${tier} refuses gallery ${limit + 1} before scanning`, async () => {
      await setUserTier(TEST_OWNER.accountId, tier)
      for (let index = 0; index < limit; index++) {
        await createGallery(TEST_OWNER.accountId, { slug: `full-${index}`, title: 'Full', caption: '', date: '', images: [] })
      }
      await withoutProviderAccess(async () => {
        const response = await mutate('/api/galleries', 'POST', { url: 'https://www.dropbox.com/scl/fo/new-album' })
        expect(response.status).toBe(403)
        expect(await response.json()).toEqual({ code: 'GALLERY_LIMIT', error: galleryLimitMessage(tier), dashboardUrl: `/${ownerSlug}` })
        const access = await mutate('/api/galleries/creation-access', 'POST', {})
        expect(access.status).toBe(403)
        expect(await access.json()).toMatchObject({ code: 'GALLERY_LIMIT' })
      })
    })
  }


  test('a Google Photos short link reopens its existing gallery before the cap', async () => {
    await setUserTier(TEST_OWNER.accountId, 'pro')
    const albumId = 'AF1QipAlbumId0123456789abcdef'
    const canonical = `https://photos.google.com/share/${albumId}?key=K1`
    await createGallery(TEST_OWNER.accountId, {
      slug: 'photos-album', title: 'Photos album', caption: '', date: '', sourceUrl: canonical,
      images: [image('photos-1')], createdAt: '2020-01-01T00:00:00.000Z',
    })
    for (let index = 0; index < 8; index += 1) {
      await createGallery(TEST_OWNER.accountId, {
        slug: `fill-${index}`, title: `Fill ${index}`, caption: '', date: '', images: [image(`fill-${index}`)],
        createdAt: `2020-02-${String(index + 1).padStart(2, '0')}T00:00:00.000Z`,
      })
    }
    await setUserTier(TEST_OWNER.accountId, 'free')
    const realFetch = globalThis.fetch
    const calls: string[] = []
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      calls.push(String(input))
      return new Response(`<link href="${canonical}" rel="canonical">`, { status: 200 })
    }) as typeof fetch
    try {
      const response = await mutate('/api/galleries', 'POST', { url: 'https://photos.app.goo.gl/o9RAqWymhNRetMTW7' })
      expect(response.status).toBe(409)
      expect(await response.json()).toMatchObject({ galleryUrl: `/${ownerSlug}/photos-album`, gallery: { slug: 'photos-album' } })
      expect(calls).toHaveLength(1)
      expect(calls[0]).toContain('photos.app.goo.gl/o9RAqWymhNRetMTW7')
    } finally {
      globalThis.fetch = realFetch
    }
  })

  test('adopting a gallery uses the same cap, without affecting its original owner', async () => {
    const sourceOwner = await seedTestUser({ accountId: 'dbid:AAATESTcopy-source', displayName: 'Copy Source' })
    await createGallery(sourceOwner.accountId, {
      slug: 'original', title: 'Original', caption: 'Keep this', date: '', sourceUrl: 'https://www.dropbox.com/scl/fo/copy-source', images: [image('original')],
    })
    for (let index = 0; index < 9; index++) {
      await createGallery(TEST_OWNER.accountId, { slug: `full-${index}`, title: 'Full', caption: '', date: '', images: [] })
    }
    const before = await getStoredGallery(sourceOwner.accountId, 'original')
    await withoutProviderAccess(async () => {
      const response = await mutate('/api/galleries/adopt', 'POST', { owner: sourceOwner.ownerSlug, slug: 'original' })
      expect(response.status).toBe(403)
      expect(await response.json()).toMatchObject({ code: 'GALLERY_LIMIT' })
    })
    expect(await getStoredGallery(sourceOwner.accountId, 'original')).toEqual(before)
    expect(await getStoredGallery(TEST_OWNER.accountId, 'original')).toBeNull()
  })

  test('account returns the shared allowance and a sign-up anchored trial', async () => {
    await createGallery(TEST_OWNER.accountId, { slug: 'one', title: 'One', caption: '', date: '', images: [] })
    const response = await api.request('/api/account', { headers: { Cookie: cookie } }, env)
    expect(response.status).toBe(200)
    const user = (await getUserByAccountId(TEST_OWNER.accountId))!
    expect(await response.json()).toEqual({ ownerSlug, tier: 'free', trialEndsAt: trialEndsAtFor(user.createdAt), galleryCount: 1, galleryLimit: 9 })
    expect(await (await mutate('/api/galleries/creation-access', 'POST', {})).json()).toEqual({ ok: true })
  })

  test('creation-access validates the request and requires a full session', async () => {
    expect((await api.request('/api/galleries/creation-access', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }, env)).status).toBe(401)
    for (const body of [null, [], 1, { cameraRoll: 'yes' }, { count: 0 }, { count: 1.5 }, { count: 100 }]) {
      expect((await mutate('/api/galleries/creation-access', 'POST', body)).status).toBe(400)
    }
  })

  test('batch preflight counts all requested galleries', async () => {
    for (let index = 0; index < 8; index++) {
      await createGallery(TEST_OWNER.accountId, { slug: `batch-${index}`, title: 'Batch', caption: '', date: '', images: [] })
    }
    expect((await mutate('/api/galleries/creation-access', 'POST', { count: 1 })).status).toBe(200)
    const refused = await mutate('/api/galleries/creation-access', 'POST', { count: 2 })
    expect(refused.status).toBe(403)
    expect(await refused.json()).toMatchObject({ code: 'GALLERY_LIMIT' })
    expect(await listGalleries(TEST_OWNER.accountId)).toHaveLength(8)
  })
})

describe('read-only galleries keep their public OG cards', () => {
  const jpegPngStubs = async () => {
    const jpeg = await sharp({ create: { width: 1600, height: 900, channels: 3, background: { r: 30, g: 70, b: 50 } } }).jpeg().toBuffer()
    const png = await sharp({ create: { width: 360, height: 96, channels: 4, background: { r: 10, g: 10, b: 10, alpha: 0.6 } } }).png().toBuffer()
    const realFetch = globalThis.fetch
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      if (String(input).includes('pill')) return new Response(png as unknown as BodyInit, { headers: { 'Content-Type': 'image/png' } })
      return new Response(jpeg as unknown as BodyInit, { headers: { 'Content-Type': 'image/jpeg' } })
    }) as typeof fetch
    return () => { globalThis.fetch = realFetch }
  }

  test('an empty read-only gallery still redirects to the fallback', async () => {
    await seedGalleries()
    const response = await api.request(`/api/og/${ownerSlug}/empty`, {}, env)
    expect(response.status).toBe(302)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect(response.headers.get('Location')).toContain('/og-image.png')
  })

  test('writable and read-only composites share the public day cache; missing galleries do not', async () => {
    await seedGalleries()
    const restore = await jpegPngStubs()
    try {
      for (const slug of ['kept-0', 'locked']) {
        const response = await api.request(`/api/og/${ownerSlug}/${slug}`, {}, env)
        expect(response.status).toBe(200)
        expect(response.headers.get('Cache-Control')).toBe('public, max-age=86400, s-maxage=86400')
      }
      const missing = await api.request(`/api/og/${ownerSlug}/does-not-exist`, {}, env)
      expect(missing.status).toBe(302)
      expect(missing.headers.get('Cache-Control')).toBe('no-store')
    } finally { restore() }
  })
})
