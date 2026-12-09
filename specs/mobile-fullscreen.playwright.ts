import { expect, test, type BrowserContext, type Page } from '@playwright/test'
import { showChrome } from './playwright-helpers'

const base = process.env.GALLERY_URL ?? 'http://localhost:5173'
const owner = process.env.GALLERY_OWNER ?? 'thecontrarian'
const slug = process.env.GALLERY_SLUG ?? 'dev-dropbox'
const gallery = `${base}/${owner}/${slug}`

const signIn = async (context: BrowserContext) => {
  await expect.poll(async () => {
    const login = await context.request.get(`${base}/.dev-seed/login`, {
      maxRedirects: 0,
      timeout: 15_000,
    })
    return login.status()
  }, { timeout: 35_000, intervals: [1000, 2000] }).toBe(302)
}

const fullscreenState = (page: Page) => page.evaluate(() => {
  const element = document.fullscreenElement
  const chrome = document.querySelector('[data-chrome-bottom]')
  const filmstrip = document.querySelector('.viewer-filmstrip')
  return {
    isRoot: element?.classList.contains('viewer-fullscreen-root') ?? false,
    containsChrome: element && chrome ? element.contains(chrome) : false,
    containsFilmstrip: element && filmstrip ? element.contains(filmstrip) : false,
  }
})

test('mobile entry goes fullscreen with chrome, tap-reveal and picker inside the immersive surface', async ({ browser }) => {
  const context = await browser.newContext({
    viewport: { width: 375, height: 812 },
    hasTouch: true,
    isMobile: true,
  })
  try {
    await signIn(context)
    const page = await context.newPage()
    await page.goto(gallery, { waitUntil: 'domcontentloaded' })

    const curtain = page.locator('[data-curtain]')
    await expect(curtain).toBeVisible()
    // The island must be live before the gesture: a pre-hydration tap is
    // answered by curtain-boot alone, and boot carries no fullscreen logic.
    await page.waitForSelector('[component-name="/app/islands/Viewer.tsx"][data-hono-live]')
    const box = await curtain.boundingBox()
    expect(box).not.toBeNull()
    await page.touchscreen.tap(box!.x + box!.width / 2, box!.y + box!.height / 2)
    await expect(curtain).toBeHidden({ timeout: 4_000 })

    // The curtain lift is the gallery-open gesture: a coarse-pointer
    // device must land in element fullscreen on the whole viewer surface —
    // never the bare stage, which would strand the controls windowed.
    await expect.poll(async () => (await fullscreenState(page)).isRoot, { timeout: 4_000 }).toBe(true)

    // The bars reveal themselves once the photograph is clear — inside the
    // fullscreen surface, not behind it.
    const bottom = page.locator('[data-chrome-bottom]')
    await expect(bottom).toHaveClass(/is-visible/, { timeout: 4_000 })
    expect((await fullscreenState(page)).containsChrome).toBe(true)

    // Idle seconds tuck them away again, exactly as windowed…
    await expect(bottom).not.toHaveClass(/is-visible/, { timeout: 8_000 })

    // …and a tap anywhere on the stage brings them back — the immersive
    // behaviour the owner asked to keep identical.
    const stage = page.locator('[data-stage]')
    const stageBox = await stage.boundingBox()
    expect(stageBox).not.toBeNull()
    await page.touchscreen.tap(stageBox!.x + stageBox!.width / 2, stageBox!.y + stageBox!.height / 2)
    await expect(bottom).toHaveClass(/is-visible/, { timeout: 2_000 })

    // The picker opens inside the immersive surface: a sheet rendered
    // outside the fullscreen element would never paint.
    await page.locator('[data-chrome-position]').click()
    const filmstrip = page.locator('.viewer-filmstrip')
    await expect(filmstrip).toBeVisible({ timeout: 3_000 })
    const state = await fullscreenState(page)
    expect(state.isRoot).toBe(true)
    expect(state.containsFilmstrip).toBe(true)
  } finally {
    await context.close()
  }
})

