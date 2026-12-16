import { test, expect, type Page, type Browser } from '@playwright/test'
import { showChrome } from './playwright-helpers'

/**
 * Desktop video size caps.
 *
 *   horizontal strip  → a video is at most 70% of viewport height, and is
 *                       vertically centred in its frame
 *   vertical scroll   → a video is at most 60% of viewport width
 *
 * Both are desktop-only rules: phones keep the full-bleed treatment.
 *
 * The gallery under test is a per-run spawn whose video is the repository's
 * own seam clip behind /.dev-seed/fixture-video.mp4 — the assertions measure
 * layout, which the declared manifest dimensions drive, so they never depend
 * on a live iCloud share resolving or its derivative set arriving in time.
 * One smoke test at the bottom still enters the live mixed-album, behind
 * GALLERY_LIVE_VIDEO=1.
 */

const BASE = process.env.DOODLE_BASE_URL ?? 'http://127.0.0.1:5173'

test.setTimeout(180_000)

const PNG_1X1 =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

const fixtureVideo = {
  type: 'video' as const,
  id: 'fixture-video',
  filename: 'fixture-video.mp4',
  src: '/.dev-seed/fixture-video.mp4',
  mimeType: 'video/mp4' as const,
  // Declared at the clip's own 4:3 — the video element sizes itself by its
  // intrinsic aspect once metadata lands, so a divergent declaration would
  // break the poster-box identity this spec exists to pin.
  width: 1024,
  height: 768,
  durationSeconds: 3,
  poster: { src: PNG_1X1, width: 1024, height: 768 },
  alt: 'fixture video',
  c2pa: false as const,
  placeholder: PNG_1X1,
}

const fixtureStill = (id: string, width: number, height: number) => ({
  id,
  filename: `${id}.png`,
  src: PNG_1X1,
  width,
  height,
  alt: `${id} test image`,
  c2pa: false,
  placeholder: PNG_1X1,
})

