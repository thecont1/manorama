import { test, expect } from '@playwright/test'

const base = process.env.GALLERY_URL ?? 'http://localhost:5175'

/** Contrast ratio of each selected node's computed color against the first
 *  non-transparent background up its ancestor chain — the same luminance
 *  math the admin appearance spec uses. */
const contrastOf = (el: HTMLElement, sel: string) => {
  const rgb = (v: string) => v.match(/[\d.]+/g)!.map(Number)
  const lum = (ch: number[]) => ch.slice(0, 3).map(c => { const s = c / 255; return s <= .04045 ? s / 12.92 : ((s + .055) / 1.055) ** 2.4 }).reduce((n, c, i) => n + c * [.2126, .7152, .0722][i], 0)
  const bgOf = (n: HTMLElement): number[] => { let e: HTMLElement | null = n; while (e) { const b = rgb(getComputedStyle(e).backgroundColor); if ((b[3] ?? 1) > 0) return b; e = e.parentElement } return [0, 0, 0, 1] }
  return [...el.querySelectorAll<HTMLElement>(sel)].map(n => {
    const c = rgb(getComputedStyle(n).color); const a = c[3] ?? 1
    const bg = bgOf(n); const bgl = lum(bg)
    const fg = lum(c.slice(0, 3).map((v, i) => v * a + bg[i] * (1 - a)))
    return { text: n.textContent?.slice(0, 28), ratio: (Math.max(fg, bgl) + .05) / (Math.min(fg, bgl) + .05) }
  })
}

test('light mode: owner screens and the dark gallery stay readable', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  try {
    await expect.poll(async () => {
      const login = await context.request.get(`${base}/.dev-seed/login`, { maxRedirects: 0, timeout: 15_000 })
      return login.status()
    }, { timeout: 35_000, intervals: [1000, 2000] }).toBe(302)
    const page = await context.newPage()
    const advertising: string[] = []
    page.on('request', request => {
      if (/^\/(api\/)?ads\//.test(new URL(request.url()).pathname)) advertising.push(request.url())
    })
    await page.goto(`${base}/thecontrarian`, { waitUntil: 'domcontentloaded' })
    await expect(page.locator('[data-admin-ready="true"]')).toBeVisible({ timeout: 15_000 })
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    await page.locator('.web-settings').getByRole('radio', { name: 'Light', exact: true }).click()
    await expect(page.locator('html')).toHaveClass(/light/)
    /* The settings pane's back control was renamed to "Back to the
       library" by the committed pane restyle; the old bare 'Back' name
       matches nothing and the click hung until the test timed out. */
    await page.getByRole('button', { name: 'Back to the library', exact: true }).click()
    await expect(page.locator('.web-settings')).toHaveCount(0)

    // Gallery settings sheet: the surface stays readable in Light mode.
    await page.locator('.lib-card-menu').first().click()
    await page.locator('.lib-menu').getByRole('button', { name: 'Gallery settings' }).click()
    const sheet = page.getByRole('dialog', { name: 'Gallery settings' })
    await expect(sheet).toBeVisible()
    const sheetEl = await sheet.elementHandle()
    const ratios = await sheetEl!.evaluate(contrastOf, '.m-sheet-title, .m-actionrow-label, .m-actiongroup-label')
    expect(ratios.length).toBeGreaterThan(0)
    for (const r of ratios) expect(r.ratio).toBeGreaterThanOrEqual(4.5)
    await sheet.getByRole('button', { name: 'Close', exact: true }).click()
    await expect(sheet).toHaveCount(0)

    // The gallery canvas defaults to Dark now, but pin the album to Dark
    // explicitly anyway: the check below is that the *surfaces* keep
    // their own ink when a shell restores html.light globally.
    await page.goto(`${base}/thecontrarian/mixed-album`, { waitUntil: 'domcontentloaded' })
    await page.waitForSelector('.viewer-stage', { timeout: 15_000 })
    await page.evaluate(() => {
      localStorage.setItem('manorama:theme', 'light')
      localStorage.setItem('manorama:view:mixed-album', JSON.stringify({ background: 'dark' }))
      document.documentElement.classList.add('light')
    })
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.waitForSelector('.viewer-stage.bg-dark', { timeout: 15_000 })
    await page.evaluate(() => document.documentElement.classList.add('light'))

    // The end card keeps light ink on a dark canvas, with no ad frames.
    const endCardInk = async () => {
      await expect(page.locator('[data-ad-frame], .account-ad')).toHaveCount(0)
      expect(advertising).toEqual([])
      const color = await page.locator('[data-endcard]').evaluate(e => getComputedStyle(e).color)
      const channels = color.match(/[\d.]+/g)!.map(Number)
      return channels[0] + channels[1] + channels[2]
    }
    expect(await endCardInk()).toBeGreaterThan(600)

    // The Light canvas is its own display choice (manorama:view:<slug>) — the
    // card surfaces ride it, so their copy must flip to dark ink.
    await page.evaluate(() => { localStorage.setItem('manorama:view:mixed-album', JSON.stringify({ background: 'light' })) })
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.waitForSelector('.viewer-stage.bg-light', { timeout: 15_000 })
    expect(await endCardInk()).toBeLessThan(120)
    await page.evaluate(() => { localStorage.removeItem('manorama:view:mixed-album') })

    // Chrome auto-hides after 3s; tap the stage until the pill appears.
    const reveal = async (name: RegExp) => {
      const btn = page.getByRole('button', { name }).first()
      for (let i = 0; i < 4 && !(await btn.isVisible().catch(() => false)); i++) {
        await page.mouse.click(720, 450)
        await page.waitForTimeout(500)
      }
      await btn.click()
    }
    for (const { name, sel } of [
      /* The viewer chrome pill carries the accessible name
         'Gallery Settings' since the committed chrome relabel; the bare
         /^Settings/i never matched and the reveal loop timed out. */
      { name: /^gallery settings$/i, sel: '.m-sheet-label, .m-sheet-title, .m-sheet-hint, .m-segmented-option, .m-quiet-copy, kbd' },
      { name: /^Info/i, sel: '.m-sheet-label, .m-sheet-title, .m-info-row dt, .m-info-row dd, .m-quiet-copy' },
    ]) {
      await reveal(name)
      const sheet = page.locator('.m-sheet')
      await expect(sheet).toBeVisible()
      const samples = await sheet.evaluate(contrastOf as never, sel)
      for (const sample of samples) expect(sample.ratio, `${name} sheet ${sample.text}`).toBeGreaterThanOrEqual(4.5)
      await sheet.getByRole('button', { name: 'Close', exact: true }).click()
      await expect(sheet).toHaveCount(0)
    }
  } finally { await context.close() }
})
