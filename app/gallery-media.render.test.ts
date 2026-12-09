import { beforeAll, describe, expect, test } from 'bun:test'
import { Hono } from 'hono'
import type { Context, Handler, Next } from 'hono'
import { contextStorage } from 'honox/server/context-storage'
import sharp from 'sharp'
import renderer from './routes/_renderer'
import viewerPage from './routes/[owner]/[slug]'
import { createManoramaApi } from './api'
import { resetUserStore, getUserByAccountId, setUserTier, upsertUser } from './lib/user-repository'
import { createGallery, resetGalleryStore } from './lib/gallery-repository'
import { seedTestUser, sessionCookieFor, TEST_OWNER, TEST_SESSION_SECRET } from './lib/test-fixtures'
import { clearAdSuppression, resetAdSuppressionStore, setAdSuppression } from './lib/ads-visibility'
import { singlePlatePositionsFor } from './lib/adframe'
import type { GalleryMediaItem, VideoItem } from './lib/imagesource'

/**
 * End-to-end server rendering for mixed galleries: the gallery page must
 * emit a per-gallery OG tag and a video frame that ships its poster
 * without a <video> element, and the OG route must return a genuinely
 * composited JPEG.
 */

const honoxContext = async (c: Context, next: Next) => {
  await contextStorage.run(c, () => next())
}

const env = { HOST_API_JWT_SECRET: TEST_SESSION_SECRET, PUBLIC_HOST: 'manorama.xyz' }
let ownerSlug: string
let freeViewerCookie = ''
let proViewerCookie = ''

const FREE_VIEWER = { accountId: 'dbid:AAATESTviewerF1', displayName: 'Free Viewer', email: 'free@viewer.test' }
const PRO_VIEWER = { accountId: 'dbid:AAATESTviewerP1', displayName: 'Pro Viewer', email: 'pro@viewer.test' }

const photo: GalleryMediaItem = {
  id: 'p-1',
  ref: 'guid-p1',
  filename: 'first.jpg',
  src: '/api/icloud/image?album=t&photo=guid-p1&c=large',
  width: 2048,
  height: 1536,
  alt: 'The first photograph',
  c2pa: false,
  placeholder: '',
  variants: [{ width: 256, src: '/api/icloud/image?album=t&photo=guid-p1&c=small', format: 'jpeg' }],
}

const video: VideoItem = {
  type: 'video',
  id: 'v-1',
  ref: 'guid-v1',
  filename: 'clip.mp4',
  src: '/api/icloud/video?album=t&photo=guid-v1&c=movie',
  mimeType: 'video/mp4',
  width: 1280,
  height: 720,
  durationSeconds: 97,
  poster: { src: '/api/icloud/image?album=t&photo=guid-v1&c=poster', width: 1280, height: 720 },
  alt: 'A drifting backwater',
  c2pa: false,
  placeholder: '',
  variants: [{ width: 1280, src: '/api/icloud/image?album=t&photo=guid-v1&c=poster', format: 'jpeg' }],
}

const longImages: GalleryMediaItem[] = Array.from({ length: 60 }, (_, index) => ({
  ...photo,
  id: `p-long-${index}`,
  ref: `guid-long-${index}`,
  filename: `long-${index}.jpg`,
}))

const shortImages: GalleryMediaItem[] = Array.from({ length: 5 }, (_, index) => ({
  ...photo,
  id: `p-short-${index}`,
  ref: `guid-short-${index}`,
  filename: `short-${index}.jpg`,
}))

const mountRoute = (app: Hono, path: string, route: unknown) => {
  const get = app.get.bind(app) as (p: string, ...h: Handler[]) => void
  if (Array.isArray(route)) get(path, ...(route as Handler[]))
  else get(path, route as Handler)
}

const buildApp = () => {
  const app = new Hono()
  app.use('*', honoxContext)
  app.use('*', renderer)
  mountRoute(app, '/:owner/:slug', viewerPage)
  return app
}

