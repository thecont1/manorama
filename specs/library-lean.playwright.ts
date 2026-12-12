import { expect, test, type APIRequestContext, type BrowserContext, type Page } from '@playwright/test'

const base = process.env.GALLERY_URL ?? 'http://localhost:5174'
const owner = 'thecontrarian'
const ownerId = 'dbid:AAATESTowner1'
const freeOwner = 'retention-qa'
const freeId = 'dbid:AAATESTretention'

const PIXEL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const pixel = (id: string) => ({ id, filename: `${id}.png`, src: PIXEL, width: 1, height: 1, alt: '', c2pa: false, placeholder: PIXEL })
const spawn = (request: APIRequestContext, galleries: { slug: string; createdAt: string; images: unknown[]; pinned?: boolean }[], accountId = ownerId) =>
  request.post(`${base}/.dev-seed/spawn`, { data: { accountId, galleries } })
const make = (count: number, items: number, prefix: string, pinned = false) =>
  Array.from({ length: count }, (_, index) => ({
    slug: `${prefix}-${index}`,
    createdAt: new Date(Date.now() - (index + 1) * 60_000).toISOString(),
    images: Array.from({ length: items }, (_, item) => pixel(`${prefix}-${index}-${item}`)),
    pinned,
  }))

test.describe('the lean Library', () => {
  test('a Visionary library keeps three strips then compact cards, and pins repartition', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
    const page = await context.newPage()
    // Specs run in parallel against one in-memory store: a neighbouring
    // spec's reset can wipe the spawn mid-navigation, so the whole
    // seed-and-load retries until the galleries stay. Once rendered, the
    // DOM is immune to later resets.
    await expect(async () => {
      await context.request.post(`${base}/.dev-seed/reset`)
      await spawn(context.request, make(11, 1, 'lean'))
      await context.request.get(`${base}/.dev-seed/login`, { maxRedirects: 0 })
      await page.goto(`${base}/${owner}`, { waitUntil: 'domcontentloaded' })
      await expect(page.locator('[data-admin-ready="true"]')).toBeVisible({ timeout: 20_000 })
      // The seed fixture keeps its live-provider galleries after every
      // reset — count the spawned prefix rather than the whole page.
      await expect(page.locator('[data-gallery-card^="lean-"]')).toHaveCount(11, { timeout: 3_000 })
    }).toPass({ timeout: 60_000 })

    const strips = page.locator('.admin-gallery-strip-frame')
    // Nothing spawned is pinned: every lean-* gallery is a compact card
    // under "Cloud galleries" — "Pinned galleries" holds only pins (the
    // pristine fixtures arrive pinned, so assert by prefix).
    await expect(page.locator('.lib-card[data-gallery-card^="lean-"]')).toHaveCount(0)
    await expect(page.locator('.lib-compact-card[data-gallery-card^="lean-"]')).toHaveCount(11)
    // Section titles are collapse toggles (buttons), not headings.
    await expect(page.getByRole('button', { name: /Cloud galleries/ })).toBeVisible()
    const pristineStrips = await strips.count()
    const pinnedSection = page.locator('section[aria-labelledby="lib-strips-title"]')

    // Pin the newest compact card — it gains a strip in "Pinned galleries"
    // while its compact card stays put, and a second pin joins it:
    // Visionary pins any number, nothing is evicted.
    const leanCards = page.locator('.lib-compact-card[data-gallery-card^="lean-"]')
    const firstCard = leanCards.first()
    const secondCard = leanCards.nth(1)
    const firstSlug = (await firstCard.getAttribute('data-gallery-card'))!
    const secondSlug = (await secondCard.getAttribute('data-gallery-card'))!
    for (const slug of [firstSlug, secondSlug]) {
      await page.locator(`.lib-compact-card[data-gallery-card="${slug}"]`).getByRole('button', { name: /actions$/ }).click()
      await page.getByRole('button', { name: 'Pin gallery' }).click()
      await expect(page.locator('.admin-toast')).toContainText('pinned', { timeout: 15_000 })
    }
    await expect(page.locator('.lib-card[data-gallery-card^="lean-"]')).toHaveCount(2)
    await expect(strips).toHaveCount(pristineStrips + 2)
    // Each pinned gallery now has two faces: the strip in "Pinned
    // galleries" and its compact card back in "Cloud galleries".
    await expect(pinnedSection.locator(`[data-gallery-card="${firstSlug}"]`)).toBeVisible()
    await expect(pinnedSection.locator(`[data-gallery-card="${secondSlug}"]`)).toBeVisible()
    await expect(page.locator(`.lib-compact-card[data-gallery-card="${firstSlug}"]`)).toBeVisible()
    await expect(page.locator(`.lib-compact-card[data-gallery-card="${secondSlug}"]`)).toBeVisible()
    await expect(page.locator('.lib-compact-card[data-gallery-card^="lean-"]')).toHaveCount(11)
    await expect(page.getByRole('button', { name: /Pinned galleries/ })).toBeVisible()

    // Unpin removes the strip — the home card was never gone, so nothing
    // moves back and no account state changes.
    await page.locator(`.lib-card[data-gallery-card="${firstSlug}"]`).getByRole('button', { name: /actions$/ }).click()
    await page.getByRole('button', { name: 'Unpin gallery' }).click()
    await expect(page.locator('.admin-toast')).toContainText('unpinned', { timeout: 15_000 })
    await expect(pinnedSection.locator(`[data-gallery-card="${firstSlug}"]`)).toHaveCount(0)
    await expect(page.locator(`.lib-compact-card[data-gallery-card="${firstSlug}"]`)).toBeVisible()
    await expect(page.locator('.lib-card[data-gallery-card^="lean-"]')).toHaveCount(1)
    await context.close()
  })

  test('a downgraded library keeps read-only covers grey and still allows pinning', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
    const page = await context.newPage()
    const probed: string[] = []
    await page.route('**/api/galleries/freeq-*/probe', (route) => {
      probed.push(route.request().url())
      return route.fulfill({ json: { status: 'unchanged' } })
    })
    await expect(async () => {
      probed.length = 0
      await context.request.post(`${base}/.dev-seed/reset`)
      await context.request.post(`${base}/.dev-seed/tier`, { data: { accountId: freeId, tier: 'pro' } })
      await spawn(context.request, make(11, 1, 'freeq'), freeId)
      await context.request.post(`${base}/.dev-seed/tier`, { data: { accountId: freeId, tier: 'free' } })
      await context.request.get(`${base}/.dev-seed/login?account=${freeId}`, { maxRedirects: 0 })
      await page.goto(`${base}/${freeOwner}`, { waitUntil: 'domcontentloaded' })
      await expect(page.locator('[data-admin-ready="true"]')).toBeVisible({ timeout: 20_000 })
      await expect(page.locator('.lib-compact-card[data-read-only="true"]')).toHaveCount(2, { timeout: 3_000 })
    }).toPass({ timeout: 60_000 })
    await expect(page.locator('.admin-library-sub')).toContainText('hosting 11 of 9 galleries')
    const card = page.locator('.lib-compact-card[data-read-only="true"]').first()
    const slug = (await card.getAttribute('data-gallery-card'))!
    await expect.poll(() => probed.length).toBe(9)
    expect(probed.some((url) => url.endsWith(`/freeq-0/probe`) || url.endsWith(`/freeq-1/probe`))).toBe(false)
    await expect(card).toContainText('Read-only')
    await expect(card.locator('img')).toHaveCSS('filter', 'grayscale(1)')
    await expect(card.locator('.lib-card-title')).toHaveCSS('filter', 'none')
    await card.hover()
    await expect(card.locator('img')).toHaveCSS('filter', 'grayscale(1)')
    await card.getByRole('button', { name: /actions$/ }).click()
    await expect(page.getByRole('button', { name: 'Pin gallery', exact: true })).toBeEnabled()
    await page.getByRole('button', { name: 'Pin gallery', exact: true }).click()
    const strip = page.locator(`.lib-card[data-gallery-card="${slug}"]`)
    await expect(strip).toHaveAttribute('data-read-only', 'true')
    await expect(strip.locator('img')).toHaveCSS('filter', 'grayscale(1)')
    await strip.hover()
    await expect(strip.locator('img')).toHaveCSS('filter', 'grayscale(1)')
    await expect(page.locator('.admin-library-sub')).toContainText('hosting 11 of 9 galleries')
    await strip.getByRole('button', { name: /actions$/ }).click()
    await page.getByRole('button', { name: 'Unpin gallery', exact: true }).click()
    await expect(strip).toHaveCount(0)
    await expect(page.locator(`.lib-compact-card[data-gallery-card="${slug}"]`)).toHaveAttribute('data-read-only', 'true')
    await context.close()
  })

  test('a strip rail ships every item; compact cards ship one cover', async ({ browser }) => {
    const context = await browser.newContext()
    const page = await context.newPage()
    await expect(async () => {
      await context.request.post(`${base}/.dev-seed/reset`)
      // Three pinned strip galleries of 50 plus six compact covers: the
      // strips ship every item, the covers ship exactly one. Each pinned
      // gallery also keeps its compact home card, so nine galleries are
      // twelve cards on the page.
      await spawn(context.request, [...make(3, 50, 'bulk', true), ...make(6, 50, 'rest')])
      await context.request.get(`${base}/.dev-seed/login`, { maxRedirects: 0 })
      await page.goto(`${base}/${owner}`, { waitUntil: 'domcontentloaded' })
      await expect(page.locator('[data-admin-ready="true"]')).toBeVisible({ timeout: 20_000 })
      await expect(page.locator('[data-gallery-card^="bulk-"], [data-gallery-card^="rest-"]')).toHaveCount(12, { timeout: 3_000 })
    }).toPass({ timeout: 60_000 })
    await expect(page.locator('.lib-card[data-gallery-card^="bulk-"]')).toHaveCount(3)
    await expect(page.locator('.lib-card[data-gallery-card="bulk-0"]').locator('.admin-gallery-strip-item')).toHaveCount(50)
    await expect(page.locator('.admin-strip-more')).toHaveCount(0)
    // The pinned three keep compact covers back in "Cloud galleries" too.
    await expect(page.locator('.lib-compact-card[data-gallery-card^="bulk-"]')).toHaveCount(3)
    await expect(page.locator('.lib-compact-card[data-gallery-card^="rest-"]')).toHaveCount(6)
    await context.close()
  })

  // The capacity fixture, shared by the count test and the refusal test:
  // nine cloud rows put the server itself at the free cap — the refusal is
  // enforced server-side since b4a48327, and the routed mirrors exist only
  // in the browser, so seven rows would leave the server honest room to
  // create. The sub-line count is the point: 9 cloud (hidden included) +
  // 2 mirrors = 11.
  const seedAtCapacity = async (context: BrowserContext, page: Page) => {
    await page.route('**/api/device-galleries', (route) => route.fulfill({ json: { galleries: [
      { id: 'mirror-a', deviceId: 'device-a', title: 'Local A', itemCount: 1, publicGallerySlug: 'count-0', hidden: false },
      { id: 'mirror-b', deviceId: 'device-b', title: 'Local B', itemCount: 1, hidden: true, readOnly: true },
    ] } }))
    await expect(async () => {
      await context.request.post(`${base}/.dev-seed/reset`)
      await spawn(context.request, make(9, 1, 'count', true), freeId)
      await context.request.get(`${base}/.dev-seed/login?account=${freeId}`, { maxRedirects: 0 })
      await context.request.patch(`${base}/api/galleries/count-1/hide`, { data: { hidden: true } })
      await page.goto(`${base}/${freeOwner}`, { waitUntil: 'domcontentloaded' })
      await expect(page.locator('[data-admin-ready="true"]')).toBeVisible()
      await expect(page.locator('.admin-library-sub')).toContainText('hosting 11 of 9 galleries')
    }).toPass({ timeout: 60_000 })
  }

  test('the rail counts hidden cloud galleries and every Local mirror, never pin strips', async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
    const page = await context.newPage()
    await seedAtCapacity(context, page)
    await expect(page.locator('.lib-card[data-gallery-card^="count-"]')).toHaveCount(8)
    await expect(page.locator('.lib-compact-card[data-gallery-card^="count-"]')).toHaveCount(8)
    // The upgrade path is a permanent fixture of the Free dashboard sub-line.
    await expect(page.getByRole('link', { name: 'Upgrade to Visionary?' })).toBeVisible()
    await page.getByRole('button', { name: 'Add Gallery', exact: true }).click()
    // b4a48327 retired the client-side capacity refusal — the mirror count
    // made the client tally unreliable, so the sheet always opens and the
    // server refuses on submit, surfaced as an in-sheet alert.
    const sheet = page.getByRole('dialog', { name: 'Add a gallery' })
    await expect(sheet).toBeVisible()
    // Sheets close on Escape — there is no explicit close button.
    await page.keyboard.press('Escape')
    await expect(sheet).toHaveCount(0)
    await page.getByRole('button', { name: /Hidden galleries/ }).click()
    await expect(page.locator('.lib-device-card[data-read-only="true"]')).toContainText('Read-only')
    await context.close()
  })

  test('at capacity the server refuses a further source in-sheet', async ({ browser }) => {
    // The scan must succeed before the limit preflight runs, and only the
    // seeded live source scans in dev — a duplicate is fine because the
    // limit preflight precedes duplicate detection inside createGallery.
    // Fixture-only lanes have no scannable source, so the submission is
    // live-lane coverage; everything else in the file runs fixture-only.
    const scanUrl = process.env.MANORAMA_DEV_SOURCE_DROPBOX
    test.skip(!scanUrl, 'needs a live scannable source — the fixture lane has none')
    if (!scanUrl) throw new Error('unreachable')
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
    const page = await context.newPage()
    await seedAtCapacity(context, page)
    await page.getByRole('button', { name: 'Add Gallery', exact: true }).click()
    const sheet = page.getByRole('dialog', { name: 'Add a gallery' })
    await expect(sheet).toBeVisible()
    await sheet.getByLabel(/^Shared folder or album link/).fill(scanUrl)
    await sheet.getByRole('button', { name: 'Create gallery' }).click()
    await expect(sheet.getByRole('alert')).toContainText('Free accounts can have up to 9 galleries')
    await context.close()
  })

  test('the Library payload stays lean at 99 galleries × 50 items', async ({ browser }) => {
    const context = await browser.newContext()
    // The measurement fills whichever account it uses to the 99 cap and
    // holds it there for as long as the test runs — the bulk-qa account is
    // seeded for exactly this, so no sibling spec spawning into owner1 is
    // ever refused for sharing a cap with a measurement.
    const bulkId = 'dbid:AAATESTbulk'
    let html = ''
    await expect(async () => {
      await context.request.post(`${base}/.dev-seed/reset`)
      const spawned = await (await spawn(context.request, make(99, 50, 'bulk'), bulkId)).json() as { results: { ok: boolean }[] }
      expect(spawned.results.filter((result) => result.ok).length).toBeGreaterThanOrEqual(90)
      await context.request.get(`${base}/.dev-seed/login?account=${bulkId}`, { maxRedirects: 0 })
      // Unpin whatever the fixture pinned so every gallery on the page is
      // a compact cover — the leanest the payload can ever be.
      const library = await (await context.request.get(`${base}/api/library`)).json() as { galleries?: { slug: string; pinnedAt: string | null }[] }
      for (const gallery of (library.galleries ?? []).filter((item) => item.pinnedAt)) {
        await context.request.patch(`${base}/api/galleries/${gallery.slug}/pin`, { data: { pinned: false }, headers: { 'Content-Type': 'application/json' } })
      }
      const response = await context.request.get(`${base}/bulk-qa`)
      expect(response.status()).toBe(200)
      html = await response.text()
      // A parallel reset landing between spawn and this fetch leaves only
      // the pristine fixtures in the markup — retry until the bulk slugs
      // actually rendered.
      expect(html).toContain('bulk-0')
    }).toPass({ timeout: 90_000 })
    const bytes = Buffer.byteLength(html)
    console.log(`library html: ${(bytes / 1024).toFixed(1)} KB`)
    expect(bytes).toBeLessThan(400 * 1024)
    // Serialized island props carry one cover per compact gallery — no
    // gallery ships its manifest. A few covers ride along for the pristine
    // provider galleries, whose count varies with the environment.
    const propItems = (html.match(/&quot;filename&quot;/g) ?? []).length
    console.log(`prop items: ${propItems}`)
    expect(propItems).toBeLessThanOrEqual(99 + 20)
    await context.close()
  })
})
