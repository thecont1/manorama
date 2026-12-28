import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { Window } from 'happy-dom'
import { Capacitor } from '@capacitor/core'
import { useState } from 'hono/jsx'
import { render } from 'hono/jsx/dom'
import { closeTopOverlay, overlayDepth, releaseAllOverlays } from '../../app/lib/overlay-stack'
import { createEventClustering, type EventClusteringBridge } from '../lib/event-clustering'
import { canUseCameraRoll } from '../../packages/core/account'
import type { EventCluster, RawDumpStatus } from '../../packages/core/event-clustering'
import CameraRoll, { CameraRollFolderAction, LibraryPlaces } from './CameraRoll'
import GalleryList from './GalleryList'

const first: EventCluster = {
  id: 'evt_0123456789abcdef0123', startDate: new Date(2026, 2, 12).getTime(), endDate: new Date(2026, 2, 13).getTime(),
  isMultiDay: true, coverItemId: 'a', itemIds: ['a', 'b'],
  subDays: [{ id: '2026-03-12', date: new Date(2026, 2, 12).getTime(), itemIds: ['a'] }, { id: '2026-03-13', date: new Date(2026, 2, 13).getTime(), itemIds: ['b'] }],
}
const second: EventCluster = {
  id: 'evt_abcdef0123456789abcd', startDate: new Date(2026, 3, 1).getTime(), endDate: new Date(2026, 3, 1).getTime(),
  isMultiDay: false, coverItemId: 'c0', itemIds: Array.from({ length: 1201 }, (_, index) => `c${index}`), subDays: [],
}
const original = 'file:///private/container/tmp/event-originals/01234567-0123-0123-0123-012345678901/01234567-0123-0123-0123-012345678902.jpg'
const thumb = `file:///private/container/Library/Caches/event-thumbs/${'a'.repeat(64)}.jpg`
const deferred = <T,>() => { let resolve!: (value: T) => void; const promise = new Promise<T>((done) => { resolve = done }); return { promise, resolve } }
const fake = (patch: Partial<EventClusteringBridge> = {}) => {
  let configured = true
  let authorization: RawDumpStatus['authorization'] = 'authorized'
  let scans = 0
  let probes = 0
  let picks = 0
  const requests: Parameters<EventClusteringBridge['getEventAssetImage']>[0][] = []
  const released: string[] = []
  const cancelled: string[] = []
  const listeners = new Map<string, (value: unknown) => void>()
  // Asset requests are recorded at the bridge boundary even when a test
  // patches the implementation — a pending-request fixture must not go blind
  // to the requests it is measuring.
  const { getEventAssetImage: patchedAssets, ...restPatch } = patch
  const defaultAssets: EventClusteringBridge['getEventAssetImage'] = async (request) => ({ items: request.ids.map((id) => ({ id, url: request.purpose === 'thumbnail' ? thumb : original, width: 20, height: 10, state: 'ready' as const })) })
  const bridge: EventClusteringBridge = {
    getRawDumpStatus: async () => { probes++; return { configured, authorization, label: 'Camera Roll', isAvailable: authorization === 'authorized' || authorization === 'limited', lastIndexedAt: null, eventCount: 2, selectedPhotoCount: 1203, downloadCloudOnOpen: false } },
    scanRawDumpEvents: async () => { scans++; return { clusters: [first, second], screenshotCount: 0, rootPath: null } },
    pickRawDumpRoot: async () => { picks++; configured = true; listeners.get('eventLibraryChanged')?.({}); return { label: 'Camera Roll', itemCount: 1203, rootPath: null } },
    clearRawDumpRoot: async () => { configured = false; listeners.get('eventLibraryChanged')?.({}); return null },
    getEventAssetImage: async (request) => { requests.push(request); return (patchedAssets ?? defaultAssets)(request) },
    cancelEventAssetImage: async ({ ids }) => { cancelled.push(...ids); return null },
    releaseEventAssetImages: async ({ urls }) => { released.push(...urls); return null },
    setEventCloudDownload: async () => null, presentLimitedLibraryPicker: async () => null,
    openEventPhotosSettings: async () => null, openEventAssetInPhotos: async () => null,
    copyEventAssets: async () => ({ rootPath: '/x', copied: 1, failed: [], renamed: {} }),
    addListener: async (event, listener) => { listeners.set(event, listener); return { remove: async () => { if (listeners.get(event) === listener) listeners.delete(event) } } },
    ...restPatch,
  }
  return { client: createEventClustering(bridge, () => 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="20" height="10"/>'), requests, released, cancelled, listeners,
    get scans() { return scans }, get probes() { return probes }, get picks() { return picks },
    permission(value: RawDumpStatus['authorization']) { authorization = value; listeners.get('eventLibraryChanged')?.({}) },
    undeclare() { configured = false },
  }
}

const globals = globalThis as Record<string, unknown>
let dom: Window
let previous: Record<string, unknown>
let frames: FrameRequestCallback[] = []
let root: HTMLElement
const settle = async () => {
  for (let round = 0; round < 8; round++) {
    const queued = frames; frames = []
    for (const callback of queued) callback(performance.now())
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}
const until = async (condition: () => boolean) => {
  const deadline = Date.now() + 2500
  while (!condition() && Date.now() < deadline) await settle()
  expect(condition()).toBe(true)
}
const button = (label: string | RegExp) => [...root.querySelectorAll<HTMLButtonElement>('button')].find((item) => typeof label === 'string' ? item.textContent?.trim() === label : label.test(item.textContent?.trim() ?? ''))!
const escape = () => dom.document.dispatchEvent(new dom.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))

beforeEach(() => {
  // Bun shares the stack across files, but each fixture owns a new document.
  // Drain earlier fixtures before installing ours; still assert our own cleanup.
  releaseAllOverlays()
  frames = []
  previous = Object.fromEntries(['window', 'document', 'MutationObserver', 'IntersectionObserver', 'requestAnimationFrame', 'cancelAnimationFrame', 'getComputedStyle', 'fetch'].map((key) => [key, globals[key]]))
  dom = new Window({ url: 'http://localhost/', width: 375, height: 812 })
  globals.window = dom; globals.document = dom.document
  globals.MutationObserver = dom.MutationObserver; globals.IntersectionObserver = undefined
  globals.SVGElement = dom.SVGElement
  globals.getComputedStyle = dom.getComputedStyle.bind(dom)
  globals.requestAnimationFrame = (callback: FrameRequestCallback) => { frames.push(callback); return frames.length }
  globals.cancelAnimationFrame = () => {}
  globals.fetch = async () => new Response('{}', { status: 404 })
  root = dom.document.createElement('div') as unknown as HTMLElement
  dom.document.body.append(root as unknown as Parameters<typeof dom.document.body.append>[0])
})
afterEach(async () => {
  try {
    render(null, root)
    await settle()
    expect(overlayDepth()).toBe(0)
  } finally {
    releaseAllOverlays()
    for (const [key, value] of Object.entries(previous)) globals[key] = value
  }
})

const mountMode = async (deps: ReturnType<typeof fake>, _onClose = () => {}) => {
  render(<CameraRoll client={deps.client} presentation={{ locale: 'en-GB', calendar: 'gregory' }} />, root)
  await until(() => !!root.querySelector('[data-camera-roll-mode]'))
}

describe('Camera Roll Library mode', () => {
  test('tier-or-trial gating disables activation without touching the scan', async () => {
    const deps = fake()
    let opened = 0
    const now = Date.parse('2026-12-05T00:00:00Z')
    for (const [tier, trial, allowed] of [
      ['free', '2026-12-06T00:00:00Z', true],
      ['free', '2026-12-05T00:00:00Z', false],
      ['free', null, false],
      ['pro', null, true],
    ] as const) {
      render(<LibraryPlaces client={deps.client} place="library" cameraRollAllowed={canUseCameraRoll(tier, trial, now)} onPlace={() => { opened++ }} />, root)
      await settle()
      const camera = button('Camera Roll')
      expect(camera.disabled).toBe(!allowed)
      const before = opened
      camera.click()
      expect(opened).toBe(before + (allowed ? 1 : 0))
      expect(deps.scans).toBe(0)
    }
  })
  test('the normal Library contains no event contents and Settings owns only the folder action', async () => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
    const storage = new Map([['capacitor-storage_manorama.session-token', 'test-token']])
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key) } })
    try {
      render(<GalleryList apiBase="http://api.test" />, root)
      await until(() => !!root.querySelector('[aria-label="Settings"]'))
      expect(root.querySelector('[data-library-mode]')?.getAttribute('data-library-mode')).toBe('galleries')
      expect(root.querySelector('[data-event-section]')).toBeNull()
      expect(root.querySelector('.event-card')).toBeNull()
      expect(root.textContent).not.toContain('Camera Roll')
      ;(root.querySelector('[aria-label="Settings"]') as HTMLButtonElement).click()
      await until(() => !!root.querySelector('[data-screen="settings"]'))
      expect(root.querySelector('[data-screen="settings"]')!.textContent).not.toContain('Re-index')
      expect(root.textContent).not.toContain('Download iCloud photos')
      const source = readFileSync(new URL('./GalleryList.tsx', import.meta.url), 'utf8')
      expect(source).toContain('<LibraryPlaces')
      expect(source).toContain('<CameraRoll ')
      expect(source).toContain("navRef.current.screen.kind === 'library'")
      expect(source).not.toMatch(/useEventClustering|EventSection|EventViewer|enterEvent|eventOpen/)
      const settings = readFileSync(new URL('./Settings.tsx', import.meta.url), 'utf8')
      expect(settings.match(/<CameraRollFolderAction\s*\/>/g)).toHaveLength(1)
    } finally {
      render(null, root); await settle()
      if (descriptor) Object.defineProperty(globalThis, 'localStorage', descriptor)
      else delete globals.localStorage
    }
  })

  test('Settings chooses one folder with a cheap probe and never scans or loads previews', async () => {
    const deps = fake()
    deps.undeclare()
    render(<CameraRollFolderAction client={deps.client} />, root)
    await until(() => !!button(/Camera Roll folder/))
    await settle()
    expect(deps.probes).toBe(2)
    expect(deps.scans).toBe(0)
    expect(deps.requests).toHaveLength(0)
    expect(root.querySelectorAll('button')).toHaveLength(1)
    expect(root.textContent).not.toMatch(/events|photographs|iCloud|Re-index/)
    button(/Camera Roll folder/).click()
    await until(() => !!button(/Clear Camera Roll folder/))
    expect(deps.scans).toBe(0)
    expect(deps.requests).toHaveLength(0)
    expect(root.textContent).toContain('Camera Roll')
  })

  test('unsupported and plain web folder actions stay absent', async () => {
    render(<CameraRollFolderAction client={fake({ getRawDumpStatus: async () => null }).client} />, root)
    await settle()
    expect(root.textContent).toBe('')
    render(<CameraRollFolderAction />, root)
    await settle()
    expect(root.querySelector('button')).toBeNull()
    expect(overlayDepth()).toBe(0)
  })

  test('the row actions re-scan and re-pick the folder through the mode controller', async () => {
    const deps = fake()
    const actionsRef: { current: { rescan(): Promise<void>; chooseFolder(): Promise<void> } | null } = { current: null }
    render(<CameraRoll client={deps.client} presentation={{ locale: 'en-GB', calendar: 'gregory' }} actionsRef={actionsRef} />, root)
    await until(() => !!root.querySelector('.event-card-open'))
    expect(actionsRef.current).not.toBeNull()
    const baseline = deps.scans
    expect(baseline).toBeGreaterThan(0)
    await actionsRef.current!.rescan()
    await until(() => deps.scans > baseline)
    expect(deps.picks).toBe(0)
    const afterRescan = deps.scans
    await actionsRef.current!.chooseFolder()
    await until(() => deps.scans > afterRescan)
    expect(deps.picks).toBe(1)
  })

  test('Library and Camera Roll are two places, and the current one is the title', async () => {
    const deps = fake()
    let trigger: HTMLElement | null = null
    function PlacesFixture() {
      const [place, setPlace] = useState<'library' | 'camera-roll'>('library')
      return <LibraryPlaces cameraRollAllowed={true} client={deps.client} place={place} onPlace={(next: 'library' | 'camera-roll', from: HTMLElement) => { trigger = from; setPlace(next) }} />
    }
    render(<PlacesFixture />, root)
    await until(() => !!button('Camera Roll'))
    const title = () => root.querySelector('[role="heading"][aria-level="1"]')?.textContent
    // No "Galleries": the Library is the galleries.
    expect([...root.querySelectorAll('nav button')].map((node) => node.textContent)).toEqual(['Library', 'Camera Roll'])
    expect(title()).toBe('Library')
    expect(button('Library').getAttribute('aria-current')).toBe('page')
    expect(button('Camera Roll').getAttribute('aria-current')).toBeNull()
    const camera = button('Camera Roll')
    camera.click()
    await until(() => button('Camera Roll').getAttribute('aria-current') === 'page')
    expect(title()).toBe('Camera Roll')
    expect(button('Library').getAttribute('aria-current')).toBeNull()
    // The same button survives the change, so focus can return to it.
    expect(button('Camera Roll')).toBe(camera)
    expect(trigger).toBe(camera)
    expect(deps.scans).toBe(0)
    expect(deps.requests).toHaveLength(0)
  })

  for (const failure of ['initial', 'after scan']) test(`retry after ${failure} status failure retains photo change notifications`, async () => {
    let reads = 0
    const deps = fake({ getRawDumpStatus: async () => {
      reads++
      if (failure === 'initial' && reads === 1) throw new Error('temporary read failure')
      if (failure === 'after scan' && reads === 2) return null
      return { configured: true, authorization: 'authorized', label: 'Camera Roll', isAvailable: true,
        lastIndexedAt: null, eventCount: 2, selectedPhotoCount: 1203, downloadCloudOnOpen: false }
    } })
    await mountMode(deps)
    await until(() => !!button('Try again'))
    const initialScans = failure === 'initial' ? 0 : 1
    expect(deps.scans).toBe(initialScans)
    expect(root.querySelector('.event-card')).toBeNull()
    const listener = deps.listeners.get('eventLibraryChanged')
    expect(listener).toBeDefined()
    button('Try again').click()
    await until(() => root.querySelectorAll('.event-card').length === 2)
    expect(deps.picks).toBe(0)
    expect(deps.scans).toBe(initialScans + 1)
    expect(deps.listeners.get('eventLibraryChanged')).toBe(listener)
    listener!({})
    await until(() => deps.scans === initialScans + 2)
    expect(root.querySelector('[role="alert"]')).toBeNull()
  })

  test('an unconfigured folder source picks directly without leaving Camera Roll', async () => {
    const deps = fake()
    deps.undeclare()
    await mountMode(deps)
    await until(() => !!button('Choose folder'))
    expect(deps.scans).toBe(0)
    expect(deps.requests).toHaveLength(0)
    button('Choose folder').click()
    await until(() => deps.scans === 1)
    expect(deps.picks).toBe(1)
    expect(overlayDepth()).toBe(0)
  })

  test('iOS offers Photos in place, without a folder picker or automatic permission request', async () => {
    const platform = Capacitor.getPlatform
    Capacitor.getPlatform = () => 'ios'
    try {
      const deps = fake()
      deps.undeclare()
      deps.permission('notDetermined')
      await mountMode(deps)
      await until(() => !!button('Allow Photos access'))
      expect(root.textContent).not.toMatch(/folder|settings/i)
      expect(deps.picks).toBe(0)
      button('Allow Photos access').click()
      await until(() => deps.picks === 1)
      deps.permission('limited')
      await until(() => !!button('Choose photos'))
      expect(deps.scans).toBe(1)
    } finally { Capacitor.getPlatform = platform }
  })

  test('denied iOS Photos access opens system settings only on explicit request and supports retry', async () => {
    const platform = Capacitor.getPlatform
    Capacitor.getPlatform = () => 'ios'
    try {
      let opens = 0
      const deps = fake({ openEventPhotosSettings: async () => { opens++; return null } })
      deps.undeclare()
      deps.permission('denied')
      await mountMode(deps)
      await until(() => !!button('Photos settings'))
      expect(opens).toBe(0)
      expect(deps.scans).toBe(0)
      button('Photos settings').click()
      expect(opens).toBe(1)
      deps.permission('authorized')
      await until(() => !!button('Connect Photos'))
      button('Connect Photos').click()
      await until(() => deps.scans === 1)
    } finally { Capacitor.getPlatform = platform }
  })

  test('marking an event cover on touch selects only that photograph for a linked gallery', async () => {
    const deps = fake()
    let received: string[] = []
    render(<CameraRoll client={deps.client} onCreateGallery={creation=>{ received = creation.ids }} />,root)
    await until(()=>root.querySelectorAll('.event-card .roll-bookmark').length === 2)
    root.querySelector<HTMLButtonElement>(`[data-event-card="${second.id}"] .roll-bookmark`)!.click()
    await until(()=>!!button('Review (1)'))
    expect(deps.requests.some(request=>request.purpose==='viewer')).toBe(false)
    button('Create gallery').click()
    await until(()=>!!root.querySelector('.event-create-sheet'))
    root.querySelector<HTMLButtonElement>('.event-create-actions .admin-button--solid')!.click()
    await until(()=>received.length === 1)
    expect(received).toEqual([second.coverItemId])
  })
  test('opening the mode scans once, lists every event, and the viewer returns to its card', async () => {
    const deps = fake()
    let closed = false
    await mountMode(deps, () => { closed = true })
    await until(() => root.querySelectorAll('.event-card').length === 2)
    expect(deps.scans).toBe(1)
    expect(overlayDepth()).toBe(0)
    expect(root.textContent).toContain('12 – 13 Mar 2026')
    expect(root.textContent).toContain('2 photographs')
    expect(root.textContent).toContain('1 Apr 2026')
    expect(root.textContent).toContain('1,201 photographs')
    expect(root.querySelectorAll('.event-card img')).toHaveLength(2)
    expect(deps.requests.every((item) => item.purpose === 'thumbnail' && item.allowNetwork === false)).toBe(true)
    const card = root.querySelector<HTMLButtonElement>('[data-event-card="evt_0123456789abcdef0123"] .event-card-open')!
    card.click()
    // The matrix is the event's root view — no viewer-original leases flow
    // until a cell drill-in mounts the strip.
    await until(() => !!root.querySelector('.event-curation .viewer-filmstrip'))
    expect(overlayDepth()).toBe(1)
    expect(deps.requests.some((item) => item.purpose === 'viewer')).toBe(false)
    ;(root.querySelector<HTMLButtonElement>('.event-curation .event-curation-open')!).click()
    await until(() => deps.requests.some((item) => item.purpose === 'viewer'))
    expect(deps.requests.filter((item) => item.purpose === 'viewer').map((item) => item.ids)).toEqual([['a', 'b']])
    expect(root.querySelector('[data-chrome-library]')).not.toBeNull()
    // The library pill returns to the matrix — the strip is the drill-in.
    ;(root.querySelector('[data-chrome-library]') as HTMLButtonElement).click()
    await until(() => !!root.querySelector('.event-curation .viewer-filmstrip'))
    expect(root.querySelector('.event-curation')).not.toBeNull()
    // The matrix Close is the way out; focus returns to the card.
    button('Close').click()
    await settle()
    expect(root.querySelector('.event-curation')).toBeNull()
    expect(root.querySelectorAll('.event-card')).toHaveLength(2)
    expect(dom.document.activeElement).toBe(card as unknown as typeof dom.document.activeElement)
    expect(deps.released).toContain(original)
    expect(deps.scans).toBe(1)
    // The mode owns no back chrome of its own — the toggle is the way back.
    expect(root.querySelector('[aria-label="Back to galleries"]')).toBeNull()
    expect(closed).toBe(false)
  })

  test('matrix and strip unwind in order without leaving the mode', async () => {
    const deps = fake()
    await mountMode(deps)
    await until(() => !!root.querySelector('.event-card-open'))
    ;(root.querySelector<HTMLButtonElement>('[data-event-card="evt_0123456789abcdef0123"] .event-card-open')!).click()
    // The matrix opens first, flat across the event with clean cells.
    await until(() => !!root.querySelector('.event-curation-picker'))
    expect(overlayDepth()).toBe(1)
    expect(root.querySelectorAll('.event-curation-picker .viewer-filmstrip-track .event-curation-open')).toHaveLength(2)
    expect(root.querySelector('.event-curation-picker .event-curation-toggle')).toBeNull()
    // Drilling into a cell mounts the strip; the position pill returns to
    // the matrix rather than leaving.
    ;(root.querySelector<HTMLButtonElement>('.event-curation-picker .event-curation-open')!).click()
    await until(() => !!root.querySelector('.event-curation [data-chrome-position]'))
    expect(root.querySelector('.event-curation-picker')).toBeNull()
    ;(root.querySelector<HTMLButtonElement>('.event-curation [data-chrome-position]')!).click()
    await until(() => !!root.querySelector('.event-curation-picker'))
    expect(root.querySelector('.event-curation')).not.toBeNull()
    expect(overlayDepth()).toBe(1)
    // Escape in the matrix leaves the event entirely.
    escape(); await settle()
    expect(root.querySelector('.event-curation')).toBeNull()
    expect(root.querySelectorAll('.event-card')).toHaveLength(2)
    expect(dom.document.activeElement).toBe(root.querySelector('[data-event-card="evt_0123456789abcdef0123"] .event-card-open') as unknown as typeof dom.document.activeElement)
  })

  test('a permission revision closes a stale viewer, cancels its original and releases a late reply', async () => {
    const pending = deferred<Awaited<ReturnType<EventClusteringBridge['getEventAssetImage']>>>()
    const deps = fake({ getEventAssetImage: async (request) => request.purpose === 'viewer' ? pending.promise : { items: request.ids.map((id) => ({ id, url: thumb, width: 20, height: 10, state: 'ready' })) } })
    await mountMode(deps)
    await until(() => !!root.querySelector('.event-card-open'))
    ;(root.querySelector<HTMLButtonElement>('[data-event-card="evt_0123456789abcdef0123"] .event-card-open')!).click()
    await until(() => !!root.querySelector('.event-curation .viewer-filmstrip'))
    ;(root.querySelector<HTMLButtonElement>('.event-curation .event-curation-open')!).click()
    await until(() => deps.requests.some((item) => item.purpose === 'viewer'))
    deps.permission('denied')
    await until(() => !root.querySelector('.event-curation') && deps.cancelled.includes('a'))
    pending.resolve({ items: ['a', 'b'].map((id) => ({ id, url: original, width: 20, height: 10, state: 'ready' as const })) })
    await until(() => deps.released.includes(original))
    expect(root.textContent).toContain('Camera Roll is unavailable')
    expect(root.querySelector('.event-card')).toBeNull()
    expect(overlayDepth()).toBe(0)
    deps.permission('authorized')
    await until(() => !!root.querySelector('.event-card'))
    expect(root.querySelector('.event-curation')).toBeNull()
  })

  test('clearing the folder removes the event list without touching a gallery catalogue', async () => {
    const deps = fake()
    function Fixture() {
      return <><CameraRollFolderAction client={deps.client} /><CameraRoll client={deps.client} /></>
    }
    render(<Fixture />, root)
    await until(() => root.querySelectorAll('.event-card').length === 2)
    button(/Clear Camera Roll folder/).click()
    await until(() => !!button('Choose folder'))
    expect(root.querySelector('.event-card')).toBeNull()
    expect(root.querySelector('.event-curation')).toBeNull()
    expect(deps.scans).toBe(1)
    expect(overlayDepth()).toBe(0)
  })
})
