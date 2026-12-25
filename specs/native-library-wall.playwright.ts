import { expect, test, type Page } from '@playwright/test'

const origin = process.env.NATIVE_GALLERY_URL
const device = {
  id: '87654321-4321-4321-4321-ba0987654321', kind: 'mac', ordinal: 1, colour: 0,
  firstSeenAt: '2026-10-01T00:00:00.000Z', lastSeenAt: '2026-10-02T00:00:00.000Z',
}

async function openWall(page: Page, count: number, tier: 'free' | 'pro', encrypted = false) {
  const galleries = Array.from({ length: count }, (_, index) => ({
    slug: 'study-' + index, title: index === 1 ? 'Unbroken'.repeat(12) : 'Study ' + index,
    imageCount: 1, caption: '', date: '', pinnedAt: null, readOnly: false,
    // The manifest describes the original. Only the decoded rendition can
    // tell us the pixel ceiling, and every slot must exist before it arrives.
    images: index === 3 ? [] : [{
      id: 'photo-' + index, filename: index + '.jpg', width: 3000, height: 2000,
      src: encrypted ? '' : origin + '/wall-fixture/' + index, alt: '', c2pa: false, placeholder: '',
      ...(encrypted ? { media: { kind: 'encrypted', provider: 'mega', sourceKind: 'folder', sourceId: 'fixture', nodeId: 'photo' } } : {}),
    }],
  }))
  await page.addInitScript(plan => {
    Object.assign(window, { __demoBilling: { tier: plan, isPro: plan === 'pro' } })
    localStorage.setItem('capacitor-storage_manorama.session-token', JSON.stringify('wall-fixture'))
    localStorage.setItem('capacitor-storage_manorama.owner-slug', JSON.stringify('fixture'))
  }, tier)
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname
    if (path === '/api/account') return route.fulfill({ json: { ownerSlug: 'fixture', tier, galleryCount: count + 1 } })
    if (path === '/api/galleries') return route.fulfill({ json: { galleries } })
    if (path === '/api/device-galleries') return route.fulfill({ json: { galleries: [{
      id: 'abcdefab-1234-1234-1234-1234567890ab', title: 'Field card', deviceId: device.id,
      sourceKind: 'card', itemCount: 9, updatedAt: device.lastSeenAt,
    }] } })
    return route.fulfill({ json: { devices: [device], identities: [] } })
  })
  await page.goto(origin!, { waitUntil: 'domcontentloaded' })
  const tiles = page.locator('#native-cloud-list > li')
  await expect(tiles).toHaveCount(count)
  await page.evaluate(() => document.fonts.ready)
  return tiles
}

