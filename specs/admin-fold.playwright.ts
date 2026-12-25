import { test, expect } from '@playwright/test'
const base = process.env.GALLERY_URL ?? 'http://localhost:5173'
const capture = process.env.CAPTURE_URL ?? 'http://localhost:4182'
for (const mode of ['web', 'native'] as const) {
  test(`${mode}: account controls stay off a vertical hinge and settings survives a segment change`, async ({ page, context, request }) => {
    test.setTimeout(50_000)
    await page.setViewportSize({ width: 1100, height: 900 })
    await page.addInitScript(() => {
      Object.assign(window, { __MANORAMA_IOS_LAYOUT__: {
        viewport: { width: 1100, height: 900 },
        horizontalSizeClass: 'regular',
        verticalSizeClass: 'regular',
        verticalBarEdge: 'unspecified',
        safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 },
        regions: [{ kind: 'division', active: true, frame: { x: 520, y: 0, width: 60, height: 900 } }],
      } })
    })
    if (mode === 'web') {
      await expect.poll(async () => (await context.request.get(`${base}/.dev-seed/login`, { maxRedirects: 0, timeout: 15_000 })).status(), { timeout: 30_000 }).toBe(302)
      await page.goto(`${base}/thecontrarian`, { waitUntil: 'domcontentloaded' })
      await expect(page.locator('[data-admin-ready]')).toBeVisible()
    } else {
      expect((await request.get(`${capture}/state/3`)).ok()).toBe(true)
      // Match the legacy suppression endpoint without relying on a live Worker.
      await page.route('**/api/ads/visibility', route => route.fulfill({ json: { show: false } }))
      await page.goto(`${capture}?tier=free`, { waitUntil: 'domcontentloaded' })
      // The rebuilt Library carries the class on both the cloud container
      // and the Local section — the account surface is the cloud one.
      await expect(page.locator('.native-account[data-account]')).toBeVisible()
    }
    const main = page.locator(mode === 'web' ? '.admin-page' : '.native-account-shell')
    if (mode === 'web') {
      await expect(main).toHaveAttribute('data-admin-segmented', /^(true)?$/)
    } else {
      // The redesigned shell marks the divided layout itself; the panels'
      // geometry is what the hinge assertions below actually guard.
      expect(await main.getAttribute('data-library-divided')).not.toBeNull()
    }
    // The Library's own panels must not straddle the hinge.
    await expect(page.locator('.account-ad, .native-account-ad')).toHaveCount(0)
    const panel = page.locator(mode === 'web' ? '.admin-rail' : '.native-library-rail')
    await expect(panel).toBeVisible()
    const box = (await panel.boundingBox())!
    expect(box.x + box.width <= 520 || box.x >= 580).toBe(true)
    if (mode === 'native') {
      const publishDivision = async (active: boolean) => {
        await page.evaluate((nextActive) => {
          const current = (window as unknown as {
            __MANORAMA_IOS_LAYOUT__: { regions: Array<Record<string, unknown>> }
          }).__MANORAMA_IOS_LAYOUT__
          const next = {
            ...current,
            regions: current.regions.map((region) => ({ ...region, active: nextActive })),
          }
          Object.assign(window, { __MANORAMA_IOS_LAYOUT__: next })
          window.dispatchEvent(new CustomEvent('manorama:layout', { detail: next }))
        }, active)
      }
      await page.getByRole('button', { name: 'Add Gallery', exact: true }).click()
      const sheet = page.locator('.m-sheet')
      await expect(sheet).toBeVisible()
      const sheetBox = (await sheet.boundingBox())!
      expect(sheetBox.x).toBeGreaterThanOrEqual(580)
      expect(sheetBox.x + sheetBox.width).toBeLessThanOrEqual(1100)
      // The add sheet opens as a source chooser since the Camera Roll intake
      // work; the link form is one drill in.
      await sheet.getByRole('button', { name: 'A shared cloud link', exact: true }).click()
      const draft = sheet.getByRole('textbox', { name: /Shared folder or album link/ })
      await draft.fill('https://example.test/fold-draft')
      await publishDivision(false)
      await expect(sheet).toBeVisible()
      await expect(draft).toHaveValue('https://example.test/fold-draft')
      await publishDivision(true)
      await expect(sheet).toBeVisible()
      await expect(draft).toHaveValue('https://example.test/fold-draft')
      await sheet.getByRole('button', { name: 'Close', exact: true }).click()
      await expect(sheet).toHaveCount(0)
    }
    const gear = page.getByRole('button', { name: 'Settings', exact: true })
    await gear.click()
    const settings = page.locator(mode === 'web' ? '.web-settings' : '.native-settings')
    await expect(settings).toBeVisible()
    // The pushed settings surface survives a segment change.
    await page.setViewportSize({ width: 375, height: 812 })
    await expect(settings).toBeVisible()
    await settings.getByRole('button', { name: 'Back to the library', exact: true }).click()
    await expect(settings).toHaveCount(0)
  })
}
