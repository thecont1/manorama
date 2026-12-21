import AxeBuilder from '@axe-core/playwright'
import { expect, test as baseTest, type BrowserType, type Page } from '@playwright/test'

const test = baseTest.extend<{ engine: 'chromium' | 'webkit' }>({
  engine: ['chromium', { option: true }],
  page: async ({ playwright, engine }, use) => {
    const browser = await (playwright[engine] as BrowserType).launch()
    const context = await browser.newContext({ viewport: { width: 1280, height: 840 } })
    try { await use(await context.newPage()) } finally { await browser.close() }
  },
})

const base = process.env.DESKTOP_URL ?? 'http://localhost:5175'
const candidatesFirstId = '1c470ee2-4f31-4e1d-94c7-37f8d7cf70cc'
const localOrigin = new URL(base).origin

const watchExternal = async (page: Page) => {
  const external: string[] = []
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url())
    if (url.origin === localOrigin) return route.continue()
    external.push(route.request().url())
    return route.abort()
  })
  return external
}

const openHarness = async (page: Page, theme: 'dark' | 'light') => {
  const external = await watchExternal(page)
  await page.goto(`${base}/offline-enrollment-harness.html?theme=${theme}`)
  await expect(page.getByRole('dialog', { name: 'Set up offline viewing', exact: true })).toBeVisible()
  return external
}

const fillPasswords = async (page: Page, current: string) => {
  await page.getByLabel('Current Hidden galleries password', { exact: true }).fill(current)
  await page.getByLabel('Library password', { exact: true }).fill('correct horse battery')
  await page.getByLabel('Repeat Library password', { exact: true }).fill('correct horse battery')
}

const reachConfirmation = async (page: Page) => {
  await fillPasswords(page, 'correct current password')
  await page.getByRole('button', { name: 'Set up offline viewing', exact: true }).click()
  await expect(page.getByText('Choose local galleries to include', { exact: true })).toBeVisible()
}

for (const engine of ['chromium', 'webkit'] as const) {
  test.describe(engine, () => {
    test.use({ engine })

    for (const theme of ['dark', 'light'] as const) {
      test(`password and explicit local-gallery confirmation are accessible (${theme})`, async ({ page }, testInfo) => {
        const external = await openHarness(page, theme)
        await expect(page.getByRole('heading', { name: 'Set up offline viewing', exact: true })).toBeFocused()
        const hiddenTitle = page.getByText('Hidden family album', { exact: true })
        await expect(hiddenTitle).toHaveCount(0)
        expect((await new AxeBuilder({ page }).include('[role="dialog"]').analyze()).violations).toEqual([])
        await page.screenshot({ path: testInfo.outputPath(`enrollment-password-${theme}.png`), animations: 'disabled' })

        await fillPasswords(page, 'wrong current password')
        await page.getByRole('button', { name: 'Set up offline viewing', exact: true }).click()
        const legacy = page.getByLabel('Current Hidden galleries password', { exact: true })
        await expect(page.getByRole('alert')).toContainText('does not match')
        await expect(legacy).toBeFocused()
        await expect(legacy).toHaveAttribute('aria-invalid', 'true')
        await expect(hiddenTitle).toHaveCount(0)

        await fillPasswords(page, 'correct current password')
        await page.getByRole('button', { name: 'Set up offline viewing', exact: true }).click()
        await expect(hiddenTitle).toBeVisible()
        await expect(page.getByText('/Users/', { exact: false })).toHaveCount(0)
        const first = page.getByRole('checkbox', { name: /Hidden family album/ })
        const second = page.getByRole('checkbox', { name: /Monsoon card import/ })
        await expect(first).toBeFocused()
        expect((await new AxeBuilder({ page }).include('[role="dialog"]').analyze()).violations).toEqual([])
        await page.screenshot({ path: testInfo.outputPath(`enrollment-confirmation-${theme}.png`), animations: 'disabled' })

        await first.press(' ')
        await expect(first).toBeChecked()
        await first.press(engine === 'webkit' ? 'Alt+Tab' : 'Tab')
        await expect(second).toBeFocused()
        await page.getByRole('button', { name: 'Include selected gallery and continue', exact: true }).click()
        await expect(page.getByRole('heading', { name: 'Offline viewing is set up.', exact: true })).toBeVisible()
        const calls = await page.evaluate(() => (window as unknown as {
          __offlineEnrollmentHarness: { confirmations: unknown[]; enrollments: Array<{ rows: Array<{ id: string; kind: string }> }> }
        }).__offlineEnrollmentHarness)
        expect(calls.confirmations).toEqual([null, { confirmedIds: [candidatesFirstId], complete: true }])
        expect(calls.enrollments).toHaveLength(1)
        expect(calls.enrollments[0]!.rows.map((row) => [row.id, row.kind])).toEqual([[candidatesFirstId, 'local']])
        expect(external).toEqual([])
      })
    }
  })
}

test('confirmation remains reachable without horizontal overflow at a short narrow size', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 430 })
  await openHarness(page, 'dark')
  await reachConfirmation(page)
  await expect.poll(() => page.evaluate(() => {
    const sheet = document.querySelector('.m-sheet')
    return sheet instanceof HTMLElement && sheet.scrollWidth <= sheet.clientWidth + 1
  })).toBe(true)
  for (const name of ['Continue without them', 'Back', 'Cancel'] as const) {
    const button = page.getByRole('button', { name, exact: true })
    await button.evaluate((element) => element.scrollIntoView({ block: 'center' }))
    await expect.poll(() => button.evaluate((element) => {
      const body = element.closest('.m-sheet-body')
      if (!(body instanceof HTMLElement)) return false
      const rect = element.getBoundingClientRect()
      const clip = body.getBoundingClientRect()
      return rect.top >= clip.top - 1 && rect.bottom <= clip.bottom + 1
    })).toBe(true)
  }
  await page.screenshot({ path: testInfo.outputPath('offline-enrollment-confirmation-short.png'), animations: 'disabled' })
})
