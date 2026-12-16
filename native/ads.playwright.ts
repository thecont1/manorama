/// <reference types="node" />
import { expect, test, type Page } from '@playwright/test'
import { singlePlatePositionsFor } from '../app/lib/adframe'
import type { GalleryImage } from '../app/lib/imagesource'

/**
 * Browser coverage for the ad plate rules (#19). Two mounts, both real:
 *
 *  - `/?owner=fixture&slug=ads-fixture` drives the shipped app — GalleryList
 *    opens through fetchGallery and resolves the creative through adFrameFor.
 *    Unresolved billing in the browser preview is treated as free, so the
 *    house fallback plate is what a reviewer would see.
 *  - `/ads-fixture.html` mounts the same real GalleryShell + Viewer seam with
 *    the tier pinned, because billingState cannot be injected into main.tsx
 *    without a test seam in production code.
 *
 * The current rules (invariant 3 as amended 2026-12-10): house plates ride
 * the strip for every tier (Pro is house-only — the AdMob adapter is never
 * called for it). Galleries too short for the cadence carry exactly one
 * seeded plate after the first third; long galleries follow the seeded
 * ~25±4 cadence. Every placement re-rolls per gallery per UTC day —
 * styled like the "The End." card, inert while the strip moves, and
 * actionable only when the plate holding the CTA is dead-center and
 * settled.
 *
 * Unlike the fold spec this suite must never pass quietly: without the
 * fixture server it fails outright, because "no plate observed" is only
 * evidence when the real Viewer rendered. Serve it with:
 *   VITE_API_BASE=http://127.0.0.1:5174 \
 *   bunx vite --config vite.config.native-fixture.ts --host 127.0.0.1 --port 5174
 */
const nativeUrl = process.env.NATIVE_GALLERY_URL
if (!nativeUrl) {
  throw new Error(
    'NATIVE_GALLERY_URL is required. Serve the native fixture first: ' +
    'bunx vite --config vite.config.native-fixture.ts --host 127.0.0.1 --port 5174',
  )
}

const apiPattern = '**/api/gallery/**'
const todayKey = () => new Date().toISOString().slice(0, 10)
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

/** Records every CTA navigation. The pointer path replays window.open (stage
 *  pointer capture swallows the anchor's native click); the keyboard path is
 *  a real target=_blank popup. Page-side opens land in __AD_FIXTURE_OPENED__;
 *  popups are recorded Node-side so waitForEvent gives deterministic order. */
const stubWindowOpen = (page: Page, popups: string[]) => {
  page.on('popup', (popup) => popups.push(popup.url()))
  return page.addInitScript(() => {
    const opened: string[] = []
    Object.assign(window, { __AD_FIXTURE_OPENED__: opened })
    window.open = (url?: string | URL) => {
      opened.push(String(url))
      return null
    }
  })
}

const enterGallery = async (page: Page) => {
  await expect(page.locator('[data-curtain]')).toBeVisible()
  await page.locator('[data-curtain]').click()
  await expect(page.locator('[data-track]')).toBeVisible()
}

type Opened = { page: Page; popups: string[] }
const openedUrls = async ({ page, popups }: Opened): Promise<string[]> => [
  ...await page.evaluate(
    () => (window as unknown as { __AD_FIXTURE_OPENED__: string[] }).__AD_FIXTURE_OPENED__),
  ...popups,
]

/** The shipped path: main.tsx -> GalleryList -> fetchGallery -> adFrameFor ->
 *  Viewer, with the manifest routed in place of the worker. */
const openApp = async (page: Page, photoCount = 36): Promise<Opened> => {
  const body = JSON.stringify(galleryPayload(photoCount))
  const popups: string[] = []
  await stubWindowOpen(page, popups)
  await page.route(apiPattern, (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body }))
  // The house CTA's destination is intercepted too — an activated popup
  // must never reach real network in a test.
  await page.route('**/manorama.xyz*', (route) => route.fulfill({ status: 200, body: 'ok' }))
  await page.goto(`${nativeUrl}/?owner=fixture&slug=ads-fixture`, { waitUntil: 'domcontentloaded' })
  await enterGallery(page)
  return { page, popups }
}