test.describe('phone Library wall', () => {
  test.skip(!origin, 'Requires the native fixture')
  test.use({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 })

  test('locked galleries centre smaller drawings on coloured squares without a broken image or label', async ({ page }) => {
    const tiles = await openWall(page, 3, 'free', true)
    await expect(page.locator('.native-library-layout')).toHaveCSS('background-image', /app-canvas-/)
    await expect(tiles.locator('.native-cover-doodle')).toHaveCount(3)
    await expect(tiles.locator('.native-cover-note')).toHaveCount(0)
    const sizes = await tiles.locator('.native-cover-doodle').evaluateAll(nodes => nodes.map(node => {
      const svg = node as SVGSVGElement
      const box = svg.getBBox()
      const scale = svg.getScreenCTM()!.a
      const stroke = parseFloat(getComputedStyle(svg).strokeWidth)
      const slot = svg.closest('.native-library-cover-slot')!.getBoundingClientRect()
      const paper = svg.parentElement!.getBoundingClientRect()
      const art = svg.getBoundingClientRect()
      return { drawn: (Math.max(box.width, box.height) + stroke) * scale, edge: slot.width,
        colour: getComputedStyle(svg.parentElement!).backgroundColor,
        paper: [paper.width, paper.height],
        dx: art.x + art.width / 2 - slot.x - slot.width / 2,
        dy: art.y + art.height / 2 - slot.y - slot.height / 2,
        border: getComputedStyle(svg.parentElement!).borderWidth }
    }))
    for (const { drawn, edge, border, colour, paper, dx, dy } of sizes) {
      expect(Math.abs(drawn - edge * .6)).toBeLessThan(1)
      expect(colour).toMatch(/^rgb\(/)
      expect(paper).toEqual([edge, edge])
      expect(Math.abs(dx)).toBeLessThan(1)
      expect(Math.abs(dy)).toBeLessThan(1)
      expect(border).toBe('0px')
    }
  })

  test('delayed covers stay inside fixed slots and actions never open the gallery', async ({ page }) => {
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    await page.route('**/wall-fixture/**', async route => {
      await pending
      const index = Number(route.request().url().split('/').pop())
      const [width, height] = [[60, 40], [500, 1600], [2400, 240]][index % 3]!
      await route.fulfill({ contentType: 'image/svg+xml',
        body: `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="#333"/></svg>` })
    })
    const tiles = await openWall(page, 7, 'free')
    const geometry = () => tiles.evaluateAll(items => items.map(item => item.getBoundingClientRect().toJSON()))
    const before = await geometry()
    release()
    await expect.poll(() => tiles.first().locator('img').evaluateAll(nodes => (nodes[0] as HTMLImageElement)?.naturalWidth)).toBe(60)
    await expect.poll(() => tiles.first().locator('img').evaluate(img => img.getBoundingClientRect().width)).toBeLessThanOrEqual(30)
    expect(await geometry()).toEqual(before)
    expect(before[0].x).toBe(0)
    expect(before[0].width).toBeCloseTo(194, 0)
    expect(before[1].right).toBeCloseTo(390, 0)
    expect(before[2].top).toBeCloseTo(before[0].bottom + 2, 0)
    expect(before[6].width).toBeCloseTo(before[0].width, 0)
    await expect(tiles.nth(3)).toContainText('No preview')
    const mirror = page.locator('#native-local-list .lib-device-card')
    await expect(mirror).toHaveCount(1)
    await expect(mirror.locator('.lib-device-open')).toHaveCount(0)
    const local = (await mirror.boundingBox())!
    expect(local.width).toBeCloseTo(before[0].width, 0)
    expect(local.height).toBeCloseTo(before[0].height, 0)
    const trigger = tiles.first().getByRole('button', { name: 'Study 0 actions' })
    await trigger.focus()
    await page.keyboard.press('Enter')
    await expect(page.locator('.lib-menu')).toBeVisible()
    await expect(page.locator('.viewer-stage')).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect(trigger).toBeFocused()
    await page.setViewportSize({ width: 1376, height: 1032 })
    await trigger.click()
    const lastAction = page.getByRole('button', { name: 'More settings…', exact: true })
    await expect(lastAction).toBeInViewport({ ratio: 1 })
    await lastAction.click()
    await expect(page.locator('[data-screen="details"]')).toBeVisible()
    await page.locator('[data-screen="details"] .m-topbar button').first().click()
    await page.setViewportSize({ width: 390, height: 844 })
    await expect(tiles).toHaveCount(7)
    await page.evaluate(() => { document.documentElement.style.fontSize = '32px' })
    const scaled = await geometry()
    expect(scaled[2].top).toBeGreaterThan(scaled[0].top)
    expect(scaled[1].height).toBeCloseTo(scaled[0].height, 0)
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390)
  })

  test('500 galleries keep source order without fetching the entire wall', async ({ page }) => {
    const requests = new Set<string>()
    await page.route('**/wall-fixture/**', route => {
      requests.add(route.request().url())
      return route.fulfill({ status: 404, body: '' })
    })
    const tiles = await openWall(page, 500, 'pro')
    await expect.poll(() => requests.size).toBeGreaterThan(0)
    await tiles.last().scrollIntoViewIfNeeded()
    await expect(tiles.last()).toHaveAttribute('aria-posinset', '500')
    await expect(tiles.last().getByRole('button', { name: 'Open Study 499' })).toBeInViewport()
    await expect.poll(() => requests.has(origin + '/wall-fixture/499')).toBe(true)
    expect(requests.size).toBeLessThan(100)
  })
})
