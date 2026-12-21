import { expect, test } from '@playwright/test'
import { bridgePayload, installBridge } from './desktop-admin-fixture'

const base = process.env.DESKTOP_URL ?? 'http://localhost:5175'
for (const inventory of ['protected', 'repair', 'unavailable'] as const) {
  test('Library preflight stays local: ' + inventory, async ({ page }) => {
    const external: string[] = []
    await page.addInitScript(installBridge, { ...bridgePayload, inventory })
    await page.route('**/*', route => {
      const url = new URL(route.request().url())
      if (url.origin === new URL(base).origin) return route.continue()
      external.push(url.origin)
      return route.abort()
    })
    await page.goto(base)
    await expect(page.getByRole('alert')).toContainText(
      inventory === 'unavailable' ? 'Secure storage is unavailable' : 'Library protection needs repair')
    await expect(page.locator('[data-gallery-card], .admin-page, video')).toHaveCount(0)
    if (inventory === 'unavailable') {
      await page.keyboard.press('Tab')
      await expect(page.getByRole('button', { name: 'Continue online' })).toBeFocused()
    }
    expect(external).toEqual([])
  })
}