test('vertical portrait geometry holds while the dynamic viewport breathes', async ({ browser }) => {
  test.setTimeout(120_000)
  // Landscape phone: only there is a portrait HEIGHT-bound — at portrait
  // aspect a width-first fit never reaches the svh cap and the test would
  // measure nothing. Here the cap is the constraint the fight was about.
  const context = await browser.newContext({
    viewport: { width: 812, height: 375 },
    hasTouch: true,
    isMobile: true,
  })
  try {
    await signIn(context)
    const page = await context.newPage()
    // mixed-album: the seeded album the vertical specs sample — it holds
    // both orientations; dev-dropbox's scan is landscape-only in practice.
    await page.goto(`${base}/${owner}/mixed-album`, { waitUntil: 'domcontentloaded' })
    const curtain = page.locator('[data-curtain]')
    await expect(curtain).toBeVisible()
    await page.waitForSelector('[component-name="/app/islands/Viewer.tsx"][data-hono-live]')
    const box = await curtain.boundingBox()
    await page.touchscreen.tap(box!.x + box!.width / 2, box!.y + box!.height / 2)
    await expect(curtain).toBeHidden({ timeout: 4_000 })
    // The breathing is a windowed-browser disease — step out of fullscreen
    // so the harness keeps resize control for the negative control below.
    await page.evaluate(() => document.fullscreenElement?.ownerDocument.exitFullscreen())

    await showChrome(page)
    await page.getByRole('button', { name: 'Gallery Settings', exact: true }).click()
    await page.getByRole('radio', { name: 'Scroll' }).click()
    await expect(page.locator('[data-stage]')).toHaveClass(/mode-vertical/)
    await page.keyboard.press('Escape')

    // Vertical mode mounts frame-img only for the active frame — walk the
    // sequence until a portrait activates. The album ordering is a live
    // scan, so the index is not fixed, but the seed must hold one.
    const dockedIndex = () => page.locator('[aria-current="true"]').getAttribute('data-index')
    const advanceOneImage = async (): Promise<boolean> => {
      const before = await dockedIndex()
      for (let press = 0; press < 6; press += 1) {
        await page.keyboard.press('ArrowRight')
        const moved = await expect
          .poll(dockedIndex, { timeout: 2_600 })
          .not.toBe(before).then(() => true).catch(() => false)
        if (moved) return true
      }
      return false
    }
    const activatePortrait = async (): Promise<boolean> => {
      for (let step = 0; step < 24; step += 1) {
        // Portrait VIDEOS size by their own frame rule, not the image cap —
        // only a still photograph exercises the geometry under test.
        const current = page.locator('[aria-current="true"]')
        const [orientation, mediaType] = await Promise.all([
          current.getAttribute('data-orientation'),
          current.getAttribute('data-media-type'),
        ])
        if (orientation === 'portrait' && mediaType === 'image') return true
        if (!(await advanceOneImage())) return false
      }
      return false
    }
    expect(await activatePortrait()).toBe(true)
    // Vertical mounts frame-img lazily on activation — wait for the
    // element itself before measuring anything.
    await page.waitForSelector('.viewer-frame[aria-current="true"] img.frame-img', { timeout: 8_000 })

    const measure = () => page.evaluate(async () => {
      const frame = document.querySelector<HTMLElement>('.viewer-frame[aria-current="true"]')
      const image = frame?.querySelector<HTMLImageElement>('img.frame-img')
      if (!frame || !image) return null
      try {
        await Promise.race([
          image.decode(),
          new Promise((_, reject) => setTimeout(() => reject(new Error('decode timeout')), 8_000)),
        ])
      } catch { return null }
      // decode() resolves before the onLoad heal — settle two frames.
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 60))))
      const rect = image.getBoundingClientRect()
      const frameRect = frame.getBoundingClientRect()
      return { width: rect.width, height: rect.height, frameHeight: frameRect.height, top: rect.top }
    })

    const baseline = await measure()
    expect(baseline).not.toBeNull()
    expect(baseline!.height).toBeGreaterThan(100)

    // Chrome Android sliding its toolbar is a visualViewport mutation with
    // svh — and therefore the small-viewport basis — unchanged. Emulation
    // cannot produce that split on its own, so the spec spoofs the height
    // the viewer reads while the real viewport (and svh) stay put.
    const spoofViewport = (delta: number) => page.evaluate((d) => {
      const viewport = window.visualViewport!
      // Emulation has no dynamic chrome, so innerHeight is the honest
      // viewport height throughout — the spoof only bends what the
      // viewer's metrics reader sees.
      const real = window.innerHeight
      Object.defineProperty(viewport, 'height', { configurable: true, get: () => real + d })
      viewport.dispatchEvent(new Event('resize'))
    }, delta)

    await spoofViewport(-140)
    const shrunk = await measure()
    expect(shrunk).not.toBeNull()
    expect(Math.abs(shrunk!.height - baseline!.height)).toBeLessThanOrEqual(1)
    expect(Math.abs(shrunk!.width - baseline!.width)).toBeLessThanOrEqual(1)
    expect(Math.abs(shrunk!.frameHeight - baseline!.frameHeight)).toBeLessThanOrEqual(1)

    await spoofViewport(120)
    const grown = await measure()
    expect(grown).not.toBeNull()
    expect(Math.abs(grown!.height - baseline!.height)).toBeLessThanOrEqual(1)
    expect(Math.abs(grown!.width - baseline!.width)).toBeLessThanOrEqual(1)

    // The negative control: a true viewport resize moves svh itself, and
    // the geometry MUST follow — proving the stability above is the stable
    // basis at work, not a sizing pipeline that never reacts at all.
    await page.evaluate(() => {
      const viewport = window.visualViewport!
      delete (viewport as unknown as { height?: number }).height
    })
    await page.setViewportSize({ width: 812, height: 275 })
    // A missing measurement is a lab failure, never evidence of change —
    // throwing inside the poll keeps sampling instead of laundering null
    // into a zero that differs from any baseline.
    await expect
      .poll(async () => {
        const sample = await measure()
        if (!sample || sample.height <= 0) throw new Error('portrait measurement missing')
        return sample.height
      }, { timeout: 4_000 })
      .not.toBe(baseline!.height)
  } finally {
    await context.close()
  }
})
