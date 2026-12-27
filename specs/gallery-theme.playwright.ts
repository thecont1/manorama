// A gallery with no Canvas of its own follows the app's Light or Dark; a
// Canvas chosen in the gallery wins. Either way the viewer's floating
// controls stay readable, including over photographs as far from their own
// fill as a photograph can be.
import { test, expect, type Page } from '@playwright/test'
import { fileURLToPath } from 'node:url'

const BASE = process.env.GALLERY_URL ?? 'http://localhost:8787'
const GLASS_CSS = fileURLToPath(new URL('../app/styles/glass.css', import.meta.url))
const SHOTS = process.env.GALLERY_THEME_SHOTS

type Ground = 'light' | 'dark'

const enter = async (page: Page, { theme, canvas, shell }: { theme: Ground | null; canvas: Ground | null; shell: string | null }) => {
  await page.addInitScript(({ theme, canvas, shell }) => {
    if (theme) localStorage.setItem('manorama:theme', theme)
    localStorage.setItem('manorama:view:mixed-album', JSON.stringify({ ...(canvas ? { background: canvas } : {}) }))
    new MutationObserver((_, observer) => {
      if (!document.documentElement) return
      if (shell) document.documentElement.setAttribute(shell, '1')
      observer.disconnect()
    }).observe(document, { childList: true })
  }, { theme, canvas, shell })
  await page.goto(`${BASE}/thecontrarian/mixed-album`, { waitUntil: 'domcontentloaded' })
  if (shell) await page.addStyleTag({ path: GLASS_CSS })
  await expect(page.locator('[component-name="/app/islands/Viewer.tsx"]')).toHaveAttribute('data-hono-live', '')
  // Native and desktop shells carry the theme class; a web gallery page does not.
  if (shell && theme === 'light') await page.evaluate(() => document.documentElement.classList.add('light'))
  await page.locator('[data-curtain]').click()
  await expect(page.locator('[data-curtain]')).toBeHidden()
}

/** Text contrast on the control's own fill, composited over `under`. */
const contrast = (page: Page, selector: string, under: number) => page.locator(selector).evaluateAll((nodes, under) => {
  const parse = (value: string) => value.match(/[\d.]+/g)!.map(Number)
  const over = (top: number[], base: number[]) => base.map((b, i) => top[i] * (top[3] ?? 1) + b * (1 - (top[3] ?? 1)))
  const lum = (c: number[]) => c.map((v) => { const s = v / 255; return s <= .04045 ? s / 12.92 : ((s + .055) / 1.055) ** 2.4 })
    .reduce((sum, v, i) => sum + v * [.2126, .7152, .0722][i], 0)
  return nodes.map((node) => {
    const style = getComputedStyle(node)
    const fill = over(parse(style.backgroundColor), [under, under, under])
    const [a, b] = [lum(fill), lum(over(parse(style.color), fill))]
    return (Math.max(a, b) + .05) / (Math.min(a, b) + .05)
  })
}, under)

for (const [theme, canvas, expected] of [
  ['light', null, 'light'], ['dark', null, 'dark'], [null, null, 'dark'],
  ['light', 'dark', 'dark'], ['dark', 'light', 'light'],
] as const) {
  for (const shell of ['data-android-shell', 'data-macos-shell', null]) {
    test(`app ${theme ?? 'unset'}, canvas ${canvas ?? 'unchosen'}, ${shell ?? 'web'}: ${expected} and readable`, async ({ page }) => {
      await page.emulateMedia({ reducedMotion: 'reduce' })
      await page.setViewportSize(shell === 'data-android-shell' ? { width: 412, height: 860 } : { width: 1200, height: 800 })
      await enter(page, { theme, canvas, shell })
      await expect(page.locator('.viewer-stage')).toHaveClass(new RegExp(`bg-${expected}`))
      const pills = '[data-chrome-bottom] .m-chrome-pill'
      await expect(page.locator(pills)).toHaveCount(3)
      if (SHOTS) {
        await page.waitForTimeout(500)
        await page.screenshot({ path: `${SHOTS}/${theme}-${canvas}-${shell ?? 'web'}.png` })
      }
      // Over their own canvas, every control clears AA.
      const ground = expected === 'light' ? 0xe0 : 0x10
      for (const selector of [pills, '.stage-arrows button']) {
        for (const ratio of await contrast(page, selector, ground)) expect(ratio, selector).toBeGreaterThanOrEqual(4.5)
      }
      // So does the film label, which sits on the canvas itself in strips.
      await expect(page.locator('.viewer-stage .video-chip').first()).toBeAttached()
      if (expected === 'light') {
        for (const ratio of await contrast(page, '.viewer-stage .video-chip', ground)) expect(ratio, 'video label').toBeGreaterThanOrEqual(4.5)
      }
      // The Light controls hold over a black photograph too.
      if (shell && expected === 'light') {
        for (const ratio of await contrast(page, pills, 0)) expect(ratio).toBeGreaterThanOrEqual(4.5)
      }
    })
  }
}
