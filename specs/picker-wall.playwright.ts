import { deflateSync, crc32 } from 'node:zlib'
import { expect, test, type BrowserContext, type Page } from '@playwright/test'

const base = process.env.GALLERY_URL ?? 'http://localhost:5174'
const owner = process.env.GALLERY_OWNER ?? 'thecontrarian'

/** A real bitmap of the size asked for, so the never-enlarge rule is tested
 *  against pixels rather than a declared width. */
const png = (width: number, height: number, tone: number) => {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data])
    const size = Buffer.alloc(4)
    size.writeUInt32BE(data.length)
    const sum = Buffer.alloc(4)
    sum.writeUInt32BE(crc32(body))
    return Buffer.concat([size, body, sum])
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header.set([8, 0, 0, 0, 0], 8)
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width, tone)])
  return `data:image/png;base64,${Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.concat(Array(height).fill(row)))),
    chunk('IEND', Buffer.alloc(0)),
  ]).toString('base64')}`
}

const SHAPES = [[4, 3], [3, 2], [2, 3], [3, 4], [16, 9], [1, 1], [3, 1], [3, 2], [2, 3], [4, 3]] as const
const COUNT = 47
const TINY = 5

const signIn = async (context: BrowserContext) => {
  await expect.poll(async () => (await context.request.get(`${base}/.dev-seed/login`, { maxRedirects: 0, timeout: 15_000 })).status(),
    { timeout: 35_000, intervals: [1000, 2000] }).toBe(302)
}

