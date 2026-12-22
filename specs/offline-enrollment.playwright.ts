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

const openHarness = async (page: Page, theme: 'dark' | 'light', extra = '') => {
  const external = await watchExternal(page)
  await page.goto(`${base}/offline-enrollment-harness.html?theme=${theme}${extra}`)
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
        // The result is a focused persistent summary before Done exists as
        // the way out — keyboard and screen-reader users land on it first.
        const completion = page.getByText('Offline viewing is set up for one saved gallery', { exact: false })
        await expect(completion).toBeVisible()
        await expect(page.locator('[role="status"][aria-live="polite"]')).toBeFocused()
        expect((await new AxeBuilder({ page }).include('[role="dialog"]').analyze()).violations).toEqual([])
        await page.getByRole('button', { name: 'Done', exact: true }).click()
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

test('a zero outcome commits nothing and its completion is focused and actionable', async ({ page }) => {
  await openHarness(page, 'dark', '&outcome=zero')
  await fillPasswords(page, 'correct current password')
  await page.getByRole('button', { name: 'Set up offline viewing', exact: true }).click()
  await expect(page.getByText('No saved galleries are ready for offline viewing right now', { exact: false })).toBeVisible()
  await expect(page.getByText('Add or repair a saved copy', { exact: false })).toBeVisible()
  await expect(page.locator('[role="status"][aria-live="polite"]')).toBeFocused()
  expect((await new AxeBuilder({ page }).include('[role="dialog"]').analyze()).violations).toEqual([])
  // Nothing enrolled: Done is the only way out, and Escape is the same
  // dismissal — the harness completion page proves the callback ran.
  const calls = await page.evaluate(() => (window as unknown as {
    __offlineEnrollmentHarness: { enrollments: unknown[] }
  }).__offlineEnrollmentHarness)
  expect(calls.enrollments).toEqual([])
  await page.keyboard.press('Escape')
  await expect(page.getByRole('heading', { name: 'Offline viewing was not set up.', exact: true })).toBeVisible()
})

test('a partial outcome names every exclusion reason in human terms before Done', async ({ page }) => {
  await openHarness(page, 'light', '&outcome=partial')
  await fillPasswords(page, 'correct current password')
  await page.getByRole('button', { name: 'Set up offline viewing', exact: true }).click()
  const status = page.locator('[role="status"][aria-live="polite"]')
  // The summary is one joined sentence per reason inside a single status
  // region — assertions match substrings of that text, never exact nodes.
  await expect(status).toContainText('Offline viewing is set up for one saved gallery')
  await expect(status).toContainText('One gallery is not saved on this device')
  await expect(status).toContainText('One gallery needs updating')
  await expect(status).toContainText('One gallery has no visible photographs')
  await expect(status).toContainText('One gallery could not be verified')
  await expect(status).toBeFocused()
  expect((await new AxeBuilder({ page }).include('[role="dialog"]').analyze()).violations).toEqual([])
  // Backdrop-style dismissal through Escape follows the Done path here too.
  await page.keyboard.press('Escape')
  await expect(page.getByRole('heading', { name: 'Offline viewing is set up.', exact: true })).toBeVisible()
})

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
