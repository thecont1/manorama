import type { Page } from '@playwright/test'

export const name = 'blur'

/** Computed backdrop-filter on the glass surfaces, when they are on screen.
 *  A surface that is not mounted reports null — the probe never navigates.
 *  `--open-sheet` opens the Library's Add sheet, reads it, and closes it. */
export const run = async (page: Page, _serial: string, options?: { openSheet?: boolean }) => {
  if (options?.openSheet) {
    const opened = await page.evaluate(() => {
      const button = [...document.querySelectorAll('button')].find((b) => /^Add (Gallery|a gallery)$/.test((b.textContent || '').trim()))
      button?.click()
      return !!button
    })
    if (opened) await page.waitForTimeout(600)
    try { return await read(page, opened) } finally {
      if (opened) await page.evaluate(() => {
        const close = [...document.querySelectorAll('[role=dialog] button')].find((b) => (b.getAttribute('aria-label') || '') === 'Close')
        close?.click()
      })
    }
  }
  return read(page, false)
}

const read = (page: Page, sheetOpened: boolean) => page.evaluate((opened) => {
  const read = (selector: string) => {
    const el = document.querySelector<HTMLElement>(selector)
    if (!el) return null
    const style = getComputedStyle(el)
    return { selector, backdropFilter: style.backdropFilter || style.getPropertyValue('-webkit-backdrop-filter'), visible: !!el.offsetParent || style.position === 'fixed', classes: el.className }
  }
  const surfaces = {
    sheet: read('.m-sheet'),
    sheetScrim: read('.m-sheet-host .m-scrim'),
    chromePill: read('.m-chrome-pill'),
    pickerBar: read('.event-curation-bar') ?? read('.native-global-header'),
    endCard: read('[data-endcard]'),
    libraryTopScrim: read('.native-library-top-scrim'),
  }
  const all = [...document.querySelectorAll<HTMLElement>('*')]
    .filter((el) => { const v = getComputedStyle(el).backdropFilter; return v && v !== 'none' })
    .slice(0, 40)
    .map((el) => ({ tag: el.tagName.toLowerCase(), classes: el.className, backdropFilter: getComputedStyle(el).backdropFilter }))
  return { sheetOpened: opened, surfaces, withBackdropFilter: all, shellAttributes: [...document.documentElement.attributes].map((a) => a.name).filter((n) => n.startsWith('data-')) }
}, sheetOpened)