beforeAll(async () => {
  resetUserStore()
  resetGalleryStore()
  resetAdSuppressionStore()
  await seedTestUser()
  ownerSlug = (await getUserByAccountId(TEST_OWNER.accountId))!.ownerSlug
  await upsertUser(FREE_VIEWER)
  await upsertUser(PRO_VIEWER)
  await setUserTier(PRO_VIEWER.accountId, 'pro')
  freeViewerCookie = await sessionCookieFor(FREE_VIEWER.accountId)
  proViewerCookie = await sessionCookieFor(PRO_VIEWER.accountId)
  await createGallery(TEST_OWNER.accountId, {
    slug: 'mixed',
    title: 'Mixed Gallery',
    caption: 'Photographs and moving pictures',
    date: '',
    images: [photo, video],
  })
  await createGallery(TEST_OWNER.accountId, {
    slug: 'video-first',
    title: 'Video First',
    caption: '',
    date: '',
    images: [video, photo],
  })
  await createGallery(TEST_OWNER.accountId, {
    slug: 'long-album',
    title: 'Long Album',
    caption: '',
    date: '',
    images: longImages,
  })
  await createGallery(TEST_OWNER.accountId, {
    slug: 'short-album',
    title: 'Short Album',
    caption: '',
    date: '',
    images: shortImages,
  })
})

describe('the gallery page advertises a per-gallery OG card', () => {
  test('og:image points at the gallery card keyed by the first item', async () => {
    const response = await buildApp().request(`/${ownerSlug}/mixed`, {}, env)
    expect(response.status).toBe(200)
    const html = await response.text()
    expect(html).toContain(`/api/og/${ownerSlug}/mixed?i=guid-p1`)
    expect(html).toContain('og:image:type')
    expect(html).toContain('image/jpeg')
    expect(html).toContain('content="1200"')
    expect(html).toContain('content="630"')
  })

  test('reordering changes the cache-busting key', async () => {
    const response = await buildApp().request(`/${ownerSlug}/video-first`, {}, env)
    // The video is first here, so its ref drives the key.
    expect(await response.text()).toContain('?i=guid-v1')
  })
})

describe('video frames render as posters on the server', () => {
  test('a video-first gallery ships no media element until the curtain dissolves', async () => {
    // The lifecycle boundary SSR cannot show: nothing is active before
    // hydration. The browser-side gating (curtain entry, open modals) is
    // asserted against a real video gallery in the Playwright suite —
    // these unit tests can only prove the initial HTML is inert.
    const html = await (await buildApp().request(`/${ownerSlug}/mixed`, {}, env)).text()
    expect(html).toContain('data-media-type="video"')
    expect(html).toContain('c=poster')
    expect(html).not.toContain('<video')
  })

  test('photographs still render exactly as before', async () => {
    const html = await (await buildApp().request(`/${ownerSlug}/mixed`, {}, env)).text()
    expect(html).toContain('data-media-type="image"')
    expect(html).toContain('The first photograph')
  })

  test('the frame count matches the mixed sequence', async () => {
    const html = await (await buildApp().request(`/${ownerSlug}/mixed`, {}, env)).text()
    expect(html.match(/data-media-type=/g)).toHaveLength(2)
  })
})

describe('the OG route composites a real card', () => {
  test('a gallery yields a 1200x630 JPEG built from its first frame', async () => {
    const jpeg = await sharp({ create: { width: 1600, height: 900, channels: 3, background: { r: 30, g: 70, b: 50 } } }).jpeg().toBuffer()
    const png = await sharp({ create: { width: 360, height: 96, channels: 4, background: { r: 10, g: 10, b: 10, alpha: 0.6 } } }).png().toBuffer()
    const realFetch = globalThis.fetch
    // Stand in for the image proxy and the pill asset; the compositor
    // itself is the real jimp path.
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input)
      if (url.includes('pill')) return new Response(png as unknown as BodyInit, { headers: { 'Content-Type': 'image/png' } })
      return new Response(jpeg as unknown as BodyInit, { headers: { 'Content-Type': 'image/jpeg' } })
    }) as typeof fetch
    try {
      const response = await createManoramaApi().request(`/api/og/${ownerSlug}/mixed?i=guid-p1`, {}, env)
      expect(response.status).toBe(200)
      expect(response.headers.get('Content-Type')).toBe('image/jpeg')
      const meta = await sharp(Buffer.from(await response.arrayBuffer())).metadata()
      expect(meta.format).toBe('jpeg')
      expect(meta.width).toBe(1200)
      expect(meta.height).toBe(630)
    } finally {
      globalThis.fetch = realFetch
    }
  })

  test('a video-first gallery composites from the poster, never the MP4', async () => {
    const jpeg = await sharp({ create: { width: 1280, height: 720, channels: 3, background: { r: 20, g: 20, b: 20 } } }).jpeg().toBuffer()
    const requested: string[] = []
    const realFetch = globalThis.fetch
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      requested.push(String(input))
      return new Response(jpeg as unknown as BodyInit, { headers: { 'Content-Type': 'image/jpeg' } })
    }) as typeof fetch
    try {
      const response = await createManoramaApi().request(`/api/og/${ownerSlug}/video-first?i=guid-v1`, {}, env)
      expect(response.status).toBe(200)
      expect(requested.some((url) => url.includes('c=poster'))).toBe(true)
      expect(requested.some((url) => url.includes('/api/icloud/video'))).toBe(false)
    } finally {
      globalThis.fetch = realFetch
    }
  })
})

