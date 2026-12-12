/// <reference types="node" />
import { expect, test } from '@playwright/test'

// The viewer's privacy promise, pinned: opening a public gallery — and
// reaching its end card — must not produce a single tracking request.
// No beacon, no analytics ping, no attribution write, no cookie. The
// only new thing on the page is a plain <a> on the end card; this spec
// proves the request list is exactly what it was before the revamp.
//
// Env: GALLERY_URL (default http://localhost:8787), GALLERY_OWNER,
// GALLERY_SLUG — same seeded dev server the qa matrix uses.

const BASE = process.env.GALLERY_URL ?? 'http://localhost:8787'
const OWNER = process.env.GALLERY_OWNER ?? 'thecontrarian'
const SLUG = process.env.GALLERY_SLUG ?? 'dev-dropbox'
const GALLERY = `${BASE}/${OWNER}/${SLUG}`

// Anything that would constitute viewer instrumentation: beacons,
// analytics, the owner-event ping, attribution writes, and the
// attribution cookie itself on a viewer response.
const FORBIDDEN = [
  /\/api\/account\/events/,
  /\/api\/track/,
  /\/api\/analytics/,
  /\/api\/beacon/,
  /[?&](via|o|utm_campaign|ref|campaign)=/,
]

test.beforeEach(async ({ request }) => {
  const reset = await request.post(`${BASE}/.dev-seed/reset`)
  expect(reset.status(), 'dev seed reset — is this `bun run dev`?').toBe(204)
})

test('a visitor session emits no tracking requests and the end card carries only a plain link', async ({ page }) => {
  const requests: string[] = []
  const cookies: string[] = []
  const headerReads: Promise<void>[] = []
  page.on('request', (req) => requests.push(req.url()))
  page.on('response', (res) => {
    // Response.headers() drops cookie headers in current Playwright — the
    // complete-header array is the only honest read for this assertion.
    // headersArray() is async: the reads are collected and awaited before
    // the cookie assertion, or the check quietly never runs at all.
    headerReads.push(
      res.headersArray().then((headers) => {
        const setCookie = headers.filter((h) => h.name.toLowerCase() === 'set-cookie').map((h) => h.value).join('\n')
        if (/manorama_attr/.test(setCookie)) cookies.push(`${res.url()} -> ${setCookie}`)
      }).catch(() => {}),
    )
  })

  await page.goto(GALLERY, { waitUntil: 'domcontentloaded' })
  const curtain = page.locator('[data-curtain]')
  await expect(curtain).toBeVisible()
  await curtain.click()
  await expect(curtain).toBeHidden()

  // Walk the strip to the end so every lazy surface has mounted.
  for (let i = 0; i < 40; i += 1) {
    await page.keyboard.press('ArrowRight')
  }
  await page.waitForTimeout(500)
  await Promise.all(headerReads)

  const offenders = requests.filter((url) => FORBIDDEN.some((re) => re.test(url)))
  expect(offenders, `viewer emitted tracking requests: ${offenders.join(', ')}`).toEqual([])
  expect(cookies, `viewer responses set the attribution cookie: ${cookies.join(', ')}`).toEqual([])

  // The end card's CTA is a plain anchor carrying the attribution params —
  // nothing is sent until the visitor chooses to follow it.
  const cta = page.locator('a.endcap-cta')
  await expect(cta).toHaveCount(1)
  await expect(cta).toHaveAttribute('href', `/?via=gallery&o=${OWNER}`)
  await expect(cta).toHaveText('Make your own')
})
