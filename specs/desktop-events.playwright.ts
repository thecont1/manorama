import { expect, test, type Page } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  blockProductionApi,
  bridgePayload,
  installBridge,
  serveEventLeases,
  type EventBridgeCall,
  type EventBridgeControls,
  type FixtureEvents,
} from './desktop-admin-fixture'
import {
  RAW_DUMP_NOT_CONFIGURED,
  formatEventCardLabel,
  formatEventDateSpan,
  type EventCluster,
  type EventPresentationOptions,
  type RawDumpFolderStatus,
  type RawDumpStatus,
} from '../packages/core/event-clustering'

/**
 * Slice 6's desktop Camera Roll acceptance, through the real client bundle.
 *
 * The SPA runs behind the shared synthetic Tauri bridge. Events, folder
 * declarations and image replies contain no real paths or photographs; ready
 * replies carry only opaque local leases, answered here with a generated SVG.
 * The ordinary Library/API traffic remains mocked, and every other external
 * request is aborted and recorded. No provider seed or credential is needed.
 *
 *   bun run dev:desktop
 *   bunx playwright test specs/desktop-events.playwright.ts
 */

const desktopUrl = process.env.DESKTOP_URL ?? 'http://localhost:5175'
const desktopOrigin = new URL(desktopUrl).origin
const RAW_DUMP_CHANGED = 'manorama://raw-dump-changed'
const EVENT_COMMANDS = new Set([
  'get_raw_dump_status',
  'pick_raw_dump_root',
  'clear_raw_dump_root',
  'scan_raw_dump_events',
  'get_event_asset_image',
  'reveal_event_asset',
  'set_raw_dump_folder',
  'remove_raw_dump_folder',
  'roll_lab',
])
const PRESENTATION = {
  locale: 'en-US',
  calendar: 'gregory',
  timeZone: 'UTC',
} satisfies EventPresentationOptions

const TRIP: EventCluster = {
  id: 'evt_11111111111111111111',
  startDate: Date.UTC(2026, 2, 12, 9),
  endDate: Date.UTC(2026, 2, 13, 18),
  isMultiDay: true,
  coverItemId: 'synthetic/2026-03-12/frame-02.jpg',
  itemIds: [
    'synthetic/2026-03-12/frame-01.jpg',
    'synthetic/2026-03-12/frame-02.jpg',
    'synthetic/2026-03-13/frame-01.jpg',
  ],
  subDays: [
    { id: '2026-03-12', date: Date.UTC(2026, 2, 12, 9), itemIds: ['synthetic/2026-03-12/frame-01.jpg', 'synthetic/2026-03-12/frame-02.jpg'] },
    { id: '2026-03-13', date: Date.UTC(2026, 2, 13, 10), itemIds: ['synthetic/2026-03-13/frame-01.jpg'] },
  ],
}
const AFTERNOON: EventCluster = {
  id: 'evt_22222222222222222222',
  startDate: Date.UTC(2026, 2, 20, 10),
  endDate: Date.UTC(2026, 2, 20, 12),
  isMultiDay: false,
  coverItemId: 'synthetic/2026-03-20/frame-01.jpg',
  itemIds: ['synthetic/2026-03-20/frame-01.jpg'],
}
const EVENTS = [TRIP, AFTERNOON]
const READY_TRIP_LABEL = formatEventCardLabel(TRIP, 'ready', PRESENTATION)
const READY_AFTERNOON_LABEL = formatEventCardLabel(AFTERNOON, 'ready', PRESENTATION)
const CLOUD_AFTERNOON_LABEL = formatEventCardLabel(AFTERNOON, 'cloudOnly', PRESENTATION)
const configuredStatus = (clusters: EventCluster[] = EVENTS): RawDumpStatus => ({
  configured: true,
  label: 'Synthetic Camera Roll',
  isAvailable: true,
  lastIndexedAt: Date.UTC(2026, 2, 21, 12),
  eventCount: clusters.length,
})

test.use({ locale: 'en-US', timezoneId: 'UTC', viewport: { width: 1440, height: 900 } })

const watchNetwork = async (page: Page, origin = desktopOrigin) => {
  const requests: string[] = []
  const unexpected: string[] = []
  const failures: { url: string; reason: string | null }[] = []
  const downloads: string[] = []
  page.on('request', (request) => requests.push(request.url()))
  page.on('requestfailed', (request) => failures.push({ url: request.url(), reason: request.failure()?.errorText ?? null }))
  page.on('download', (download) => downloads.push(download.suggestedFilename()))
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url())
    if (url.origin === origin) return route.continue()
    if (url.origin === 'https://manorama.xyz' && url.pathname.startsWith('/api/')) return route.continue()
    if (url.origin === 'https://downloads.manorama.xyz') return route.continue()
    if (/^http:\/\/manorama-event\.localhost\/[0-9a-f]{32}$/.test(url.href)) return route.continue()
    unexpected.push(url.href)
    return route.abort('blockedbyclient')
  })
  // Keep the release pointer synthetic even if the bundle adds a cache buster.
  await page.route('https://downloads.manorama.xyz/**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }))
  return {
    requests,
    unexpected,
    failures,
    downloads,
    leases: () => requests.filter((url) => new URL(url).hostname === 'manorama-event.localhost'),
  }
}

type NetworkWatch = Awaited<ReturnType<typeof watchNetwork>>

const expectNoRealNetwork = (network: NetworkWatch) => {
  expect(network.unexpected, 'unexpected external requests').toEqual([])
  expect(network.downloads, 'implicit downloads').toEqual([])
  for (const lease of network.leases()) expect(lease).toMatch(/^http:\/\/manorama-event\.localhost\/[0-9a-f]{32}$/)
}

const openFixture = async (page: Page, events: FixtureEvents, baseUrl = desktopUrl, theme?: 'dark' | 'light') => {
  const network = await watchNetwork(page, new URL(baseUrl).origin)
  await serveEventLeases(page, events)
  await blockProductionApi(page)
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  if (theme) {
    await page.addInitScript((choice) => {
      try { localStorage.setItem('manorama:theme', choice) } catch { /* the dark default is enough */ }
    }, theme)
  }
  await page.addInitScript(installBridge, { ...bridgePayload, events })
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' })
  await expect(page.locator('[data-admin-ready="true"]')).toBeVisible({ timeout: 15_000 })
  await expect(page.getByRole('button', { name: 'Camera Roll', exact: true })).toBeVisible()
  await page.evaluate(() => document.fonts.ready)
  return { network, errors }
}

const eventCalls = (page: Page): Promise<EventBridgeCall[]> =>
  page.evaluate(() => structuredClone(
    ((window as unknown as { __eventCalls?: EventBridgeCall[] }).__eventCalls ?? []),
  ))

const eventCommands = async (page: Page) => (await eventCalls(page)).filter((call) => EVENT_COMMANDS.has(call.command))
const assetCalls = async (page: Page) => (await eventCalls(page)).filter((call) => call.command === 'get_event_asset_image')
const scanCalls = async (page: Page) => (await eventCalls(page)).filter((call) => call.command === 'scan_raw_dump_events')
const statusCalls = async (page: Page) => (await eventCalls(page)).filter((call) => call.command === 'get_raw_dump_status')
const rawDumpListenerCount = (page: Page) => page.evaluate(() =>
  ((window as unknown as { __eventControl?: EventBridgeControls }).__eventControl?.rawDumpListenerCount() ?? -1))
const pendingEventAssets = (page: Page) => page.evaluate(() =>
  ((window as unknown as { __eventControl?: EventBridgeControls }).__eventControl?.pendingEventAssetCount() ?? -1))
const pendingEventScans = (page: Page) => page.evaluate(() =>
  ((window as unknown as { __eventControl?: EventBridgeControls }).__eventControl?.pendingEventScanCount() ?? -1))
const releaseEventAssets = (page: Page) => page.evaluate(() => {
  ;(window as unknown as { __eventControl?: EventBridgeControls }).__eventControl?.releaseEventAssets()
})
const releaseEventScans = (page: Page) => page.evaluate(() => {
  ;(window as unknown as { __eventControl?: EventBridgeControls }).__eventControl?.releaseEventScans()
})
const pendingRollPrepare = (page: Page) => page.evaluate(() =>
  ((window as unknown as { __eventControl?: EventBridgeControls }).__eventControl?.pendingRollPrepareCount() ?? -1))
const pendingRollSearch = (page: Page) => page.evaluate(() =>
  ((window as unknown as { __eventControl?: EventBridgeControls }).__eventControl?.pendingRollSearchCount() ?? -1))