describe('house plates follow the amended invariant-3 placement for every viewer', () => {
  const day = new Date().toISOString().slice(0, 10)
  const positions = singlePlatePositionsFor(longImages.length, `long-album:${day}`)

  const galleryHtml = async (slug: string, cookie?: string) => {
    const response = await buildApp().request(
      `/${ownerSlug}/${slug}`,
      cookie ? { headers: { Cookie: cookie } } : {},
      env,
    )
    expect(response.status).toBe(200)
    expect(response.headers.get('Cache-Control')).toBe('private, no-store')
    return response.text()
  }

  const expectHousePlates = (html: string) => {
    // 60 photographs ride the seeded cadence — two plates, every viewer.
    expect(positions.length).toBeGreaterThan(0)
    expect(html.match(/data-ad-frame/g) ?? []).toHaveLength(positions.length)
    for (const pos of positions) expect(html).toContain(`data-ad-position="${pos}"`)
    expect(html).toContain('aria-label="Advertisement: manorama"')
    expect(html).toContain('More photographs, quietly shared.')
    expect(html).toContain('Explore manorama')
    // The interim creative ships as a vertical /ads image on the plate.
    expect(html).toMatch(/ad-plate-image[^>]*src="\/ads\/house-\d\.jpg"/)
  }

  test('anonymous, signed-in free and signed-in pro viewers all see the house plates', async () => {
    expectHousePlates(await galleryHtml('long-album'))
    expectHousePlates(await galleryHtml('long-album', freeViewerCookie))
    expectHousePlates(await galleryHtml('long-album', proViewerCookie))
  })

  test('a short gallery carries exactly one after-third plate for every viewer', async () => {
    const shortPositions = singlePlatePositionsFor(shortImages.length, `short-album:${day}`)
    expect(shortPositions).toHaveLength(1)
    // 5 photographs: index in [ceil(5/3), 3] = [2, 3].
    expect(shortPositions[0]).toBeGreaterThanOrEqual(2)
    expect(shortPositions[0]).toBeLessThanOrEqual(3)
    for (const cookie of [undefined, freeViewerCookie, proViewerCookie]) {
      const html = await galleryHtml('short-album', cookie)
      expect(html.match(/data-ad-frame/g) ?? []).toHaveLength(1)
      expect(html).toContain(`data-ad-position="${shortPositions[0]}"`)
    }
  })

  test('a gallery under four photographs stays plate-free for every viewer', async () => {
    // Two items leave no position that is neither first nor last.
    for (const cookie of [undefined, freeViewerCookie, proViewerCookie]) {
      expect(await galleryHtml('mixed', cookie)).not.toContain('data-ad-frame')
    }
  })

  test('a day suppression removes the plates for every viewer', async () => {
    await setAdSuppression('day', day)
    try {
      for (const cookie of [undefined, freeViewerCookie, proViewerCookie]) {
        expect(await galleryHtml('long-album', cookie)).not.toContain('data-ad-frame')
      }
    } finally {
      await clearAdSuppression('day', day)
    }
  })
})
