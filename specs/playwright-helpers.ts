import { expect, type Page } from '@playwright/test'

/** Lifts the opening curtain through the island, not the pre-hydration boot
 *  script: a click landing before hydration is answered by curtain-boot,
 *  which dissolves the veil without the island's word fade or entered
 *  state, so later chrome and opacity assertions race a page that never
 *  entered. Waits for the island to be live first; no curtain, nothing to do. */
export const liftCurtain = async (page: Page) => {
  const curtain = page.locator('[data-curtain]')
  if ((await curtain.count()) === 0) return
  await expect(curtain).toBeVisible()
  await expect(page.locator('[component-name="/app/islands/Viewer.tsx"]')).toHaveAttribute('data-hono-live', '')
  await curtain.click()
  await expect(curtain).toBeHidden()
}

/** Summons the temporary viewer chrome the way visitors do — a stage
 *  tap — falling back to the skip button when the tap can't land
 *  (e.g. the stage is covered by an overlay the test opened). Waits for
 *  the bottom bar to report visible so callers can click straight on. */
export const showChrome = async (page: Page) => {
  const bottom = page.locator('[data-chrome-bottom]')
  if ((await bottom.count()) === 0 || !(await bottom.evaluate((el) => el.classList.contains('is-visible')).catch(() => false))) {
    const stage = page.locator('.viewer-stage')
    const box = await stage.boundingBox().catch(() => null)
    if (box) await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
  }
  if (!(await bottom.evaluate((el) => el.classList.contains('is-visible')).catch(() => false))) {
    await page.locator('.m-chrome-skip').evaluate((el: HTMLElement) => el.click())
  }
  await expect(bottom).toHaveClass(/is-visible/, { timeout: 10000 })
}