const releaseRollPrepare = (page: Page) => page.evaluate(() => {
  ;(window as unknown as { __eventControl?: EventBridgeControls }).__eventControl?.releaseRollPrepare()
})
const releaseRollSearch = (page: Page) => page.evaluate(() => {
  ;(window as unknown as { __eventControl?: EventBridgeControls }).__eventControl?.releaseRollSearch()
})
const setRollSearchIds = (page: Page, ids: string[]) => page.evaluate((next) => {
  ;(window as unknown as { __eventControl?: EventBridgeControls }).__eventControl?.setRollSearchIds(next)
}, ids)
const rollActions = async (page: Page) => (await eventCalls(page))
  .filter((call) => call.command === 'roll_lab')
  .map((call) => String(call.args?.action ?? ''))

const commandsSince = async (page: Page, previous: EventBridgeCall[]) => {
  const current = await eventCommands(page)
  return current.slice(previous.length)
}

const expectOnlyStatusSince = async (page: Page, previous: EventBridgeCall[]) => {
  await expect.poll(async () => (await commandsSince(page, previous)).length).toBeGreaterThan(0)
  const calls = await commandsSince(page, previous)
  expect(calls.every((call) => call.command === 'get_raw_dump_status')).toBe(true)
  return calls
}

const expectLocalAssetsOnly = async (page: Page) => {
  const calls = await assetCalls(page)
  for (const call of calls) expect(call.args?.allowNetwork, JSON.stringify(call.args)).toBe(false)
  return calls
}

const expectQuietEventCommands = async (page: Page) => {
  const calls = await eventCommands(page)
  expect(calls.map((call) => call.command)).not.toContain('scan_raw_dump_events')
  expect(calls.map((call) => call.command)).not.toContain('get_event_asset_image')
  expect(calls.map((call) => call.command)).not.toContain('reveal_event_asset')
}

const emitRawDumpChanged = (page: Page) => page.evaluate((event) => {
  ;(window as unknown as { __manoramaEmitEvent?: (name: string, payload: unknown) => void })
    .__manoramaEmitEvent?.(event, null)
}, RAW_DUMP_CHANGED)

const openSettings = async (page: Page) => {
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await expect(page.locator('.web-settings')).toBeVisible()
  await expect(page.locator('.web-settings').getByRole('heading', { name: 'Camera Roll', exact: true })).toBeVisible()
  await page.locator('.web-settings').evaluate((element) => Promise.all(element.getAnimations().map((animation) => animation.finished)))
}

const closeSettings = async (page: Page) => {
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await expect(page.locator('.web-settings')).toHaveCount(0)
}

const activateCameraRoll = async (page: Page) => {
  const pill = page.getByRole('button', { name: 'Camera Roll', exact: true })
  await expect(pill).toHaveAttribute('aria-pressed', 'false')
  await pill.click()
  await expect(page.locator('[data-camera-roll-mode]')).toBeVisible()
  await expect(pill).toHaveAttribute('aria-pressed', 'true')
  return pill
}

const waitForReadyCovers = async (page: Page) => {
  await expect(page.getByRole('button', { name: READY_TRIP_LABEL, exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: READY_AFTERNOON_LABEL, exact: true })).toBeVisible()
  await expect.poll(() => page.locator('.event-card img').evaluateAll((images) =>
    images.length === 2 && images.every((image) => (image as HTMLImageElement).naturalWidth === 640))).toBe(true)
}

test('Library and Settings only probe, declare and clear; activation alone scans', async ({ page }) => {
  const adRequests: string[] = []
  page.on('request', request => {
    if (new URL(request.url()).pathname.includes('/ads/')) adRequests.push(request.url())
  })
  const { network, errors } = await openFixture(page, {
    clusters: EVENTS,
    status: { ...RAW_DUMP_NOT_CONFIGURED },
  })

  await expect(page.getByRole('heading', { name: 'Library', exact: true })).toBeVisible()
  await expect(page.locator('.gallery-list').getByText('Bangkok Rain', { exact: true }).first()).toBeVisible()
  await expect(page.locator('[data-camera-roll-mode]')).toHaveCount(0)
  await expect(page.locator('.account-ad, [data-account-ad], [data-ad-frame]')).toHaveCount(0)
  expect(adRequests).toEqual([])
  await expect(page.locator('[data-event-card]')).toHaveCount(0)
  const libraryCommands = await eventCommands(page)
  expect(libraryCommands.length).toBeGreaterThan(0)
  expect(libraryCommands.every((call) => call.command === 'get_raw_dump_status')).toBe(true)
  await expectQuietEventCommands(page)
  expect(network.leases()).toEqual([])

  await openSettings(page)
  await expectOnlyStatusSince(page, libraryCommands)
  await expectQuietEventCommands(page)
  expect(network.leases()).toEqual([])

  const beforeChoose = await eventCommands(page)
  await page.getByRole('button', { name: 'Folder Choose folder', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Folder Synthetic Camera Roll', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Clear folder', exact: true })).toBeVisible()
  const declaration = await commandsSince(page, beforeChoose)
  expect(declaration.filter((call) => call.command === 'pick_raw_dump_root')).toHaveLength(1)
  expect(declaration.every((call) => call.command === 'pick_raw_dump_root' || call.command === 'get_raw_dump_status')).toBe(true)
  expect(declaration.at(-1)?.command).toBe('get_raw_dump_status')
  await expectQuietEventCommands(page)
  expect(network.leases()).toEqual([])

  const beforeClear = await eventCommands(page)
  await page.getByRole('button', { name: 'Clear folder', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Folder Choose folder', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Clear folder', exact: true })).toHaveCount(0)
  const clearing = await commandsSince(page, beforeClear)
  expect(clearing.filter((call) => call.command === 'clear_raw_dump_root')).toHaveLength(1)
  expect(clearing.every((call) => call.command === 'clear_raw_dump_root' || call.command === 'get_raw_dump_status')).toBe(true)
  expect(clearing.at(-1)?.command).toBe('get_raw_dump_status')
  await expectQuietEventCommands(page)
  expect(network.leases()).toEqual([])

  await closeSettings(page)
  const pill = await activateCameraRoll(page)
  await expect(page.getByText('No Camera Roll folder', { exact: true })).toBeVisible()
  expect(await scanCalls(page)).toHaveLength(0)
  expect(await assetCalls(page)).toHaveLength(0)
  expect(network.leases()).toEqual([])

  await page.getByRole('button', { name: 'Library', exact: true }).click()
  await expect(page.locator('[data-camera-roll-mode]')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Library', exact: true })).toBeFocused()
  await expect.poll(() => rawDumpListenerCount(page)).toBe(0)
  await expectQuietEventCommands(page)
  expectNoRealNetwork(network)
  expect(errors).toEqual([])
})

test('without the Mac shell stamp the studio stays off and never calls roll_lab', async ({ page }) => {
  // The fixture would answer roll_lab if asked — the proof is that nothing
  // asks, because the studio is gated on the shell at runtime, not build.
  const { network, errors } = await openFixture(page, {
    clusters: EVENTS,
    status: configuredStatus(),
    rollLab: { ready: 0, total: 12, searchIds: [] },
  })
  await activateCameraRoll(page)
  await waitForReadyCovers(page)
  await page.locator('.event-card-open').first().click()
  await expect(page.getByRole('dialog', { name: /— Camera Roll$/ })).toBeVisible()
  await page.keyboard.press('Escape')
  expect(await rollActions(page)).toEqual([])
  expectNoRealNetwork(network)
  expect(errors).toEqual([])
})

test('activation scans once and exposes named event cards, list items and day groups', async ({ page }, testInfo) => {
  const { network, errors } = await openFixture(page, { clusters: EVENTS, status: configuredStatus() })

  const libraryCommands = await eventCommands(page)
  expect(libraryCommands.length).toBeGreaterThan(0)
  expect(libraryCommands.every((call) => call.command === 'get_raw_dump_status')).toBe(true)
  await expectQuietEventCommands(page)
  expect(network.leases()).toEqual([])
  await activateCameraRoll(page)
  await waitForReadyCovers(page)

  const mode = page.locator('[data-camera-roll-mode]')
  const list = mode.locator('.event-grid')
  await expect(list).toHaveAttribute('role', 'list')
  await expect(list.getByRole('listitem')).toHaveCount(EVENTS.length)
  await expect(mode.getByRole('button', { name: READY_TRIP_LABEL, exact: true })).toBeVisible()
  await expect(mode.getByRole('button', { name: READY_AFTERNOON_LABEL, exact: true })).toBeVisible()
  await expect(mode).not.toContainText('/synthetic/')
  await expect(mode).not.toContainText('frame-01.jpg')

  const commands = (await eventCommands(page)).map((call) => call.command)
  expect(commands.filter((command) => command === 'scan_raw_dump_events')).toHaveLength(1)
  expect((await statusCalls(page)).length).toBeGreaterThanOrEqual(libraryCommands.length + 2)
  expect(commands.indexOf('scan_raw_dump_events')).toBeLessThan(commands.indexOf('get_event_asset_image'))
  const assets = await expectLocalAssetsOnly(page)
  expect(assets).toHaveLength(2)
  expect(assets.map((call) => call.args?.ids)).toEqual(expect.arrayContaining([[TRIP.coverItemId], [AFTERNOON.coverItemId]]))
  for (const asset of assets) expect(asset.args).toMatchObject({ purpose: 'thumbnail', maxPixelSize: 1024 })
  expect(network.leases()).toHaveLength(2)
  expectNoRealNetwork(network)
  expect(errors).toEqual([])

  await page.screenshot({ path: testInfo.outputPath('camera-roll-events.png'), animations: 'disabled' })
  await page.getByRole('button', { name: 'Library', exact: true }).click()
  await expect.poll(() => rawDumpListenerCount(page)).toBe(0)
})

