import { expect, test, type BrowserContext, type Page } from '@playwright/test'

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