const spawn = async (context: BrowserContext) => {
  const slug = `wall-qa-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  const images = Array.from({ length: COUNT }, (_, index) => {
    const [w, h] = SHAPES[index % SHAPES.length]!
    const unit = index === TINY ? 40 : 480 / Math.max(w, h)
    const src = png(Math.round(w * unit), Math.round(h * unit), 60 + (index * 37) % 170)
    return { id: `${slug}-${index}`, filename: `${index}.png`, src, width: w * 600, height: h * 600, alt: `${index}`, c2pa: false, placeholder: src }
  })
  const response = await context.request.post(`${base}/.dev-seed/spawn`, {
    data: { accountId: 'dbid:AAATESTowner1', galleries: [{ slug, durable: true, images }] },
  })
  const body = await response.json() as { results: { ok: boolean; reason?: string }[] }
  expect(body.results[0]?.ok, body.results[0]?.reason).toBe(true)
  return slug
}

const openPicker = async (page: Page, slug: string) => {
  await page.goto(`${base}/${owner}/${slug}`, { waitUntil: 'domcontentloaded' })
  await expect(page.locator('.gallery-shell')).toBeVisible({ timeout: 20_000 })
  const curtain = page.locator('[data-curtain]')
  if (await curtain.isVisible()) {
    await curtain.click()
    await expect(curtain).toBeHidden()
  }
  await page.locator('[data-chrome-position]').click()
  await expect(page.locator('.photo-wall[data-wall]')).toBeVisible({ timeout: 10_000 })
}

const readWall = (page: Page) => page.locator('.photo-wall').evaluate((track) => {
  const pane = track.getBoundingClientRect()
  return {
    width: pane.width,
    tiles: [...track.children].map((tile) => {
      const box = tile.getBoundingClientRect()
      return { x: box.left - pane.left, y: box.top - pane.top, width: box.width, height: box.height, aspect: Number((tile as HTMLElement).dataset.wallAspect) }
    }),
  }
})

const expectWall = ({ width, tiles }: Awaited<ReturnType<typeof readWall>>) => {
  expect(tiles).toHaveLength(COUNT)
  const rows: (typeof tiles)[] = []
  for (const tile of tiles) {
    const row = rows.at(-1)
    if (row && Math.abs(row[0]!.y - tile.y) < .5) row.push(tile)
    else rows.push([tile])
  }
  expect(rows.length).toBeGreaterThan(2)
  rows.forEach((row, index) => {
    const last = row.at(-1)!
    if (index < rows.length - 1) expect(Math.abs(last.x + last.width - width), `row ${index} reaches the edge`).toBeLessThan(1)
    if (index) expect(Math.abs(row[0]!.y - rows[index - 1]![0]!.y - rows[index - 1]![0]!.height - 2)).toBeLessThan(.6)
    row.forEach((tile, at) => {
      expect(Math.abs(tile.height - row[0]!.height)).toBeLessThan(.6)
      expect(Math.abs(tile.width / tile.height - tile.aspect), `row ${index} keeps its proportions`).toBeLessThan(.06)
      expect(Math.abs(tile.x - (at ? row[at - 1]!.x + row[at - 1]!.width + 2 : 0))).toBeLessThan(.6)
    })
  })
  return rows
}

for (const viewport of [{ width: 375, height: 812 }, { width: 1440, height: 900 }, { width: 2560, height: 1440 }]) {
  test(`${viewport.width}: the picker and Reorder hang the gallery as one wall`, async ({ browser }) => {
    test.setTimeout(150_000)
    const context = await browser.newContext({ viewport })
    await signIn(context)
    const slug = await spawn(context)
    const page = await context.newPage()
    try {
      await openPicker(page, slug)
      const browse = await readWall(page)
      expectWall(browse)
      if (process.env.WALL_SHOTS) await page.waitForTimeout(500)
      if (process.env.WALL_SHOTS) await page.screenshot({ path: `${process.env.WALL_SHOTS}/picker-${viewport.width}.png` })
      expect(await page.locator('[data-grid-active]').evaluate((node) => getComputedStyle(node, '::after').boxShadow)).toMatch(/rgb\(252, 15, 192\).*inset/)

      // No bitmap is drawn past its own pixels; the 40px one floats.
      const tiny = page.locator('[data-grid-item]').nth(TINY).locator('img')
      await tiny.scrollIntoViewIfNeeded()
      await expect.poll(() => tiny.evaluate((node) => Math.round(node.getBoundingClientRect().width))).toBe(40)
      for (const picture of await page.locator('[data-grid-item] img').evaluateAll((nodes) => (nodes as HTMLImageElement[])
        .filter((node) => node.complete && node.naturalWidth).map((node) => ({ w: node.getBoundingClientRect().width, h: node.getBoundingClientRect().height, nw: node.naturalWidth, nh: node.naturalHeight })))) {
        expect(picture.w).toBeLessThanOrEqual(picture.nw + 1)
        expect(picture.h).toBeLessThanOrEqual(picture.nh + 1)
      }

      // Switching mode moves nothing.
      await page.getByRole('button', { name: 'Switch to Reorder Photos' }).click()
      await expect(page.locator('.viewer-edit-cell')).toHaveCount(COUNT, { timeout: 20_000 })
      await expect.poll(async () => (await readWall(page)).tiles.map((tile) => Math.round(tile.width))).toEqual(browse.tiles.map((tile) => Math.round(tile.width)))

      // Down carries the held photograph into the next row.
      const rows = expectWall(await readWall(page))
      const cells = page.locator('.viewer-edit-cell [data-grid-item]')
      await page.locator('.viewer-filmstrip-frame').evaluate((frame) => { frame.scrollTop = 0 })
      const first = await cells.first().getAttribute('data-image-id')
      await cells.first().click()
      await page.keyboard.press('ArrowDown')
      await expect(cells.nth(rows[0]!.length)).toHaveAttribute('data-image-id', first!)
      expectWall(await readWall(page))
      await page.keyboard.press('Escape')

      if (viewport.width > 720) {
        // The slider re-hangs the wall while it is dragged, before release.
        const slider = page.getByRole('slider', { name: 'Photograph size' })
        const before = expectWall(await readWall(page)).length
        await slider.evaluate((node) => {
          (node as HTMLInputElement).value = '24'
          node.dispatchEvent(new Event('input', { bubbles: true }))
        })
        await expect.poll(async () => expectWall(await readWall(page)).length).toBeGreaterThan(before)

        // A dragged photograph settles under the pointer and stays there.
        await slider.evaluate((node) => {
          (node as HTMLInputElement).value = '12'
          node.dispatchEvent(new Event('input', { bubbles: true }))
        })
        await page.locator('.viewer-filmstrip-frame').evaluate((frame) => { frame.scrollTop = 0 })
        const from = (await cells.nth(1).boundingBox())!
        const moving = await cells.nth(1).getAttribute('data-image-id')
        const to = (await cells.nth(4).boundingBox())!
        await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2)
        await page.mouse.down()
        await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 12 })
        const order = () => cells.evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-image-id')))
        const settled = await order()
        expect(settled.indexOf(moving)).toBeGreaterThan(1)
        for (let tremor = 0; tremor < 6; tremor++) await page.mouse.move(to.x + to.width / 2 + tremor % 2, to.y + to.height / 2)
        expect(await order()).toEqual(settled)
        await page.mouse.up()
        expectWall(await readWall(page))

        // Held at the bottom edge, the wall walks under the pointer and the
        // photograph keeps finding its new place, however little the hand moves.
        await slider.evaluate((node) => {
          (node as HTMLInputElement).value = (node as HTMLInputElement).max
          node.dispatchEvent(new Event('input', { bubbles: true }))
        })
        await expect.poll(() => page.locator('.viewer-filmstrip-frame').evaluate((frame) => frame.scrollHeight - frame.clientHeight)).toBeGreaterThan(200)
        await page.locator('.viewer-filmstrip-frame').evaluate((frame) => { frame.scrollTop = 0 })
        const pane = (await page.locator('.viewer-filmstrip-frame').boundingBox())!
        const start = (await cells.nth(1).boundingBox())!
        const carried = await cells.nth(1).getAttribute('data-image-id')
        const edge = pane.y + pane.height - 4
        await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2)
        await page.mouse.down()
        await page.mouse.move(pane.x + pane.width / 2, edge, { steps: 6 })
        for (let nudge = 0; nudge < 160; nudge++) await page.mouse.move(pane.x + pane.width / 2 + nudge % 2, edge)
        expect(await page.locator('.viewer-filmstrip-frame').evaluate((frame) => frame.scrollTop)).toBeGreaterThan(200)
        const landed = (await page.locator(`.viewer-edit-cell [data-image-id="${carried}"]`).boundingBox())!
        expect(landed.y, 'the held photograph was not left behind').toBeLessThan(edge)
        expect(landed.y + landed.height).toBeGreaterThan(edge - 2 * landed.height)
        expect(landed.y + landed.height).toBeGreaterThan(pane.y + pane.height / 2)
        await page.mouse.up()
      }
    } finally {
      await context.close()
    }
  })
}

test('a tile that outgrows its thumbnail gets a larger copy, and keeps the small one when there is none', async ({ browser }) => {
  test.setTimeout(90_000)
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  await signIn(context)
  const slug = `wall-larger-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  const images = Array.from({ length: 200 }, (_, index) => ({
    id: `${slug}-${index}`, filename: `${index}.png`, src: `/api/drive/file?id=p${index}`, width: 2400, height: 1600, alt: `${index}`, c2pa: false,
    placeholder: png(3, 2, 90), variants: [{ width: 96, src: `/api/drive/thumbnail?id=p${index}&size=w256`, format: 'png' }],
  }))
  const response = await context.request.post(`${base}/.dev-seed/spawn`, {
    data: { accountId: 'dbid:AAATESTowner1', galleries: [{ slug, durable: true, images }] },
  })
  const spawned = await response.json() as { results: { ok: boolean; reason?: string }[] }
  expect(spawned.results[0]?.ok, spawned.results[0]?.reason).toBe(true)

  // Photograph 3's copy fails once and then arrives. Photograph 1 has nothing larger; photograph 2's middle size is refused
  // the way an older proxy refuses it, with the small picture and a 200.
  const asked: string[] = []
  const body = (width: number) => Buffer.from(png(width, Math.round(width * 2 / 3), 150).split(',')[1]!, 'base64')
  await context.route('**/api/drive/**', (route) => {
    const url = new URL(route.request().url())
    const id = url.searchParams.get('id')
    const size = url.pathname.endsWith('/file') ? 'w2400' : url.searchParams.get('size')!
    if (size === 'w1024' || size === 'w2048') asked.push(`${id} ${size}`)
    if (id === 'p3' && size === 'w1024' && asked.filter((entry) => entry === 'p3 w1024').length === 1) return route.abort()
    if (id === 'p1' && size.length > 4 && !url.pathname.endsWith('/file')) return route.fulfill({ status: 404 })
    const width = size === 'w256' || (id === 'p2' && size === 'w1024') ? 96 : Number(size.slice(1))
    return route.fulfill({ contentType: 'image/png', body: body(width) })
  })
  const page = await context.newPage()
  try {
    // A tile with a picture is never seen without one while it sharpens.
    await page.addInitScript(() => {
      const seen = new Set<Element>()
      const w = window as unknown as { blankTiles: number; revealed: number }
      w.blankTiles = 0
      w.revealed = 0
      const look = () => {
        for (const tile of document.querySelectorAll('[data-grid-item]')) {
          const images = [...tile.querySelectorAll('img')]
          if (images.length > 1) w.revealed += 1
          const full = images.some((image) => image.complete && image.naturalWidth > 0)
          if (full) seen.add(tile)
          else if (seen.has(tile)) w.blankTiles += 1
        }
        requestAnimationFrame(look)
      }
      look()
    })
    await openPicker(page, slug)
    const width = (index: number) => page.locator('[data-grid-item]').nth(index).locator('img').first().evaluate((node) => (node as HTMLImageElement).naturalWidth)
    await expect.poll(() => width(0)).toBe(1024)
    await expect.poll(() => width(2)).toBe(2048)
    // A failure is tried three times and then let be.
    await expect.poll(() => asked.filter((entry) => entry.startsWith('p1 ')).length, { timeout: 15_000 }).toBe(6)
    await expect.poll(() => width(3)).toBeGreaterThanOrEqual(1024)
    expect(await width(1)).toBe(96)
    expect(await page.evaluate(() => (window as unknown as { revealed: number }).revealed)).toBeGreaterThan(0)
    expect(await page.evaluate(() => (window as unknown as { blankTiles: number }).blankTiles)).toBe(0)
    await expect(page.locator('[data-grid-item]').first().locator('img')).toHaveCount(1)
    expect(await page.locator('[data-grid-item]').nth(1).locator('img').first().evaluate((node) => node.getBoundingClientRect().width)).toBeLessThanOrEqual(97)

    // Nothing below the fold is asked for until it is reached, and a settled answer is final.
    expect(asked.some((entry) => entry.startsWith('p199 '))).toBe(false)
    await page.locator('[data-grid-item]').nth(199).scrollIntoViewIfNeeded()
    await expect.poll(() => width(199)).toBe(1024)
    expect(asked.filter((entry) => entry.startsWith('p1 '))).toHaveLength(6)
  } finally {
    await context.close()
  }
})