test('Camera Roll is axe-clean at desktop and enlarged phone text, including Viewer and Settings', async ({ page }, testInfo) => {
  const { network, errors } = await openFixture(page, { clusters: EVENTS, status: configuredStatus() })
  await activateCameraRoll(page)
  await waitForReadyCovers(page)

  await expect(page.locator('meta[name="text-scale"]')).toHaveAttribute('content', 'scale')
  expect((await new AxeBuilder({ page }).include('[data-camera-roll-mode]').analyze()).violations).toEqual([])

  const mode = page.locator('[data-camera-roll-mode]')
  const firstCard = mode.locator('.event-card-open').first()
  const fontSize = await firstCard.evaluate((element) => Number.parseFloat(getComputedStyle(element).fontSize))
  await page.setViewportSize({ width: 390, height: 844 })
  await page.addStyleTag({ content: 'html { font-size: 200% !important; }' })
  await page.evaluate(() => document.fonts.ready)
  expect(await firstCard.evaluate((element) => Number.parseFloat(getComputedStyle(element).fontSize))).toBeCloseTo(fontSize * 2, 1)
  const width = await mode.evaluate((element) => ({ client: element.clientWidth, scroll: element.scrollWidth }))
  expect(width.scroll).toBeLessThanOrEqual(width.client + 1)
  expect((await new AxeBuilder({ page }).include('[data-camera-roll-mode]').analyze()).violations).toEqual([])
  await mode.screenshot({ path: testInfo.outputPath('camera-roll-phone-large-text.png'), animations: 'disabled' })

  await mode.getByRole('button', { name: READY_TRIP_LABEL, exact: true }).click()
  const viewer = page.getByRole('dialog', { name: /— Camera Roll$/ })
  await expect(viewer).toBeVisible()
  const matrix = viewer.locator('.event-curation-picker')
  await expect(matrix).toBeVisible()
  await expect.poll(() => viewer.locator('img[src^="http://manorama-event.localhost/"]').first()
    .evaluate((image) => (image as HTMLImageElement).naturalWidth)).toBe(640)
  await viewer.evaluate((element) => Promise.all(element.getAnimations({ subtree: true }).map((animation) => animation.finished)))
  expect((await new AxeBuilder({ page }).include('[role="dialog"]').analyze()).violations).toEqual([])

  // The matrix scans clean; the strip underneath it must as well.
  await matrix.locator('.event-curation-open').first().click()
  await expect(matrix).toHaveCount(0)
  await expect(viewer.locator('[data-chrome-position]')).toHaveText(`1 of ${TRIP.itemIds.length}`)
  await viewer.evaluate((element) => Promise.all(element.getAnimations({ subtree: true }).map((animation) => animation.finished)))
  expect((await new AxeBuilder({ page }).include('[role="dialog"]').analyze()).violations).toEqual([])
  await viewer.screenshot({ path: testInfo.outputPath('camera-roll-phone-viewer-large-text.png'), animations: 'disabled' })

  // The library pill climbs to the matrix, and Close is the way out.
  await viewer.locator('[data-chrome-library]').click()
  await expect(matrix).toBeVisible()
  await viewer.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(viewer).toHaveCount(0)
  await expect(mode).toBeVisible()

  await openSettings(page)
  const settings = '.web-settings .camera-roll-settings'
  await expect(page.locator(settings)).toBeVisible()
  expect((await new AxeBuilder({ page }).include(settings).analyze()).violations).toEqual([])
  await page.locator(settings).screenshot({ path: testInfo.outputPath('camera-roll-phone-settings-large-text.png'), animations: 'disabled' })
  await expectLocalAssetsOnly(page)
  expectNoRealNetwork(network)
  expect(errors).toEqual([])
})

test('the matrix drills into the strip; every exit restores Camera Roll and trigger focus', async ({ page }, testInfo) => {
  const { network, errors } = await openFixture(page, { clusters: EVENTS, status: configuredStatus() })
  const pill = await activateCameraRoll(page)
  await waitForReadyCovers(page)
  const scansBeforeViewer = await scanCalls(page)

  // The card opens the event's matrix — home — never the strip directly,
  // and matrix cells lease thumbnails, not viewer originals.
  const tripCard = page.getByRole('button', { name: READY_TRIP_LABEL, exact: true })
  await tripCard.click()
  const viewer = page.getByRole('dialog', { name: /— Camera Roll$/ })
  await expect(viewer).toBeVisible()
  const matrix = viewer.locator('.event-curation-picker')
  await expect(matrix).toBeVisible()
  expect((await assetCalls(page)).every((call) => call.args?.purpose !== 'viewer')).toBe(true)

  // A cell drills into the strip at its own frame — here the second
  // photograph, so the position pill and the lease batch agree.
  const cells = matrix.locator('.event-curation-open')
  await expect(cells).toHaveCount(TRIP.itemIds.length)
  await cells.nth(1).click()
  await expect(matrix).toHaveCount(0)
  await expect(viewer.locator('[data-chrome-position]')).toHaveText(`2 of ${TRIP.itemIds.length}`)
  await expect.poll(async () => (await assetCalls(page)).some((call) =>
    call.args?.purpose === 'viewer' && call.args?.ids?.includes(TRIP.itemIds[1]))).toBe(true)
  const viewerLease = viewer.locator('img[src^="http://manorama-event.localhost/"]').first()
  await expect(viewerLease).toBeVisible()
  await expect.poll(() => viewerLease.evaluate((image) => (image as HTMLImageElement).naturalWidth)).toBe(640)
  expect(await viewerLease.getAttribute('src')).toMatch(/^http:\/\/manorama-event\.localhost\/[0-9a-f]{32}$/)
  await page.screenshot({ path: testInfo.outputPath('camera-roll-viewer-day-two.png'), animations: 'disabled' })

  // Escape climbs one level — back to the matrix, not out of the viewer.
  await page.keyboard.press('Escape')
  await expect(matrix).toBeVisible()
  await expect(viewer).toBeVisible()

  // The library pill answers the same climb from the strip.
  await cells.nth(0).click()
  await expect(viewer.locator('[data-chrome-position]')).toHaveText(`1 of ${TRIP.itemIds.length}`)
  await viewer.locator('[data-chrome-library]').click()
  await expect(matrix).toBeVisible()

  // Close is the way out: the mode is visible underneath and focus returns
  // to the card that opened the viewer.
  await viewer.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(viewer).toHaveCount(0)
  await expect(page.locator('[data-camera-roll-mode]')).toBeVisible()
  await expect(pill).toHaveAttribute('aria-pressed', 'true')
  await expect(tripCard).toBeFocused()
  expect(await scanCalls(page)).toEqual(scansBeforeViewer)
  await expect.poll(() => rawDumpListenerCount(page)).toBe(1)

  // The released overlay must not consume the next Escape or close the rail.
  await page.keyboard.press('Escape')
  await expect(page.locator('[data-camera-roll-mode]')).toBeVisible()
  await expect(viewer).toHaveCount(0)
  await expectLocalAssetsOnly(page)
  expectNoRealNetwork(network)
  expect(errors).toEqual([])

  await page.getByRole('button', { name: 'Library', exact: true }).click()
  await expect.poll(() => rawDumpListenerCount(page)).toBe(0)
})