/** The pinned-tier fixture: same real Viewer and adFrameFor policy, with the
 *  entitlement set before load — never a runtime switch the app could ship. */
const openFixture = async (page: Page, options: { photoCount?: number; tier: 'free' | 'pro' }) => {
  const photoCount = options.photoCount ?? 36
  const body = JSON.stringify(galleryPayload(photoCount))
  const popups: string[] = []
  await stubWindowOpen(page, popups)
  await page.addInitScript((config) => {
    Object.assign(window, { __MANORAMA_AD_FIXTURE__: config })
  }, { photoCount, tier: options.tier })
  await page.route(apiPattern, (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body }))
  await page.route('**/manorama.xyz*', (route) => route.fulfill({ status: 200, body: 'ok' }))
  await page.goto(`${nativeUrl}/ads-fixture.html`, { waitUntil: 'domcontentloaded' })
  await enterGallery(page)
  return { body, page, popups }
}

/** Drags the strip so a plate lands dead-center on the stage. Pointer deltas
 *  round per event, so one drag lands within a few px of the target —
 *  corrective passes close the rest. Each pass ends with a slow tail so the
 *  release settles instead of gliding. Centering wants < 2px. `nth` picks
 *  the plate when more than one rides the strip. */
const centerPlate = async (page: Page, nth = 0) => {
  const stage = page.locator('.viewer-stage')
  await expect(page.locator('[data-ad-frame]').nth(nth)).toBeVisible()

  for (let pass = 0; pass < 8; pass += 1) {
    const centers = await page.evaluate((index) => {
      const stageRect = document.querySelector('.viewer-stage')!.getBoundingClientRect()
      const plateRect = document.querySelectorAll('[data-ad-frame]')[index].getBoundingClientRect()
      return {
        stage: stageRect.left + stageRect.width / 2,
        plate: plateRect.left + plateRect.width / 2,
      }
    }, nth)
    const residual = centers.plate - centers.stage
    if (Math.abs(residual) < 1) return

    const stageBox = (await stage.boundingBox())!
    const startX = stageBox.x + stageBox.width * 0.8
    const startY = stageBox.y + stageBox.height / 2
    await page.mouse.move(startX, startY)
    await page.mouse.down()
    const steps = Math.min(6, Math.max(2, Math.round(Math.abs(residual) / 60)))
    for (let step = 1; step <= steps; step += 1) {
      await page.mouse.move(startX - (residual * step) / steps, startY)
    }
    await page.waitForTimeout(150)
    await page.mouse.move(startX - residual + 0.5, startY)
    await page.mouse.move(startX - residual, startY)
    await page.mouse.up()
    await page.waitForTimeout(120)
  }
  throw new Error('Plate never reached stage center')
}

const plateCta = (page: Page, nth = 0) => page.locator('[data-ad-frame] .ad-plate-cta').nth(nth)

