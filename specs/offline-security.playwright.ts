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
  await page.goto(`${base}/offline-security-harness.html?theme=${theme}`)
  await expect(page.getByRole('dialog', { name: 'Change Library password', exact: true })).toBeVisible()
  return external
}

const harnessCalls = async (page: Page) =>
  page.evaluate(() => (window as unknown as {
    __offlineSecurityHarness: { proofs: string[]; changes: unknown[]; resets: unknown[]; ceremonies: string[] }
  }).__offlineSecurityHarness)

const fillChange = async (page: Page, current: string, next: string, repeat = next) => {
  await page.getByLabel('Current Library password', { exact: true }).fill(current)
  await page.getByLabel('New Library password', { exact: true }).fill(next)
  await page.getByLabel('Repeat new Library password', { exact: true }).fill(repeat)
  // The controlled inputs batch their state through the renderer: a click
  // in the same frame as the last fill can submit the PREVIOUS render's
  // state — the race a human can never produce, since keystrokes settle
  // long before the hand reaches the button. Two animation frames let the
  // batched render land so the assertion measures the product, not the
  // event loop.
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
}

for (const engine of ['chromium', 'webkit'] as const) {
  test.describe(engine, () => {
    test.use({ engine })

    for (const theme of ['dark', 'light'] as const) {
      test(`change form is accessible and offline-quiet (${theme})`, async ({ page }, testInfo) => {
        const external = await openHarness(page, theme)
        expect((await new AxeBuilder({ page }).include('[role="dialog"]').analyze()).violations).toEqual([])
        await page.screenshot({ path: testInfo.outputPath(`security-change-${theme}.png`), animations: 'disabled' })

        // Validation happens before any network or native work: a short
        // new password errors out with zero fixture calls.
        await fillChange(page, 'correct horse battery', 'abcde')
        await page.getByRole('button', { name: 'Change password', exact: true }).click()
        await expect(page.getByText('Use at least 6 characters.', { exact: true })).toBeVisible()
        expect(await harnessCalls(page)).toEqual({ proofs: [], changes: [], resets: [], ceremonies: [] })
        expect(external).toEqual([])
      })

      test(`a repeated-password mismatch validates before any work (${theme})`, async ({ page }) => {
        await openHarness(page, theme)
        await fillChange(page, 'correct horse battery', 'a fresh library password', 'a different one entirely')
        await page.getByRole('button', { name: 'Change password', exact: true }).click()
        await expect(page.getByText('The repeated password does not match the Library password.', { exact: true })).toBeVisible()
        expect(await harnessCalls(page)).toEqual({ proofs: [], changes: [], resets: [], ceremonies: [] })
      })

      test(`a wrong current password rotates nothing (${theme})`, async ({ page }) => {
        await openHarness(page, theme)
        await fillChange(page, 'the wrong current password', 'a fresh library password')
        await page.getByRole('button', { name: 'Change password', exact: true }).click()
        await expect(page.getByText('The current Library password does not match.', { exact: true })).toBeVisible()
        // The sign-in is proved exactly once, the native verifier answers
        // the wrong password exactly once, and the sheet stays open.
        const calls = await harnessCalls(page)
        expect(calls.proofs.length).toBe(1)
        expect(calls.changes.length).toBe(1)
        await expect(page.getByRole('dialog', { name: 'Change Library password', exact: true })).toBeVisible()
      })

      test(`the correct current password completes the rotation (${theme})`, async ({ page }) => {
        const external = await openHarness(page, theme)
        await fillChange(page, 'correct horse battery', 'a fresh library password')
        await page.getByRole('button', { name: 'Change password', exact: true }).click()
        await expect(page.getByRole('heading', { name: 'The Library password was changed.', exact: true })).toBeVisible()
        expect((await harnessCalls(page)).changes.length).toBe(1)
        expect(external).toEqual([])
      })

      test(`reset rides the ceremony and stays accessible (${theme})`, async ({ page }, testInfo) => {
        const external = await openHarness(page, theme)
        await page.getByRole('button', { name: 'Forgot the current password?', exact: true }).click()
        await expect(page.getByRole('dialog', { name: 'Reset Library password', exact: true })).toBeVisible()
        expect((await new AxeBuilder({ page }).include('[role="dialog"]').analyze()).violations).toEqual([])
        await page.screenshot({ path: testInfo.outputPath(`security-reset-explain-${theme}.png`), animations: 'disabled' })

        // The fixture ceremony completes immediately; the sheet still walks
        // the real step machine — proof of the ceremony token, entitlement,
        // then the password step.
        await page.getByRole('button', { name: /Continue with/ }).first().click()
        await expect(page.getByLabel('Library password', { exact: true })).toBeVisible()
        expect((await new AxeBuilder({ page }).include('[role="dialog"]').analyze()).violations).toEqual([])
        await page.screenshot({ path: testInfo.outputPath(`security-reset-password-${theme}.png`), animations: 'disabled' })
        expect((await harnessCalls(page)).ceremonies.length).toBe(1)

        await page.getByLabel('Library password', { exact: true }).fill('a replacement library password')
        await page.getByLabel('Repeat Library password', { exact: true }).fill('a replacement library password')
        await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))
        await page.getByRole('button', { name: 'Reset the Library password', exact: true }).click()
        await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
        const calls = await harnessCalls(page)
        expect(calls.resets.length).toBe(1)
        // The reset commit proves the ORIGINAL Library session token, never
        // the proof-only ceremony token — the ordering the plan requires.
        const tokens = await page.evaluate(() => (window as unknown as {
          __offlineSecurityTokens: { session: string; ceremony: string }
        }).__offlineSecurityTokens)
        expect(tokens.session).not.toBe(tokens.ceremony)
        expect(calls.proofs.length).toBeGreaterThan(0)
        // The ceremony token may appear among the earlier proofs — the sheet
        // verifies it once to bind the entitlement — but the commit proof,
        // the last one, is the original session token and never it.
        expect(calls.proofs[calls.proofs.length - 1]).toBe(tokens.session)
        expect(calls.proofs[calls.proofs.length - 1]).not.toBe(tokens.ceremony)
        expect(external).toEqual([])
      })
    }
  })
}
