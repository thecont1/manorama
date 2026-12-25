import { test, expect } from '@playwright/test'

// Run only against the local seeded operator, never a real operations account.
const base = process.env.GALLERY_URL ?? 'http://127.0.0.1:5173'
test.skip(process.env.MASTER_ACCOUNT_ID !== 'dbid:AAATESTowner1' ||
  process.env.MANORAMA_PLAYWRIGHT_FIXTURE_ONLY !== '1', 'requires the synthetic opman master')

for (const width of [390, 1440]) {
  test(`opman cost to serve: inspect and reset a scenario at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 950 })
    await page.request.get(base + '/.dev-seed/login', { maxRedirects: 0 })
    await page.goto(base + '/opman')
    const panel = page.getByRole('region', { name: 'Cost to serve' })
    await expect(panel).toBeVisible()
    await expect(panel).toContainText('Traffic sampling is unavailable')
    await panel.locator('summary').click()
    for (const control of await panel.locator('summary, input').all()) {
      await expect(control).toBeVisible()
      expect(await control.evaluate(el => el.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44)
    }
    const result = panel.locator('[aria-live]')
    await expect(result).toContainText('$5.40')
    const owners = panel.getByLabel('Active owners')
    await owners.fill('10000')
    await owners.blur()
    await expect(result).toContainText('$45.15')
    await panel.getByRole('button', { name: 'Reset assumptions' }).click()
    await expect(result).toContainText('$5.40')
    await panel.getByRole('button', { name: 'What this card tells you' }).click()
    await expect(panel).toContainText('not metered usage')
    expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  })
}