test('an unconfigured source shows the declaration path without scanning or loading previews', async ({ page }) => {
  const { network, errors } = await openFixture(page, {
    clusters: EVENTS,
    status: { ...RAW_DUMP_NOT_CONFIGURED },
  })
  await activateCameraRoll(page)
  await expect(page.getByText('No Camera Roll folder', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Choose folder', exact: true })).toBeVisible()
  await expectQuietEventCommands(page)
  expect(await assetCalls(page)).toHaveLength(0)
  expect(network.leases()).toEqual([])

  // The folder is assignable in place — no detour through Settings: the
  // pick command fires from the empty state itself, and the scan follows
  // the declaration rather than anticipating it.
  const beforePick = await eventCommands(page)
  await page.getByRole('button', { name: 'Choose folder', exact: true }).click()
  await expect.poll(async () => (await commandsSince(page, beforePick))
    .some((call) => call.command === 'pick_raw_dump_root')).toBe(true)
  await expect(page.locator('.web-settings')).toHaveCount(0)
  expectNoRealNetwork(network)
  expect(errors).toEqual([])
})

test('a configured but denied/unavailable source never scans and can retry honestly', async ({ page }) => {
  const unavailable: RawDumpStatus = {
    ...configuredStatus(),
    isAvailable: false,
    authorization: 'denied',
    selectedPhotoCount: 0,
    downloadCloudOnOpen: false,
    lastIndexedAt: null,
    eventCount: 0,
  }
  const { network, errors } = await openFixture(page, { clusters: EVENTS, status: unavailable })
  await activateCameraRoll(page)
  await expect(page.getByText('Camera Roll is unavailable', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Try again', exact: true })).toBeVisible()
  const beforeRetry = await eventCommands(page)
  await page.getByRole('button', { name: 'Try again', exact: true }).click()
  await expect(page.getByText('Camera Roll is unavailable', { exact: true })).toBeVisible()
  await expectOnlyStatusSince(page, beforeRetry)
  await expectQuietEventCommands(page)
  expect(network.leases()).toEqual([])

  await page.evaluate((next) => {
    ;(window as unknown as { __eventControl?: EventBridgeControls }).__eventControl?.setStatus(next)
  }, configuredStatus())
  await page.getByRole('button', { name: 'Try again', exact: true }).click()
  await waitForReadyCovers(page)
  expect(await scanCalls(page)).toHaveLength(1)
  await expectLocalAssetsOnly(page)
  expectNoRealNetwork(network)
  expect(errors).toEqual([])
})

test('an empty source reports no events without any asset command or lease request', async ({ page }) => {
  const { network, errors } = await openFixture(page, { clusters: [], status: configuredStatus([]) })
  await activateCameraRoll(page)
  await expect(page.getByText('No events in this folder.', { exact: true })).toBeVisible()
  expect(await scanCalls(page)).toHaveLength(1)
  expect(await assetCalls(page)).toHaveLength(0)
  expect((await eventCommands(page)).map((call) => call.command)).not.toContain('reveal_event_asset')
  expect(network.leases()).toEqual([])
  expectNoRealNetwork(network)
  expect(errors).toEqual([])
})

test('cloud-only covers and originals never download; reveal is the sole explicit source action', async ({ page }) => {
  const { network, errors } = await openFixture(page, {
    clusters: [AFTERNOON],
    status: configuredStatus([AFTERNOON]),
    assets: { [AFTERNOON.coverItemId]: { state: 'cloudOnly', width: 640, height: 480 } },
  })
  await activateCameraRoll(page)
  const cloudCard = page.getByRole('button', { name: CLOUD_AFTERNOON_LABEL, exact: true })
  await expect(cloudCard).toBeVisible()
  await expect(cloudCard).toContainText('Not downloaded')
  expect(await assetCalls(page)).toHaveLength(1)
  expect(network.leases()).toEqual([])

  await cloudCard.click()
  const viewer = page.getByRole('dialog', { name: /— Camera Roll$/ })
  await expect(viewer).toBeVisible()
  const placeholder = viewer.locator('[data-event-placeholder]')
  await expect(placeholder).toBeVisible()
  await expect(placeholder.getByRole('status')).toHaveText('Not downloaded')
  await expect(placeholder.getByRole('button', { name: 'Reveal in folder', exact: true })).toBeVisible()
  expect(await assetCalls(page)).toHaveLength(2)
  expect(network.leases()).toEqual([])

  await placeholder.getByRole('button', { name: 'Reveal in folder', exact: true }).click()
  await expect.poll(async () => (await eventCalls(page)).filter((call) => call.command === 'reveal_event_asset'))
    .toEqual([{ command: 'reveal_event_asset', args: { id: AFTERNOON.coverItemId } }])
  expect(network.leases()).toEqual([])
  expect(await assetCalls(page)).toHaveLength(2)
  await viewer.locator('[data-chrome-library]').click()
  await expect(cloudCard).toBeFocused()
  await expectLocalAssetsOnly(page)
  expectNoRealNetwork(network)
  expect(errors).toEqual([])
})

test('a source revision cancels a late viewer reply before it reaches the DOM or network', async ({ page }) => {
  const id = AFTERNOON.coverItemId
  const { network, errors } = await openFixture(page, {
    clusters: [AFTERNOON],
    status: configuredStatus([AFTERNOON]),
    assets: { [id]: { state: 'ready', width: 640, height: 480, hold: true, holdPurpose: 'viewer' } },
  })
  await activateCameraRoll(page)
  await expect(page.getByRole('button', { name: READY_AFTERNOON_LABEL, exact: true })).toBeVisible()
  await expect.poll(() => pendingEventAssets(page)).toBe(0)
  await expect.poll(() => network.leases().length).toBe(1)
  const leasesBeforeViewer = network.leases().length
  const card = page.getByRole('button', { name: READY_AFTERNOON_LABEL, exact: true })
  await card.click()
  const viewer = page.getByRole('dialog', { name: /— Camera Roll$/ })
  await expect(viewer).toBeVisible()
  await expect.poll(async () => (await assetCalls(page)).some((call) => call.args?.purpose === 'viewer')).toBe(true)
  await expect.poll(() => pendingEventAssets(page)).toBe(1)

  await emitRawDumpChanged(page)
  await expect(viewer).toHaveCount(0)
  await expect(page.getByText('Folder changed since this was indexed.', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Re-scan the changed folder', exact: true })).toBeVisible()
  await releaseEventAssets(page)
  await expect.poll(() => pendingEventAssets(page)).toBe(0)
  expect(network.leases()).toHaveLength(leasesBeforeViewer)
  await expect.poll(() => rawDumpListenerCount(page)).toBe(1)

  await page.getByRole('button', { name: 'Re-scan the changed folder', exact: true }).click()
  await expect(page.getByText('Folder changed since this was indexed.', { exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: READY_AFTERNOON_LABEL, exact: true })).toBeVisible()
  const scans = await scanCalls(page)
  expect(scans).toHaveLength(2)
  expect(scans[1]?.args).toEqual({ force: true })
  await expectLocalAssetsOnly(page)
  expectNoRealNetwork(network)
  expect(errors).toEqual([])

  await page.getByRole('button', { name: 'Library', exact: true }).click()
  await expect.poll(() => rawDumpListenerCount(page)).toBe(0)
  await page.keyboard.press('Escape')
  await expect(page.locator('[data-camera-roll-mode]')).toHaveCount(0)
})

test.describe('intrinsic event covers', () => {
  test.use({ deviceScaleFactor: 2 })

  test('intrinsic covers stay honest and bounded at desktop and phone widths', async ({ page }, testInfo) => {
    const shapes = [
      { name: 'landscape', width: 1600, height: 1000 },
      { name: 'portrait', width: 1000, height: 1600 },
      { name: 'square', width: 800, height: 800 },
      { name: 'tiny', width: 32, height: 24 },
      { name: 'panorama', width: 1000, height: 5000 },
    ]
    const clusters: EventCluster[] = shapes.map((shape, index) => {
      const id = `synthetic/covers/${shape.name}.jpg`
      // Newest first: the grid renders recency-first, so the shape order
      // the assertions compare against must descend in time with it.
      const startDate = Date.UTC(2026, 2, 20 - index, 9)
      return {
        id: `evt_${String(index + 1).repeat(20)}`,
        startDate,
        endDate: Date.UTC(2026, 2, 20 - index, 10),
        isMultiDay: false,
        coverItemId: id,
        itemIds: [id],
        subDays: [],
      }
    })
    const assets = Object.fromEntries(shapes.map((shape) => [
      `synthetic/covers/${shape.name}.jpg`,
      { state: 'ready' as const, width: shape.width, height: shape.height },
    ]))
    const { network, errors } = await openFixture(page, { clusters, assets, status: configuredStatus(clusters) })
    await activateCameraRoll(page)
    await expect(page.locator('.event-card img')).toHaveCount(shapes.length)

    const assertHonestGeometry = async () => {
      const covers = await page.locator('.event-card').evaluateAll((cards) => cards.map((card) => {
        const frame = card.querySelector<HTMLElement>('.event-card-cover')!
        const image = frame.querySelector<HTMLImageElement>('img')!
        const frameBox = frame.getBoundingClientRect()
        const imageBox = image.getBoundingClientRect()
        const frameStyle = getComputedStyle(frame)
        return {
          naturalWidth: image.naturalWidth,
          naturalHeight: image.naturalHeight,
          frameWidth: frameBox.width,
          frameHeight: frameBox.height,
          imageWidth: imageBox.width,
          imageHeight: imageBox.height,
          viewportHeight: window.innerHeight,
          objectFit: getComputedStyle(image).objectFit,
          overflow: frameStyle.overflow,
          borderRadius: frameStyle.borderRadius,
        }
      }))
      expect(covers).toHaveLength(shapes.length)
      for (const [index, cover] of covers.entries()) {
        const shape = shapes[index]!
        expect(cover.naturalWidth).toBe(shape.width)
        expect(cover.naturalHeight).toBe(shape.height)
        // The tile hangs at the photograph's proportions, within the wall's
        // limits; the image never outgrows its tile or its own pixels.
        const aspect = Math.min(4, Math.max(0.5, shape.width / shape.height))
        expect(Math.abs(cover.frameWidth - cover.frameHeight * aspect)).toBeLessThanOrEqual(1.5)
        expect(cover.imageWidth).toBeLessThanOrEqual(cover.frameWidth + 1)
        expect(cover.imageHeight).toBeLessThanOrEqual(cover.frameHeight + 1)
        expect(cover.frameHeight).toBeLessThanOrEqual(cover.viewportHeight / 2 + 1)
        expect(cover.imageWidth).toBeLessThanOrEqual(shape.width / 2 + 1)
        expect(cover.imageHeight).toBeLessThanOrEqual(shape.height / 2 + 1)
        expect(cover.objectFit).toBe('contain')
        expect(cover.overflow).toBe('visible')
        expect(cover.borderRadius).toBe('0px')
      }
    }

    await expect.poll(() => page.locator('.event-card img').evaluateAll((images) =>
      images.every((image) => (image as HTMLImageElement).complete && (image as HTMLImageElement).naturalWidth > 0))).toBe(true)
    await assertHonestGeometry()
    await page.locator('[data-camera-roll-mode]').screenshot({ path: testInfo.outputPath('camera-roll-intrinsic-desktop.png'), animations: 'disabled' })

    await page.setViewportSize({ width: 390, height: 844 })
    await assertHonestGeometry()
    const width = await page.locator('[data-camera-roll-mode]').evaluate((element) => ({ client: element.clientWidth, scroll: element.scrollWidth }))
    expect(width.scroll).toBeLessThanOrEqual(width.client + 1)
    await page.locator('[data-camera-roll-mode]').screenshot({ path: testInfo.outputPath('camera-roll-intrinsic-phone.png'), animations: 'disabled' })
    await expectLocalAssetsOnly(page)
    expectNoRealNetwork(network)
    expect(errors).toEqual([])
  })
})

test('opening Settings retires the controller; a late scan cannot mount events or previews', async ({ page }) => {
  const { network, errors } = await openFixture(page, {
    clusters: [AFTERNOON],
    status: configuredStatus([AFTERNOON]),
    scanHold: true,
  })
  await activateCameraRoll(page)
  await expect.poll(() => scanCalls(page).then((calls) => calls.length)).toBe(1)
  await expect.poll(() => pendingEventScans(page)).toBe(1)
  const beforeSettings = await eventCommands(page)

  // Desktop has no cancel-scan IPC. Opening Settings unmounts the controller,
  // advances its generation and unlistens; the native reply may finish later,
  // but it must never reach this retired controller or start a preview read.
  await openSettings(page)
  await expect(page.locator('[data-camera-roll-mode]')).toHaveCount(0)
  await expect.poll(() => rawDumpListenerCount(page)).toBe(0)
  await expectOnlyStatusSince(page, beforeSettings)
  await releaseEventScans(page)
  await expect.poll(() => pendingEventScans(page)).toBe(0)
  await expect(page.locator('[data-event-card]')).toHaveCount(0)
  expect(await assetCalls(page)).toHaveLength(0)
  expect(network.leases()).toEqual([])

  await closeSettings(page)
  await expect(page.locator('[data-camera-roll-mode]')).toBeVisible()
  await expect.poll(() => pendingEventScans(page)).toBe(1)
  await releaseEventScans(page)
  await expect.poll(() => pendingEventScans(page)).toBe(0)
  await expect(page.getByRole('button', { name: READY_AFTERNOON_LABEL, exact: true })).toBeVisible()
  expect(await scanCalls(page)).toHaveLength(2)
  await expectLocalAssetsOnly(page)
  expectNoRealNetwork(network)
  expect(errors).toEqual([])

  await page.getByRole('button', { name: 'Library', exact: true }).click()
  await expect.poll(() => rawDumpListenerCount(page)).toBe(0)
})

test.describe('multi-folder Camera Roll review states', () => {
  const reviewDir = resolve(process.cwd(), '.work/camera-roll-folders-review')
  mkdirSync(reviewDir, { recursive: true })

  const folderRows: RawDumpFolderStatus[] = [
    {
      id: '11111111-1111-4111-8111-111111111111',
      label: 'DCIM',
      location: '/Volumes/EOS DIGITAL',
      selected: true,
      isAvailable: true,
      needsReselection: false,
      itemCount: 128,
      namespace: '',
    },
    {
      id: '22222222-2222-4222-8222-222222222222',
      label: 'DCIM',
      location: '~/Pictures/Import',
      selected: false,
      isAvailable: true,
      needsReselection: false,
      itemCount: 87,
      namespace: '22222222-2222-4222-8222-222222222222',
    },
    {
      id: '33333333-3333-4333-8333-333333333333',
      label: 'Archive',
      location: '/Volumes/Backup',
      selected: true,
      isAvailable: false,
      needsReselection: false,
      itemCount: 42,
      namespace: '33333333-3333-4333-8333-333333333333',
    },
  ]

  const folderStatus = (): RawDumpStatus => ({
    ...configuredStatus(),
    label: '3 folders',
    folders: structuredClone(folderRows),
  })

  const folderEvents = (): FixtureEvents => ({
    clusters: EVENTS,
    status: folderStatus(),
  })

  const searchIds = [TRIP.itemIds[0], TRIP.itemIds[1]]

  const labEvents = (rollLab?: FixtureEvents['rollLab']): FixtureEvents => ({
    ...folderEvents(),
    rollLab,
  })

  // The studio is runtime-gated on the Mac shell stamp, so these fixtures
  // present as the Mac shell against the same desktop bundle every other
  // spec uses — no second server, no build-time flag.
  const openLabFixture = async (page: Page, events: FixtureEvents, theme: 'dark' | 'light') => {
    // Init scripts run before parsing starts, when documentElement is still
    // null — stamp as soon as the root element exists instead. Module scripts
    // only execute once parsing completes, so the studio gate still reads the
    // stamp before the bundle's first render.
    await page.addInitScript(() => {
      new MutationObserver((_, observer) => {
        if (document.documentElement) {
          document.documentElement.dataset.macosShell = '1'
          observer.disconnect()
        }
      }).observe(document, { childList: true })
    })
    return openFixture(page, events, desktopUrl, theme)
  }

  const openMoreLikeThis = async (page: Page) => {
    await activateCameraRoll(page)
    await waitForReadyCovers(page)
    await page.getByRole('button', { name: READY_AFTERNOON_LABEL, exact: true }).click()
    const viewer = page.getByRole('dialog', { name: /— Camera Roll$/ })
    await expect(viewer).toBeVisible()
    await viewer.getByRole('button', { name: 'Photograph options', exact: true }).click()
    await page.getByRole('dialog', { name: 'Photograph options', exact: true })
      .getByRole('button', { name: 'More like this', exact: true }).click()
    await expect(viewer).toHaveCount(0)
    await expect(page.getByRole('heading', { name: 'More like this', exact: true })).toBeVisible()
  }

  const expectTheme = async (page: Page, theme: 'dark' | 'light') => {
    expect(await page.locator('html').evaluate((element) => element.classList.contains('light'))).toBe(theme === 'light')
  }

  const shot = (theme: 'dark' | 'light', name: string) => resolve(reviewDir, `${name}-${theme}.png`)

  for (const theme of ['dark', 'light'] as const) {
    test(`folder sheet rows, removal focus, accessibility and large text (${theme})`, async ({ page }) => {
      const { network, errors } = await openLabFixture(page, folderEvents(), theme)
      await activateCameraRoll(page)
      await waitForReadyCovers(page)
      await expectTheme(page, theme)

      await page.getByRole('button', { name: 'Camera Roll folders', exact: true }).click()
      const sheet = page.getByRole('dialog', { name: 'Camera Roll folders', exact: true })
      await expect(sheet).toBeVisible()
      const rows = sheet.locator('.roll-folder-row')
      await expect(rows).toHaveCount(3)
      await expect(rows.nth(0)).toContainText('DCIM')
      await expect(rows.nth(0)).toContainText('/Volumes/EOS DIGITAL')
      await expect(rows.nth(1)).toContainText('DCIM')
      await expect(rows.nth(1)).toContainText('~/Pictures/Import')
      await expect(rows.nth(0).getByRole('switch', { name: 'DCIM', exact: true })).toHaveAttribute('aria-checked', 'true')
      await expect(rows.nth(1).getByRole('switch', { name: 'DCIM', exact: true })).toHaveAttribute('aria-checked', 'false')
      await expect(rows.nth(2)).toContainText('Not connected. Its photographs return when the drive does.')
      await expect(rows.nth(0)).toContainText('128 photographs')
      await expect(rows.nth(1)).toContainText('Switched off. 87 photographs waiting.')
      await expect(rows.nth(0).locator('.roll-folder-strip img').first()).toBeVisible()
      expect((await new AxeBuilder({ page }).include('[role="dialog"]').analyze()).violations).toEqual([])
      await page.screenshot({ path: shot(theme, 'folder-sheet'), animations: 'disabled' })

      const cdp = await page.context().newCDPSession(page)
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: true })
      await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true })
      expect(await page.evaluate(() => matchMedia('(hover: none)').matches)).toBe(true)
      const targetSizes = await sheet.locator('.roll-folder-switch, .roll-folder-row button, .roll-folder-add button')
        .evaluateAll((elements) => elements.map((element) => {
          const box = element.getBoundingClientRect()
          return { width: box.width, height: box.height }
        }))
      expect(targetSizes.length).toBeGreaterThan(0)
      for (const size of targetSizes) {
        expect(size.width).toBeGreaterThanOrEqual(44)
        expect(size.height).toBeGreaterThanOrEqual(44)
      }
      await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false })
      await cdp.send('Emulation.clearDeviceMetricsOverride')

      const removeArchive = rows.nth(2).getByRole('button', { name: 'Remove Archive', exact: true })
      await removeArchive.click()
      const cancel = sheet.getByRole('button', { name: 'Cancel', exact: true })
      await expect(sheet).toContainText('Remove Archive from Camera Roll? The photographs stay where they are.')
      await expect(cancel).toBeFocused()
      await page.screenshot({ path: shot(theme, 'folder-sheet-confirm'), animations: 'disabled' })
      await cancel.click()
      await expect(removeArchive).toBeFocused()
      await removeArchive.click()
      await sheet.getByRole('button', { name: 'Remove', exact: true }).click()
      await expect(rows).toHaveCount(2)
      await expect(sheet).not.toContainText('/Volumes/Backup')

      await page.setViewportSize({ width: 390, height: 844 })
      await page.addStyleTag({ content: 'html { font-size: 200% !important; }' })
      await page.evaluate(() => document.fonts.ready)
      // Sheet and row transitions can still be settling when the suite is
      // slow; the measurement must read the resting layout, not a frame.
      await page.evaluate(() => Promise.all(document.getAnimations().map((animation) => animation.finished)))
      const overflow = await page.evaluate(() => ({
        client: document.documentElement.clientWidth,
        scroll: document.documentElement.scrollWidth,
      }))
      expect(overflow.scroll).toBeLessThanOrEqual(overflow.client + 1)
      expectNoRealNetwork(network)
      expect(errors).toEqual([])
    })

    test(`folder scan progress is visible below the Camera Roll title (${theme})`, async ({ page }) => {
      const { network, errors } = await openLabFixture(page, {
        ...folderEvents(),
        scanHold: true,
        scanProgress: { done: 1204, total: 8806 },
      }, theme)
      await activateCameraRoll(page)
      await expectTheme(page, theme)
      await expect(page.getByText('Reading new photographs — 1,204 of 8,806', { exact: true })).toBeVisible()
      const copy = page.locator('.scan-progress-copy')
      const title = page.locator('#camera-roll-title')
      const copyBox = await copy.boundingBox()
      const titleBox = await title.boundingBox()
      expect(copyBox && titleBox ? copyBox.y - (titleBox.y + titleBox.height) : -1).toBeGreaterThanOrEqual(0)
      const bar = page.locator('.scan-progress [role="progressbar"]')
      await expect(bar).toHaveAttribute('aria-valuenow', '1204')
      await page.screenshot({ path: shot(theme, 'scan-progress'), animations: 'disabled' })
      await releaseEventScans(page)
      expectNoRealNetwork(network)
      expect(errors).toEqual([])
    })

    test(`collections list and web fallback menu (${theme})`, async ({ page }) => {
      // Varied aspects per photograph so the square walls hang differently:
      // one landscape, one portrait, one panorama among plain frames.
      const assets = {
        [TRIP.itemIds[0]]: { state: 'ready' as const, width: 1600, height: 1000 },
        [TRIP.itemIds[1]]: { state: 'ready' as const, width: 900, height: 1600 },
        [TRIP.itemIds[2]]: { state: 'ready' as const, width: 3000, height: 1000 },
        [AFTERNOON.itemIds[0]]: { state: 'ready' as const, width: 1200, height: 1200 },
      }
      const books = [
        { id: '99999999-9999-4999-8999-999999999991', title: 'Weekend in Bangkok', ids: [TRIP.itemIds[0]], notes: {} },
        { id: '99999999-9999-4999-8999-999999999992', title: 'Portraits of the city', ids: [TRIP.itemIds[1], AFTERNOON.itemIds[0]], notes: {} },
        { id: '99999999-9999-4999-8999-999999999993', title: 'Every frame of the trip', ids: [...TRIP.itemIds, ...AFTERNOON.itemIds], notes: {} },
        { id: '99999999-9999-4999-8999-999999999994', title: 'Panoramas', ids: [TRIP.itemIds[2], TRIP.itemIds[0], AFTERNOON.itemIds[0]], notes: {} },
        { id: '99999999-9999-4999-8999-999999999995', title: 'A collection with a rather long title that must ellipsize', ids: [TRIP.itemIds[0], TRIP.itemIds[1]], notes: {} },
      ]
      const { network, errors } = await openLabFixture(page, labEvents({
        ready: 12,
        total: 12,
        searchIds,
        books,
      }), theme)
      await activateCameraRoll(page)
      await waitForReadyCovers(page)
      await expectTheme(page, theme)
      await page.getByRole('button', { name: /Collections/ }).first().click()
      await expect(page.getByRole('heading', { name: 'Collections', exact: true })).toBeVisible()
      await expect(page.getByRole('button', { name: 'Weekend in Bangkok', exact: true }).first()).toBeVisible()
      // The library hangs one square wall per collection in a responsive grid.
      await expect(page.locator('.roll-squarewall')).toHaveCount(5)
      await expect.poll(() => page.locator('.roll-squarewall img').evaluateAll((images) =>
        images.filter((image) => (image as HTMLImageElement).complete && (image as HTMLImageElement).naturalWidth > 0).length)).toBeGreaterThan(4)
      for (const square of await page.locator('.roll-squarewall').all()) {
        const box = await square.boundingBox()
        expect(Math.abs(box!.width - box!.height)).toBeLessThanOrEqual(1.5)
      }
      // A long title is cut short; it never widens its own column.
      const widths = await page.locator('.roll-squarewall').evaluateAll((squares) => squares.map((square) => square.getBoundingClientRect().width))
      expect(Math.max(...widths) - Math.min(...widths)).toBeLessThanOrEqual(1)
      // Every photograph keeps its proportions — never stretched, however it spills.
      const frames = await page.locator('.roll-squarewall img').evaluateAll((images) => images.map((image) => {
        const box = image.getBoundingClientRect()
        return {
          width: box.width, height: box.height,
          naturalWidth: (image as HTMLImageElement).naturalWidth,
          naturalHeight: (image as HTMLImageElement).naturalHeight,
          objectFit: getComputedStyle(image).objectFit,
        }
      }))
      expect(frames.length).toBeGreaterThan(4)
      for (const frame of frames) {
        expect(frame.objectFit).toBe('contain')
        expect(Math.abs(frame.width / frame.height - frame.naturalWidth / frame.naturalHeight)).toBeLessThan(0.02)
      }
      // The ellipsis answers only the bottom boundary: covers the bottom
      // edge cuts carry a mask running downward, everything else is clean.
      await expect.poll(() => page.locator('.roll-squarewall-cover').evaluateAll((covers) =>
        covers.filter((cover) => getComputedStyle(cover).maskImage.includes('linear-gradient')).length)).toBeGreaterThan(0)
      const masks = await page.locator('.roll-squarewall-cover').evaluateAll((covers) => covers.map((cover) => getComputedStyle(cover).maskImage))
      expect(masks.some((mask) => mask.includes('linear-gradient'))).toBe(true)
      expect(masks.some((mask) => mask === 'none')).toBe(true)
      for (const mask of masks) {
        // `to bottom` is the default direction and serializes away in the
        // computed style, so a downward fade shows no keyword at all — what
        // must never appear is a keyword for any other direction.
        if (mask.includes('linear-gradient')) {
          expect(mask).not.toMatch(/to (right|left|top)/)
        }
      }
      // The frames themselves never carry a mask — the flanks are clean cuts.
      const frameMasks = await page.locator('.roll-squarewall-frame').evaluateAll((frames) => frames.map((frame) => getComputedStyle(frame).maskImage))
      expect(frameMasks.every((mask) => mask === 'none')).toBe(true)
      await page.screenshot({ path: shot(theme, 'collections-list'), animations: 'disabled' })
      await page.setViewportSize({ width: 700, height: 900 })
      await expect(page.locator('.roll-squarewall').first()).toBeVisible()
      await page.screenshot({ path: shot(theme, 'collections-list-narrow'), animations: 'disabled' })
      await page.setViewportSize({ width: 1440, height: 900 })
      await page.getByRole('button', { name: 'Options for Weekend in Bangkok', exact: true }).click()
      const menu = page.getByRole('dialog', { name: 'Collection options', exact: true })
      await expect(menu).toBeVisible()
      await expect(menu.getByRole('button', { name: 'Open collection', exact: true })).toBeVisible()
      await expect(menu.getByRole('button', { name: 'Rename…', exact: true })).toBeVisible()
      await expect(menu.getByRole('button', { name: 'Start a variation', exact: true })).toBeVisible()
      await expect(menu.getByRole('button', { name: 'Discovery', exact: true })).toBeVisible()
      await expect(menu.getByRole('button', { name: 'Delete collection…', exact: true })).toBeVisible()
      await page.screenshot({ path: shot(theme, 'collections-menu'), animations: 'disabled' })
      expect((await new AxeBuilder({ page }).include('[data-camera-roll-mode]').analyze()).violations).toEqual([])
      expectNoRealNetwork(network)
      expect(errors).toEqual([])
    })

    test(`delete a collection from the list, with cancel first (${theme})`, async ({ page }) => {
      const book = {
        id: '99999999-9999-4999-8999-999999999999',
        title: 'Weekend in Bangkok',
        ids: [TRIP.itemIds[0]],
        notes: {},
      }
      const other = {
        id: '88888888-8888-4888-8888-888888888888',
        title: 'Weekend in Bangkok',
        ids: [AFTERNOON.itemIds[0]],
        notes: {},
      }
      const { network, errors } = await openLabFixture(page, labEvents({
        ready: 12,
        total: 12,
        searchIds,
        books: [book, other],
      }), theme)
      await activateCameraRoll(page)
      await waitForReadyCovers(page)
      await expectTheme(page, theme)
      await page.getByRole('button', { name: /Collections/ }).first().click()
      await expect(page.locator('.roll-squarewall')).toHaveCount(2)
      await page.getByRole('button', { name: 'Options for Weekend in Bangkok', exact: true }).first().click()
      await page.getByRole('button', { name: 'Delete collection…', exact: true }).click()
      const sheet = page.getByRole('dialog', { name: 'Delete “Weekend in Bangkok”?', exact: true })
      await expect(sheet).toBeVisible()
      await expect(sheet).toContainText('The collection, its choices and its notes are deleted. Your photographs stay where they are.')
      await expect(sheet.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused()
      await page.screenshot({ path: shot(theme, 'collection-delete-confirm'), animations: 'disabled' })
      expect((await new AxeBuilder({ page }).include('[data-camera-roll-mode]').analyze()).violations).toEqual([])
      // Escape cancels: the row stays and nothing is deleted.
      await page.keyboard.press('Escape')
      await expect(sheet).not.toBeVisible()
      await expect(page.locator('.roll-squarewall')).toHaveCount(2)
      // Confirming deletes strictly the one collection: the same-titled
      // survivor stays, and the row never returns.
      await page.getByRole('button', { name: 'Options for Weekend in Bangkok', exact: true }).first().click()
      await page.getByRole('button', { name: 'Delete collection…', exact: true }).click()
      await page.getByRole('dialog', { name: 'Delete “Weekend in Bangkok”?', exact: true })
        .getByRole('button', { name: 'Delete', exact: true }).click()
      await expect(page.locator('.roll-squarewall')).toHaveCount(1)
      await expect(page.getByRole('button', { name: 'Collections', exact: true })).toBeVisible()
      await page.screenshot({ path: shot(theme, 'collection-delete-after'), animations: 'disabled' })
      expectNoRealNetwork(network)
      expect(errors).toEqual([])
    })

    test(`roll search preparation, pause, matches, no matches and large text (${theme})`, async ({ page }) => {
      const { network, errors } = await openLabFixture(page, labEvents({
        ready: 0,
        total: 12,
        searchIds,
        holdPrepare: true,
        holdSearch: true,
      }), theme)
      await openMoreLikeThis(page)
      await expectTheme(page, theme)

      const status = page.locator('.roll-search-status')
      await expect(status).toBeVisible()
      await expect(status).toContainText('Getting your photographs ready to search')
      await expect(status).toContainText('0 of 12')
      const progress = status.locator('progress.roll-search-progress')
      await expect(progress).toBeVisible()
      expect(await progress.evaluate((element) => ({
        value: (element as HTMLProgressElement).value,
        max: (element as HTMLProgressElement).max,
        indeterminate: !(element as HTMLProgressElement).hasAttribute('value'),
      }))).toEqual({ value: 0, max: 12, indeterminate: false })
      await expect(status.getByRole('button', { name: 'Pause', exact: true })).toBeVisible()
      await page.screenshot({ path: shot(theme, 'roll-preparing'), animations: 'disabled' })

      await status.getByRole('button', { name: 'Pause', exact: true }).click()
      await expect(status).toContainText('Paused at 0 of 12.')
      await expect.poll(() => pendingRollPrepare(page)).toBe(1)
      await releaseRollPrepare(page)
      await expect(status).toContainText('Paused at 4 of 12.')
      await expect.poll(() => pendingRollSearch(page)).toBe(1)
      await page.screenshot({ path: shot(theme, 'roll-paused'), animations: 'disabled' })

      await status.getByRole('button', { name: 'Continue', exact: true }).click()
      await releaseRollSearch(page)
      for (let step = 0; step < 2; step += 1) {
        await expect.poll(() => pendingRollPrepare(page)).toBe(1)
        await releaseRollPrepare(page)
      }
      await expect(status).toContainText('Looking for matches…')
      expect(await progress.evaluate((element) => !(element as HTMLProgressElement).hasAttribute('value'))).toBe(true)
      await page.screenshot({ path: shot(theme, 'roll-searching'), animations: 'disabled' })
      await expect.poll(() => pendingRollSearch(page)).toBe(1)
      await releaseRollSearch(page)
      await expect(status).toContainText('2 matches found.')
      const actions = await rollActions(page)
      expect(actions.filter((action) => action === 'prepare')).toHaveLength(3)
      expect(actions.lastIndexOf('wall')).toBeGreaterThan(actions.lastIndexOf('prepare'))
      expect(actions.lastIndexOf('search')).toBeGreaterThan(actions.lastIndexOf('wall'))

      await setRollSearchIds(page, [])
      await page.getByRole('button', { name: 'Refresh matches', exact: true }).click()
      await expect.poll(() => pendingRollSearch(page)).toBe(1)
      await releaseRollSearch(page)
      await expect(status).toContainText('No other photographs look like this one.')
      await page.screenshot({ path: shot(theme, 'roll-no-matches'), animations: 'disabled' })
      expect((await new AxeBuilder({ page }).include('[data-camera-roll-mode]').analyze()).violations).toEqual([])

      await page.setViewportSize({ width: 390, height: 844 })
      await page.addStyleTag({ content: 'html { font-size: 200% !important; }' })
      await page.evaluate(() => document.fonts.ready)
      const overflow = await page.locator('[data-camera-roll-mode]').evaluate((element) => ({
        client: element.clientWidth,
        scroll: element.scrollWidth,
      }))
      expect(overflow.scroll).toBeLessThanOrEqual(overflow.client + 1)
      expectNoRealNetwork(network)
      expect(errors).toEqual([])
    })
  }

  test('the basket fan never overflows its frame or covers its actions', async ({ page }) => {
    // One cluster per shape so each cover is one mark: a 9:16 portrait, a
    // 3:1 panorama, a landscape and a square — the four-photo mixed fan.
    const shapes = [
      { name: 'portrait', width: 900, height: 1600 },
      { name: 'panorama', width: 3000, height: 1000 },
      { name: 'landscape', width: 1600, height: 1000 },
      { name: 'square', width: 1200, height: 1200 },
    ]
    const clusters: EventCluster[] = shapes.map((shape, index) => {
      const id = `synthetic/basket/${shape.name}.jpg`
      const startDate = Date.UTC(2026, 2, 20 - index, 9)
      return {
        id: `evt_${String(index + 1).repeat(20)}`,
        startDate,
        endDate: Date.UTC(2026, 2, 20 - index, 10),
        isMultiDay: false,
        coverItemId: id,
        itemIds: [id],
        subDays: [],
      }
    })
    const assets = Object.fromEntries(shapes.map((shape) => [
      `synthetic/basket/${shape.name}.jpg`,
      { state: 'ready' as const, width: shape.width, height: shape.height },
    ]))
    const { network, errors } = await openLabFixture(page, { clusters, assets, status: configuredStatus(clusters) }, 'dark')
    await activateCameraRoll(page)
    await expect(page.locator('.event-card img')).toHaveCount(shapes.length)
    for (const cluster of clusters) {
      await page.locator(`[data-event-card="${cluster.id}"] .event-card-open`).click({ modifiers: ['Meta'] })
    }
    const fan = page.locator('.basket-fan')
    await expect(fan).toBeVisible()
    await expect(page.locator('.basket-print img')).toHaveCount(4)
    await expect.poll(() => page.locator('.basket-print img').evaluateAll((images) =>
      images.every((image) => (image as HTMLImageElement).complete && (image as HTMLImageElement).naturalWidth > 0))).toBe(true)

    const assertWithinFan = async () => {
      const geometry = await page.evaluate(() => {
        const fanBox = document.querySelector('.basket-fan')!.getBoundingClientRect()
        const actionsBox = document.querySelector('.basket-actions')!.getBoundingClientRect()
        return {
          fan: { top: fanBox.top, bottom: fanBox.bottom, left: fanBox.left, right: fanBox.right },
          actions: { top: actionsBox.top, bottom: actionsBox.bottom, left: actionsBox.left, right: actionsBox.right },
          prints: [...document.querySelectorAll('.basket-print img')].map((image) => {
            const box = image.getBoundingClientRect()
            return {
              top: box.top, bottom: box.bottom, left: box.left, right: box.right,
              // The fan tilts its prints, and a rotated bounding box is not
              // the photograph's frame — the content box is: transforms and
              // the print's white border aside, the ink keeps the ratio.
              width: (image as HTMLImageElement).clientWidth,
              height: (image as HTMLImageElement).clientHeight,
              naturalWidth: (image as HTMLImageElement).naturalWidth,
              naturalHeight: (image as HTMLImageElement).naturalHeight,
            }
          }),
        }
      })
      expect(geometry.prints).toHaveLength(4)
      for (const print of geometry.prints) {
        // Rotated or not, the ink stays inside the fan and off the buttons.
        expect(print.bottom).toBeLessThanOrEqual(geometry.fan.bottom + 1)
        expect(print.top).toBeGreaterThanOrEqual(geometry.fan.top - 1)
        expect(print.bottom).toBeLessThanOrEqual(geometry.actions.top + 1)
        // Proportions are the photograph's own — never stretched.
        const ratio = print.naturalWidth / print.naturalHeight
        const drift = print.width >= print.height
          ? Math.abs(print.width - print.height * ratio)
          : Math.abs(print.height - print.width / ratio)
        // Sub-pixel layout rounds to whole device pixels in the small fan;
        // a stretch would be many times this.
        expect(drift, JSON.stringify(print)).toBeLessThanOrEqual(1.5)
      }
    }
    await assertWithinFan()
    await page.locator('.gallery-basket').screenshot({ path: shot('dark', 'basket-portrait'), animations: 'disabled' })
    // A short window shrinks the fan clamp; the caps must follow.
    await page.setViewportSize({ width: 1440, height: 500 })
    await expect(fan).toBeVisible()
    await assertWithinFan()
    expectNoRealNetwork(network)
    expect(errors).toEqual([])
  })

  test('the Photographs section title keeps the Library title y while preparation changes state', async ({ page }) => {
    const { network, errors } = await openLabFixture(page, labEvents({
      ready: 0,
      total: 12,
      searchIds,
      holdPrepare: true,
    }), 'dark')
    const libraryTitle = page.locator('.gallery-list .lib-section-title').first()
    await expect(libraryTitle).toBeVisible()
    const libraryBox = await libraryTitle.boundingBox()
    expect(libraryBox).toBeTruthy()
    await activateCameraRoll(page)
    const title = page.getByRole('heading', { name: 'Photographs', exact: true })
    await expect(title).toBeVisible()
    const measure = async () => (await title.boundingBox())?.y ?? -1
    const preparingY = await measure()
    expect(Math.abs(preparingY - libraryBox!.y)).toBeLessThanOrEqual(1)
    await page.locator('.roll-prep').getByRole('button', { name: 'Pause', exact: true }).click()
    await expect(page.locator('.roll-prep')).toContainText('Visual search preparation paused')
    const pausedY = await measure()
    expect(Math.abs(pausedY - libraryBox!.y)).toBeLessThanOrEqual(1)
    await releaseRollPrepare(page)
    await expect(page.locator('.roll-prep')).toContainText('Visual search preparation paused')
    await page.locator('.roll-prep').getByRole('button', { name: 'Resume', exact: true }).click()
    for (let step = 0; step < 2; step += 1) {
      await expect.poll(() => pendingRollPrepare(page)).toBe(1)
      await releaseRollPrepare(page)
    }
    await expect(page.locator('.roll-prep')).toHaveCount(0)
    const finishedY = await measure()
    expect(Math.abs(finishedY - libraryBox!.y)).toBeLessThanOrEqual(1)
    expectNoRealNetwork(network)
    expect(errors).toEqual([])
  })

  test('the Photographs section title keeps the Library title y in the preparation error state', async ({ page }) => {
    const { network, errors } = await openLabFixture(page, labEvents({
      ready: 0,
      total: 12,
      searchIds,
      failPrepare: true,
    }), 'dark')
    const libraryTitle = page.locator('.gallery-list .lib-section-title').first()
    await expect(libraryTitle).toBeVisible()
    const libraryBox = await libraryTitle.boundingBox()
    expect(libraryBox).toBeTruthy()
    await activateCameraRoll(page)
    const title = page.getByRole('heading', { name: 'Photographs', exact: true })
    await expect(title).toBeVisible()
    const alert = page.locator('.roll-prep-alert[role="alert"]')
    await expect(alert).toContainText('Preparation stopped')
    await expect(alert.getByRole('button', { name: 'Try again', exact: true })).toBeVisible()
    // The alert owns the title slot: the preparation bar is not alongside it.
    await expect(page.locator('[aria-label="Visual search preparation"]')).toHaveCount(0)
    const errorY = (await title.boundingBox())?.y ?? -1
    expect(Math.abs(errorY - libraryBox!.y)).toBeLessThanOrEqual(1)
    expectNoRealNetwork(network)
    expect(errors).toEqual([])
  })

  test('reduced motion leaves the indeterminate scan progress still', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' })
    const { network, errors } = await openLabFixture(page, {
      ...folderEvents(),
      scanHold: true,
    }, 'dark')
    await activateCameraRoll(page)
    const bar = page.locator('.scan-progress [role="progressbar"]')
    await expect(bar).toBeVisible()
    expect(await bar.getAttribute('aria-valuenow')).toBeNull()
    expect(await bar.evaluate((element) =>
      element.getAnimations({ subtree: true }).filter((animation) => animation.playState === 'running').length)).toBe(0)
    await releaseEventScans(page)
    expectNoRealNetwork(network)
    expect(errors).toEqual([])
  })

  test('reduced motion leaves the indeterminate search progress still', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' })
    const { network, errors } = await openLabFixture(page, labEvents({
      ready: 12,
      total: 12,
      searchIds,
      holdSearch: true,
    }), 'dark')
    await openMoreLikeThis(page)
    const progress = page.locator('.roll-search-status progress.roll-search-progress')
    await expect(progress).toBeVisible()
    expect(await progress.evaluate((element) => !(element as HTMLProgressElement).hasAttribute('value'))).toBe(true)
    expect(await progress.evaluate((element) =>
      element.getAnimations().filter((animation) => animation.playState === 'running').length)).toBe(0)
    expectNoRealNetwork(network)
    expect(errors).toEqual([])
  })
})
