import { expect, test, type BrowserContext, type Page } from '@playwright/test'

const base = process.env.GALLERY_URL ?? 'http://localhost:5174'
const owner = process.env.GALLERY_OWNER ?? 'thecontrarian'

/* Mutating spec: it hides photographs and saves. The gallery under test is a
   per-run spawn rather than the shared pristine seed, so a mid-test failure
   leaves nothing behind for sibling specs to trip on. */

const PNG_1X1 =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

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

const signIn = async (context: BrowserContext) => {
  await expect.poll(async () => {
    const login = await context.request.get(`${base}/.dev-seed/login`, { maxRedirects: 0, timeout: 15_000 })
    return login.status()
  }, { timeout: 35_000, intervals: [1000, 2000] }).toBe(302)
}

const spawnGallery = async (context: BrowserContext) => {
  const slug = `hidden-qa-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  const response = await context.request.post(`${base}/.dev-seed/spawn`, {
    data: {
      accountId: 'dbid:AAATESTowner1',
      galleries: [{
        slug,
        // Strip items only render in the pinned section — compact cards carry
        // a single cover — so the fixture gallery arrives pinned.
        pinned: true,
        // Durable because the hide/restore edit cycle runs for minutes: a
        // sibling spec's reset re-inserts the live row instead of deleting
        // the gallery mid-test.
        durable: true,
        images: Array.from({ length: 6 }, (_, i) => fixtureStill(`${slug}-${i}`, 1600, 1200)),
      }],
    },
  })
  expect(response.status()).toBe(200)
  // The 200 is the seam answering, not the gallery existing — a refused
  // spawn is still a 200 carrying ok:false.
  const body = await response.json() as { results: { ok: boolean; reason?: string }[] }
  expect(body.results[0].ok, `spawn refused: ${body.results[0].reason ?? 'unknown'}`).toBe(true)
  return slug
}

const openEdit = async (page: Page, slug: string) => {
  await page.goto(`${base}/${owner}/${slug}?edit=1`, { waitUntil: 'domcontentloaded' })
  await expect(page.locator('.viewer-edit-cell').first()).toBeVisible({ timeout: 20_000 })
}

const clickMark = async (page: Page, index: number) => {
  const cell = page.locator('.viewer-edit-cell').nth(index)
  const mark = cell.locator('.viewer-edit-mark')
  await cell.hover()
  await expect(async () => expect(await mark.evaluate((el) => Number(getComputedStyle(el).opacity))).toBe(1)).toPass({ timeout: 5_000 })
  await mark.click()
}

test('a hidden photograph is marked hidden in the Library strip', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  await signIn(context)
  const page = await context.newPage()
  try {
    const slug = await spawnGallery(context)
    await page.goto(`${base}/${owner}`, { waitUntil: 'domcontentloaded' })
    await expect(page.locator('[data-admin-ready="true"]')).toBeVisible({ timeout: 20_000 })
    // A pinned gallery renders twice — the strip card in "Pinned galleries"
    // plus its home compact card — so every card lookup scopes to the strip.
    const strip = page.locator(`.lib-card[data-gallery-card="${slug}"]`)
    await expect(strip).toBeVisible()

    // The manifest says 4:3 but the decoded fixture is square. Quiet must
    // not restore the placeholder ratio when it re-renders the strip.
    const photo = strip.locator('img').first()
    await expect(photo).toHaveClass(/is-loaded/)
    const quiet = page.locator('.lib-quiet-toggle')
    const expectSquare = async (pressed: boolean) => {
      await expect(quiet).toHaveAttribute('aria-pressed', String(pressed))
      const box = await photo.boundingBox()
      if (!box) throw new Error('Pinned thumbnail has no layout box')
      expect(box.height).toBeGreaterThan(0)
      expect(Math.abs(box.width - box.height)).toBeLessThanOrEqual(0.1)
    }
    await expectSquare(false)
    await quiet.click()
    await expectSquare(true)
    await quiet.click()
    await expectSquare(false)

    // The spawn starts clean — nothing hidden — so the first edit pass has
    // no restoration to do: hide the first two photographs and save. Save
    // only renders while the draft is dirty, which the two marks guarantee.
    await openEdit(page, slug)
    await clickMark(page, 0)
    await clickMark(page, 1)
    const save = page.getByRole('button', { name: 'Save' })
    await expect(save).toBeVisible()
    await save.click()
    await expect(page.locator('.viewer-edit-cell')).toHaveCount(0, { timeout: 15_000 })

    // Back on the Library rail the two items carry is-hidden + the chip.
    await page.goto(`${base}/${owner}`, { waitUntil: 'domcontentloaded' })
    await expect(page.locator('[data-admin-ready="true"]')).toBeVisible({ timeout: 20_000 })
    const card = page.locator(`.lib-card[data-gallery-card="${slug}"]`)
    await expect(card.locator('.admin-gallery-strip-item.is-hidden')).toHaveCount(2)
    await expect(card.locator('.admin-strip-badge--hidden')).toHaveCount(2)
    const first = card.locator('.admin-gallery-strip-item.is-hidden').first()
    await expect(async () => {
      expect(await first.locator('img').evaluate((el) => Number(getComputedStyle(el).opacity))).toBe(0.32)
    }).toPass({ timeout: 5_000 })
    await page.screenshot({ path: 'outputs/library-hidden-strip.png' })
  } finally {
    await context.close().catch(() => {})
  }
})
