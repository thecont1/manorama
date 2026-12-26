import { expect, test, type Page } from '@playwright/test'
import { blockProductionApi, bridgePayload, installBridge, PIXEL } from './desktop-admin-fixture'

const nativeUrl = process.env.NATIVE_GALLERY_URL
const desktopUrl = process.env.DESKTOP_URL

const card = (index: number, checked: string | null) => ({
  slug: `fresh-${index}`, title: `Fresh ${index}`, caption: '', date: '', imageCount: 1, readOnly: false, pinnedAt: null, createdAt: null,
  sourceUrl: `https://www.dropbox.com/scl/fo/fixture${index}`, lastSourceCheckAt: checked,
  images: [{ id: `p-${index}`, filename: 'p.gif', src: PIXEL, width: 3, height: 2 }],
})

const finger = async (page: Page, path: { x: number; y: number }[], release = true) => {
  const client = await page.context().newCDPSession(page)
  const lift = () => client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  await client.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [path[0]!] })
  for (const point of path.slice(1)) await client.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [point] })
  if (release) await lift()
  return lift
}
const pull = (distance: number) => Array.from({ length: 13 }, (_, step) => ({ x: 195, y: 260 + distance * step / 12 }))

test.describe('pulling the Library down', () => {
  test.skip(!nativeUrl, 'Requires the native fixture')
  test.use({ viewport: { width: 390, height: 700 }, hasTouch: true, isMobile: true })

  test('refreshes the list and checks every source, and leaves scrolling alone', async ({ page }) => {
    let lists = 0
    let failing = false
    let hold: Promise<void> | null = null
    let count = 40
    const probes: { slug: string; force?: boolean }[] = []
    await page.addInitScript(() => {
      localStorage.setItem('capacitor-storage_manorama.session-token', 'refresh-fixture')
      localStorage.setItem('capacitor-storage_manorama.owner-slug', 'fixture')
    })
    // Checked an hour ago: the daily rule would leave them alone.
    const checked = new Date(Date.now() - 3600_000).toISOString()
    await page.route('**/api/**', async (route) => {
      const { pathname } = new URL(route.request().url())
      const probe = /\/api\/galleries\/([^/]+)\/probe$/.exec(pathname)
      if (probe) {
        probes.push({ slug: probe[1]!, ...route.request().postDataJSON() })
        return route.fulfill({ json: { status: 'unchanged' } })
      }
      if (pathname === '/api/account') return route.fulfill({ json: { ownerSlug: 'fixture', tier: 'free', galleryCount: count } })
      if (pathname === '/api/galleries') {
        lists += 1
        const answer = failing ? 500 : 200
        await hold
        return route.fulfill({ status: answer, json: { galleries: Array.from({ length: count }, (_, index) => card(index, checked)) } })
      }
      return route.fulfill({ json: { galleries: [], devices: [], identities: [] } })
    })
    await page.goto(nativeUrl!, { waitUntil: 'domcontentloaded' })
    const tiles = page.locator('#native-cloud-list > li')
    await expect(tiles).toHaveCount(40)
    const ring = page.locator('[data-refresh-ring]')
    await expect(ring).toBeHidden()
    const settled = lists

    // Let go early and nothing happens.
    await finger(page, pull(60))
    await expect(ring).toBeHidden()
    // A sideways drag is not a pull.
    await finger(page, Array.from({ length: 8 }, (_, step) => ({ x: 300 - step * 20, y: 260 + step * 6 })))
    await expect(ring).toBeHidden()
    expect(lists).toBe(settled)
    expect(probes).toHaveLength(0)

    let release = () => {}
    hold = new Promise((resolve) => { release = resolve })
    count = 41
    const lift = await finger(page, pull(180), false)
    await expect(ring).toHaveAttribute('data-state', 'armed')
    await lift()
    await expect(ring).toHaveAttribute('data-state', 'busy')
    await expect(ring).toHaveText('Refreshing Library')
    release()
    await expect(tiles).toHaveCount(41)
    await expect(ring).toBeHidden()
    await expect.poll(() => probes.length).toBe(41)
    expect(probes.every((probe) => probe.force === true)).toBe(true)
    hold = null

    // A failed refresh says so and keeps what was there.
    failing = true
    await finger(page, pull(180))
    await expect(page.getByText('Your Library could not be refreshed. Try again.')).toBeVisible()
    await expect(tiles).toHaveCount(41)
    await expect(ring).toBeHidden()
    failing = false

    // From anywhere but the top, a downward drag only scrolls.
    // Whichever element carries the Library's scroll is asked, not assumed.
    const top = tiles.first()
    const resting = (await top.boundingBox())!.y
    await tiles.nth(30).scrollIntoViewIfNeeded()
    const scrolled = (await top.boundingBox())!.y
    expect(scrolled).toBeLessThan(resting - 200)
    const before = lists
    await finger(page, pull(180))
    await expect.poll(async () => (await top.boundingBox())!.y).toBeGreaterThan(scrolled)
    await expect(ring).toBeHidden()
    expect(lists).toBe(before)
  })
})

test.describe('the desktop Refresh command', () => {
  test.skip(!desktopUrl, 'Requires the desktop bundle')

  for (const way of ['F5', 'Control+r', 'menu']) test(`${way} refreshes without reloading the page`, async ({ page }) => {
    await blockProductionApi(page)
    await page.addInitScript(installBridge, bridgePayload)
    await page.goto(desktopUrl!, { waitUntil: 'domcontentloaded' })
    await expect(page.locator('.desktop-catalogue .lib-card-title').first()).toBeVisible()
    await page.evaluate(() => { (window as unknown as { samePage: boolean }).samePage = true })
    // The seeded session is asked for its galleries again.
    const asked = page.waitForRequest((request) => new URL(request.url()).pathname === '/api/galleries')
    if (way === 'menu') await page.evaluate(() => (window as unknown as { __manoramaRefresh(): void }).__manoramaRefresh())
    else await page.keyboard.press(way)
    await asked
    await expect(page.locator('[data-refresh-ring]')).toBeHidden()
    expect(await page.evaluate(() => (window as unknown as { samePage?: boolean }).samePage)).toBe(true)
  })
})
