import { expect, test, type BrowserContext } from '@playwright/test'
import { readCurtainDissolveObservation, watchCurtainDissolve } from './playwright-helpers'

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

test('a quick-add landing lifts the curtain on the first tap while the viewer island is cold', async ({ browser }) => {
  const context = await browser.newContext({
    viewport: { width: 375, height: 812 },
    hasTouch: true,
    isMobile: true,
  })
  try {
    await signIn(context)
    const page = await context.newPage()

    // Keep the island cold for the whole assertion. The first tap must not
    // be a delayed replay into a listener that only exists after hydration.
    await page.route(/\/app\/client\.ts/, (route) => route.abort())
    await page.route('**/api/galleries', async (route) => {
      if (route.request().method() !== 'POST') return route.continue()
      await route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({ galleryUrl: `/${owner}/${slug}`, gallery: { slug } }),
      })
    })

    await page.goto(`${base}/https://www.dropbox.com/scl/fo/quickadd-curtain`, { waitUntil: 'domcontentloaded' })
    await expect(page).toHaveURL(gallery, { timeout: 15_000 })
    const curtain = await watchCurtainDissolve(page)
    await expect(curtain).toBeVisible()

    const box = await curtain.boundingBox()
    expect(box).not.toBeNull()
    await page.touchscreen.tap(box!.x + box!.width / 2, box!.y + box!.height / 2)

    await expect(curtain).toBeHidden({ timeout: 3_000 })
    const observation = await readCurtainDissolveObservation(page)
    expect(observation?.sawFading).toBe(true)
    await expect(page.locator('[component-name="/app/islands/Viewer.tsx"]')).not.toHaveAttribute('data-hono-live', '')
  } finally {
    await context.close()
  }
})

test('a tap completing before hydration still enters once the island arrives', async ({ browser }) => {
  const context = await browser.newContext({
    viewport: { width: 375, height: 812 },
    hasTouch: true,
    isMobile: true,
  })
  try {
    await signIn(context)
    const page = await context.newPage()

    // Hold the client until after the whole tap lands. curtain-boot owns the
    // pre-hydration dismissal, but hydration replaces the SSR nodes before the
    // fade can finish; the island still has to inherit the entry instead of
    // reviving a dead veil with no input handlers.
    let releaseClient!: () => void
    const clientGate = new Promise<void>((resolve) => { releaseClient = resolve })
    await page.route(/\/app\/client\.ts/, async (route) => {
      await clientGate
      return route.continue()
    })

    await page.goto(gallery, { waitUntil: 'domcontentloaded' })
    const curtain = page.locator('[data-curtain]')
    await expect(curtain).toBeVisible()
    await page.mouse.click(190, 420)
    await expect(curtain).toHaveClass(/fading/)

    releaseClient()
    await expect(page.locator('[component-name="/app/islands/Viewer.tsx"]')).toHaveAttribute('data-hono-live', '', { timeout: 45_000 })
    await expect(curtain).toBeHidden({ timeout: 5_000 })
    await expect(page.locator('[data-veil-chrome]')).toHaveCount(0)
    await expect(page.locator('[data-chrome-bottom]')).toHaveClass(/is-visible/)
  } finally {
    await context.close()
  }
})

test('a swipe starting before hydration and ending after it still enters the gallery', async ({ browser }) => {
  const context = await browser.newContext({
    viewport: { width: 375, height: 812 },
    hasTouch: true,
    isMobile: true,
  })
  try {
    await signIn(context)
    const page = await context.newPage()

    // Hold the client entry back until the gesture has started: the swipe
    // below begins against a cold island and ends against a live one. The
    // island never sees the pointerdown, so its own gesture tracking misses
    // the swipe entirely — entry must arrive through the boot's handoff.
    let releaseClient!: () => void
    const clientGate = new Promise<void>((resolve) => { releaseClient = resolve })
    await page.route(/\/app\/client\.ts/, async (route) => {
      await clientGate
      return route.continue()
    })

    await page.goto(gallery, { waitUntil: 'domcontentloaded' })
    const curtain = page.locator('[data-curtain]')
    await expect(curtain).toBeVisible()

    await page.mouse.move(190, 650)
    await page.mouse.down()
    releaseClient()
    await expect(page.locator('[component-name="/app/islands/Viewer.tsx"]')).toHaveAttribute('data-hono-live', '', { timeout: 45_000 })
    await page.mouse.move(190, 420, { steps: 5 })
    await page.mouse.up()

    await expect(curtain).toBeHidden({ timeout: 5_000 })
    // A hidden veil alone would still be the bug: entry is viewer state.
    // The veil chrome must unmount and the first reveal must raise the
    // real controls — proof the boot handed the dismissal to the island
    // rather than hiding the curtain behind its back.
    await expect(page.locator('[data-veil-chrome]')).toHaveCount(0)
    await expect(page.locator('[data-chrome-bottom]')).toHaveClass(/is-visible/)
  } finally {
    await context.close()
  }
})

test('a live upward swipe still lets the viewer own gallery entry', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true })
  try {
    await signIn(context)
    const page = await context.newPage()
    await page.goto(gallery, { waitUntil: 'domcontentloaded' })
    await expect(page.locator('[component-name="/app/islands/Viewer.tsx"]')).toHaveAttribute('data-hono-live', '', { timeout: 45_000 })

    const curtain = page.locator('[data-curtain]')
    await expect(curtain).toBeVisible()
    await page.mouse.move(190, 650)
    await page.mouse.down()
    await page.mouse.move(190, 420, { steps: 5 })
    await page.mouse.up()

    await expect(curtain).toBeHidden()
    // Entry is viewer state, not just the body class: the veil chrome must
    // unmount and the first reveal must raise the real controls.
    await expect(page.locator('[data-veil-chrome]')).toHaveCount(0)
    await expect(page.locator('[data-chrome-bottom]')).toHaveClass(/is-visible/)
  } finally {
    await context.close()
  }
})
