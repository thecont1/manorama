import { test, expect, type BrowserContext, type Page } from '@playwright/test'

/**
 * The owner's two standing preferences, pinned as contracts.
 *
 * Both are already satisfied by the implementation:
 *   1. `clearPositionHash` in app/islands/Viewer.tsx strips hash and query on
 *      load and on `hashchange`, and the opening index comes from the
 *      `initialIndex` prop (default 0) and is never persisted — so a refresh
 *      always starts at the first photograph with a clean URL.
 *   2. The Library's gallery anchors open same-page: the strip preview is
 *      already in the dashboard, so drilling in is a navigation, not a new
 *      tab. External links (ad CTA, View source) still carry _blank.
 *
 * This spec exists so neither can be undone quietly. It asserts the contracts
 * rather than the implementation, so refactors are free to move the code.
 */

const base = process.env.GALLERY_URL ?? 'http://localhost:5173'
const owner = process.env.GALLERY_OWNER ?? 'thecontrarian'
const slug = process.env.GALLERY_SLUG ?? 'dev-dropbox'

/**
 * The HTTP door mints a test session. Wait for it to answer rather than for
 * the dashboard's provider polling to settle.
 */
const signIn = async (context: BrowserContext) => {
  await expect.poll(async () => {
    const login = await context.request.get(`${base}/.dev-seed/login`, {
      maxRedirects: 0,
      timeout: 15_000,
    })
    return login.status()
  }, { timeout: 35_000, intervals: [1000, 2000] }).toBe(302)
}

/**
 * Dismiss the curtain.
 *
 * The dismissal handler is attached by the viewer island, so a click that
 * lands before hydration is simply lost. Click and re-check instead of
 * assuming the first click was heard.
 */
const dismissCurtain = async (page: Page) => {
  const curtain = page.locator('[data-curtain]')
  await expect(curtain).toBeVisible({ timeout: 20_000 })
  await expect.poll(async () => {
    if (await curtain.isHidden().catch(() => true)) return true
    await curtain.click({ timeout: 2_000 }).catch(() => {})
    return curtain.isHidden().catch(() => true)
  }, { timeout: 40_000, intervals: [500] }).toBe(true)
  // See qa.playwright.ts — entry can land in element fullscreen on coarse
  // pointers; step back out so the spec inherits a windowed stage.
  await page.evaluate(() => document.fullscreenElement?.ownerDocument.exitFullscreen())
}

/**
 * Open a gallery and dismiss the curtain.
 *
 * Seeded albums are live provider scans holding full-size originals, so wait
 * for the document and the viewer island — never for the page's global `load`
 * event, which can outlast the whole test budget.
 */
const openGallery = async (page: Page, url: string) => {
  // The specs share one seeded store: a neighbouring spec's reset can
  // land between our navigation and the render and 404 the gallery —
  // re-navigate until a seeded page answers.
  await expect(async () => {
    await page.goto(url, { waitUntil: 'domcontentloaded' })
    await expect(page.locator('[data-curtain]')).toBeVisible({ timeout: 6_000 })
  }).toPass({ timeout: 30_000 })
  await dismissCurtain(page)
  const sequence = page.locator('[data-chrome-position]')
  await expect(sequence).toBeVisible({ timeout: 15_000 })
  return sequence
}

test.describe('standing preferences', () => {
  test.setTimeout(90_000)

  test('every gallery link in the dashboard opens in the same tab', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
    await signIn(context)
    const page = await context.newPage()
    await page.goto(`${base}/${owner}`, { waitUntil: 'domcontentloaded' })
    await expect(page.locator('[data-admin-ready="true"]')).toBeVisible({ timeout: 20_000 })

    const links = page.locator(`a[href^="/${owner}/"]`)
    const count = await links.count()
    expect(count, 'the dashboard lists at least one gallery link').toBeGreaterThan(0)
    for (let index = 0; index < count; index += 1) {
      const link = links.nth(index)
      const href = await link.getAttribute('href')
      // Internal drill-ins stay in the tab — a _blank anchor would strand
      // a duplicate Library behind the gallery every time.
      await expect(link, `${href} stays in the tab`).not.toHaveAttribute('target', '_blank')
    }

    // The click actually navigates the same tab — Back returns to the
    // Library rather than closing a spawned tab.
    const first = await links.first().getAttribute('href')
    await links.first().click()
    await expect(page).toHaveURL(new RegExp(`${first!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`))
    await context.close()
  })

  test('a refresh returns to the first photograph and leaves the URL clean', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
    await signIn(context)
    const page = await context.newPage()

    // Arrive with a position hint and a transient query. Neither may survive:
    // the address must be the bare gallery path.
    const sequence = await openGallery(page, `${base}/${owner}/${slug}?source=gallery#img-2`)
    await expect(page).toHaveURL(new RegExp(`/${owner}/${slug}$`))
    await expect(sequence).toHaveAttribute('aria-label', /Photograph 1 of \d+/)

    // Advance the strip, then reload. State must reset to the beginning.
    await page.keyboard.press('ArrowRight')
    await expect(sequence).toHaveAttribute('aria-label', /Photograph 2 of \d+/)

    await page.reload({ waitUntil: 'domcontentloaded' })
    if (await page.locator('[data-curtain]').isVisible().catch(() => false)) {
      await dismissCurtain(page)
    }
    await expect(page).toHaveURL(new RegExp(`/${owner}/${slug}$`))
    await expect(page.locator('[data-chrome-position]')).toHaveAttribute('aria-label', /Photograph 1 of \d+/)

    await context.close()
  })

  test('?photo= opens on that photograph, cleans the URL, and a reload restarts', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
    await signIn(context)
    const page = await context.newPage()

    // The manifest's fourth image id comes from the SSR frames, so the
    // test survives seed renames — data-index is the strip position. The
    // same shared-store reset race as openGallery applies: retry until a
    // seeded page answers.
    let fourthId = ''
    await expect(async () => {
      await page.goto(`${base}/${owner}/${slug}`, { waitUntil: 'domcontentloaded' })
      fourthId = await page.locator('[data-image-id][data-index="4"]').getAttribute('data-image-id') ?? ''
      expect(fourthId).toBeTruthy()
    }).toPass({ timeout: 30_000 })

    // A valid ?photo= id counts as already entered — the route renders no
    // curtain, so the open frame is what Back lands on. Wait for the
    // viewer, not the veil.
    await page.goto(`${base}/${owner}/${slug}?photo=${fourthId}`, { waitUntil: 'domcontentloaded' })
    await expect(page.locator('[data-curtain]')).toHaveCount(0)
    const sequence = page.locator('[data-chrome-position]')
    await expect(sequence).toBeVisible({ timeout: 15_000 })
    await expect(sequence).toHaveAttribute('aria-label', /Photograph 4 of \d+/)
    // The transient param is stripped — a reload restarts at the first
    // photograph on the bare gallery URL.
    await expect(page).toHaveURL(new RegExp(`/${owner}/${slug}$`))
    await page.reload({ waitUntil: 'domcontentloaded' })
    if (await page.locator('[data-curtain]').isVisible().catch(() => false)) {
      await dismissCurtain(page)
    }
    await expect(page.locator('[data-chrome-position]')).toHaveAttribute('aria-label', /Photograph 1 of \d+/)
    await context.close()
  })
})
