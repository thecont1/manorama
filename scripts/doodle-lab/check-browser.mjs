import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { chromium, webkit } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'

const base = process.env.DOODLE_LAB_URL || 'http://127.0.0.1:5191'
const results = []
for (const [engine, driver] of [['chromium', chromium], ['webkit', webkit]]) {
  const browser = await driver.launch({ headless: true })
  try {
    for (const viewport of [{ width: 320, height: 812 }, { width: 375, height: 812 }, { width: 1440, height: 900 }, { width: 2560, height: 1440 }]) {
      const context = await browser.newContext({ viewport, reducedMotion: 'reduce' })
      const page = await context.newPage()
      const errors = []
      page.on('pageerror', error => errors.push(error.message))
      await page.goto(base)
      await page.locator('#statistics').filter({ hasText: 'illustrations' }).waitFor()
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
      for (const direction of ['original', 'field-notes', 'woven']) {
        await page.locator(`[name=direction][value="${direction}"]`).check()
        for (const palette of ['dark', 'light']) {
          await page.locator('#palette').selectOption(palette)
          for (const scale of ['0.5', '0.75', '1', '1.25']) {
            await page.locator('#scale').selectOption(scale)
            const art = await page.locator('.art').first().evaluate(async element => {
              const style = getComputedStyle(element)
              const image = new Image()
              image.src = style.backgroundImage.slice(5, -2)
              await image.decode()
              return { backgroundSize: style.backgroundSize, width: image.naturalWidth, height: image.naturalHeight }
            })
            const size = direction === 'original' ? 512 : 1024
            assert.equal(art.width, size)
            assert.equal(art.height, size)
            assert.equal(art.backgroundSize, `${size * Number(scale)}px ${size * Number(scale)}px`)
            assert.equal(await page.locator('#png').isVisible(), direction !== 'original')
          }
        }
      }
      await page.locator('#compare').check()
      assert.equal(await page.locator('.comparison').isVisible(), true)
      await page.locator('#edges').check()
      assert.equal(await page.locator('.boundaries').isVisible(), true)
      await page.locator('#edges').uncheck()
      await page.locator('#compare').uncheck()
      await page.locator('#palette').selectOption('dark')
      const audit = await new AxeBuilder({ page }).analyze()
      assert.deepEqual(audit.violations.map(violation => ({ id: violation.id, impact: violation.impact })), [])
      await page.locator('summary').click()
      assert.ok(await page.locator('.atlas figure').count() >= 45)
      await page.locator('summary').click()
      await page.goto('about:blank')
      await page.goto(base)
      // macOS WebKit uses Option-Tab to include links when system full keyboard access is off.
      await page.keyboard.press(engine === 'webkit' && process.platform === 'darwin' ? 'Alt+Tab' : 'Tab')
      assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Skip to pattern')
      await page.keyboard.press('Enter')
      assert.equal(await page.evaluate(() => document.activeElement.id), 'study')
      await page.locator('[name=direction][value="woven"]').focus()
      await page.keyboard.press('ArrowLeft')
      assert.equal(await page.locator('[name=direction]:checked').inputValue(), 'field-notes')
      assert.deepEqual(errors, [])
      results.push({ engine, viewport, status: 'passed', directionPaletteScaleCases: 24, axeViolations: 0 })
      console.log(`${engine} ${viewport.width}×${viewport.height}: controls, 24 texture combinations, keyboard, and axe passed`)
      await context.close()
    }
  } finally {
    await browser.close()
  }
}
await writeFile(new URL('../../outputs/doodle-lab/browser-checks.json', import.meta.url), JSON.stringify(results, null, 2) + '\n')