/** One spawn per worker — the in-memory store keeps it, the slug stays unique. */
const spawnGallery = async (page: Page) => {
  const slug = `video-cap-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  const response = await page.request.post(`${BASE}/.dev-seed/spawn`, {
    data: {
      accountId: 'dbid:AAATESTowner1',
      galleries: [{
        slug,
        images: [
          fixtureStill('video-cap-lead', 1600, 1200),
          fixtureVideo,
          fixtureStill('video-cap-tail', 1200, 1600),
        ],
      }],
    },
  })
  expect(response.status()).toBe(200)
  const body = await response.json()
  expect(body.results?.[0]?.ok).toBe(true)
  return slug
}

const enter = async (page: Page, slug: string) => {
  await page.goto(`${BASE}/thecontrarian/${slug}`, { waitUntil: 'domcontentloaded' })
  await page.locator('[data-chrome-position]').waitFor({ state: 'attached', timeout: 60000 })
  // The keyboard shortcuts and chrome live behind the island's effect flush,
  // not the markup — wait for the island before touching anything.
  await expect(page.locator('[component-name="/app/islands/Viewer.tsx"]')).toHaveAttribute('data-hono-live', '')
  const curtain = page.locator('[data-curtain]')
  if (await curtain.isVisible().catch(() => false)) {
    await curtain.first().click()
    await expect(curtain).toBeHidden({ timeout: 15_000 })
  }
}

/** The settings panel toggles, so drive it on visibility, not presence. */
const setMode = async (page: Page, mode: string) => {
  const radio = page.getByRole('radio', { name: { strip: 'Strip', vertical: 'Scroll', single: 'One by one' }[mode] ?? mode })
  for (let i = 0; i < 12; i += 1) {
    if (await radio.isVisible().catch(() => false)) break
    await showChrome(page)
    await page.getByRole('button', { name: 'Gallery Settings', exact: true }).click().catch(() => {})
    await page.waitForTimeout(600)
  }
  await radio.waitFor({ state: 'visible', timeout: 30000 })
  await radio.check()
  // An open sheet counts as a modal: the viewer keeps the video unmounted
  // behind it, so the measurement below would read a poster-only frame.
  await page.keyboard.press('Escape')
  await expect(page.locator('.m-scrim--open')).toHaveCount(0, { timeout: 15_000 })
}

const measure = (page: Page) => page.evaluate(() => {
  const stage = document.querySelector('.viewer-stage, .stage') as HTMLElement | null
  const frame = document.querySelector('[data-media-type="video"]') as HTMLElement | null
  const poster = frame?.querySelector('.frame-ph') as HTMLElement | null
  const video = frame?.querySelector('video') as HTMLElement | null
  if (!stage || !frame || !poster) return null
  const s = stage.getBoundingClientRect()
  const p = poster.getBoundingClientRect()
  const f = frame.getBoundingClientRect()
  const v = video?.getBoundingClientRect()
  return {
    stageW: s.width, stageH: s.height,
    posterW: p.width, posterH: p.height,
    frameW: f.width,
    video: v ? { w: v.width, h: v.height, top: v.top, left: v.left } : null,
    poster: { top: p.top, left: p.left },
    capped: frame.className.includes('viewer-frame--video-capped'),
    gapTop: p.top - f.top,
    gapBottom: f.bottom - p.bottom,
  }
})

const DESKTOP = { viewport: { width: 1440, height: 900 } }
const MOBILE = {
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  isMobile: true,
  userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
}

const withContext = async (browser: Browser, opts: any, mode: string, fn: (m: any) => void) => {
  const ctx = await browser.newContext(opts)
  const page = await ctx.newPage()
  try {
    const slug = await spawnGallery(page)
    await enter(page, slug)
    await setMode(page, mode)
    await expect.poll(async () => measure(page), { timeout: 20_000, message: 'the video frame should become measurable' }).not.toBeNull()
    // The poster image and the video's own box settle a frame or two after
    // the markup exists; measuring the first measurable frame caught a
    // half-laid-out box (213px off under load). Wait for two consecutive
    // identical readings before asserting on the geometry.
    let m = await measure(page)
    await expect.poll(async () => {
      const next = await measure(page)
      const stable = JSON.stringify(next) === JSON.stringify(m)
      m = next
      return stable
    }, { timeout: 20_000, message: 'the video geometry should settle' }).toBe(true)
    expect(m, 'the video frame should be measurable').not.toBeNull()
    fn(m)
  } finally {
    await ctx.close()
  }
}

test('desktop strip: a video is at most 70% of viewport height', async ({ browser }) => {
  await withContext(browser, DESKTOP, 'strip', (m) => {
    expect(m.capped).toBe(true)
    expect(m.posterH / m.stageH).toBeLessThanOrEqual(0.7 + 0.005)
    expect(m.posterH / m.stageH).toBeGreaterThan(0.65)
  })
})

test('desktop strip: the video is vertically centred in its frame', async ({ browser }) => {
  await withContext(browser, DESKTOP, 'strip', (m) => {
    expect(m.capped).toBe(true)
    // Equal space above and below is what "centred" means here.
    expect(Math.abs(m.gapTop - m.gapBottom)).toBeLessThanOrEqual(1)
    expect(m.gapTop).toBeGreaterThan(0)
  })
})

test('desktop vertical: a video is at most 60% of viewport width', async ({ browser }) => {
  await withContext(browser, DESKTOP, 'vertical', (m) => {
    expect(m.capped).toBe(true)
    expect(m.posterW / m.stageW).toBeLessThanOrEqual(0.6 + 0.005)
    expect(m.posterW / m.stageW).toBeGreaterThan(0.55)
  })
})

test('a capped video still occupies exactly its poster box', async ({ browser }) => {
  await withContext(browser, DESKTOP, 'vertical', (m) => {
    expect(m.video).not.toBeNull()
    expect(Math.abs(m.video.w - m.posterW)).toBeLessThanOrEqual(1)
    expect(Math.abs(m.video.h - m.posterH)).toBeLessThanOrEqual(1)
    expect(Math.abs(m.video.top - m.poster.top)).toBeLessThanOrEqual(1)
    expect(Math.abs(m.video.left - m.poster.left)).toBeLessThanOrEqual(1)
  })
})

test('mobile strip is exempt from the cap', async ({ browser }) => {
  await withContext(browser, MOBILE, 'strip', (m) => {
    expect(m.capped).toBe(false)
    // Full-bleed: the clip still fills the stage height.
    expect(m.posterH / m.stageH).toBeGreaterThan(0.95)
  })
})

test('mobile vertical is exempt from the cap', async ({ browser }) => {
  await withContext(browser, MOBILE, 'vertical', (m) => {
    expect(m.capped).toBe(false)
    // Full-bleed now means the row's content box: 6529e92c gave the vertical
    // track a 10px gutter off the screen edge, so nothing reaches the stage
    // edge any more — the honest pin is the poster filling its frame exactly.
    expect(Math.abs(m.posterW - m.frameW)).toBeLessThanOrEqual(1)
    expect(m.posterW / m.stageW).toBeGreaterThan(0.9)
  })
})

// The live smoke: the cap math above is fixture-backed, but the mixed-album
// path — iCloud scan, derivative listing, proxied media — still deserves one
// end-to-end pulse. Opt in with GALLERY_LIVE_VIDEO=1; off by default so the
// fixture lane never waits on a live share.
const liveAlbum = process.env.GALLERY_LIVE_VIDEO === '1' ? `${BASE}/thecontrarian/${process.env.GALLERY_VIDEO_SLUG ?? 'mixed-album'}` : null
if (liveAlbum) {
  test('live smoke: the mixed-album video mounts capped in the desktop strip', async ({ browser }) => {
    const ctx = await browser.newContext(DESKTOP)
    const page = await ctx.newPage()
    try {
      for (let attempt = 0; attempt < 12; attempt += 1) {
        await page.goto(liveAlbum, { waitUntil: 'domcontentloaded' })
        if (await page.locator('[data-chrome-position]').count()) break
        await page.waitForTimeout(1000)
      }
      await expect(page.locator('[component-name="/app/islands/Viewer.tsx"]')).toHaveAttribute('data-hono-live', '')
      const curtain = page.locator('[data-curtain]')
      if (await curtain.isVisible().catch(() => false)) {
        await curtain.first().click()
        await expect(curtain).toBeHidden({ timeout: 15_000 })
      }
      const frame = page.locator('[data-media-type="video"]').first()
      await expect(frame).toBeVisible({ timeout: 60_000 })
      await expect(frame).toHaveClass(/viewer-frame--video-capped/, { timeout: 30_000 })
    } finally {
      await ctx.close()
    }
  })
}
