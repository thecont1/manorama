import { expect, test, type Page } from '@playwright/test'

const origin = process.env.NATIVE_GALLERY_URL
const device = {
  id: '87654321-4321-4321-4321-ba0987654321', kind: 'mac', ordinal: 1, colour: 0,
  firstSeenAt: '2026-10-01T00:00:00.000Z', lastSeenAt: '2026-10-02T00:00:00.000Z',
}

async function openWall(page: Page, count: number, tier: 'free' | 'pro', encrypted = false, pinned = false) {
  const galleries = Array.from({ length: count }, (_, index) => ({
    slug: 'study-' + index, title: index === 1 ? 'Unbroken'.repeat(12) : 'Study ' + index,
    imageCount: 1, caption: '', date: '', pinnedAt: pinned ? '2026-12-25T12:00:00Z' : null, readOnly: false,
    // The manifest describes the original. Only the decoded rendition can
    // tell us the pixel ceiling, and every slot must exist before it arrives.
    images: index === 3 ? [] : [{
      id: 'photo-' + index, filename: index + '.jpg', width: 3000, height: 2000,
      src: encrypted ? '' : origin + '/wall-fixture/' + index, alt: '', c2pa: false, placeholder: '',
      ...(encrypted ? { media: { kind: 'encrypted', provider: 'mega', sourceKind: 'folder', sourceId: 'fixture', nodeId: 'photo' } } : {}),
    }],
  }))
  if (pinned) {
    for (const gallery of galleries) {
      gallery.images.push({ ...gallery.images[0], id: 'second', src: origin + '/wall-fixture/second' })
      gallery.imageCount = 2
    }
  }
  await page.addInitScript(plan => {
    Object.assign(window, { __demoBilling: { tier: plan, isPro: plan === 'pro' } })
    // SecureStorage.getItem reads raw strings. JSON quoting changes the
    // owner and therefore the encrypted gallery's Vault address.
    localStorage.setItem('capacitor-storage_manorama.session-token', 'wall-fixture')
    localStorage.setItem('capacitor-storage_manorama.owner-slug', 'fixture')
  }, tier)
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname
    if (path === '/api/account') return route.fulfill({ json: { ownerSlug: 'fixture', tier, galleryCount: count + 1 } })
    if (path === '/api/galleries') return route.fulfill({ json: { galleries } })
    if (path === '/api/device-galleries') return route.fulfill({ json: { galleries: ['Field card', 'Archive', 'Studio'].map((title, index) => ({
      id: 'abcdefab-1234-1234-1234-1234567890a' + index, title, deviceId: device.id,
      sourceKind: 'card', itemCount: 9 + index, updatedAt: device.lastSeenAt,
    })) } })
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

  test('both pins have online strips; only the complete Vault copy has an offline strip', async ({ page }) => {
    const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
    await page.route('**/wall-fixture/**', route => route.fulfill({ contentType: 'image/png', body: pixel }))
    const tiles = await openWall(page, 2, 'free', false, true)
    const strips = page.locator('#native-pinned-list .lib-rail')
    await expect(strips).toHaveCount(2)
    await expect.poll(() => page.evaluate(async () => {
      const load = (path: string) => import(path)
      const { productionVault } = await load('/lib/vault.ts')
      const { restoreCards } = await load('/lib/library-index.ts')
      const { libraryVisit } = await load('/lib/session.ts')
      return (await restoreCards(productionVault, 'fixture', await libraryVisit())).length
    })).toBe(2)
    await page.evaluate(async () => {
      const load = (path: string) => import(path)
      const { productionOfflineGalleryStore } = await load('/lib/offline-gallery.ts')
      const { galleries } = await (await fetch('/api/galleries')).json()
      const row = galleries[0]
      const manifest = { ...row, images: row.images.map((item: { id: string }) => ({ ...item, filename: item.id + '.png' })) }
      const settings = { title: row.title, caption: '', date: '', curtainKicker: '', curtainPrompt: '',
        defaultMode: 'strip', defaultShowArrows: false, defaultShowCaptions: false, imageCaptions: {}, imageAlts: {} }
      await productionOfflineGalleryStore.cache({ owner: 'fixture', slug: row.slug }, { manifest, settings })
      Object.defineProperty(navigator, 'onLine', { configurable: true, value: false })
      window.dispatchEvent(new Event('offline'))
    })
    await expect(page.locator('#offline-cloud-title')).toBeVisible()
    await expect(tiles).toHaveCount(2)
    await expect(strips).toHaveCount(1)
    await expect(page.locator('#native-pinned-list [data-lib-card]')).toHaveAttribute('data-lib-card', 'study-0')
    await expect(strips.locator('img[src^="blob:"]')).toHaveCount(2)
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'onLine', { configurable: true, value: true })
      window.dispatchEvent(new Event('online'))
    })
    await expect(strips).toHaveCount(2)
  })

  test('rows fill whatever pane they are given and return to phone scale in portrait', async ({ page }) => {
    const tiles = await openWall(page, 9, 'free', true)
    const grid = page.locator('#native-cloud-list')
    const rows = () => tiles.evaluateAll(items => {
      const tops = new Map<number, DOMRect[]>()
      for (const item of items) {
        const box = item.getBoundingClientRect()
        const key = Math.round(box.top)
        tops.set(key, [...(tops.get(key) ?? []), box])
      }
      return [...tops.values()].map(row => ({ count: row.length, left: row[0].left, right: row.at(-1)!.right, height: row[0].height }))
    })
    let phoneRows = 0
    let phoneWidest = 0
    let phoneHeight = 0
    for (const width of [390, 900, 1150, 1440, 390]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 768 })
      await expect(tiles.first()).toHaveCSS('position', 'absolute')
      await expect.poll(async () => {
        const pane = await grid.evaluate(node => node.getBoundingClientRect().toJSON())
        const hung = await rows()
        return hung.slice(0, -1).every(row => Math.abs(row.left - pane.left) < 1 && Math.abs(row.right - pane.right) < 1)
      }).toBe(true)
      const hung = await rows()
      const widest = Math.max(...hung.map(row => row.count))
      if (width === 390) {
        phoneRows ||= hung.length
        phoneWidest ||= widest
        phoneHeight ||= hung[0].height
        // Rotating back hangs exactly the wall the phone started with.
        expect(hung.length).toBe(phoneRows)
        expect(widest).toBe(phoneWidest)
      } else {
        // A wider pane hangs larger covers, and more of them to a row.
        expect(hung[0].height).toBeGreaterThan(phoneHeight)
        // The wall stays inside the pane's own inset beside the rail.
        // Its section arrows too: the pane clips whatever hangs outside it.
        expect(await page.locator('.native-list-card .lib-hidden-chevron').evaluateAll(nodes => nodes.every(node =>
          node.getBoundingClientRect().left >= node.closest('.native-list-card')!.getBoundingClientRect().left))).toBe(true)
        const inset = await grid.evaluate(node => node.getBoundingClientRect().left - node.closest('.native-list-card')!.getBoundingClientRect().left)
        expect(inset).toBeGreaterThanOrEqual(16)
      }
      if (width === 1440) {
        expect(widest).toBeGreaterThan(phoneWidest)
        expect(hung.length).toBeLessThan(phoneRows)
      }
      await expect(tiles).toHaveCount(9)
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    }
  })

  test('locked galleries hang as coloured tiles with the drawing clear of the title', async ({ page }) => {
    const tiles = await openWall(page, 3, 'free', true)
    await expect(page.locator('.native-library-layout')).toHaveCSS('background-image', /app-canvas-/)
    await expect(tiles.locator('.native-cover-doodle')).toHaveCount(3)
    await expect(tiles.locator('.native-cover-note')).toHaveCount(0)
    const sizes = await tiles.locator('.native-cover-doodle').evaluateAll(nodes => nodes.map(node => {
      const svg = node as SVGSVGElement
      const tile = svg.closest('li')!.getBoundingClientRect()
      const paper = svg.parentElement!.getBoundingClientRect()
      const art = svg.getBoundingClientRect()
      const title = svg.closest('li')!.querySelector('.lib-card-title-text')!
      return { tile: [tile.width, tile.height], paper: [paper.width, paper.height],
        art: art.toJSON(), titleTop: title.getBoundingClientRect().top,
        colour: getComputedStyle(svg.parentElement!).backgroundColor,
        ink: getComputedStyle(title).color, halo: getComputedStyle(title).textShadow,
        dx: art.x + art.width / 2 - tile.x - tile.width / 2,
        border: getComputedStyle(svg.parentElement!).borderWidth }
    }))
    for (const { tile, paper, art, titleTop, colour, ink, halo, dx, border } of sizes) {
      // The paper fills its tile, which keeps the locked cover's 3:2 shape.
      expect(paper[0]).toBeCloseTo(tile[0], 0)
      expect(paper[1]).toBeCloseTo(tile[1], 0)
      expect(tile[0] / tile[1]).toBeCloseTo(1.5, 1)
      expect(Math.abs(art.width - art.height)).toBeLessThan(1)
      expect(art.width).toBeLessThanOrEqual(Math.min(tile[0], tile[1]) * .64 + 1)
      expect(art.bottom).toBeLessThanOrEqual(titleTop + .5)
      expect(Math.abs(dx)).toBeLessThan(1)
      expect(colour).toMatch(/^rgb\(/)
      // Plain dark ink on flat colour; the halo is for photographs only.
      expect(ink).toBe('rgba(37, 35, 35, 0.92)')
      expect(halo).toBe('none')
      expect(border).toBe('0px')
    }
  })

  test('delayed covers stay inside settled tiles and actions never open the gallery', async ({ page }) => {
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
    // The wall was hung from the manifest's 3:2 before any byte arrived,
    // and the 60px, tall and panoramic renditions that follow move nothing.
    expect(await geometry()).toEqual(before)
    expect(before[0].x).toBe(0)
    expect(before[0].width).toBeCloseTo(194, 0)
    expect(before[0].width / before[0].height).toBeCloseTo(1.5, 1)
    expect(before[1].right).toBeCloseTo(390, 0)
    expect(before[1].x).toBeCloseTo(before[0].right + 2, 0)
    expect(before[2].top).toBeCloseTo(before[0].bottom + 2, 0)
    // The gallery with no media keeps a square of its own in the row.
    await expect(tiles.nth(3)).toContainText('No preview')
    expect(before[3].width).toBeCloseTo(before[3].height, 0)
    expect(before[3].height).toBeCloseTo(before[2].height, 0)
    for (const box of before) {
      expect(box.width).toBeGreaterThanOrEqual(44)
      expect(box.height).toBeGreaterThanOrEqual(44)
    }
    // Title and actions are inside the cover's own tile: no band below it.
    const inks = await tiles.evaluateAll(items => items.map(item => {
      const tile = item.getBoundingClientRect()
      const title = item.querySelector('.lib-card-title-text')!.getBoundingClientRect()
      const menu = item.querySelector('.lib-card-menu')!.getBoundingClientRect()
      return { inside: title.left >= tile.left && title.right <= tile.right + .5 && title.top >= tile.top && title.bottom <= tile.bottom + .5,
        menu: [menu.width, menu.height, menu.right - tile.right, menu.top - tile.top],
        clear: menu.bottom <= title.top + .5 || menu.left >= title.right - .5 }
    }))
    for (const ink of inks) {
      expect(ink.inside).toBe(true)
      expect(ink.menu[0]).toBeGreaterThanOrEqual(44)
      expect(ink.menu[1]).toBeGreaterThanOrEqual(44)
      expect(Math.abs(ink.menu[2])).toBeLessThan(1)
      expect(Math.abs(ink.menu[3])).toBeLessThan(1)
      expect(ink.clear).toBe(true)
    }
    // A gallery that lives on the Mac is not a tile on this phone's wall.
    // It waits in a folded index: names run across the pane, alphabetical,
    // each with its count, no cover and nowhere to open.
    await expect(page.locator('#native-local-list')).toHaveCount(0)
    const register = page.locator('#native-elsewhere-title')
    await expect(register).toHaveAttribute('aria-expanded', 'false')
    await expect(register).toContainText('On other devices (3)')
    await register.click()
    const mirror = page.locator('#native-elsewhere-list .lib-elsewhere-row')
    await expect(mirror).toHaveCount(3)
    await expect(mirror.locator('.lib-device-title')).toHaveText(['Archive', 'Field card', 'Studio'])
    await expect(mirror.first()).toContainText('10 photographs')
    await expect(mirror.locator('.lib-device-open')).toHaveCount(0)
    await expect(mirror.locator('img')).toHaveCount(0)
    // Three short names share one line: the index spends width, not height.
    const entries = await mirror.evaluateAll(rows => rows.map(row => {
      const box = row.getBoundingClientRect()
      return { top: Math.round(box.top), height: box.height, right: box.right }
    }))
    expect(new Set(entries.map(entry => entry.top)).size).toBe(1)
    expect(entries[0]!.height).toBeLessThan(44)
    expect(entries[2]!.right).toBeLessThanOrEqual(390)
    // One device: the section heading already counts its galleries.
    await expect(page.locator('#native-elsewhere-list .lib-elsewhere-count')).toHaveCount(0)
    // Grouped under its device, with nothing to press: the Mac's galleries
    // are not managed from this phone.
    await expect(page.locator('#native-elsewhere-list [data-device-group] .device-pill')).toHaveText('Mac')
    await expect(page.locator('#native-elsewhere-list button')).toHaveCount(0)
    await register.click()
    await expect(mirror).toHaveCount(0)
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
    // Doubling the text size changes the ink, never the wall.
    const shape = (boxes: typeof before) => boxes.map(box => [box.x, box.y - boxes[0].y, box.width, box.height])
    expect(shape(await geometry())).toEqual(shape(before))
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
