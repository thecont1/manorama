import { test, expect } from '@playwright/test'
import { showChrome } from './playwright-helpers'
const base = process.env.CAPTURE_URL ?? 'http://localhost:4182'
test.describe.configure({ mode: 'serial' })
for (const viewport of [{ width: 375, height: 812 }, { width: 1376, height: 1032 }, { width: 1440, height: 900 }]) {
  test(`${viewport.width}: native picker works before caching and controls return to account`, async ({ browser, request }) => {
    test.setTimeout(75000)
    const context = await browser.newContext({ viewport })
    await request.get(`${base}/state/3`)
    const page = await context.newPage()
    const errors: string[] = []
    page.on('pageerror', (error) => errors.push(error.message))
    await page.goto(base, { waitUntil: 'domcontentloaded' })
    await expect(page.locator('.lib-card').first()).toBeVisible({ timeout: 30000 })
    await expect(page.locator('main .native-load-policy')).toHaveCount(0)
    await expect(page.locator('main .native-house-cards')).toHaveCount(0)
    await expect(page.locator('.lib-th.is-active')).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Settings', exact: true })).toBeVisible()
    await expect.poll(() => page.locator('.lib-th img').first().evaluate((node) => (node as HTMLImageElement).complete && (node as HTMLImageElement).naturalWidth > 0), { timeout: 15000 }).toBe(true)
    // Every pane hangs its galleries as a wall: a tile takes its cover's own
    // proportions and carries the title and the ··· inside the picture.
    const cards = page.locator('.native-library-grid .lib-card')
    const cardCount = await cards.count()
    expect(cardCount).toBeGreaterThan(0)
    for (let index = 0; index < cardCount; index += 1) {
      const card = cards.nth(index)
      const box = async (selector: string) => (await card.locator(selector).first().boundingBox())!
      const cover = await box('.native-library-cover-slot')
      const cardBox = (await card.boundingBox())!
      // The cover is the whole tile; no band, metadata or caption below it.
      expect(Math.abs(cardBox.x - cover.x), `card ${index} keeps its cover flush left`).toBeLessThanOrEqual(1)
      expect(Math.abs(cardBox.x + cardBox.width - cover.x - cover.width), `card ${index} keeps its cover flush right`).toBeLessThanOrEqual(1)
      expect(Math.abs(cardBox.height - cover.height), `card ${index} is nothing but its cover`).toBeLessThanOrEqual(1)
      expect(await card.locator('.lib-card-sub').boundingBox()).toBeNull()
      const manifest = await card.evaluate((node) => Number((node as HTMLElement).dataset.coverWidth) / Number((node as HTMLElement).dataset.coverHeight))
      if (Number.isFinite(manifest)) expect(Math.abs(cover.width / cover.height - Math.min(4, Math.max(.5, manifest))), `card ${index} keeps its cover's proportions`).toBeLessThan(.05)
      // One cover cell per card: the gallery's own first photograph.
      expect(await card.locator('.lib-th').count(), `card ${index} carries its cover cell`).toBe(1)
      // A bitmap is never shown larger than it is.
      const picture = await card.locator('.lib-th img').first().evaluate((node) => {
        const image = node as HTMLImageElement
        const rect = image.getBoundingClientRect()
        return { width: rect.width, height: rect.height, naturalWidth: image.naturalWidth, naturalHeight: image.naturalHeight }
      })
      expect(picture.width, `card ${index} never upscales its cover`).toBeLessThanOrEqual(picture.naturalWidth + 1)
      expect(picture.height, `card ${index} never upscales its cover`).toBeLessThanOrEqual(picture.naturalHeight + 1)
      // Written on the photograph: title along the bottom edge, the 44px
      // actions target in the top corner, neither outside the tile.
      const title = await box('.native-tile-label')
      const menuButton = await box('.lib-card-menu')
      expect(title.y + title.height, `card ${index} writes its title inside the cover`).toBeLessThanOrEqual(cover.y + cover.height + .5)
      expect(title.x).toBeGreaterThanOrEqual(cover.x - .5)
      expect(Math.abs(menuButton.x + menuButton.width - cover.x - cover.width), `card ${index} keeps its menu in the top corner`).toBeLessThanOrEqual(1)
      expect(Math.abs(menuButton.y - cover.y)).toBeLessThanOrEqual(1)
      expect(menuButton.width).toBeGreaterThanOrEqual(44)
      expect(menuButton.height).toBeGreaterThanOrEqual(44)
      if (index + 1 < cardCount && await cards.nth(index + 1).evaluate((next, current) => next.closest('ul') === (current as Element).closest('ul'), await card.elementHandle())) {
        const nextCover = (await cards.nth(index + 1).locator('.native-library-cover-slot').first().boundingBox())!
        // Covers hang a 2px seam apart, beside and below.
        if (Math.abs(nextCover.y - cover.y) <= 1) expect(nextCover.x - (cover.x + cover.width)).toBeCloseTo(2, 0)
        else expect(nextCover.y - (cover.y + cover.height)).toBeCloseTo(2, 0)
      }
    }
    await page.screenshot({ path: `demo-captures/admin-gallery-focus/native-${viewport.width}-admin.png`, fullPage: true })

    // Only the phone wall bleeds to the pane edges. Wide layouts retain
    // their inset; the shell owns any physical safe area.
    const shell = page.locator('.native-account-shell')
    expect(await shell.evaluate((node) => getComputedStyle(node).paddingLeft)).toBe('0px')
    const gutter = await cards.first().evaluate((node) => {
      const column = node.closest('.native-list-card')!.getBoundingClientRect()
      return Math.round(node.getBoundingClientRect().x - column.x)
    })
    if (viewport.width === 375) expect(gutter).toBe(0)
    else {
      expect(gutter).toBeGreaterThanOrEqual(16)
      expect(gutter).toBeLessThanOrEqual(32)
    }

    // Add is a deliberate, keyboard-safe sheet with one pinned CTA — and a
    // real 44px finger target, not just a tall-enough label.
    const addTrigger = page.getByRole('button', { name: 'Add Gallery', exact: true })
    const addBox = (await addTrigger.boundingBox())!
    expect(addBox.height, 'Add Gallery meets the 44px touch floor').toBeGreaterThanOrEqual(44)
    expect(addBox.width, 'Add Gallery meets the 44px touch floor').toBeGreaterThanOrEqual(44)
    await addTrigger.click()
    const addSheet = page.getByRole('dialog', { name: 'Add a gallery' })
    await expect(addSheet).toBeVisible()
    await addSheet.getByRole('button', { name: 'A shared cloud link' }).click()
    await expect(addSheet.getByLabel('Shared folder or album link — Dropbox, Google Drive, iCloud, MEGA, Ente or Proton Drive')).toBeVisible()
    // The sheet asks for one thing: the link. The name and the caption only
    // appear once the source has answered, so a typo is never dressed up as
    // a filled-in form. There is no paste button to press — the field is it.
    await expect(addSheet.getByLabel('Name (optional)')).toHaveCount(0)
    // The pinned CTA waits for the link: an empty field has nothing to create.
    const createGallery = page.locator('.m-sheet-foot').getByRole('button', { name: 'Create gallery', exact: true })
    await expect(createGallery).toBeInViewport()
    await expect(createGallery).toBeDisabled()
    await page.screenshot({ path: `docs/redesign-parity/native-${viewport.width}-add.png`, fullPage: false })
    await addSheet.getByRole('button', { name: 'Close', exact: true }).click()

    // The card's only chrome is its ··· affordance — the actions live in a
    // sheet of word rows, opened on demand.
    const firstCard = cards.first()
    await expect(firstCard.locator('.native-gallery-actions')).toHaveCount(0)
    await firstCard.locator('.lib-card-menu').click()
    const cardMenu = page.getByRole('dialog').locator('.lib-menu[role="group"]')
    await expect(cardMenu).toBeVisible()
    await expect(cardMenu.getByRole('button')).toHaveText([
      'Pin gallery', 'Hide this gallery', 'Copy link', 'Post to X', 'Reorder photographs', 'Refresh gallery', 'More settings…',
    ])
    await expect(page.getByRole('dialog').locator('h2')).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(cardMenu).toHaveCount(0)

    // Details owns metadata editing and device policy; the Library card no
    // longer doubles as an inline editor.
    await firstCard.locator('.lib-card-menu').click()
    await cardMenu.getByRole('button', { name: 'More settings…', exact: true }).click()
    const libraryDetails = page.locator('[data-screen="details"]')
    await expect(libraryDetails).toBeVisible()
    await expect(libraryDetails.locator('.m-actionrow').filter({ hasText: 'Caption' })).toBeVisible()
    // The address stays readable here; editing it lives in Settings.
    await expect(libraryDetails.locator('.d-addr')).toBeVisible()
    const detailBounds = await libraryDetails.locator('.m-actionrow, .m-panel-note').evaluateAll((nodes) =>
      nodes.map((node) => ({ className: node.className, left: node.getBoundingClientRect().left, right: node.getBoundingClientRect().right, viewport: window.innerWidth })))
    const detailOverflow = detailBounds.filter((node) => node.right > node.viewport + 1).length
    expect(detailOverflow, JSON.stringify(detailBounds)).toBe(0)
    await page.screenshot({ path: `docs/redesign-parity/native-${viewport.width}-details.png`, fullPage: true })
    await libraryDetails.locator('.m-topbar button').click()
    await expect(libraryDetails).toHaveCount(0)

    // Reorder lives in the card's ··· menu: the picker's matrix, in order.
    // One photograph is picked up and put down, and only that order is
    // saved. (The rail itself opens the gallery — exercised below as the
    // viewer-entry path.)
    await firstCard.locator('.lib-card-menu').click()
    await cardMenu.getByRole('button', { name: 'Reorder photographs', exact: true }).click()
    const editor = page.locator('[data-gallery-editor]')
    await expect(editor).toBeVisible()
    // Cancel and Save share the shared 44px bar buttons — the editor used to
    // shrink them to 36px.
    for (const cls of ['.native-editor-cancel', '.native-editor-save']) {
      const box = (await editor.locator(cls).boundingBox())!
      expect(box.height, `${cls} meets the 44px touch floor`).toBeGreaterThanOrEqual(44)
    }
    const cells = editor.locator('.native-global-grid .native-global-cell')
    await expect(cells.first()).toBeVisible()
    const cellCount = await cells.count()
    expect(cellCount).toBeGreaterThan(1)
    // Rows are justified: photographs that share a top edge share a height.
    const heightsByRow = await cells.evaluateAll((nodes) => {
      const rows = new Map<number, Set<number>>()
      for (const node of nodes) {
        const { top, height } = node.getBoundingClientRect()
        rows.set(Math.round(top), (rows.get(Math.round(top)) ?? new Set()).add(Math.round(height)))
      }
      return [...rows.values()].map((heights) => heights.size)
    })
    expect(new Set(heightsByRow)).toEqual(new Set([1]))
    const overlaps = await cells.evaluateAll((nodes) => {
      const rects = nodes.map((node) => ({ key: node.getAttribute('data-order-key'), rect: node.getBoundingClientRect() }))
      const collisions: string[] = []
      for (let a = 0; a < rects.length; a += 1) {
        for (let b = a + 1; b < rects.length; b += 1) {
          const one = rects[a]!
          const two = rects[b]!
          if (one.rect.left < two.rect.right - 1 && one.rect.right > two.rect.left + 1 && one.rect.top < two.rect.bottom - 1 && one.rect.bottom > two.rect.top + 1) {
            collisions.push(`${one.key}:${two.key}`)
          }
        }
      }
      return collisions
    })
    expect(overlaps).toEqual([])
    // Order assertions read data-order-key, not data-photo: the save writes
    // orderKeys (ref ?? filename ?? id), which is what the recorded PATCH
    // must match.
    const orderBefore = await cells.evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-order-key')))
    // The PATCH writes the whole session order but the editor only mounts a
    // window; walk the scroll container to collect every order key.
    const orderAll: (string | null)[] = [...orderBefore]
    const scroller = editor.locator('[data-editor-scroll]')
    for (let guard = 0; guard < 40; guard += 1) {
      const collected = orderAll.length
      await scroller.evaluate((node) => { node.scrollTop += node.clientHeight })
      await page.waitForTimeout(120)
      const mounted = await cells.evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-order-key')))
      for (const key of mounted) if (!orderAll.includes(key)) orderAll.push(key)
      if (orderAll.length === collected) break
    }
    await scroller.evaluate((node) => { node.scrollTop = 0 })
    await expect(cells.first()).toBeVisible()
    // The mounted window re-mounts asynchronously after the jump — wait for
    // the original top window to be back in place or `nth(cellCount - 1)`
    // can target a cell that has not mounted yet.
    await expect.poll(() => cells.count()).toBeGreaterThanOrEqual(cellCount)
    await expect(cells.first()).toHaveAttribute('data-order-key', orderBefore[0]!)
    await page.screenshot({ path: `demo-captures/admin-gallery-focus/native-${viewport.width}-editor.png`, fullPage: false })
    // Playwright scrolls the target into view. The virtual window can move
    // during that scroll, so the DOM ordinal is no longer the identity.
    const pickedKey = orderBefore[cellCount - 1]!
    const pickedPhoto = editor.locator(`.native-editor-cell[data-order-key="${await page.evaluate(key => CSS.escape(key), pickedKey)}"]`)
    await pickedPhoto.click()
    await expect(pickedPhoto).toHaveClass(/is-active/)
    await expect(editor.locator('.native-editor-note')).toContainText('Picked up')
    await editor.locator('[data-editor-scroll]').evaluate((node) => { node.scrollTop = 0 })
    const originalFirst = editor.locator(`.native-editor-cell[data-order-key="${await page.evaluate(key => CSS.escape(key), orderBefore[0]!)}"]`)
    await expect(originalFirst).toBeVisible()
    await originalFirst.click()
    // The move result is announced in the hidden live region, never shown.
    await expect(page.locator('.m-sr-only[aria-live="polite"]')).toContainText('position 1 of')
    await expect(editor.locator('.native-editor-note')).not.toContainText('Moved')
    const orderAfter = await cells.evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-order-key')))
    expect(orderAfter[0]).toBe(orderBefore[cellCount - 1])
    await editor.locator('.native-editor-save').click()
    await expect(editor.locator('.native-editor-note')).toContainText('saved')
    const saved = await page.evaluate(() => (window as unknown as {
      __capturePatch?: { url: string; body: { order?: string[] } }[]
    }).__capturePatch ?? [])
    const lastWrite = saved.at(-1)
    expect(lastWrite?.url).toContain('/api/galleries/')
    // The click-tap move lifted the last mounted cell to position 1; assert
    // the complete saved sequence, not just its membership.
    const heldKey = orderBefore[cellCount - 1]
    expect(lastWrite?.body.order).toEqual([heldKey, ...orderAll.filter((key) => key !== heldKey)])
    await editor.locator('.native-editor-cancel').click()
    await expect(editor).toHaveCount(0)

    // Account controls live in Settings, opened from the top bar — the
    // Library page itself is the account surface now.
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    const settings = page.locator('.native-settings')
    await expect(settings).toBeVisible()
    await page.screenshot({ path: `demo-captures/admin-gallery-focus/native-${viewport.width}-account.png`, fullPage: false })
    await expect(settings.getByRole('radiogroup', { name: 'New galleries', exact: true })).toHaveCount(0)
    await expect(settings.getByText('House cards', { exact: true })).toHaveCount(0)
    const vaultSize = settings.locator('.native-vault-cap select')
    await expect(vaultSize.locator('option[value="unlimited"]')).toHaveCount(1)
    await settings.getByRole('button', { name: 'Explore Visionary', exact: true }).click()
    const visionary = page.getByRole('dialog', { name: 'Explore Visionary' })
    await expect(visionary).toContainText('Camera Roll · Italy')
    await visionary.getByRole('button', { name: 'Italy, photograph 0005' }).click()
    await visionary.getByRole('button', { name: 'Preview sample gallery (1)' }).click()
    await expect(visionary).toContainText('Italy · Sample gallery')
    await page.screenshot({ path: `docs/redesign-parity/native-${viewport.width}-visionary.png`, fullPage: false })
    await visionary.getByRole('button', { name: 'Close', exact: true }).click()
    await expect(settings).toBeVisible()
    await settings.getByRole('button', { name: 'Privacy Policy', exact: true }).click()
    const privacy = page.locator('.privacy-view')
    await expect(privacy).toBeVisible()
    await expect(privacy.locator('h1')).toHaveText('Privacy Policy')
    await page.screenshot({ path: `docs/redesign-parity/native-${viewport.width}-privacy.png`, fullPage: false })
    await privacy.getByRole('button', { name: 'Back to settings', exact: true }).click()
    await expect(settings).toBeVisible()
    await expect(settings.getByText('Appearance', { exact: true }).first()).toBeVisible()
    await settings.getByRole('radio', { name: 'Light', exact: true }).click()
    await expect(page.locator('html')).toHaveClass(/light/)
    await page.screenshot({ path: `docs/redesign-parity/native-${viewport.width}-settings-light.png`, fullPage: false })
    await settings.getByRole('radio', { name: 'Dark', exact: true }).click()
    await expect(page.locator('html')).not.toHaveClass(/light/)
    await page.screenshot({ path: `docs/redesign-parity/native-${viewport.width}-settings.png`, fullPage: false })
    await settings.getByRole('button', { name: 'Back to the library', exact: true }).click()
    // The cover is the card's most obvious affordance, so it opens the
    // gallery — the editor lives on the card menu, exercised above.
    await page.locator('.lib-card .lib-th').first().click()
    const curtain = page.locator('[data-curtain]')
    await expect(curtain).toBeVisible()
    await expect.poll(async () => {
      if (await curtain.isHidden()) return true
      await curtain.click({ timeout: 2000 }).catch(() => {})
      return curtain.isHidden()
    }, { timeout: 20000 }).toBe(true)
    // The temporary chrome is the web's control set: a quiet rest bubble
    // at rest, bars on demand — nothing floats over a photograph for long.
    await expect(page.locator('[data-chrome-position]')).toBeVisible()
    await showChrome(page)
    // The viewer's own settings are the gallery's: the chrome's pill opens
    // the Gallery Settings sheet.
    await page.getByRole('button', { name: 'Gallery Settings', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Gallery Settings' })
    await expect(dialog).toBeVisible()
    // Fullscreen is a web capability; native shells keep the same Display
    // controls except this browser-only escape hatch.
    await expect(dialog.getByRole('switch', { name: 'Fullscreen', exact: true })).toHaveCount(0)
    await dialog.getByRole('button', { name: 'Close', exact: true }).click()
    const positionBeforeDetails = await page.locator('[data-chrome-position]').textContent()
    // The gallery's own panel — the device policy included — lives one layer
    // in, behind More Settings.
    await page.getByRole('button', { name: 'Gallery Settings', exact: true }).click()
    await page.getByRole('button', { name: 'More Settings', exact: true }).click()
    const keepCopy = page.getByRole('switch', { name: 'Keep a copy on this device', exact: true })
    await expect(keepCopy).toHaveAttribute('aria-checked', 'false')
    await keepCopy.click()
    await expect(keepCopy).toHaveAttribute('aria-checked', 'true')
    await expect(page.getByRole('status').filter({ hasText: 'encrypted' })).toBeVisible()
    await page.screenshot({ path: `docs/redesign-parity/native-${viewport.width}-viewer-details.png`, fullPage: true })
    await page.getByRole('button', { name: /^Back to / }).click()
    await expect(keepCopy).toHaveCount(0)
    await expect(page.locator('[data-curtain]')).toBeHidden()
    await expect(page.locator('[data-chrome-position]')).toHaveText(positionBeforeDetails ?? '')
    await page.keyboard.press('g')
    const picker = page.locator('[data-global-view]')
    await expect(picker).toBeVisible()
    // The grid is drawn from the vault, or from the open gallery while the
    // vault is still filling, so the first frame may arrive a beat late.
    await expect(picker.locator('[data-grid-frame]').first()).toBeVisible({ timeout: 20000 })
    await expect(picker).not.toContainText('still settling')
    await page.getByRole('button', { name: 'Close photo picker', exact: true }).click()
    await showChrome(page)
    await page.getByRole('button', { name: 'Gallery Settings', exact: true }).click()
    await page.getByRole('dialog', { name: 'Gallery Settings' }).getByRole('button', { name: 'Close', exact: true }).click()
    // The chrome's Library pill is the exit; the endcard carries a second
    // Library control that stays behind the track until it is revealed.
    await page.locator('[data-chrome-library]').click()
    await expect(page.locator('.native-account-shell')).toBeVisible()
    await expect(page.locator('[data-stage]')).toHaveCount(0)
    expect(errors).toEqual([])
    await context.close()
  })
}

test('375: a viewer that asks for less motion gets a still pill', async ({ browser, request }) => {
  test.setTimeout(60000)
  // The bob is decoration, so it stands down when the platform asks for less
  // motion — the pill itself stays exactly where it is.
  const context = await browser.newContext({ viewport: { width: 375, height: 812 }, reducedMotion: 'reduce' })
  await request.get(`${base}/state/3`)
  const page = await context.newPage()
  await page.goto(base, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('.lib-card', { timeout: 30000 })
  await page.locator('.lib-card .lib-card-title').first().click()
  const curtain = page.locator('[data-curtain]')
  await expect(curtain).toBeVisible()
  await expect.poll(async () => {
    if (await curtain.isHidden()) return true
    await curtain.click({ timeout: 2000 }).catch(() => {})
    return curtain.isHidden()
  }, { timeout: 20000 }).toBe(true)
  await showChrome(page)
  const bubble = page.locator('[data-chrome-position]')
  await expect(bubble).toHaveCSS('opacity', '1')
  // The web's fade-in may still run; what must not run is the drift.
  expect(await bubble.evaluate((node) => node.getAnimations().map((animation) => (animation as CSSAnimation).animationName))).not.toContain('native-logo-bob')
  await context.close()
})