test.describe('native ad plate rules', () => {
  test.use({ viewport: { width: 1440, height: 900 } })

  test('seeds cadence plates, styled like the endcard', async ({ page }) => {
    await openApp(page, 60)

    // Amended invariant 3: 60 photographs ride the seeded ~25±4 cadence —
    // two plates for every seed (21–29, then +21–29 lands at 42–58).
    const expected = singlePlatePositionsFor(60, `ads-fixture:${todayKey()}`)
    expect(expected).toHaveLength(2)

    const frames = page.locator('[data-ad-frame]')
    await expect(frames).toHaveCount(expected.length)
    const positions = await frames.evaluateAll((nodes) =>
      nodes.map((node) => Number((node as HTMLElement).dataset.adPosition)))
    expect(positions).toEqual([...expected])

    for (const pos of positions) {
      await expect(page.locator(`[data-ad-position="${pos}"]`)).toHaveClass(/viewer-endcap/)
      // data-index is 1-based: a plate at photo-position pos sits after the
      // pos-th photograph and before the next.
      await expect(page.locator(`[data-index="${pos}"] + [data-ad-position="${pos}"] + [data-index="${pos + 1}"]`)).toHaveCount(1)
      await expect(page.locator(`[data-ad-position="${pos}"] .ad-plate-badge`)).toHaveText('Advertisement')
      await expect(page.locator(`[data-ad-position="${pos}"] .ad-plate-headline`)).toContainText('photographs')
      // The dummy creative renders as a vertical image on the plate.
      const image = page.locator(`[data-ad-position="${pos}"] .ad-plate-image`)
      await expect(image).toHaveCount(1)
      await expect(image).toHaveAttribute('src', /\/ads\/house-\d\.jpg/)
    }
    // Plates are never endpoints: a photo leads and a photo trails each.
    await expect(page.locator('[data-track] [data-index]')).toHaveCount(60)
  })

  test('keeps the same-day layout stable and re-rolls it on a new day', async ({ page }) => {
    // Same seed, second mount: identical placement, not a fresh shuffle.
    await openApp(page, 200)
    const first = await page.locator('[data-ad-frame]').evaluateAll((nodes) =>
      nodes.map((node) => Number((node as HTMLElement).dataset.adPosition)))
    expect(first).toEqual([...singlePlatePositionsFor(200, `ads-fixture:${todayKey()}`)])

    // A different UTC day is a different seed — the position re-rolls.
    await page.clock.install({ time: new Date('2026-10-01T12:00:00Z') })
    await openApp(page, 200)
    const second = await page.locator('[data-ad-frame]').evaluateAll((nodes) =>
      nodes.map((node) => Number((node as HTMLElement).dataset.adPosition)))
    const expected = singlePlatePositionsFor(200, 'ads-fixture:2026-10-01')
    expect(second).toEqual([...expected])
    expect(second).not.toEqual(first)
  })

  test('seeds one after-third plate in short galleries, none under four', async ({ page }) => {
    // Amended invariant 3: too short for the cadence means exactly one
    // seeded plate in [max(1, ceil(n/3)), n-2] — never first, never last.
    await openApp(page, 5)
    await expect(page.locator('[data-track]')).toBeVisible()
    await expect(page.locator('[data-ad-frame]')).toHaveCount(1)
    const shortPos = Number(await page.locator('[data-ad-frame]').getAttribute('data-ad-position'))
    expect(shortPos).toBe(singlePlatePositionsFor(5, `ads-fixture:${todayKey()}`)[0])
    expect(shortPos).toBeGreaterThanOrEqual(2)
    expect(shortPos).toBeLessThanOrEqual(3)

    // The smallest plated gallery: 4 photographs, the only slot is index 2.
    await openApp(page, 4)
    await expect(page.locator('[data-ad-frame]')).toHaveCount(1)
    expect(await page.locator('[data-ad-frame]').getAttribute('data-ad-position')).toBe('2')

    // 20 photographs still fall below the first cadence window (~21st):
    // one plate in [7, 18], tracks still count photographs only.
    await openApp(page, 20)
    await expect(page.locator('[data-ad-frame]')).toHaveCount(1)
    const twentyPos = Number(await page.locator('[data-ad-frame]').getAttribute('data-ad-position'))
    expect(twentyPos).toBe(singlePlatePositionsFor(20, `ads-fixture:${todayKey()}`)[0])
    expect(twentyPos).toBeGreaterThanOrEqual(7)
    expect(twentyPos).toBeLessThanOrEqual(18)
    await expect(page.locator('[data-track] [data-index]')).toHaveCount(20)

    // At the cadence edge (22) the clamped cadence carries its one plate.
    await openApp(page, 22)
    await expect(page.locator('[data-ad-frame]')).toHaveCount(1)
    await expect(page.locator('[data-track] [data-index]')).toHaveCount(22)

    // Under four photographs there is no honest slot: clean.
    await openApp(page, 3)
    await expect(page.locator('[data-track]')).toBeVisible()
    await expect(page.locator('[data-ad-frame]')).toHaveCount(0)
  })

  test('keeps the position readout and item count photograph-only', async ({ page }) => {
    await openApp(page, 36)

    await expect(page.locator('[data-track] [data-index]')).toHaveCount(36)
    const seq = page.locator('[data-chrome-position]')
    await expect(seq).toHaveAttribute('aria-label', /of 36/)
    await expect(page.locator('[data-chrome-position]')).toContainText('of 36')

    // With the plate centered the counter still speaks photographs.
    await centerPlate(page)
    await expect(seq).toHaveAttribute('aria-label', /of 36/)
    await expect(page.locator('[data-chrome-position]')).toContainText('of 36')
  })

  test('keeps the CTA inert through drag, momentum and off-center rest', async ({ page }) => {
    const opened = await openApp(page, 36)
    const cta = plateCta(page)
    await expect(cta).toHaveCount(1)

    // Initial rest: the plate is nowhere near center — inert and unfocusable.
    await expect(cta).toHaveAttribute('tabindex', '-1')
    await cta.dispatchEvent('click')
    expect(await openedUrls(opened)).toEqual([])

    // Mid-drag with the pointer held: synthesize the click the plate would
    // receive — the handler must refuse it while the strip is dragging.
    const stage = page.locator('.viewer-stage')
    const stageBox = (await stage.boundingBox())!
    await page.mouse.move(stageBox.x + stageBox.width * 0.8, stageBox.y + stageBox.height / 2)
    await page.mouse.down()
    await page.mouse.move(stageBox.x + stageBox.width * 0.4, stageBox.y + stageBox.height / 2, { steps: 4 })
    await cta.dispatchEvent('click')
    await cta.dispatchEvent('keydown', { key: 'Enter' })
    expect(await openedUrls(opened)).toEqual([])

    // Release the drag as a flick so momentum carries the strip — clicks and
    // keys during the glide are still refused.
    await page.mouse.up()
    await cta.dispatchEvent('click')
    await cta.dispatchEvent('keydown', { key: 'Enter' })
    expect(await openedUrls(opened)).toEqual([])

    // Settle somewhere off-center, plate still inside the viewport. The strip
    // is calm but the plate is not centered: a real pointer tap is refused
    // and the CTA stays out of the tab order.
    const centers = await page.evaluate(() => {
      const stageRect = document.querySelector('.viewer-stage')!.getBoundingClientRect()
      const plateRect = document.querySelector('[data-ad-frame]')!.getBoundingClientRect()
      return { stage: stageRect.left + stageRect.width / 2, plate: plateRect.left + plateRect.width / 2 }
    })
    const targetOffset = 260 // px left of center — visible, but not centred
    const residual = centers.plate - (centers.stage - targetOffset)
    await page.mouse.move(stageBox.x + stageBox.width * 0.8, stageBox.y + stageBox.height / 2)
    await page.mouse.down()
    for (let step = 1; step <= 4; step += 1) {
      await page.mouse.move(stageBox.x + stageBox.width * 0.8 - (residual * step) / 4, stageBox.y + stageBox.height / 2)
    }
    await page.waitForTimeout(150)
    await page.mouse.move(stageBox.x + stageBox.width * 0.8 - residual + 0.5, stageBox.y + stageBox.height / 2)
    await page.mouse.up()
    await page.waitForTimeout(300)
    await expect(cta).toBeVisible()
    await expect(cta).toHaveAttribute('tabindex', '-1')
    await cta.click()
    expect(await openedUrls(opened)).toEqual([])
  })

  test('activates the CTA only when the plate is centered and settled', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' })
    const opened = await openApp(page, 36)
    const cta = plateCta(page)

    await centerPlate(page)
    // The actionability re-measure runs on rAF after the transform commits.
    await expect(cta).toHaveAttribute('tabindex', '0', { timeout: 5000 })

    // The pointer path replays anchor.href — the DOM-normalized URL carries a
    // trailing slash that the raw attribute does not. Both are the house CTA.
    const houseCta = /^https:\/\/manorama\.xyz\/?$/
    await cta.click()
    expect((await openedUrls(opened)).every((url) => houseCta.test(url))).toBe(true)
    expect(await openedUrls(opened)).toHaveLength(1)

    // The tap disarms the plate (beginDrag clears actionability); the settled
    // re-measure re-arms it on a later frame. Wait for the arm before the
    // keyboard activation, which is gated on the same live predicate.
    await expect(cta).toHaveAttribute('tabindex', '0', { timeout: 5000 })

    // Keyboard activation is a real target=_blank popup, not window.open.
    const popupPromise = page.waitForEvent('popup')
    await cta.focus()
    await page.keyboard.press('Enter')
    const popup = await popupPromise
    expect(houseCta.test(popup.url())).toBe(true)
    expect(await openedUrls(opened)).toHaveLength(2)
  })

  test('arms a cadence plate only after it is centered and settled', async ({ page }) => {
    const opened = await openApp(page, 60)

    // Two cadence plates ride the strip; each starts inert and arms only
    // once dragged dead-center — and disarms again when the strip moves on.
    const expected = singlePlatePositionsFor(60, `ads-fixture:${todayKey()}`)
    expect(expected.length).toBeGreaterThanOrEqual(2)
    await expect(page.locator('[data-ad-frame]')).toHaveCount(expected.length)
    const firstCta = plateCta(page, 0)
    const secondCta = plateCta(page, 1)
    await expect(firstCta).toHaveAttribute('tabindex', '-1')
    await expect(secondCta).toHaveAttribute('tabindex', '-1')

    await centerPlate(page, 0)
    await expect(firstCta).toHaveAttribute('tabindex', '0', { timeout: 5000 })

    await centerPlate(page, 1)
    await expect(secondCta).toHaveAttribute('tabindex', '0', { timeout: 5000 })
    // The first plate left the stage center: it leaves the tab order too.
    await expect(firstCta).toHaveAttribute('tabindex', '-1', { timeout: 5000 })

    // Click safety is per-plate: activating the disarmed first CTA (now
    // offstage — dispatch the click the handler would receive) opens
    // nothing.
    await firstCta.evaluate((element) => (element as HTMLElement).click())
    await page.waitForTimeout(250)
    expect(await openedUrls(opened)).toHaveLength(0)
  })

  test('pro sees the house plate at the seeded position, never third-party inventory', async ({ page }) => {
    await openFixture(page, { photoCount: 36, tier: 'pro' })

    // Pro's promise is "no ad network": the adapter is never consulted and
    // the manorama-owned creative rides the same seeded placement.
    const expected = singlePlatePositionsFor(36, `ads-fixture:${todayKey()}`)
    expect(expected).toHaveLength(1)
    const frame = page.locator('[data-ad-frame]')
    await expect(frame).toHaveCount(1)
    await expect(frame).toHaveClass(/viewer-endcap/)
    await expect(frame).toHaveAttribute('aria-label', 'Advertisement: manorama')
    await expect(page.locator('[data-track] [data-index]')).toHaveCount(36)
  })

  test('the master switch hides every plate when the Worker says so', async ({ page }) => {
    // Suppressed for this viewer's day/region — the strip composes none.
    const popups: string[] = []
    await stubWindowOpen(page, popups)
    await page.route(apiPattern, (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(galleryPayload(60)) }))
    await page.route('**/api/ads/visibility', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ show: false, day: '2026-10-01', region: 'IN', suppressedBy: 'region' }) }))
    await page.route('**/manorama.xyz*', (route) => route.fulfill({ status: 200, body: 'ok' }))
    await page.goto(`${nativeUrl}/?owner=fixture&slug=ads-fixture`, { waitUntil: 'domcontentloaded' })
    await enterGallery(page)

    await expect(page.locator('[data-ad-frame]')).toHaveCount(0)
    await expect(page.locator('[data-track] [data-index]')).toHaveCount(60)
  })

  test('leaves the stored manifest bytes unchanged after real viewing', async ({ page }) => {
    const { body } = await openFixture(page, { photoCount: 36, tier: 'free' })

    const atOpen = await page.evaluate(
      () => (window as unknown as { __MANORAMA_AD_FIXTURE_STATE__: { imagesJsonAtOpen: string } }).__MANORAMA_AD_FIXTURE_STATE__.imagesJsonAtOpen,
    )

    // View through the plate: drag it to center, activate, keep moving.
    await centerPlate(page)
    const cta = plateCta(page)
    await expect(cta).toHaveAttribute('tabindex', '0', { timeout: 5000 })
    await cta.click()
    await page.keyboard.press('ArrowRight')
    await page.waitForTimeout(400)

    // The same in-page manifest object must serialize byte-identically —
    // plates are runtime-only, never written back.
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
  test(`strip arrows traverse every ad and reach the real last photograph at ${width}px`, async ({ page }) => {
    test.setTimeout(45_000)
    await page.setViewportSize({ width, height: 900 })
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await openFixture(page, { photoCount: 60, tier: 'free' })
    const expectedPlates = singlePlatePositionsFor(60, `ads-fixture:${todayKey()}`)
    await expect(page.locator('[data-ad-frame]')).toHaveCount(expectedPlates.length)
    const position = () => page.locator('[data-track]').evaluate(element => new DOMMatrixReadOnly(getComputedStyle(element).transform).m41)
    const bounds = await page.evaluate(() => {
      const track = document.querySelector<HTMLElement>('[data-track]')!
      const stage = document.querySelector<HTMLElement>('[data-stage]')!
      const end = track.querySelector<HTMLElement>('[data-endcard]')!
      return { max: track.scrollWidth - stage.clientWidth - end.offsetWidth,
        // The staging clamp itself: track-end flush with the stage edge.
        // Stepping onto the endcard clamps here (was exactly bounds.max
        // under the one-plate interim rule — a landing-spot coincidence,
        // not an invariant; with cadence plates the last step overshoots
        // max by the endcard width and settles on this clamp).
        limit: track.scrollWidth - stage.clientWidth,
        plates: [...track.querySelectorAll<HTMLElement>('[data-ad-frame]')].map(e => e.offsetLeft) }
    })
    let current = await position()
    let steps = 0
    const passed = new Set<number>()
    while (-current < bounds.max - 1 && steps++ < 160) {
      const previous = current
      await page.keyboard.press('ArrowRight')
      await expect.poll(position).toBeLessThan(previous - .01)
      current = await position()
      for (const offset of bounds.plates) if (-current > offset + 1) passed.add(offset)
    }
    expect(passed.size).toBe(expectedPlates.length)
    // Reached the end of the track: at or past the last-photograph bound,
    // settled on (never beyond) the staging clamp. The chrome assertion
    // below is the product invariant — the readout still speaks
    // photographs only.
    expect(-current).toBeGreaterThanOrEqual(bounds.max - 1)
    expect(-current).toBeLessThanOrEqual(bounds.limit + 1)
    await expect(page.locator('[data-chrome-position]')).toHaveAttribute('aria-label', /Photograph 60 of 60/)
    // Backward traversal must cross the plates too, rather than becoming trapped.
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
  await openFixture(page, { photoCount: 60, tier: 'free' })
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
