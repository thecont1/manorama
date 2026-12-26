/// <reference types="node" />
import { expect, test, type Page } from '@playwright/test'
import type { GalleryImage } from '../app/lib/imagesource'

// Use the shipped entry for placement checks, and the inspectable fixture
// for manifest immutability and navigation at different viewport widths.
const nativeUrl = process.env.NATIVE_GALLERY_URL
if (!nativeUrl) {
  throw new Error(
    'NATIVE_GALLERY_URL is required. Serve the native fixture first: ' +
    'bunx vite --config vite.config.native-fixture.ts --host 127.0.0.1 --port 5174',
  )
}

const apiPattern = '**/api/gallery/**'
const svg = (label: string) =>
  `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="640" height="900"><rect width="100%" height="100%" fill="#171817"/><text x="32" y="80" fill="#f3f0e8">${label}</text></svg>`)}`

const photo = (index: number): GalleryImage => ({
  id: `fixture-${index}`,
  filename: `fixture-${index}.svg`,
  src: svg(`photograph ${index + 1}`),
  width: 640,
  height: 900,
  alt: `Fixture photograph ${index + 1}`,
  c2pa: false,
  placeholder: svg(`placeholder ${index + 1}`),
})

const galleryPayload = (photoCount: number) => ({
  manifest: {
    slug: 'ads-fixture',
    title: 'Ad fixture',
    caption: 'A deterministic ad-safety acceptance gallery.',
    date: '2026-09-24',
    images: Array.from({ length: photoCount }, (_, index) => photo(index)),
  },
  settings: {
    title: 'Ad fixture',
    caption: 'A deterministic ad-safety acceptance gallery.',
    date: '2026-09-24',
    curtainKicker: 'A single album',
    curtainPrompt: 'Tap, click, or press Enter to enter',
    defaultMode: 'strip',
    defaultShowCaptions: false,
    defaultShowArrows: false,
    imageCaptions: {},
    imageAlts: {},
  },
})

const enterGallery = async (page: Page) => {
  await expect(page.locator('[data-curtain]')).toBeVisible()
  await page.locator('[data-curtain]').click()
  await expect(page.locator('[data-track]')).toBeVisible()
}

const openApp = async (page: Page, photoCount: number) => {
  const body = JSON.stringify(galleryPayload(photoCount))
  await page.route(apiPattern, (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body }))
  await page.goto(`${nativeUrl}/?owner=fixture&slug=ads-fixture`, { waitUntil: 'domcontentloaded' })
  await enterGallery(page)
}

const openFixture = async (page: Page, photoCount: number) => {
  const body = JSON.stringify(galleryPayload(photoCount))
  await page.route(apiPattern, (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body }))
  await page.goto(`${nativeUrl}/ads-fixture.html`, { waitUntil: 'domcontentloaded' })
  await enterGallery(page)
  return { body }
}

test.describe('ad-free native viewing', () => {
  test.use({ viewport: { width: 1440, height: 900 } })

  for (const count of [1, 3, 4, 5, 20, 21, 22, 25, 60, 100, 200]) {
    test('the shipped strip contains only the original ' + count + ' photographs and end card', async ({ page }) => {
      const requests: string[] = []
      page.on('request', request => {
        if (new URL(request.url()).pathname.includes('/ads/')) requests.push(request.url())
      })
      await openApp(page, count)
      const photos = page.locator('[data-track] [data-index]')
      await expect(photos).toHaveCount(count)
      expect(await photos.evaluateAll(nodes => nodes.map(node => Number(node.getAttribute('data-index')))))
        .toEqual(Array.from({ length: count }, (_, index) => index + 1))
      expect(await photos.evaluateAll(nodes => nodes.map(node => node.getAttribute('data-image-id'))))
        .toEqual(galleryPayload(count).manifest.images.map(item => item.id))
      await expect(page.locator('[data-ad-frame], [data-ad-position], [data-account-ad], .ad-plate-cta')).toHaveCount(0)
      await expect(page.locator('[data-track] [data-endcard]')).toHaveCount(1)
      expect(requests).toEqual([])
    })
  }

  test('keeps the position readout and item count photograph-only', async ({ page }) => {
    await openApp(page, 36)

    await expect(page.locator('[data-track] [data-index]')).toHaveCount(36)
    const seq = page.locator('[data-chrome-position]')
    await expect(seq).toHaveAttribute('aria-label', /of 36/)
    await expect(page.locator('[data-chrome-position]')).toContainText('of 36')
  })

  test('leaves the stored manifest bytes unchanged after real viewing', async ({ page }) => {
    const { body } = await openFixture(page, 36)

    const atOpen = await page.evaluate(
      () => (window as unknown as { __MANORAMA_AD_FIXTURE_STATE__: { imagesJsonAtOpen: string } }).__MANORAMA_AD_FIXTURE_STATE__.imagesJsonAtOpen,
    )

    await expect(page.locator('[data-ad-frame]')).toHaveCount(0)
    await page.keyboard.press('ArrowRight')
    await page.waitForTimeout(400)

    const after = await page.evaluate(
      () => JSON.stringify((window as unknown as { __MANORAMA_AD_FIXTURE_STATE__: { manifest: { images: unknown } } }).__MANORAMA_AD_FIXTURE_STATE__.manifest.images),
    )
    expect(after).toBe(atOpen)

    // And the served record itself is unchanged on a second read.
    const refetched = await page.evaluate(async () => (await fetch('/api/gallery/fixture/ads-fixture')).text())
    expect(refetched).toBe(body)
  })
})

for (const width of [375, 1440, 2560]) {
  test(`strip arrows reach the real last photograph at ${width}px`, async ({ page }) => {
    test.setTimeout(45_000)
    await page.setViewportSize({ width, height: 900 })
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await openFixture(page, 60)
    await expect(page.locator('[data-ad-frame]')).toHaveCount(0)
    const position = () => page.locator('[data-track]').evaluate(element => new DOMMatrixReadOnly(getComputedStyle(element).transform).m41)
    const bounds = await page.evaluate(() => {
      const track = document.querySelector<HTMLElement>('[data-track]')!
      const stage = document.querySelector<HTMLElement>('[data-stage]')!
      const end = track.querySelector<HTMLElement>('[data-endcard]')!
      return { max: track.scrollWidth - stage.clientWidth - end.offsetWidth,
        // The staging clamp itself: track-end flush with the stage edge.
        limit: track.scrollWidth - stage.clientWidth }
    })
    let current = await position()
    let steps = 0
    while (-current < bounds.max - 1 && steps++ < 160) {
      const previous = current
      await page.keyboard.press('ArrowRight')
      await expect.poll(position).toBeLessThan(previous - .01)
      current = await position()
    }
    // Reached the end of the track: at or past the last-photograph bound,
    // settled on (never beyond) the staging clamp. The chrome assertion
    // below is the product invariant — the readout still speaks
    // photographs only.
    expect(-current).toBeGreaterThanOrEqual(bounds.max - 1)
    expect(-current).toBeLessThanOrEqual(bounds.limit + 1)
    await expect(page.locator('[data-chrome-position]')).toHaveAttribute('aria-label', /Photograph 60 of 60/)
    // Backward navigation must return to the first photograph.
    for (let step = 0; step < 160 && current < -1; step++) {
      const previous = current
      await page.keyboard.press('ArrowLeft')
      await expect.poll(position).toBeGreaterThan(previous + .01)
      current = await position()
    }
    expect(current).toBeCloseTo(0, 0)
  })
}

test('unchanged viewport notifications cannot snap an in-flight button glide', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await openFixture(page, 60)
  await page.keyboard.press('ArrowRight')
  await page.waitForTimeout(160)
  const position = () => page.locator('[data-track]').evaluate(element => new DOMMatrixReadOnly(getComputedStyle(element).transform).m41)
  const before = await position()
  expect(before).toBeLessThan(-1)
  await page.evaluate(() => { for (let i = 0; i < 5; i++) window.dispatchEvent(new Event('resize')) })
  // A snap would jump a large fraction of the stage in one frame; the glide
  // advances a few px per frame. Sample per-frame deltas in-page (a fixed
  // 50ms sample under load can land before any frame has ticked) and keep
  // polling for continued motion.
  const frameJump = page.evaluate(() => new Promise<number>(resolve => {
    const track = document.querySelector('[data-track]') as HTMLElement
    const stage = track.parentElement as HTMLElement
    const x = () => new DOMMatrixReadOnly(getComputedStyle(track).transform).m41
    let last = x(), max = 0, frames = 0
    const tick = () => {
      const now = x()
      max = Math.max(max, Math.abs(now - last))
      last = now
      if (++frames >= 30) resolve(max / stage.clientWidth)
      else requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  }))
  await expect.poll(position, { timeout: 2_000 }).toBeLessThan(before)
  expect(await frameJump).toBeLessThan(0.25)
  await expect.poll(position).toBeLessThan(before - 5)
})
