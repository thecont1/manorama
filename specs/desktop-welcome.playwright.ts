import { expect, test } from '@playwright/test'
import { blockProductionApi, bridgePayload, installBridge } from './desktop-admin-fixture'

const base = process.env.DESKTOP_URL ?? 'http://localhost:5175'

for (const mac of [true, false]) test(`welcome centres both columns on ${mac ? 'macOS' : 'Tauri'}`, async ({ page }) => {
  await page.addInitScript(installBridge, { ...bridgePayload, session: '' })
  if (mac) await page.addInitScript(() => { document.addEventListener('readystatechange', () => { document.documentElement.dataset.macosShell = '1' }, { once: true }) })
  await blockProductionApi(page)
  await page.goto(base)
  const actions = page.locator('.desktop-welcome .desktop-signin')
  await expect(actions.locator(mac ? '.desktop-signin-button' : '.desktop-signin-icon')).toHaveCount(3)
  // The Vite development server adds a manual deep-link form in a third
  // row. Verify it works as a fallback, then measure the packaged surface.
  const fallback = page.locator('.desktop-welcome .desktop-paste')
  if (await fallback.count()) {
    await expect(fallback.getByRole('textbox')).toBeEditable()
    await fallback.evaluate(el => { el.style.display = 'none' })
  }
  await page.evaluate(() => document.fonts.ready)
  for (const [width, height] of [[760, 520], [1440, 900], [2560, 1440]]) {
    await page.setViewportSize({ width, height })
    const logo = await page.locator('.desktop-welcome-header img').boundingBox()
    const footer = await page.locator('.desktop-welcome .site-footer').boundingBox()
    const buttons = await actions.boundingBox()
    expect(Math.abs((logo!.y + footer!.y + footer!.height) / 2 - height / 2), JSON.stringify({ width, logo, footer, buttons })).toBeLessThan(2)
    expect(Math.abs(buttons!.y + buttons!.height / 2 - height / 2)).toBeLessThan(2)
    expect(Math.abs(buttons!.x + buttons!.width / 2 - width * 0.75)).toBeLessThan(2)
    expect(footer!.x + footer!.width).toBeLessThan(width / 2)
  }
})
