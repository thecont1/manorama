import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Capacitor } from '@capacitor/core'
import * as filesystemModule from '@capacitor/filesystem'
import { Window } from 'happy-dom'
import { flushSync, render } from 'hono/jsx/dom'
import { useState } from 'hono/jsx'
import GalleryList from './GalleryList'
import type { BillingState, RevenueCatBilling } from '../lib/billing'
import * as encryptedClientModule from '../../app/lib/encrypted-client'
import { configureEncryptedDisplayKeyStore, releaseEncryptedGallery } from '../../app/lib/encrypted-display'
import { offlineGalleryId, type OfflineGalleryStore, type OfflineGridGallery } from '../lib/offline-gallery'
import { GALLERY_STREAM_ONLY_KEY, galleryPolicyKey } from '../lib/vault-settings'
import { newCatalogue, serializeLocalCatalogue, type LocalGalleryRecord } from '../../desktop/lib/catalogue'
import { cacheVaultKey, configureKeyVault, createVault, wrapSourceForVault, type OwnerVaultRecord, type WrappedGalleryKey } from '../../app/lib/key-vault'
import { installNativeKeyVault, configureKeyCustody, resetGalleryKeySubscribers } from '../lib/key-sync'
import { nativeGalleryKeyStore } from '../lib/gallery-key-store'

/**
 * Exercise entitlement changes and reconnects through a mounted account
 * surface. `requestAnimationFrame` is queued by
 * hand (hono flushes effects inside it), which makes every async boundary in
 * these tests a deliberate step instead of a sleep.
 */

const globals = globalThis as Record<string, unknown>
let previousWindow: unknown
let previousDocument: unknown
let previousGetComputedStyle: unknown

type Frame = { id: number; callback: FrameRequestCallback }
let frames: Frame[] = []
let nextFrameId = 0
const runFrames = () => {
  const queued = frames
  frames = []
  for (const frame of queued) frame.callback(0)
}
/** Drain effects and microtask state flushes. */
const settle = async () => {
  for (let round = 0; round < 6; round += 1) {
    runFrames()
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

/** Galleries that live on other devices sit in a register that starts
 *  folded; open it the way an owner would. */
const openOtherDevices = async (container: HTMLElement) => {
  const toggle = container.querySelector<HTMLButtonElement>('#native-elsewhere-title')
  if (toggle?.getAttribute('aria-expanded') === 'false') {
    toggle.click()
    await settle()
  }
  return container.querySelector('[data-other-devices]') as HTMLElement
}

let dom: Window
let previousGetPlatform: typeof Capacitor.getPlatform
beforeAll(() => {
  dom = new Window({ width: 375, height: 812, url: 'http://localhost/' })
  // The suite's wording assertions run under happy-dom, where Capacitor
  // reports 'web' — pin 'ios' so device labels resolve to "this iPhone".
  previousGetPlatform = Capacitor.getPlatform
  ;(Capacitor as unknown as Record<string, unknown>).getPlatform = () => 'ios'
  previousWindow = globals.window
  previousDocument = globals.document
  previousGetComputedStyle = globals.getComputedStyle
  globals.window = dom
  globals.document = dom.document
  // Bare `getComputedStyle` (fold.ts reads the root style) needs the
  // happy-dom window's copy — it is not global by default.
  globals.getComputedStyle = dom.getComputedStyle.bind(dom)
  // hono's JSX renderer checks `instanceof SVGElement` for the provider
  // glyphs — another global happy-dom keeps on the window.
  globals.SVGElement = dom.SVGElement
  // The overlay stack checks `instanceof HTMLElement` when it inerts a
  // sheet's sibling chain — the card menu opens one.
  globals.HTMLElement = dom.HTMLElement
  // Sheets also observe their host leaving the document.
  globals.MutationObserver = dom.MutationObserver
  // The cover warm-up yields through the browser's idle callback when it
  // exists; happy-dom has none, and the production fallback is a real 32ms
  // timer — far too slow for a settle()-stepped suite. This polyfill keeps
  // the idle path itself under test at macrotask speed.
  ;(dom as unknown as Record<string, unknown>).requestIdleCallback = (callback: () => void) => {
    setTimeout(callback, 0)
    return 1
  }
  globals.requestAnimationFrame = ((callback: FrameRequestCallback) => {
    nextFrameId += 1
    frames.push({ id: nextFrameId, callback })
    return nextFrameId
  }) as unknown as typeof requestAnimationFrame
  globals.cancelAnimationFrame = ((id: number) => {
    frames = frames.filter((frame) => frame.id !== id)
  }) as unknown as typeof cancelAnimationFrame
})

afterAll(() => {
  ;(Capacitor as unknown as Record<string, unknown>).getPlatform = previousGetPlatform
  globals.window = previousWindow
  globals.document = previousDocument
  globals.getComputedStyle = previousGetComputedStyle
  // SVGElement stays installed on purpose: once a test in this process renders
  // an <svg>, hono keeps its namespace Context and evaluates `instanceof
  // SVGElement` for every element in every later file — removing it breaks
  // the suites that follow. The rAF pair stays for the same reason: async
  // fetches resolved by clearing the DOM (afterEach wipes innerHTML without
  // running effect cleanup) still schedule hono's post-effect pass, and a
  // restored-to-undefined rAF turns those stray renders into TypeErrors.
})

const entitlement = (tier: 'free' | 'pro'): BillingState => ({
  tier,
  isPro: tier === 'pro',
  customerInfo: {} as BillingState['customerInfo'],
})

type Controls = {
  setBilling: (next: BillingState | undefined) => void
  setSurface: (visible: boolean) => void
}

/** Mounts the real island under a harness the test can flip: tier changes and
 *  an unmount are driven from outside, exactly as RevenueCat and navigation
 *  would drive them in the app. */
const mount = (options: { billing?: BillingState } = {}) => {
  const controls: Controls = { setBilling: () => {}, setSurface: () => {} }
  const Harness = () => {
    const [billingState, setBillingState] = useState<BillingState | undefined>(options.billing)
    const [visible, setVisible] = useState(true)
    controls.setBilling = setBillingState
    controls.setSurface = setVisible
    return visible ? (
      <GalleryList
        apiBase="https://manorama.xyz"
        billingState={billingState}
        onSignIn={() => {}}
        billing={{} as RevenueCatBilling}
      />
    ) : null
  }
  const container = dom.document.createElement('div') as unknown as HTMLElement
  // happy-dom and the DOM lib each ship a Node type; the runtime object is the
  // same, so cross the boundary at the call site instead of retyping the dom.
  dom.document.body.appendChild(container as unknown as Parameters<typeof dom.document.body.appendChild>[0])
  render(<Harness />, container)
  return { container, controls }
}

describe('ad-free account surfaces', () => {
  test('Welcome stays ad-free through entitlement changes and reconnect', async () => {
    const requests: string[] = []
    const previous = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      requests.push(input instanceof Request ? input.url : String(input))
      return new Response('{}', { status: 404 })
    }) as typeof fetch
    try {
      const { container, controls } = mount()
      await settle()
      for (const tier of ['free', 'pro', 'free'] as const) {
        controls.setBilling(entitlement(tier))
        dom.dispatchEvent(new dom.Event('online'))
        await settle()
        expect(container.querySelector('.native-welcome')).not.toBeNull()
        expect(container.querySelector('[data-account-ad], .native-account-ad, [data-library-ad-break]')).toBeNull()
      }
      controls.setSurface(false)
      await settle()
      expect(requests.filter(url => url.includes('/ads/'))).toEqual([])
    } finally {
      globalThis.fetch = previous
    }
  })

  test('the card title and menu keep finger-sized targets', () => {
    const css = readFileSync(new URL('../styles.css', import.meta.url), 'utf8')
    const titleStart = css.indexOf('.native-gallery-list .lib-card .lib-card-title,')
    const titleRule = css.slice(titleStart, css.indexOf('}', titleStart))
    const menuStart = css.indexOf('.native-gallery-list .lib-card .lib-card-menu,')
    const menuRule = css.slice(menuStart, css.indexOf('}', menuStart))
    expect(titleRule).toContain('min-height: 44px')
    expect(menuRule).toContain('height: 44px')
  })

  test('the opening screen offers sign-in without a placement', async () => {
    const { container } = mount({ billing: entitlement('free') })
    await settle()
    expect(container.querySelector('[data-account-ad]')).toBeNull()

    const html = container.innerHTML
    expect(html).toContain('Continue with Apple')
    expect(html).toContain('Continue with Google')
    expect(html).toContain('Continue with Dropbox')
    expect(html.indexOf('Continue with Apple')).toBeLessThan(html.indexOf('Continue with Dropbox'))
    expect(container.querySelector('.native-welcome h1')?.textContent).toBe('Your photographic life. One beautiful Library.')
    expect(container.querySelector('.native-welcome-focal p')).toBeNull()
    expect([...container.querySelectorAll('.native-welcome h1 em')].map(el => el.textContent)).toEqual(['photographic', 'Library'])
    expect(container.querySelector('.native-welcome-logo img')?.getAttribute('src')).toBe('/manorama-merged-logo.png')
    // The opening screen is the sign-in door alone — the manual form and the
    // gallery shortcuts wait behind sign-in.
    expect(container.querySelector('form')).toBeNull()
    expect(container.innerHTML).not.toContain('Global view')
    expect(container.innerHTML).not.toContain('See price in the App Store')
  })
})

describe('signed-in account area', () => {
  const TOKEN_KEY = 'capacitor-storage_manorama.session-token'
  const SLUG_KEY = 'capacitor-storage_manorama.owner-slug'
  const localStorageDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  const originalFetch = globalThis.fetch
  let storage: Map<string, string>
  let calls: { url: string; init?: RequestInit }[] = []

  /** SecureStorage's web fallback reads prefixed localStorage keys — the
   *  same shape the browser preview produces, so the island cannot tell the
   *  difference. */
  const installLocalStorage = () => {
    storage = new Map<string, string>()
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      writable: true,
      value: {
        getItem: (key: string) => (storage.has(key) ? storage.get(key)! : null),
        setItem: (key: string, value: string) => void storage.set(key, String(value)),
        removeItem: (key: string) => void storage.delete(key),
        key: (index: number) => [...storage.keys()][index] ?? null,
        get length() { return storage.size },
        clear: () => storage.clear(),
      },
    })
  }
  const restoreLocalStorage = () => {
    if (localStorageDescriptor) {
      Object.defineProperty(globalThis, 'localStorage', localStorageDescriptor)
    } else {
      delete (globalThis as Record<string, unknown>).localStorage
    }
  }

  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

  type ApiStubs = {
    galleries?: Response | Promise<Response> | (() => Response | Promise<Response>)
    account?: Response
    deviceGalleries?: Response
    devices?: Response | (() => Response)
    scan?: Response | (() => Response)
    import?: () => Response
    mutation?: (url: string, init?: RequestInit) => Response | undefined
    /** The key-vault routes, answered ahead of the gallery catch-all. */
    keyVault?: (url: string, init?: RequestInit) => Response | undefined
    fallback?: (url: string, init?: RequestInit) => Response
  }
  const stubFetch = (stubs: ApiStubs = {}) => {
    calls = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input)
      calls.push({ url, init })
      if (url.endsWith('/api/galleries/creation-access')) return json({ ok: true })
      if (url.endsWith('/api/account/key-vault') || /\/api\/galleries\/[^/]+\/key$/.test(url)) {
        return stubs.keyVault?.(url, init) ?? json(url.endsWith('/key') ? { key: null } : { vault: null })
      }
      // The verify scan is its own call — before the create catch-all,
      // which also matches the /api/galleries prefix.
      if (url.includes('/api/galleries/scan') && init?.method === 'POST') {
        return typeof stubs.scan === 'function' ? stubs.scan() : stubs.scan ?? json({ scan: { title: 'Scanned Album' } })
      }
      if (url.includes('/api/galleries') && init?.method === 'POST' && stubs.import) return stubs.import()
      if (init?.method && init.method !== 'GET' && stubs.mutation) {
        const response = stubs.mutation(url, init)
        if (response) return response
      }
      if (url.includes('/api/device-galleries')) return stubs.deviceGalleries ?? json({ galleries: [] })
      // The account record answers the server-side tier — only when the
      // test stubs it; otherwise the call falls through to the fallback so
      // slug-recovery stubs keep answering it.
      if (stubs.account && new URL(url).pathname === '/api/account' && (!init?.method || init.method === 'GET')) {
        return stubs.account
      }
      // Registering this phone is a PUT; answer it without consuming the list
      // stub, which the GET below still needs.
      if (init?.method === 'PUT' && url.includes('/api/devices/')) {
        const kind = (JSON.parse(String(init.body ?? '{}')) as { kind?: string }).kind ?? 'iphone'
        return json({ device: { id: url.split('/').pop(), kind, ordinal: 1, colour: 0, firstSeenAt: '2026-10-01T00:00:00.000Z', lastSeenAt: '2026-10-02T00:00:00.000Z' } })
      }
      if (init?.method === 'DELETE' && url.includes('/api/devices/')) return json({ ok: true })
      if (url.includes('/api/devices')) return typeof stubs.devices === 'function' ? stubs.devices() : stubs.devices ?? json({ devices: [] })
      if (url.includes('/api/galleries')) return (typeof stubs.galleries === 'function' ? stubs.galleries() : (await stubs.galleries)?.clone()) ?? json({ galleries: [] })
      if (stubs.fallback) return stubs.fallback(url, init)
      return new Response('{}', { status: 404 })
    }) as typeof fetch
  }

  const accountSummary = (overrides: Record<string, unknown> = {}) => ({
    slug: 'kashmir',
    title: 'Kashmir',
    caption: '',
    date: '',
    imageCount: 12,
    sourceUrl: null,
    createdAt: null,
    readOnly: false,
    images: [],
    ...overrides,
  })

  const deviceGallery = (overrides: Record<string, unknown> = {}) => ({
    id: '12345678-1234-1234-1234-1234567890ab',
    title: 'Living room folder',
    sourceKind: 'folder',
    itemCount: 34,
    deviceId: '87654321-4321-4321-4321-ba0987654321',
    updatedAt: '2026-10-01T00:00:00Z',
    ...overrides,
  })

  const mountAccount = (options: { billing?: BillingState; client?: RevenueCatBilling; store?: OfflineGalleryStore; linkConflict?: string; onClearLinkConflict?: () => void; deepLink?: { owner: string; slug: string } } = {}) => {
    const Harness = () => {
      const [billingState] = useState<BillingState | undefined>(options.billing)
      return (
        <GalleryList
          apiBase="https://manorama.xyz"
          billingState={billingState}
          onSignIn={() => {}}
          billing={options.client}
          offlineStore={options.store}
          linkConflict={options.linkConflict}
          onClearLinkConflict={options.onClearLinkConflict}
          deepLinkSelection={options.deepLink}
        />
      )
    }
    const container = dom.document.createElement('div') as unknown as HTMLElement
    dom.document.body.appendChild(container as unknown as Parameters<typeof dom.document.body.appendChild>[0])
    render(<Harness />, container)
    return { container }
  }

  const openAddForm = async (container: HTMLElement) => {
    const trigger = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Add Gallery') as HTMLButtonElement
    trigger.click()
    await settle()
    // "Add Gallery" opens the chooser — a folder on this device or a shared
    // cloud link. These tests exercise the link form.
    const cloudRow = [...container.querySelectorAll('button')].find((button) => button.textContent?.includes('A shared cloud link')) as HTMLButtonElement
    expect(cloudRow).not.toBeNull()
    cloudRow.click()
    await settle()
    return container.querySelector('#m-add-gallery-form') as HTMLFormElement
  }

  /** The topbar gear is the only account affordance — one tap opens the full
   *  Settings screen; the drawer and its second door are gone. */
  const openSettings = async (container: HTMLElement) => {
    const gear = container.querySelector('[aria-label="Settings"]') as HTMLButtonElement
    expect(gear).not.toBeNull()
    gear.click()
    await settle()
  }

  const signInStorage = () => {
    storage.set(TOKEN_KEY, 'session-token-1')
    storage.set(SLUG_KEY, 'quiet-owner')
  }

  const galleryCalls = () => calls.filter((call) => call.url.includes('/api/gallery/'))

  afterEach(() => {
    globalThis.fetch = originalFetch
    restoreLocalStorage()
    // The mount is wiped without effect cleanup; its key subscription must
    // not outlive the document it would re-render into.
    resetGalleryKeySubscribers()
    delete (dom as unknown as Record<string, unknown>).__MANORAMA_IOS_LAYOUT__
    dom.document.body.innerHTML = ''
  })

  test('the Library footer opens privacy and returns to the Library even without an ad', async () => {
    installLocalStorage()
    signInStorage()
    stubFetch({ galleries: json({ galleries: [] }) })
    const { container } = mountAccount()
    await settle()
    const footer = container.querySelector('.native-library-footer')!
    expect(footer.textContent).toContain('© 2026 Mahesh Shantaram / thecontrarian.in')
    expect(footer.textContent).toContain('Photographs in galleries belong to their respective owners.')
    expect(container.querySelector('[data-account-ad]')).toBeNull()
    ;(footer.querySelector('.site-footer-link') as HTMLButtonElement).click()
    await settle()
    expect(container.querySelector('[data-screen="privacy"]')).not.toBeNull()
    ;(container.querySelector('.privacy-view .m-backbtn') as HTMLButtonElement).click()
    await settle()
    expect(container.querySelector('.native-library-layout')).not.toBeNull()
    expect(container.querySelector('.native-library-footer')).not.toBeNull()
  })

  test('lists the account galleries and tapping one opens it under the owner slug', async () => {
    installLocalStorage()
    signInStorage()
    stubFetch({ galleries: json({ galleries: [accountSummary({
      caption: 'A winter album',
      pinnedAt: '2026-11-16T00:00:00Z',
      images: [
        { id: 'first', ref: 'first', filename: 'first.jpg', src: 'https://cdn.example/first.jpg', width: 1200, height: 800 },
        { id: 'second', ref: 'second', filename: 'second.jpg', src: 'https://cdn.example/second.jpg', width: 800, height: 1200 },
      ],
    })] }) })
    const { container } = mountAccount({ billing: entitlement('free') })
    await settle()

    const html = container.innerHTML
    expect(html).toContain('Library')
    // The account workbench is gone: no overview, no inline address field —
    // Settings › Account owns the URL, the quiet foot line owns the plan.
    expect(container.querySelector('.native-account-overview')).toBeNull()
    expect(container.querySelector('.native-account-left')).toBeNull()
    expect(container.querySelector('.admin-owner-slug-input')).toBeNull()
    expect(container.querySelector('.native-list-card')).not.toBeNull()
    expect(html).not.toContain('Hello,')
    expect(html).not.toContain('You are a Free User')
    // The status line under the heading stays a single row while nothing
    // is saved: the device meta earns its second row only when the device
    // actually keeps galleries, so the zero-count line never renders.
    expect(container.querySelector('.native-lib-foot')?.textContent).not.toContain('0 galleries on this iPhone')
    expect(container.querySelector('.native-lib-foot-meta')).toBeNull()
    expect(html).toContain('Kashmir')
    expect(html).toContain('A winter album')
    expect(html).toContain('kashmir')
    expect(html).toContain('12 photographs')
    // The topbar gear is the only account affordance — the drawer is gone.
    expect(html).toContain('aria-label="Settings"')
    expect(html).not.toContain('aria-label="Account menu"')
    expect(html).not.toContain('data-account-drawer')
    // Both fixture images ride the rail — every photograph, not a cover.
    expect(container.querySelectorAll('.lib-rail .lib-th')).toHaveLength(2)
    expect(html).not.toContain('sequence only')
    // Sign out waits inside Settings, reached by the gear directly.
    await openSettings(container)
    expect([...container.querySelectorAll('button')].some((button) => button.textContent === 'Sign out')).toBe(true)
    ;(container.querySelector('[aria-label="Back to the library"]') as HTMLButtonElement).click()
    await settle()
    // Signed-in home replaces the provider row; Settings never shows a
    // manual open form — deep links cover shared galleries.
    expect(html).not.toContain('Sign in with Apple')
    expect(container.querySelector('main')?.textContent).not.toContain('Open another gallery')

    // The account list asked with the stored bearer token.
    const listCall = calls.find((call) => call.url === 'https://manorama.xyz/api/galleries')
    expect((listCall?.init?.headers as Record<string, string>).Authorization).toBe('Bearer session-token-1')

    // The rail is the card's opener: every thumbnail leads to the viewer at
    // its own position. The vault is absent in this DOM, so the cells fall
    // back to the provider previews the summary already carries.
    const rail = container.querySelector('.lib-rail') as HTMLElement | null
    expect(rail).not.toBeNull()
    const thumbs = [...rail!.querySelectorAll<HTMLButtonElement>('.lib-th')]
    expect(thumbs.map((thumb) => thumb.querySelector('img')?.getAttribute('src')))
      .toEqual(['https://cdn.example/first.jpg', 'https://cdn.example/second.jpg'])
    // One article per gallery: rail, title row, metadata, caption. The sub
    // line is count plus device state — source and hidden live in Details.
    const card = rail!.closest('.lib-card') as HTMLElement
    const order = [...card.children].map((child) => child.className.split(' ')[0])
    expect(order).toEqual(['lib-rail', 'lib-card-head', 'lib-card-sub', 'native-gallery-caption'])
    expect(card.querySelector('.lib-card-sub')?.textContent?.trim()).toBe('12 photographs · Streams')
    expect(card.querySelector('.native-gallery-caption')?.textContent).toBe('A winter album')
    expect(card.querySelector('.native-gallery-link')).toBeNull()

    // Reorder lives in the card's ··· menu now, behind its own sheet.
    ;(container.querySelector('[aria-label="Kashmir actions"]') as HTMLButtonElement).click()
    await settle()
    const menu = [...container.querySelectorAll('.lib-menu button')] as HTMLButtonElement[]
    ;(menu.find((item) => item.textContent === 'Reorder photographs'))!.click()
    await settle()
    expect(container.querySelector('[data-gallery-editor]')).not.toBeNull()
    // The editor asks for hidden items too — concealing is unrecoverable
    // without them — while the plain manifest fetch stays filtered.
    expect(galleryCalls().some((call) => call.url === 'https://manorama.xyz/api/gallery/quiet-owner/kashmir?includeHidden=1')).toBe(true)
    ;(container.querySelector('[data-gallery-editor] .native-editor-cancel') as HTMLButtonElement).click()
    await settle()
    expect(container.querySelector('[data-gallery-editor]')).toBeNull()

    // The title opens the gallery on the stage — the card's most obvious
    // affordance has to lead to the viewer. It cannot be exercised afterwards
    // because the stage replaces the list. The plain manifest URL is the
    // stage's fetch; the editor's includeHidden variant was asserted above.
    ;(card.querySelector('.lib-card-title') as HTMLButtonElement).click()
    await settle()
    expect(galleryCalls().some((call) => call.url === 'https://manorama.xyz/api/gallery/quiet-owner/kashmir')).toBe(true)

    // The account controls live in Settings behind the topbar gear.
    await openSettings(container)
    const settingsHtml = container.innerHTML
    expect(settingsHtml).toContain('Photo picker')
    expect(settingsHtml).toContain('Let galleries show photographs already saved on this iPhone')
    // The picker opens from Settings only when the expanded mode is on.
    expect(settingsHtml).not.toContain('Open photo picker')
  })

  test('a narrow gallery pane keeps unpinned galleries as compact covers', async () => {
    installLocalStorage()
    signInStorage()
    const covers = [
      { id: 'first', ref: 'first', filename: 'first.jpg', src: 'https://cdn.example/first.jpg', width: 1200, height: 800 },
      { id: 'second', ref: 'second', filename: 'second.jpg', src: 'https://cdn.example/second.jpg', width: 800, height: 1200 },
    ]
    stubFetch({ galleries: json({ galleries: ['kashmir', 'inlet', 'opal', 'coral'].map((slug) => accountSummary({ slug, title: slug, images: covers })) }) })
    const { container } = mountAccount({ billing: entitlement('free') })
    await settle()
    const tiles = [...container.querySelectorAll('#native-cloud-list > li')]
    expect(tiles.map(tile => tile.querySelector('[data-lib-card]')?.getAttribute('data-lib-card')))
      .toEqual(['kashmir', 'inlet', 'opal', 'coral'])
    for (const tile of tiles) {
      expect(tile.querySelectorAll('.native-library-cover')).toHaveLength(1)
      expect(tile.querySelector('.lib-rail')).toBeNull()
      expect(tile.getAttribute('style')).toBeNull()
    }
  })

  test('each compact tile has a single open control and a separate menu in feed order', async () => {
    installLocalStorage()
    signInStorage()
    const image = { id: 'first', ref: 'first', filename: 'first.jpg', src: 'https://cdn.example/first.jpg', width: 1200, height: 800 }
    stubFetch({ galleries: json({ galleries: [
      accountSummary({ slug: 'kashmir', title: 'Kashmir', images: [image] }),
      accountSummary({ slug: 'inlet-opal-coral', title: 'Inlet Opal Coral', images: [{ ...image, id: 'second' }] }),
    ] }) })
    const { container } = mountAccount()
    await settle()

    const card = container.querySelector('[data-lib-card="kashmir"]') as HTMLElement
    const cover = card.querySelector('[data-lib-cover]') as HTMLButtonElement
    const menu = card.querySelector('.lib-card-menu') as HTMLButtonElement
    const title = card.querySelector('.lib-card-title') as HTMLButtonElement
    expect(cover.getAttribute('aria-label')).toBe('Open Kashmir')
    expect(cover).toBe(title)
    expect(cover.querySelector('.native-library-cover-slot')).not.toBeNull()
    expect(card.querySelectorAll('button')).toHaveLength(2)
    expect(card.querySelector('button button')).toBeNull()
    expect(menu.closest('.native-library-cover-slot')).toBeNull()
    expect(cover.contains(menu)).toBe(false)
    expect(menu.contains(cover)).toBe(false)
    expect(menu.querySelector('span')?.getAttribute('aria-hidden')).toBe('true')
    expect(menu.getAttribute('aria-label')).toBe('Kashmir actions')
    expect(title.textContent).toBe('Kashmir')
    expect(card.dataset.coverWidth).toBe('1200')
    expect(card.dataset.coverHeight).toBe('800')
    // Assistive position follows source order, not cover geometry.
    const item = card.closest('li') as HTMLLIElement
    expect(item.dataset.posinset).toBe('1')
    expect(item.dataset.setsize).toBe('2')
    expect(item.getAttribute('aria-posinset')).toBe('1')
    expect(item.getAttribute('aria-setsize')).toBe('2')
    const labels = [...container.querySelectorAll('#native-cloud-list [data-lib-cover]')].map((button) => button.getAttribute('aria-label'))
    expect(labels).toEqual(['Open Kashmir', 'Open Inlet Opal Coral'])
  })

  test('long-press is only a shortcut to the visible tile menu, never a gallery activation', async () => {
    installLocalStorage()
    signInStorage()
    stubFetch({ galleries: json({ galleries: [accountSummary({
      images: [{ id: 'first', ref: 'first', filename: 'first.jpg', src: 'https://cdn.example/first.jpg', width: 1200, height: 800 }],
    })] }) })
    const { container } = mountAccount()
    await settle()
    const frame = container.querySelector('.native-library-tile-frame') as HTMLElement
    const cover = container.querySelector('[data-lib-cover]') as HTMLButtonElement
    const pointer = (type: string, x = 10) => Object.assign(new dom.Event(type, { bubbles: true }), { clientX: x, clientY: 10, button: 0, pointerId: 1 }) as unknown as Event

    // Travel is scrolling or aiming elsewhere: it cancels the shortcut.
    frame.dispatchEvent(pointer('pointerdown'))
    frame.dispatchEvent(pointer('pointermove', 30))
    await new Promise((resolve) => setTimeout(resolve, 580))
    await settle()
    expect(container.querySelector('.lib-menu')).toBeNull()

    // A stationary press opens the same sheet as the visible ··· button;
    // the click that follows it on the pointer is swallowed, so the gallery
    // does not open underneath the sheet. The dispatched click carries
    // detail 1 because a real pointer's click does — .click() would be
    // detail 0, which is the keyboard and assistive-technology shape and
    // must never be suppressed.
    const galleryRequests = galleryCalls().length
    frame.dispatchEvent(pointer('pointerdown'))
    await new Promise((resolve) => setTimeout(resolve, 580))
    frame.dispatchEvent(pointer('pointerup'))
    cover.dispatchEvent(new dom.MouseEvent('click', { bubbles: true, detail: 1 }) as unknown as Event)
    await settle()
    expect(container.querySelector('.lib-menu')).not.toBeNull()
    expect(container.querySelector('.lib-menu button')).not.toBeNull()
    expect(galleryCalls()).toHaveLength(galleryRequests)

    // The keyboard shape — detail 0 — is an activation, never part of the
    // long-press sequence: with a suppression still latched it must open
    // the gallery rather than be swallowed with the pointer's click.
    frame.dispatchEvent(pointer('pointerdown'))
    await new Promise((resolve) => setTimeout(resolve, 580))
    frame.dispatchEvent(pointer('pointerup'))
    cover.dispatchEvent(new dom.MouseEvent('click', { bubbles: true, detail: 0 }) as unknown as Event)
    await settle()
    expect(galleryCalls()).toHaveLength(galleryRequests + 1)
  })

  test('the pinned section keeps every strip in the DOM but gates the phone cap behind Show all', async () => {
    installLocalStorage()
    signInStorage()
    const image = { id: 'first', ref: 'first', filename: 'first.jpg', src: 'https://cdn.example/first.jpg', width: 1200, height: 800 }
    stubFetch({ galleries: json({ galleries: ['one', 'two', 'three', 'four'].map((slug, index) => accountSummary({
      slug,
      title: `Pinned ${slug}`,
      images: [{ ...image, id: `image-${slug}` }],
      pinnedAt: `2026-11-16T0${index}:00:00Z`,
    })) }) })
    const { container } = mountAccount()
    await settle()

    const list = container.querySelector('#native-pinned-list') as HTMLUListElement
    const control = container.querySelector('.native-pinned-show-all') as HTMLButtonElement
    expect(list.children).toHaveLength(4)
    expect(list.dataset.showAll).toBeUndefined()
    expect(control).not.toBeNull()
    expect(control.getAttribute('aria-controls')).toBe('native-pinned-list')
    expect(control.getAttribute('aria-expanded')).toBe('false')
    expect(control.textContent).toBe('Show all 4 pinned')
    control.click()
    await settle()
    expect(list.dataset.showAll).toBe('true')
    expect(control.getAttribute('aria-expanded')).toBe('true')
    expect(control.textContent).toBe('Show fewer pinned')
  })

  test('a compact Dropbox cover fill carries the upgraded rendition in its cache identity', async () => {
    installLocalStorage()
    signInStorage()
    const original = 'https://manorama.xyz/api/dropbox/file?sourceUrl=x&filename=a%20b.jpg'
    const legacyThumb = 'https://manorama.xyz/api/dropbox/thumbnail?sourceUrl=x&filename=a%20b.jpg'
    stubFetch({ galleries: json({ galleries: [accountSummary({
      images: [{ id: 'first', filename: 'a b.jpg', src: original, width: 1200, height: 800, variants: [{ width: 256, src: legacyThumb, format: 'jpeg' }] }],
    })] }) })
    const covers: { galleryId?: string; entryId?: string; remote?: string; identity?: string }[] = []
    const galleryId = await offlineGalleryId({ owner: 'quiet-owner', slug: 'kashmir' })
    // The store dedupes a cover per session, so the lazy cell fill and the
    // warm-up walk are the same single fill — the mock mirrors that contract
    // or it would count the two seams as two fills.
    const fillKeys = new Set<string>()
    const store = {
      listGalleries: async () => [],
      listGridGalleries: async () => [],
      readThumbnail: async () => undefined,
      ensureCover: async (options: { galleryId: string; entryId: string; remote?: string; identity?: string }) => {
        const key = `${options.galleryId} ${options.entryId} ${options.identity ?? ''}`
        if (fillKeys.has(key)) return
        fillKeys.add(key)
        covers.push(options)
      },
    } as unknown as OfflineGalleryStore
    mountAccount({ store })
    await settle()

    const upgraded = 'https://manorama.xyz/api/dropbox/thumbnail?sourceUrl=x&filename=a%20b.jpg&size=w1024h768'
    expect(covers).toHaveLength(1)
    expect(covers[0]).toMatchObject({ galleryId, entryId: 'cover:grid:first', remote: upgraded })
    expect(covers[0]?.identity).toBe(`src:${original}\nrendition:${upgraded}`)
  })

  test('an encrypted compact cover vaults the preview bytes it materializes', async () => {
    installLocalStorage()
    signInStorage()
    const serverGalleryId = 'fedcba9876543210'
    const keyed = 'https://mega.nz/folder/AbCdEf12#secret'
    const keyless = 'https://mega.nz/folder/AbCdEf12'
    const media = { kind: 'encrypted' as const, provider: 'mega' as const, sourceKind: 'folder' as const, sourceId: 'AbCdEf12', nodeId: 'node-1' }
    const previewMedia = { ...media, previewId: 'preview-1' }
    const contentVersion = 'a'.repeat(64)
    const previewBytes = new TextEncoder().encode('jpeg bytes')
    const materialized: { reference: unknown; preview: boolean }[] = []
    const session = {
      provider: 'mega' as const,
      sourceUrl: keyless,
      listing: Promise.resolve({ title: 'Encrypted', images: [] }),
      materialize: async (reference: typeof previewMedia, preview: boolean) => {
        materialized.push({ reference, preview })
        return { bytes: previewBytes.slice(), mimeType: 'image/jpeg' }
      },
      dispose: () => {},
    }
    mock.module('../../app/lib/encrypted-client', () => ({
      openEncryptedSource: async (source: string) => {
        expect(source).toBe(keyed)
        return session
      },
    }))
    configureEncryptedDisplayKeyStore(() => ({
      get: async (galleryId: string) => galleryId === serverGalleryId ? keyed : null,
    }))
    const priorCreateObjectURL = URL.createObjectURL
    const priorRevokeObjectURL = URL.revokeObjectURL
    let minted = 0
    URL.createObjectURL = (() => `blob:encrypted-cover-${++minted}`) as typeof URL.createObjectURL
    URL.revokeObjectURL = (() => {}) as typeof URL.revokeObjectURL
    stubFetch({
      galleries: json({ galleries: [accountSummary({
        id: serverGalleryId,
        manifestVersion: 2,
        sourceUrl: keyless,
        images: [{
          id: 'mega-node1', ref: 'node-1', filename: 'one.jpg', src: '', width: 4000, height: 3000, alt: '', placeholder: '',
          media, contentVersion,
          variants: [{ width: 400, src: '', format: 'jpeg', media: previewMedia }],
        }],
      })] }),
      fallback: (url) => url.startsWith('blob:')
        ? new Response(previewBytes.slice().buffer, { status: 200, headers: { 'content-type': 'image/jpeg' } })
        : new Response('{}', { status: 404 }),
    })
    const remoteCovers: unknown[] = []
    const byteCovers: { galleryId: string; entryId: string; mimeType: string; itemId?: string; identity?: string; load: () => Promise<Uint8Array | null> }[] = []
    const galleryId = await offlineGalleryId({ owner: 'quiet-owner', slug: 'kashmir' })
    const store = {
      listGalleries: async () => [],
      listGridGalleries: async () => [],
      readThumbnail: async () => undefined,
      ensureCover: async (options: unknown) => { remoteCovers.push(options) },
      ensureCoverBytes: async (options: { galleryId: string; entryId: string; mimeType: string; itemId?: string; identity?: string; load: () => Promise<Uint8Array | null> }) => { byteCovers.push(options) },
    } as unknown as OfflineGalleryStore
    try {
      const { container } = mountAccount({ store })
      await settle()

      expect(container.querySelector('.native-library-cover img')?.getAttribute('src')).toBe('blob:encrypted-cover-1')
      expect(remoteCovers).toEqual([])
      expect(byteCovers).toHaveLength(1)
      expect(byteCovers[0]).toMatchObject({
        galleryId,
        entryId: 'cover:grid:mega-node1',
        mimeType: 'image/jpeg',
        itemId: 'mega-node1',
        identity: `enc:${contentVersion}`,
      })
      expect(materialized).toHaveLength(1)
      expect(materialized[0].preview).toBe(true)
      expect(materialized[0].reference).toEqual(previewMedia)
      expect([...(await byteCovers[0]!.load() ?? new Uint8Array())]).toEqual([...previewBytes])
    } finally {
      releaseEncryptedGallery(serverGalleryId)
      mock.module('../../app/lib/encrypted-client', () => encryptedClientModule)
      URL.createObjectURL = priorCreateObjectURL
      URL.revokeObjectURL = priorRevokeObjectURL
    }
  })

  describe('unlocking encrypted galleries in the app', () => {
    const COAST = { id: '0123456789abcdef0123456789abcde1', slug: 'coast', title: 'Coast', keyless: 'https://mega.nz/folder/AbCdEf12' }
    const NIGHT = { id: '0123456789abcdef0123456789abcde2', slug: 'night', title: 'Night', keyless: 'https://mega.nz/folder/ZyXwVu98' }
    const keyed = (gallery: { keyless: string }) => `${gallery.keyless}#c2VjcmV0LWtleS1mb3ItdGVzdHM`
    const encryptedSummary = (gallery: typeof COAST) => accountSummary({
      id: gallery.id, slug: gallery.slug, title: gallery.title, manifestVersion: 2, sourceUrl: gallery.keyless, imageCount: 1,
      images: [{
        id: `mega-${gallery.slug}`, ref: 'node-1', filename: 'one.jpg', src: '', width: 4000, height: 3000, alt: '', placeholder: '',
        media: { kind: 'encrypted', provider: 'mega', sourceKind: 'folder', sourceId: gallery.keyless.split('/').pop(), nodeId: 'node-1' },
        contentVersion: 'a'.repeat(64),
      }],
    })
    const storedKey = (id: string) => [...storage.entries()].find(([key]) => key.endsWith(`manorama.gallery-key.v1.${id}`))?.[1]
    const vaultKeyStored = () => [...storage.keys()].some((key) => key.endsWith('manorama.vault-key.v1'))
    const until = async (condition: () => boolean) => {
      for (let round = 0; round < 200 && !condition(); round += 1) {
        runFrames()
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
      await settle()
      expect(condition()).toBe(true)
    }
    /** Type, let the controlled field re-render, then submit the sheet. */
    const enter = async (container: HTMLElement, field: string, value: string) => {
      const input = container.querySelector(field) as HTMLInputElement
      input.value = value
      input.dispatchEvent(new dom.Event('input', { bubbles: true }) as unknown as Event)
      await settle()
      ;(container.querySelector('#m-unlock-gallery-form') as HTMLFormElement)
        .dispatchEvent(new dom.Event('submit', { bubbles: true, cancelable: true }) as unknown as Event)
    }
    const tile = (container: HTMLElement, slug: string) =>
      container.querySelector(`[data-lib-card="${slug}"] [data-lib-cover]`) as HTMLButtonElement
    const step = (container: HTMLElement) => container.querySelector('#m-unlock-gallery-form')?.getAttribute('data-unlock-step') ?? null

    // Mounts from files run earlier in this process may still be subscribed.
    // The desktop shell's tests point key custody at the Keychain.
    beforeEach(() => { resetGalleryKeySubscribers(); configureKeyCustody(nativeGalleryKeyStore) })
    afterEach(() => {
      configureKeyVault({ slot: null, request: null })
      mock.module('../../app/lib/encrypted-client', () => encryptedClientModule)
    })

    test('one sync passphrase entry on a locked tile unlocks every synced gallery', async () => {
      installLocalStorage()
      signInStorage()
      installNativeKeyVault('https://manorama.xyz')
      // Another device turned sync on earlier: the server holds ciphertext.
      const { vaultKey, record } = await createVault('harbour lights')
      const wrapped: Record<string, WrappedGalleryKey> = {
        coast: await wrapSourceForVault(vaultKey, keyed(COAST), COAST.id),
        night: await wrapSourceForVault(vaultKey, keyed(NIGHT), NIGHT.id),
      }
      const vault: OwnerVaultRecord & { updatedAt: string } = { ...record, updatedAt: '2026-12-01T00:00:00.000Z' }
      stubFetch({
        galleries: json({ galleries: [encryptedSummary(COAST), encryptedSummary(NIGHT)] }),
        keyVault: (url) => {
          if (url.endsWith('/api/account/key-vault')) return json({ vault })
          const slug = url.split('/').at(-2)!
          return json({ key: wrapped[slug] ? { ...wrapped[slug], updatedAt: '2026-12-01T00:00:00.000Z' } : null })
        },
      })
      const { container } = mountAccount()
      await until(() => tile(container, 'coast')?.getAttribute('data-needs-key') === 'true')

      expect(tile(container, 'coast').getAttribute('aria-label')).toBe('Unlock Coast')
      expect(tile(container, 'night').getAttribute('data-needs-key')).toBe('true')
      // The key-vault reads carry this device's session, never a key.
      const vaultRead = calls.find((call) => call.url === 'https://manorama.xyz/api/account/key-vault')
      expect((vaultRead?.init?.headers as Record<string, string>).Authorization).toBe('Bearer session-token-1')

      tile(container, 'coast').click()
      await until(() => step(container) === 'passphrase')
      expect(container.querySelector('.m-sheet h2')?.textContent).toBe('Unlock “Coast”')

      await enter(container, '#m-unlock-passphrase', 'harbor lights')
      await until(() => container.querySelector('#m-unlock-problem') !== null)
      expect(container.querySelector('#m-unlock-problem')?.textContent).toBe('That passphrase did not unlock your galleries.')
      expect(storedKey(COAST.id)).toBeUndefined()
      expect(vaultKeyStored()).toBe(false)

      await enter(container, '#m-unlock-passphrase', 'harbour lights')
      await until(() => step(container) === null)

      expect(storedKey(COAST.id)).toBe(keyed(COAST))
      expect(storedKey(NIGHT.id)).toBe(keyed(NIGHT))
      expect(vaultKeyStored()).toBe(true)
      expect(container.querySelector('.admin-toast')?.textContent).toBe('2 galleries unlocked on this iPhone')
      // Nothing went to the server but reads.
      expect(calls.filter((call) => call.url.includes('key') && call.init?.method === 'PUT')).toEqual([])
    })

    test('without a synced key the tile takes the gallery’s own link, and offers sync once', async () => {
      installLocalStorage()
      signInStorage()
      installNativeKeyVault('https://manorama.xyz')
      const opened: string[] = []
      mock.module('../../app/lib/encrypted-client', () => ({
        openEncryptedSource: async (source: string) => {
          opened.push(source)
          return { provider: 'mega', sourceUrl: source.split('#')[0], listing: Promise.resolve({ title: 'Coast', images: [] }), materialize: async () => null, dispose: () => {} }
        },
      }))
      stubFetch({ galleries: json({ galleries: [encryptedSummary(COAST)] }) })
      const { container } = mountAccount()
      await until(() => tile(container, 'coast')?.getAttribute('data-needs-key') === 'true')

      // The actions sheet reaches the same unlock.
      ;(container.querySelector('[data-lib-card="coast"] .lib-card-menu') as HTMLButtonElement).click()
      await settle()
      const unlock = [...container.querySelectorAll('.lib-menu button')].find((button) => button.textContent === 'Unlock on this device') as HTMLButtonElement
      expect(unlock).toBeDefined()
      unlock.click()
      // The key is on another device; the link is the way round that.
      await until(() => step(container) === 'elsewhere')
      ;(container.querySelector('.native-unlock-other') as HTMLButtonElement).click()
      await until(() => step(container) === 'link')

      await enter(container, '#m-unlock-link', keyed(NIGHT))
      await until(() => container.querySelector('#m-unlock-problem') !== null)
      expect(container.querySelector('#m-unlock-problem')?.textContent).toBe('That link opens a different album than this gallery.')
      expect(opened).toEqual([])
      expect(storedKey(COAST.id)).toBeUndefined()

      await enter(container, '#m-unlock-link', keyed(COAST))
      await until(() => step(container) === 'offer')
      expect(opened[0]).toBe(keyed(COAST))
      expect(storedKey(COAST.id)).toBe(keyed(COAST))
      expect(container.querySelector('.m-sheet h2')?.textContent).toBe('Unlock on every device?')

      const notNow = [...container.querySelectorAll('#m-unlock-gallery-form button')].find((button) => button.textContent === 'Not now') as HTMLButtonElement
      notNow.click()
      await until(() => step(container) === null)
      expect(storage.get('manorama.key-sync-offer-dismissed.v1')).toBe('1')
      expect(vaultKeyStored()).toBe(false)
      // No vault was created and no key left the device.
      expect(calls.filter((call) => call.init?.method === 'PUT' && /key(-vault)?$/.test(call.url))).toEqual([])
    })

    test('Settings turns sync on for a device that already holds its keys', async () => {
      installLocalStorage()
      signInStorage()
      installNativeKeyVault('https://manorama.xyz')
      // Nothing is locked here, so no tile will ever ask.
      storage.set(`capacitor-storage_manorama.gallery-key.v1.${COAST.id}`, keyed(COAST))
      const server: { vault: Record<string, unknown> | null; keys: Record<string, unknown>; bodies: string[] } = { vault: null, keys: {}, bodies: [] }
      stubFetch({
        galleries: json({ galleries: [encryptedSummary(COAST)] }),
        keyVault: (url, init) => {
          const body = typeof init?.body === 'string' ? init.body : ''
          if (body) server.bodies.push(body)
          if (url.endsWith('/api/account/key-vault')) {
            if (init?.method === 'PUT') {
              const { expectedUpdatedAt: _expected, ...record } = JSON.parse(body)
              server.vault = { ...record, updatedAt: '2026-12-02T00:00:00.000Z' }
            }
            return json({ vault: server.vault })
          }
          const slug = url.split('/').at(-2)!
          if (init?.method === 'PUT') {
            const { expectedUpdatedAt: _expected, ...wrapped } = JSON.parse(body)
            server.keys[slug] = { ...wrapped, updatedAt: '2026-12-02T00:00:00.000Z' }
            return json({ ok: true })
          }
          return json({ key: server.keys[slug] ?? null })
        },
      })
      const { container } = mountAccount()
      await settle()
      expect(storedKey(COAST.id)).toBe(keyed(COAST))
      expect(tile(container, 'coast').getAttribute('data-needs-key')).toBeNull()

      await openSettings(container)
      const row = () => [...container.querySelectorAll('.m-actionrow')].find((item) => item.querySelector('.m-actionrow-label')?.textContent === 'Sync passphrase') as HTMLElement
      expect(row().querySelector('.m-actionrow-value')?.textContent).toBe('Off')
      row().click()
      await until(() => step(container) === 'offer')
      expect(container.querySelector('.m-sheet h2')?.textContent).toBe('Sync passphrase')
      expect(container.querySelector('label[for="m-unlock-passphrase"] span')?.textContent).toBe('New sync passphrase, 6 characters or more')
      // Settings asked; there is nothing to decline.
      expect([...container.querySelectorAll('#m-unlock-gallery-form button')].some((button) => button.textContent === 'Not now')).toBe(false)

      await enter(container, '#m-unlock-passphrase', 'short')
      await until(() => container.querySelector('#m-unlock-problem') !== null)
      expect(container.querySelector('#m-unlock-problem')?.textContent).toBe('Use at least 6 characters.')
      expect(server.vault).toBeNull()

      await enter(container, '#m-unlock-passphrase', 'harbour lights')
      await until(() => step(container) === null)
      expect(server.vault).not.toBeNull()
      expect(server.keys.coast).toBeDefined()
      expect(vaultKeyStored()).toBe(true)
      expect(row().querySelector('.m-actionrow-value')?.textContent).toBe('On')
      // On, the row is where a forgotten passphrase is replaced.
      row().click()
      await until(() => step(container) === 'reset')
      // Ciphertext and derivation parameters only.
      for (const body of server.bodies) {
        for (const secret of ['harbour lights', 'c2VjcmV0LWtleS1mb3ItdGVzdHM', 'mega.nz']) expect(body.includes(secret)).toBe(false)
      }
    })

    test('an account with no encrypted gallery has no sync row in Settings', async () => {
      installLocalStorage()
      signInStorage()
      stubFetch({ galleries: json({ galleries: [accountSummary()] }) })
      const { container } = mountAccount()
      await settle()
      await openSettings(container)
      expect([...container.querySelectorAll('.m-actionrow-label')].some((label) => label.textContent === 'Sync passphrase')).toBe(false)
    })

    test('someone else’s locked gallery unlocks in the app from its link, and is never offered to this account’s vault', async () => {
      installLocalStorage()
      signInStorage()
      installNativeKeyVault('https://manorama.xyz')
      const opened: string[] = []
      mock.module('../../app/lib/encrypted-client', () => ({
        openEncryptedSource: async (source: string) => {
          opened.push(source)
          return { provider: 'mega', sourceUrl: source.split('#')[0], listing: Promise.resolve({ title: 'Coast', images: [] }), materialize: async () => null, dispose: () => {} }
        },
      }))
      const summary = encryptedSummary(COAST)
      stubFetch({
        galleries: json({ galleries: [] }),
        fallback: (url) => url.includes('/api/gallery/ana/coast')
          ? json({
              manifest: { id: COAST.id, manifestVersion: 2, sourceUrl: COAST.keyless, slug: 'coast', title: 'Ana’s coast', caption: '', date: '', images: summary.images.map((image: Record<string, unknown>) => ({ ...image, c2pa: false })) },
              settings: { title: 'Ana’s coast', caption: '', date: '', curtainKicker: '', curtainPrompt: '', defaultMode: 'strip', defaultShowArrows: false, defaultShowCaptions: false, imageCaptions: {}, imageAlts: {} },
            })
          : new Response('{}', { status: 404 }),
      })
      // No saved copy of it on this device.
      const store = {
        listGalleries: async () => [], listGridGalleries: async () => [], readThumbnail: async () => undefined,
        open: async () => null, invalidate: async () => {},
      } as unknown as OfflineGalleryStore
      const { container } = mountAccount({ store, deepLink: { owner: 'ana', slug: 'coast' } })
      await until(() => step(container) === 'link')
      expect(container.querySelector('.m-sheet h2')?.textContent).toBe('Unlock “Ana’s coast”')
      expect(container.querySelector('.native-unlock-other')).toBeNull()

      await enter(container, '#m-unlock-link', keyed(NIGHT))
      await until(() => container.querySelector('#m-unlock-problem') !== null)
      expect(container.querySelector('#m-unlock-problem')?.textContent).toBe('That link opens a different album than this gallery.')

      const before = galleryCalls().length
      await enter(container, '#m-unlock-link', keyed(COAST))
      await until(() => step(container) === null && galleryCalls().length > before)
      // The key is on this device under the gallery's own id; the sheet did
      // not offer sync, and the gallery was asked for again, now unlockable.
      expect(storedKey(COAST.id)).toBe(keyed(COAST))
      expect(opened[0]).toBe(keyed(COAST))
      expect(calls.filter((call) => /key(-vault)?$/.test(call.url))).toEqual([])
      expect(storage.has('manorama.key-sync-offer-dismissed.v1')).toBe(false)
    })
  })

  test('cover warm-up reaches covers no cell has painted, in feed order', async () => {
    installLocalStorage()
    signInStorage()
    // charlie is hidden: its card lives behind the collapsed Hidden section,
    // so no visible cell can ever lazy-fill it — a fill for it is the
    // warm-up queue's own work.
    const coverImage = (id: string) => ({ id, filename: `${id}.jpg`, src: `https://cdn.example/${id}.jpg`, width: 1200, height: 800 })
    stubFetch({ galleries: json({ galleries: [
      accountSummary({ slug: 'alpha', title: 'Alpha', images: [coverImage('alpha-cover')] }),
      accountSummary({ slug: 'bravo', title: 'Bravo', images: [coverImage('bravo-cover')] }),
      accountSummary({ slug: 'charlie', title: 'Charlie', hiddenAt: '2026-10-02T00:00:00.000Z', images: [coverImage('charlie-cover')] }),
    ] }) })
    const fills = new Map<string, { entryId?: string; galleryId?: string }>()
    const store = {
      listGalleries: async () => [],
      listGridGalleries: async () => [],
      readThumbnail: async () => undefined,
      ensureCover: async (options: { galleryId: string; entryId: string; identity?: string }) => {
        const key = `${options.galleryId} ${options.entryId} ${options.identity ?? ''}`
        if (!fills.has(key)) fills.set(key, options)
      },
    } as unknown as OfflineGalleryStore
    mountAccount({ store })
    // The walk admits one cover per idle macrotask — three galleries and the
    // digest round-trip ask for several drains.
    await settle()
    await settle()
    await settle()

    const order = [...fills.values()].map((fill) => fill.entryId)
    expect(order).toContain('cover:grid:charlie-cover')
    expect(order).toContain('cover:grid:alpha-cover')
    expect(order).toContain('cover:grid:bravo-cover')
    // Feed order: the visible home cards before the hidden section's.
    expect(order.indexOf('cover:grid:alpha-cover')).toBeLessThan(order.indexOf('cover:grid:bravo-cover'))
    expect(order.indexOf('cover:grid:bravo-cover')).toBeLessThan(order.indexOf('cover:grid:charlie-cover'))
    // Every warm-up fill rides the grid rendition and the compact cover id.
    const alphaId = await offlineGalleryId({ owner: 'quiet-owner', slug: 'alpha' })
    expect(fills.size).toBe(3)
    expect([...fills.keys()][0]?.startsWith(alphaId)).toBe(true)
  })

  test('opening a gallery pauses cover warm-up and returning to the Library resumes it', async () => {
    installLocalStorage()
    signInStorage()
    const coverImage = (id: string) => ({ id, filename: `${id}.jpg`, src: `https://cdn.example/${id}.jpg`, width: 1200, height: 800 })
    const hiddenSummary = (slug: string) => accountSummary({
      slug,
      title: slug,
      hiddenAt: '2026-10-02T00:00:00.000Z',
      images: [coverImage(`${slug}-cover`)],
    })
    const photo = (id: string) => ({
      id,
      filename: `${id}.svg`,
      src: `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="90"/>')}`,
      width: 64,
      height: 90,
      alt: `${id} photograph`,
      c2pa: false,
      placeholder: `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="90"/>')}`,
    })
    stubFetch({
      galleries: json({ galleries: [
        accountSummary({ slug: 'alpha', title: 'Alpha', images: [coverImage('alpha-cover')] }),
        hiddenSummary('hidden-one'),
        hiddenSummary('hidden-two'),
        hiddenSummary('hidden-three'),
      ] }),
      fallback: (url) => url.includes('/api/gallery/')
        ? new Response(JSON.stringify({
            manifest: { slug: 'alpha', title: 'Alpha', caption: '', date: '', images: [photo('first'), photo('second')] },
            settings: { title: 'Alpha', caption: '', date: '', curtainKicker: '', curtainPrompt: '', defaultMode: 'strip', defaultShowArrows: false, defaultShowCaptions: false, imageCaptions: {}, imageAlts: {} },
          }), { status: 200, headers: { 'content-type': 'application/json' } })
        : new Response('{}', { status: 404 }),
    })
    // Covers the queue admits stay in flight until the test releases them —
    // the pause has to be observable in what does not start next.
    const started: string[] = []
    const releases = new Map<string, () => void>()
    const seen = new Set<string>()
    const store = {
      listGalleries: async () => [],
      listGridGalleries: async () => [],
      readThumbnail: async () => undefined,
      ensureCover: async (options: { galleryId: string; entryId: string; identity?: string }) => {
        const key = `${options.galleryId} ${options.entryId} ${options.identity ?? ''}`
        if (seen.has(key)) return
        seen.add(key)
        started.push(options.entryId)
        await new Promise<void>((resolve) => { releases.set(options.entryId, resolve) })
      },
    } as unknown as OfflineGalleryStore
    const { container } = mountAccount({ store })
    // The walk admits one cover per idle macrotask — the first two hidden
    // covers must be in flight before anything else can be asserted.
    await settle()
    await settle()
    await settle()

    // The alpha card's own cell lazy-fills it regardless of the queue; what
    // the queue alone can admit is the hidden covers, at most two at a time.
    expect(started).toContain('cover:grid:hidden-one-cover')
    expect(started).toContain('cover:grid:hidden-two-cover')
    expect(started).not.toContain('cover:grid:hidden-three-cover')

    // The viewer owns bandwidth now: even with both admissions released, the
    // third hidden cover must not start while the gallery is open.
    ;(container.querySelector('[data-lib-card="alpha"] .lib-card-title') as HTMLButtonElement).click()
    await settle()
    expect(container.querySelector('.native-list-card')).toBeNull()
    for (const release of [...releases.values()]) release()
    releases.clear()
    await settle()
    await settle()
    expect(started).not.toContain('cover:grid:hidden-three-cover')

    // Back at the Library the walk resumes where it paused.
    ;(container.querySelector('[data-curtain]') as HTMLElement).click()
    await settle()
    const libraryButton = container.querySelector('[data-chrome-library]') as HTMLElement
    expect(libraryButton).not.toBeNull()
    libraryButton.click()
    await settle()
    await settle()
    expect(started).toContain('cover:grid:hidden-three-cover')
  })

  test('the Library keeps its scroll position and focus through Settings and a gallery', async () => {
    installLocalStorage()
    signInStorage()
    const photo = (id: string) => ({
      id,
      filename: `${id}.svg`,
      src: `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="90"/>')}`,
      width: 64,
      height: 90,
      alt: `${id} photograph`,
      c2pa: false,
      placeholder: `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="90"/>')}`,
    })
    stubFetch({
      galleries: json({ galleries: [accountSummary({ images: [
        { id: 'first', ref: 'first', filename: 'first.jpg', src: 'https://cdn.example/first.jpg', width: 1200, height: 800 },
        { id: 'second', ref: 'second', filename: 'second.jpg', src: 'https://cdn.example/second.jpg', width: 800, height: 1200 },
      ] })] }),
      fallback: (url) => url.includes('/api/gallery/')
        ? new Response(JSON.stringify({
            manifest: { slug: 'kashmir', title: 'Kashmir', caption: '', date: '', images: [photo('first'), photo('second')] },
            settings: { title: 'Kashmir', caption: '', date: '', curtainKicker: '', curtainPrompt: '', defaultMode: 'strip', defaultShowArrows: false, defaultShowCaptions: false, imageCaptions: {}, imageAlts: {} },
          }), { status: 200, headers: { 'content-type': 'application/json' } })
        : new Response('{}', { status: 404 }),
    })
    const { container } = mountAccount({ billing: entitlement('free') })
    await settle()

    // A real scroll event arms the memory — the listener reads the pane.
    const pane = container.querySelector('.native-list-card') as HTMLElement
    pane.scrollTop = 1200
    pane.dispatchEvent(new dom.Event('scroll') as unknown as Event)
    // Settings through the gear: the trigger is what focus returns to.
    const gear = container.querySelector('[aria-label="Settings"]') as HTMLButtonElement
    gear.focus()
    gear.dispatchEvent(new dom.Event('focusin', { bubbles: true }) as unknown as Event)
    gear.click()
    await settle()

    // A screen change is a focus change — landing is Settings' own back.
    expect(document.activeElement).toBe(container.querySelector('[aria-label="Back to the library"]'))
    ;(container.querySelector('[aria-label="Back to the library"]') as HTMLButtonElement).click()
    await settle()
    const repane = container.querySelector('.native-list-card') as HTMLElement
    expect(repane.scrollTop).toBe(1200)
    expect(document.activeElement).toBe(container.querySelector('[aria-label="Settings"]'))

    // A gallery removes the Library outright; the chrome's Library button
    // returns it to the same scroll and the same control.
    const title = repane.querySelector('[data-lib-card="kashmir"] .lib-card-title') as HTMLButtonElement
    title.focus()
    title.dispatchEvent(new dom.Event('focusin', { bubbles: true }) as unknown as Event)
    title.click()
    await settle()
    expect(container.querySelector('.native-list-card')).toBeNull()
    // The chrome's Library pill mounts once the curtain lifts.
    ;(container.querySelector('[data-curtain]') as HTMLElement).click()
    await settle()
    const libraryButton = container.querySelector('[data-chrome-library]') as HTMLElement
    expect(libraryButton).not.toBeNull()
    libraryButton.click()
    await settle()
    const restored = container.querySelector('.native-list-card') as HTMLElement
    expect(restored).not.toBeNull()
    expect(restored.scrollTop).toBe(1200)
    expect(document.activeElement).toBe(restored.querySelector('[data-lib-card="kashmir"] .lib-card-title'))
  })

  test('a suspended editor picks up a read-only account refresh', async () => {
    installLocalStorage()
    signInStorage()
    let readOnly = false
    const photo = (id: string) => ({
      id,
      filename: `${id}.svg`,
      src: `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="90"/>')}`,
      width: 64,
      height: 90,
      alt: `${id} photograph`,
      c2pa: false,
      placeholder: `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="90"/>')}`,
    })
    stubFetch({
      galleries: () => json({ galleries: [accountSummary({ readOnly })] }),
      fallback: (url) => url.includes('/api/gallery/')
        ? new Response(JSON.stringify({
            manifest: { slug: 'kashmir', title: 'Kashmir', caption: '', date: '', images: [photo('first'), photo('second')] },
            settings: { title: 'Kashmir', caption: '', date: '', curtainKicker: '', curtainPrompt: '', defaultMode: 'strip', defaultShowArrows: false, defaultShowCaptions: false, imageCaptions: {}, imageAlts: {} },
          }), { status: 200, headers: { 'content-type': 'application/json' } })
        : new Response('{}', { status: 404 }),
    })
    const { container } = mountAccount({ billing: entitlement('free') })
    await settle()

    ;(container.querySelector('[data-lib-card="kashmir"] .lib-card-title') as HTMLButtonElement).click()
    await settle()
    ;(container.querySelector('[data-curtain]') as HTMLElement).click()
    await settle()
    ;(container.querySelector('[aria-label="Gallery Settings"]') as HTMLButtonElement).click()
    await settle()
    const moreSettings = [...container.querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.textContent?.includes('More Settings'))!
    moreSettings.click()
    await settle()
    expect(container.querySelector('[data-screen="details"]')).not.toBeNull()
    const reorder = [...container.querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.querySelector('.m-actionrow-label')?.textContent === 'Reorder photographs')!
    reorder.click()
    await settle()
    expect(container.querySelector('.viewer-stage')).not.toBeNull()
    expect(container.querySelector('[data-gallery-editor]')).not.toBeNull()
    expect(container.querySelector<HTMLButtonElement>('.native-editor-cell')?.disabled).toBe(false)

    // The owner opened the editor while editable. A later account answer can
    // demote the row; the suspended mount must follow that answer too.
    readOnly = true
    dom.document.dispatchEvent(new dom.Event('visibilitychange'))
    await settle()

    expect(container.querySelector('[data-gallery-editor] .native-editor-note')?.textContent).toContain('read-only')
    expect(container.querySelector<HTMLButtonElement>('.native-editor-cell')?.disabled).toBe(true)
    ;(container.querySelector('.native-editor-cancel') as HTMLButtonElement).click()
    await settle()
    expect(container.querySelector('[data-gallery-editor]')).toBeNull()
  })

  test('PATCHes an edited address from Settings', async () => {
    installLocalStorage()
    signInStorage()
    stubFetch({
      galleries: json({ galleries: [accountSummary()] }),
      fallback: (url, init) => {
        if (url === 'https://manorama.xyz/api/account/identities') {
          return json({ identities: [{ provider: 'dropbox', displayName: 'Mahesh Shantaram' }] })
        }
        if (url === 'https://manorama.xyz/api/account' && init?.method === 'PATCH') {
          return json({ ownerSlug: 'fieldnotes' })
        }
        if (url === 'https://manorama.xyz/api/account') return json({ ownerSlug: 'quiet-owner' })
        return new Response('{}', { status: 404 })
      },
    })
    const { container } = mountAccount()
    await settle()

    const html = container.innerHTML
    // The greeting is gone from the Library — account copy lives in Settings.
    expect(html).not.toContain('Hello,')
    expect(html).not.toContain('You are a Free User')
    expect(html).toContain('aria-label="Settings"')
    expect(html).not.toContain('aria-label="Account menu"')
    expect(html).not.toContain('data-account-drawer')
    expect(html).not.toContain('This is your manoramic world')

    await openSettings(container)
    expect(container.querySelector('[data-account-drawer]')).toBeNull()
    expect(container.innerHTML).toContain('Privacy Policy')
    const input = container.querySelector('#settings-owner-address') as HTMLInputElement | null
    expect(input).not.toBeNull()
    expect(input!.value).toBe('quiet-owner')
    input!.value = 'fieldnotes'
    input!.dispatchEvent(new dom.Event('input', { bubbles: true }) as unknown as Event)
    // The blur handler reads ownerSlugDraft; let the input's setState re-render
    // rebind the listener with the fresh closure before dispatching blur.
    await settle()
    input!.dispatchEvent(new dom.Event('blur') as unknown as Event)
    await settle()

    const patch = calls.find((call) => call.url === 'https://manorama.xyz/api/account' && call.init?.method === 'PATCH')
    expect(JSON.parse(String(patch?.init?.body))).toEqual({ ownerSlug: 'fieldnotes' })
    expect(storage.get(SLUG_KEY)).toBe('fieldnotes')
    expect(container.innerHTML).toContain('Your address is now manorama.xyz/fieldnotes')
  })

  test('a gallery hidden on its own device is listed under Hidden galleries, not in the open index', async () => {
    installLocalStorage()
    signInStorage()
    stubFetch({ deviceGalleries: json({ galleries: [deviceGallery({ hidden: true })] }), devices: json({ devices: [] }) })
    const { container } = mountAccount({ billing: entitlement('pro') })
    await settle()
    expect(container.querySelector('[data-other-devices]')).toBeNull()
    expect(container.textContent).not.toContain('Living room folder')
    const toggle = container.querySelector<HTMLButtonElement>('#native-hidden-title')!
    expect(toggle.textContent).toContain('(1)')
    toggle.click()
    await settle()
    expect(container.querySelector('#native-hidden-list .lib-elsewhere-row')?.textContent).toContain('Living room folder')
  })

  test('galleries on other devices are a folded register grouped by device — no cover, no path, no menu', async () => {
    installLocalStorage()
    signInStorage()
    stubFetch({
      deviceGalleries: json({
        galleries: [
          deviceGallery(),
          deviceGallery({
            id: 'abcdefab-1234-1234-1234-1234567890ab',
            title: 'Field card',
            sourceKind: 'card',
            itemCount: 9,
            deviceId: 'fedcba98-4321-4321-4321-ba0987654321',
          }),
        ],
      }),
      devices: json({
        devices: [
          { id: '87654321-4321-4321-4321-ba0987654321', kind: 'mac', ordinal: 1, colour: 0, firstSeenAt: '2026-10-01T00:00:00.000Z', lastSeenAt: '2026-10-02T00:00:00.000Z' },
          { id: 'fedcba98-4321-4321-4321-ba0987654321', kind: 'mac', ordinal: 2, colour: 1, firstSeenAt: '2026-10-01T00:00:00.000Z', lastSeenAt: '2026-10-02T00:00:00.000Z' },
        ],
      }),
    })
    const { container } = mountAccount({ billing: entitlement('pro') })
    await settle()

    // Nothing on this phone: no Local section, and the register is folded.
    expect(container.querySelector('[data-local-galleries]')).toBeNull()
    expect(container.querySelector('[data-other-devices] .lib-elsewhere-row')).toBeNull()
    expect(container.querySelector('#native-elsewhere-title')?.textContent).toContain('On other devices (2)')
    const section = await openOtherDevices(container)
    expect(section).not.toBeNull()
    // One group per device, in the device legend's order; the pill names
    // the device once, on the group, not on every row.
    const groups = [...section!.querySelectorAll<HTMLElement>('[data-device-group]')]
    expect(groups).toHaveLength(2)
    expect(groups[0]!.querySelector('.device-pill')?.getAttribute('data-colour')).toBe('0')
    expect(groups[0]!.querySelector('.lib-elsewhere-head')?.textContent).toContain('Mac 1')
    expect(groups[0]!.querySelector('.lib-elsewhere-head')?.textContent).toContain('1 gallery')
    expect(groups[1]!.querySelector('.device-pill')?.getAttribute('data-colour')).toBe('1')
    expect(groups[1]!.querySelector('.lib-elsewhere-head')?.textContent).toContain('Mac 2')
    const rows = [...section!.querySelectorAll<HTMLElement>('.lib-elsewhere-row')]
    expect(rows).toHaveLength(2)
    expect(rows[0]!.textContent).toContain('Living room folder')
    expect(rows[0]!.textContent).toContain('34 photographs')
    expect(rows[1]!.textContent).toContain('Field card')
    expect(rows[0]!.querySelector('.device-pill')).toBeNull()
    // Nothing here manages another device's galleries: no menu on a row,
    // and a device the account lists is forgotten from Settings.
    expect(section!.querySelector('.lib-card-menu')).toBeNull()
    expect(section!.querySelector('[aria-haspopup]')).toBeNull()
    expect(section!.textContent).not.toContain('Forget')
    expect(section!.textContent).not.toContain('Remove')
    expect(section!.querySelector('img')).toBeNull()
    // The id is an attribute the client already holds; the visible text is
    // the pill's name, never an identifier.
    expect(section!.textContent).not.toContain('87654321')
  })

  test('a device the account no longer lists is forgotten once, from its own group', async () => {
    installLocalStorage()
    signInStorage()
    // The device list answers empty: the publishing device expired or was
    // swept. The mirror row's own device id is the only way left to forget
    // it — the orphan path the Settings legend cannot reach.
    stubFetch({
      deviceGalleries: json({
        galleries: [
          deviceGallery({ readOnly: true }),
          deviceGallery({ id: 'abcdefab-1234-1234-1234-1234567890ab', title: 'Field card', itemCount: 9 }),
        ],
      }),
      devices: json({ devices: [] }),
    })
    const { container } = mountAccount({ billing: entitlement('pro') })
    await settle()

    const section = await openOtherDevices(container)
    expect(section.querySelectorAll('.lib-elsewhere-row')).toHaveLength(2)
    // Settings lists only devices the account still knows, so this one
    // group carries the forget itself: once, on the device, never per row.
    expect(section.querySelectorAll('.lib-card-menu')).toHaveLength(0)
    const forgetButtons = [...section.querySelectorAll<HTMLButtonElement>('.lib-elsewhere-forget')]
    expect(forgetButtons).toHaveLength(1)
    expect(section.querySelector('.lib-elsewhere-head')?.textContent).toContain('Another device')
    const sheetButton = (label: string) =>
      [...container.querySelectorAll<HTMLButtonElement>('.m-sheet button')].find((button) => button.textContent === label)
    forgetButtons[0]!.click()
    await settle()
    expect(container.textContent).toContain('Forget that device?')
    expect(container.textContent).toContain('Its 2 Local galleries')
    sheetButton('Forget device')!.click()
    await settle()
    const forget = calls.find((call) => call.init?.method === 'DELETE' && call.url.includes('/api/devices/'))
    expect(forget?.url).toContain('/api/devices/87654321-4321-4321-4321-ba0987654321')
    expect(container.querySelectorAll('.lib-elsewhere-row')).toHaveLength(0)
  })

  test('a gallery on another device cannot be removed from here', async () => {
    installLocalStorage()
    signInStorage()
    stubFetch({
      deviceGalleries: json({
        galleries: [
          deviceGallery(),
          deviceGallery({ id: 'abcdefab-1234-1234-1234-1234567890ab', title: 'Field card', itemCount: 9, readOnly: true }),
        ],
      }),
      devices: json({
        devices: [{ id: '87654321-4321-4321-4321-ba0987654321', kind: 'mac', ordinal: 1, colour: 0, firstSeenAt: '2026-10-01T00:00:00.000Z', lastSeenAt: '2026-10-02T00:00:00.000Z' }],
      }),
    })
    const { container } = mountAccount({ billing: entitlement('pro') })
    await settle()

    const section = await openOtherDevices(container)
    const rows = [...section.querySelectorAll<HTMLElement>('.lib-elsewhere-row')]
    expect(rows).toHaveLength(2)
    // An index: a device's galleries run by name, each with its count, and
    // the one device does not repeat the count the section heading gives.
    expect(rows.map((row) => row.querySelector('.lib-device-title')?.textContent)).toEqual(['Field card', 'Living room folder'])
    expect(rows[0]!.querySelector('.lib-elsewhere-meta')?.textContent).toBe('9 photographs')
    expect(rows[0]!.textContent).toContain('Read-only')
    expect(rows[1]!.textContent).not.toContain('Read-only')
    expect(section.querySelector('.lib-elsewhere-count')).toBeNull()
    // A known device: no per-row action and no forget here at all.
    expect(section.querySelectorAll('button:not(#native-elsewhere-title)')).toHaveLength(0)
    expect(calls.some((call) => call.init?.method === 'DELETE')).toBe(false)
  })

  test('a Free account sees the galleries on its other devices', async () => {
    installLocalStorage()
    signInStorage()
    stubFetch({
      // The feed answers empty for Free anyway; the stub returns a row so the
      // gate, not the empty list, is what keeps the section absent.
      deviceGalleries: json({ galleries: [deviceGallery()] }),
    })
    const { container } = mountAccount({ billing: entitlement('free') })
    await settle()

    expect(await openOtherDevices(container)).not.toBeNull()
    expect(container.textContent).toContain('Living room folder')
  })

  test('a published row opens its cloud gallery from the tile', async () => {
    installLocalStorage()
    signInStorage()
    stubFetch({
      deviceGalleries: json({
        galleries: [
          deviceGallery({
            id: 'aaaabbbb-1234-1234-1234-1234567890ab',
            title: 'Published selects',
            sourceKind: 'folder',
            itemCount: 21,
            deviceId: 'bbbbaaaa-4321-4321-4321-ba0987654321',
            publicGallerySlug: 'mac-light',
          }),
        ],
      }),
    })
    const { container } = mountAccount({ billing: entitlement('pro') })
    await settle()

    await openOtherDevices(container)
    const opener = [...container.querySelectorAll<HTMLButtonElement>('.lib-device-open')]
      .find((button) => button.textContent === 'Published selects')
    expect(opener).not.toBeUndefined()
    opener!.click()
    await settle()
    expect(galleryCalls().some((call) => call.url === 'https://manorama.xyz/api/gallery/quiet-owner/mac-light')).toBe(true)
  })

  describe('a local open raced against a newer navigation', () => {
    // The Filesystem plugin object is a registerPlugin proxy whose get trap
    // mints a fresh wrapper per read — assignment never reaches the impl —
    // so the seam is mock.module: the island's own binding resolves through
    // the registry at call time and sees the stub. The stub answers the
    // catalogue read and holds the root-URI resolution open; every other
    // plugin call rejects like the missing-IndexedDB web impl does, which is
    // the degradation the vault callers already survive.
    let pendingRoots: Array<(value: { uri: string }) => void>
    let catalogueJson = ''
    const installFilesystemStub = () => {
      pendingRoots = []
      mock.module('@capacitor/filesystem', () => ({
        Directory: filesystemModule.Directory,
        Encoding: filesystemModule.Encoding,
        Filesystem: new Proxy({} as Record<string, unknown>, {
          get(_, prop) {
            if (prop === 'readFile') {
              return async (options: { path?: string }) => {
                if (options?.path === 'local-catalogue.json') return { data: catalogueJson }
                throw new Error('File does not exist')
              }
            }
            if (prop === 'getUri') return () => new Promise<{ uri: string }>((resolve) => { pendingRoots.push(resolve) })
            if (prop === 'writeFile') return async () => ({})
            return async () => { throw new Error('not implemented in test') }
          },
        }),
      }))
    }
    // mock.restore() does not unwind module mocks — re-registering the real
    // namespace is the un-mock.
    const restoreFilesystem = () => {
      mock.module('@capacitor/filesystem', () => filesystemModule)
    }

    const localRecord = (id: string, title: string): LocalGalleryRecord => ({
      id,
      title,
      rootPath: id,
      sourceKind: 'folder',
      itemCount: 2,
      items: [
        { id: `${id}-a.jpg`, name: 'a.jpg', path: 'a.jpg', width: 4000, height: 3000 },
        { id: `${id}-b.jpg`, name: 'b.jpg', path: 'b.jpg' },
      ],
      addedAt: '2026-10-01T00:00:00.000Z',
      lastSeenAt: '2026-10-01T00:00:00.000Z',
    })

    /** The catalogue lands in the real Filesystem path the island reads;
     *  every other path answers missing so the strict-store translation is
     *  exercised rather than bypassed. */
    const installLocalCatalogue = (records: LocalGalleryRecord[]) => {
      const catalogue = {
        ...newCatalogue('87654321-4321-4321-4321-ba0987654321', 'iPhone'),
        galleries: records,
      }
      catalogueJson = serializeLocalCatalogue(catalogue)
    }

    const localPhoto = (index: number) => ({
      id: `nav-${index}`,
      filename: `nav-${index}.svg`,
      src: `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="90"/>')}`,
      width: 64,
      height: 90,
      alt: `Nav photograph ${index + 1}`,
      c2pa: false,
      placeholder: `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="90"/>')}`,
    })
    const kashmirPayload = JSON.stringify({
      manifest: { slug: 'kashmir', title: 'Kashmir', caption: '', date: '', images: [localPhoto(0), localPhoto(1)] },
      settings: { title: 'Kashmir', caption: '', date: '', curtainKicker: '', curtainPrompt: '', defaultMode: 'strip', defaultShowArrows: false, defaultShowCaptions: false, imageCaptions: {}, imageAlts: {} },
    })

    const openLocalTile = async (container: HTMLElement, title: string) => {
      const opener = [...container.querySelectorAll<HTMLButtonElement>('[data-local-galleries] .native-tile-open')]
        .find((button) => button.getAttribute('aria-label') === 'Open ' + title)
      expect(opener).not.toBeUndefined()
      opener!.click()
      await settle()
    }

    test('a published open wins — the stale local continuation installs nothing', async () => {
      installLocalStorage()
      signInStorage()
      stubFetch({
        galleries: json({ galleries: [accountSummary()] }),
        fallback: (url) => url.includes('/api/gallery/')
          ? new Response(kashmirPayload, { status: 200, headers: { 'content-type': 'application/json' } })
          : new Response('{}', { status: 404 }),
      })
      installLocalCatalogue([localRecord('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', 'On-device album')])
      installFilesystemStub()
      try {
        const { container } = mountAccount({ billing: entitlement('pro') })
        await settle()
        await openLocalTile(container, 'On-device album')
        expect(pendingRoots).toHaveLength(1)
        // The published card opens while the local open still awaits its
        // root URI — the dispatch bumps the open generation.
        ;(container.querySelector('.lib-card-title') as HTMLButtonElement).click()
        await settle()
        expect(container.querySelector('.viewer-stage')).not.toBeNull()
        expect(container.textContent).toContain('Kashmir')
        // The stale continuation resolves now — it must not install its
        // manifest, selection, or nav entry over the published open.
        pendingRoots[0]!({ uri: 'file:///container/Library/Application%20Support/LocalGalleries' })
        await settle()
        expect(container.querySelector('.viewer-stage')).not.toBeNull()
        expect(container.textContent).toContain('Kashmir')
        expect(container.textContent).not.toContain('On-device album')
      } finally {
        restoreFilesystem()
      }
    })

    test('the newer of two racing local opens wins', async () => {
      installLocalStorage()
      signInStorage()
      stubFetch({ galleries: json({ galleries: [] }) })
      installLocalCatalogue([
        localRecord('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', 'First album'),
        localRecord('bbbbcccc-dddd-4eee-8fff-ffffffffffff', 'Second album'),
      ])
      installFilesystemStub()
      try {
        const { container } = mountAccount({ billing: entitlement('pro') })
        await settle()
        await openLocalTile(container, 'First album')
        await openLocalTile(container, 'Second album')
        expect(pendingRoots).toHaveLength(2)
        // Resolve the newer open first, then the stale one — only the
        // second may install; the first's late root URI changes nothing.
        pendingRoots[1]!({ uri: 'file:///container/Library/Application%20Support/LocalGalleries' })
        await settle()
        pendingRoots[0]!({ uri: 'file:///container/Library/Application%20Support/LocalGalleries' })
        await settle()
        expect(container.querySelector('.viewer-stage')).not.toBeNull()
        expect(container.textContent).toContain('Second album')
        expect(container.textContent).not.toContain('First album')
      } finally {
        restoreFilesystem()
      }
    })
  })

  test('Settings carries the device legend — the pill, this phone named, Forget on the others', async () => {
    installLocalStorage()
    signInStorage()
    // This phone's id is minted at launch, so the list is built from the
    // registration call the island just made.
    stubFetch({
      devices: () => {
        const own = calls.find((call) => call.init?.method === 'PUT' && call.url.includes('/api/devices/'))?.url.split('/').pop() ?? 'own-device'
        return json({
          devices: [
            { id: own, kind: 'iphone', ordinal: 1, colour: 0, firstSeenAt: '2026-10-01T00:00:00.000Z', lastSeenAt: '2026-10-02T00:00:00.000Z' },
            { id: 'fedcba98-4321-4321-4321-ba0987654321', kind: 'mac', ordinal: 1, colour: 1, firstSeenAt: '2026-10-01T00:00:00.000Z', lastSeenAt: '2026-10-02T00:00:00.000Z' },
          ],
        })
      },
    })
    const { container } = mountAccount()
    await settle()

    await openSettings(container)
    const headings = [...container.querySelectorAll('.m-actiongroup-label')].map((heading) => heading.textContent)
    // No heading crowds the box — the device list is the whole group.
    expect(headings).not.toContain('Your devices')
    const legend = container.querySelector('.lib-devices-legend') as HTMLElement | null
    expect(legend).not.toBeNull()
    expect(legend!.querySelector('.lib-devices-legend-label')).toBeNull()
    expect(legend!.textContent).toContain('iPhone')
    expect(legend!.textContent).toContain('Mac')
    expect(legend!.querySelectorAll('.device-pill')).toHaveLength(2)
    // Forget is offered for the other device only.
    expect(legend!.querySelectorAll('.lib-devices-legend-forget')).toHaveLength(1)
    // The old per-gallery rows are gone from Settings — they live in the Library.
    expect(container.textContent).not.toContain('Living room folder')
  })

  test('groups the account preferences and names what each switch hides', async () => {
    installLocalStorage()
    signInStorage()
    stubFetch({
      galleries: json({ galleries: [accountSummary()] }),
    })
    const { container } = mountAccount()
    await settle()

    expect(container.querySelector('main .native-load-policy')).toBeNull()
    expect(container.textContent).not.toContain('How galleries load')
    await openSettings(container)
    // Each preference is its own headed question rather than one undifferentiated
    // list running from the device down to the load policy.
    const headings = [...container.querySelectorAll('.m-actiongroup-label')].map((heading) => heading.textContent)
    expect(headings).not.toContain('House cards')
    expect(headings).toContain('This iPhone')

    // There is no account-wide load policy — each gallery's Details owns
    // its own keep-copy switch, so no "New galleries" segment may appear.
    expect(container.querySelector('[role="radiogroup"][aria-label="New galleries"]')).toBeNull()
    expect(container.querySelector('[aria-label="When opening an online gallery"]')).toBeNull()

    // The picker switch carries its plain-language description.
    const pickerRow = [...container.querySelectorAll('.m-actionrow')]
      .find((row) => row.textContent?.includes('Photo picker')) as HTMLElement
    const picker = pickerRow?.querySelector('[role="switch"]') as HTMLButtonElement
    expect(picker).not.toBeNull()
    expect(picker.textContent).toContain('Let galleries show photographs already saved on this iPhone')

    expect(calls.filter(({ url }) => url.includes('/ads/'))).toEqual([])

    // The internal vocabulary the owner flagged never reaches the screen.
    const html = container.innerHTML
    expect(html).toContain('Everything stays encrypted and on the device.')
    expect(html).not.toContain('the gallery picker')
    expect(html).not.toContain('Plates')
    expect(html).not.toContain('Hide today')
    expect(html).not.toContain('Gallery loading')
  })

  test('a gallery card reads in one column, in the order it is managed', async () => {
    installLocalStorage()
    signInStorage()
    const cover = [
      { id: 'first', ref: 'first', filename: 'first.jpg', src: 'https://cdn.example/first.jpg', width: 1200, height: 800 },
    ]
    stubFetch({ galleries: json({ galleries: [
      accountSummary({ slug: 'kashmir', title: 'Kashmir', images: cover, pinnedAt: '2026-11-16T00:00:00Z' }),
      accountSummary({ slug: 'italy', title: 'Italy', images: cover, pinnedAt: '2026-11-16T01:00:00Z' }),
    ] }) })
    const { container } = mountAccount()
    await settle()
    // Both galleries are pinned, so each also keeps a compact cover in
    // "Cloud galleries" — the rail assertions belong to the strip cards.
    const cards = [...container.querySelectorAll('[aria-labelledby="native-pinned-title"] .native-gallery-list > li .lib-card')]
    expect(cards.length).toBe(2)
    for (const card of cards) {
      // The photographs lead, then the title row with its ··· menu, then the
      // count·source·device metadata and the caption — one column, top-down.
      const order = [...card.children].map((child) => child.className.split(' ')[0])
      const at = (needle: string) => order.findIndex((name) => name === needle || name.startsWith(needle))
      expect(at('lib-rail')).toBe(0)
      expect(at('lib-card-head')).toBeGreaterThan(at('lib-rail'))
      expect(at('lib-card-sub')).toBeGreaterThan(at('lib-card-head'))
      expect(at('native-gallery-link')).toBe(-1)
      // Every photograph rides the rail — not a single cover.
      expect(card.querySelectorAll('.lib-rail .lib-th')).toHaveLength(1)
      // One menu button per card; the per-action buttons live in its sheet.
      expect(card.querySelectorAll('.lib-card-menu')).toHaveLength(1)
      expect(card.querySelector('.native-gallery-actions')).toBeNull()
    }
  })

  test('Library partitions pins, compact covers and hidden galleries without changing read-only state', async () => {
    installLocalStorage()
    signInStorage()
    const images = [
      { id: 'hidden', filename: 'hidden.jpg', src: 'https://cdn.example/hidden.jpg', width: 1200, height: 800, hidden: true },
      { id: 'first', filename: 'first.jpg', src: 'https://cdn.example/first.jpg', width: 800, height: 1200 },
      { id: 'second', filename: 'second.jpg', src: 'https://cdn.example/second.jpg', width: 1200, height: 800 },
    ]
    stubFetch({ galleries: json({ galleries: [
      accountSummary({ slug: 'compact', images }),
      accountSummary({ slug: 'pinned', images, pinnedAt: '2026-11-16T00:00:00Z', readOnly: true }),
      accountSummary({ slug: 'hidden-gallery', images, hiddenAt: '2026-11-16T00:00:00Z' }),
    ] }) })
    const { container } = mountAccount()
    await settle()
    expect(container.querySelector('[aria-labelledby="native-pinned-title"] [data-lib-card="pinned"] .lib-rail')).not.toBeNull()
    // The strip card's rail thumbs; the pinned gallery's compact cover in
    // Cloud galleries is a .lib-th too, so scope to the rail itself.
    expect(container.querySelectorAll('[data-lib-card="pinned"] .lib-rail .lib-th')).toHaveLength(2)
    expect(container.querySelector('[data-lib-card="pinned"]')?.textContent).toContain('Read-only')
    // The unpinned cover plus the pinned gallery's own home card — a pin
    // adds a strip, it never removes the compact card.
    expect(container.querySelectorAll('[aria-labelledby="native-cloud-title"] .native-library-cover')).toHaveLength(2)
    expect(container.querySelector('[data-lib-card="compact"] img')?.getAttribute('src')).toBe('https://cdn.example/first.jpg')
    // Hidden galleries wait behind the collapsed toggle, like the Mac —
    // no card in the tree until the section opens.
    const hiddenToggle = container.querySelector('#native-hidden-title') as HTMLButtonElement
    expect(hiddenToggle.getAttribute('aria-expanded')).toBe('false')
    expect(hiddenToggle.getAttribute('aria-controls')).toBe('native-hidden-list')
    expect(container.querySelector('[data-lib-card="hidden-gallery"]')).toBeNull()
    hiddenToggle.click()
    await settle()
    expect(hiddenToggle.getAttribute('aria-expanded')).toBe('true')
    expect(container.querySelector('[data-lib-card="hidden-gallery"]')).not.toBeNull()
    hiddenToggle.click()
    await settle()
    ;(container.querySelector('[data-lib-card="pinned"] .lib-card-menu') as HTMLButtonElement).click()
    await settle()
    ;([...container.querySelectorAll<HTMLButtonElement>('.lib-menu button')].find((button) => button.textContent === 'Unpin gallery'))!.click()
    await settle()
    const pin = calls.find((call) => call.url.endsWith('/pinned/pin'))
    expect(pin?.init?.method).toBe('PATCH')
    expect(JSON.parse(String(pin?.init?.body))).toEqual({ pinned: false })
  })

  test('union: store Pro holds Pro even against a fresh server Free, while an unanswered tier accepts store Pro', async () => {
    installLocalStorage()
    signInStorage()
    // The union rule: a store-confirmed purchase unlocks Pro the moment billing
    // knows — the webhook re-pull converges the account answer within a
    // roundtrip, and a genuine cancellation lapses billing itself, so neither
    // direction of skew leaves Pro wrongly open or wrongly closed for long.
    stubFetch({ account: json({ ownerSlug: 'quiet-owner', tier: 'free', trialEndsAt: null, galleryCount: 0, galleryLimit: 9 }) })
    const { container } = mountAccount({ billing: entitlement('pro') })
    await settle()
    expect(container.textContent).toContain('Visionary')

    stubFetch({})
    const fallback = mountAccount({ billing: entitlement('pro') })
    await settle()
    expect(fallback.container.textContent).toContain('Visionary')
  })

  test('an entitlement upgrade re-pulls the list once the webhook has settled', async () => {
    installLocalStorage()
    signInStorage()
    // The store confirms the purchase first; setUserTier lands on the
    // server a beat later through the RevenueCat webhook, so the row can
    // only drop its Temporary badge on a follow-up pull.
    let promoted = false
    stubFetch({
      galleries: () => json({ galleries: [accountSummary({
        readOnly: !promoted,
      })] }),
    })
    let setBilling!: (next: BillingState | undefined) => void
    const Harness = () => {
      const [billingState, setBillingState] = useState<BillingState | undefined>(entitlement('free'))
      setBilling = setBillingState
      return <GalleryList apiBase="https://manorama.xyz" billingState={billingState} onSignIn={() => {}} billing={{} as RevenueCatBilling} />
    }
    const container = dom.document.createElement('div') as unknown as HTMLElement
    dom.document.body.appendChild(container as unknown as Parameters<typeof dom.document.body.appendChild>[0])
    render(<Harness />, container)
    await settle()
    expect(container.querySelector('[data-lib-card="kashmir"]')?.textContent).toContain('Read-only')

    setBilling(entitlement('pro'))
    await settle()
    // The immediate re-pull answers before the webhook lands — still Free-era.
    expect(container.querySelector('[data-lib-card="kashmir"]')?.textContent).toContain('Read-only')
    promoted = true
    await new Promise((resolve) => setTimeout(resolve, 2400))
    await settle()
    expect(container.querySelector('[data-lib-card="kashmir"]')?.textContent).not.toContain('Read-only')
    expect(container.querySelector('[data-lib-card="kashmir"]')?.textContent).toContain('12 photographs')
  })

  test('gallery actions live in the card menu and deletion waits for confirmation', async () => {
    installLocalStorage()
    signInStorage()
    stubFetch({ galleries: json({ galleries: [accountSummary({ sourceUrl: 'https://dropbox.com/scl/fo/example' })] }) })
    const { container } = mountAccount()
    await settle()
    // The card shows no action row — only the ··· affordance.
    expect(container.querySelector('.native-gallery-actions')).toBeNull()
    expect(container.querySelector('.lib-menu button')).toBeNull()
    ;(container.querySelector('[aria-label="Kashmir actions"]') as HTMLButtonElement).click()
    await settle()
    const items = [...container.querySelectorAll('.lib-menu button')] as HTMLButtonElement[]
    // Removal lives one level in, inside More settings… — the card menu
    // itself never offers a destructive item.
    expect(items.map((item) => item.textContent)).toEqual([
      'Pin gallery', 'Hide this gallery', 'Copy link', 'Post to X', 'Reorder photographs', 'Refresh gallery', 'More settings…',
    ])
    ;(items.find((item) => item.textContent === 'More settings…'))!.click()
    await settle()
    const removeRow = [...container.querySelectorAll('.m-actionrow')].find((row) => row.textContent?.includes('Remove from Library')) as HTMLButtonElement
    removeRow.click()
    await settle()
    expect(container.textContent).toContain('This removes the gallery from manorama')
    expect(calls.some((call) => call.init?.method === 'DELETE')).toBe(false)
    const cancel = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Cancel') as HTMLButtonElement
    cancel.click()
    await settle()
  })

  test('a refresh that times out and then fails still leaves the Library as it stood', async () => {
    installLocalStorage()
    signInStorage()
    let asked = 0
    let fail: (response: Response) => void = () => {}
    stubFetch({ galleries: () => {
      asked += 1
      return asked === 1 ? json({ galleries: [accountSummary()] }) : new Promise<Response>((resolve) => { fail = resolve })
    } })
    // Libraries earlier tests mounted still listen on this window; only this
    // one's own handlers should hear the key.
    const handlers: ((event: unknown) => void)[] = []
    const listen = dom.addEventListener
    dom.addEventListener = ((type: string, run: (event: unknown) => void) => { if (type === 'keydown') handlers.push(run) }) as typeof listen
    const { container } = mountAccount()
    await settle()
    dom.addEventListener = listen
    expect(container.querySelector('[data-lib-card="kashmir"]')).not.toBeNull()
    // The refresh gives up in a moment instead of after twenty seconds.
    const realSetTimeout = globalThis.setTimeout
    globalThis.setTimeout = ((run: () => void, delay?: number) => realSetTimeout(run, delay === 20_000 ? 60 : delay)) as typeof setTimeout
    try {
      const press = new dom.KeyboardEvent('keydown', { key: 'r', metaKey: true })
      for (const run of handlers) run(press)
      await settle()
      expect(asked).toBe(2)
      await new Promise((resolve) => realSetTimeout(resolve, 80))
      await settle()
    } finally { globalThis.setTimeout = realSetTimeout }
    expect(container.textContent).toContain('Your Library could not be refreshed. Try again.')
    fail(new Response('{}', { status: 503 }))
    await settle()
    expect(container.querySelector('[data-lib-card="kashmir"]')).not.toBeNull()
  })

  test('confirmed gallery delete and refresh use owner-authenticated API routes', async () => {
    installLocalStorage()
    signInStorage()
    stubFetch({ galleries: json({ galleries: [accountSummary({ sourceUrl: 'https://dropbox.com/scl/fo/example' })] }),
      fallback: (url) => url.includes('/api/galleries/kashmir') ? json({ ok: true }) : new Response('{}', { status: 404 }) })
    const { container } = mountAccount()
    await settle()
    const openMenu = () => {
      (container.querySelector('[aria-label="Kashmir actions"]') as HTMLButtonElement).click()
    }
    const menuItem = (label: string) =>
      [...container.querySelectorAll('.lib-menu button')].find((item) => item.textContent === label) as HTMLButtonElement
    openMenu()
    await settle()
    menuItem('Refresh gallery').click()
    await settle()
    const refresh = calls.find((call) => call.url.endsWith('/api/galleries/kashmir/refresh'))
    expect(refresh?.init?.method).toBe('POST')
    expect((refresh?.init?.headers as Record<string, string>).Authorization).toBe('Bearer session-token-1')
    openMenu()
    await settle()
    menuItem('More settings…').click()
    await settle()
    ;([...container.querySelectorAll('.m-actionrow')].find((row) => row.textContent?.includes('Remove from Library')) as HTMLButtonElement).click()
    await settle()
    const confirm = [...container.querySelectorAll('.m-sheet button')].find((button) => button.textContent === 'Remove gallery') as HTMLButtonElement
    confirm.click()
    await settle()
    const deletion = calls.find((call) => call.url.endsWith('/api/galleries/kashmir') && call.init?.method === 'DELETE')
    expect(deletion).toBeDefined()
    expect((deletion?.init?.headers as Record<string, string>).Authorization).toBe('Bearer session-token-1')
    expect(calls.some((call) => call.url.startsWith('https://dropbox.com'))).toBe(false)
  })

  test('the card menu hides and unhides a gallery through the account hide route', async () => {
    installLocalStorage()
    signInStorage()
    let hiddenAt: string | null = null
    stubFetch({
      galleries: () => json({ galleries: [accountSummary(hiddenAt ? { hiddenAt } : {})] }),
      mutation: (url, init) => {
        if (url.endsWith('/api/galleries/kashmir/hide') && init?.method === 'PATCH') {
          hiddenAt = JSON.parse(String(init.body)).hidden ? '2026-10-03T00:00:00.000Z' : null
          return json({ ok: true })
        }
        return undefined
      },
    })
    const { container } = mountAccount()
    await settle()
    const openMenu = () => {
      (container.querySelector('[aria-label="Kashmir actions"]') as HTMLButtonElement).click()
    }
    const menuItem = (label: string) =>
      [...container.querySelectorAll('.lib-menu button')].find((item) => item.textContent === label) as HTMLButtonElement
    const kashmirVisible = () => Boolean(container.querySelector('[aria-label="Kashmir actions"]'))

    openMenu()
    await settle()
    menuItem('Hide this gallery').click()
    await settle()

    const hide = calls.find((call) => call.url.endsWith('/api/galleries/kashmir/hide'))
    expect(hide?.init?.method).toBe('PATCH')
    expect(JSON.parse(String(hide?.init?.body))).toEqual({ hidden: true })
    expect((hide?.init?.headers as Record<string, string>).Authorization).toBe('Bearer session-token-1')

    // The card leaves its section and waits behind the collapsed Hidden
    // heading — the toggle opens before the card exists in the DOM.
    expect(kashmirVisible()).toBe(false)
    const toggle = container.querySelector('#native-hidden-title') as HTMLButtonElement
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    // The result rides a toast, not an in-flow line above the sections.
    expect(container.querySelector('.native-toast-stack .admin-toast')?.textContent).toContain('Hidden')

    toggle.click()
    await settle()
    expect(kashmirVisible()).toBe(true)
    openMenu()
    await settle()
    menuItem('Unhide gallery').click()
    await settle()

    const unhide = calls.filter((call) => call.url.endsWith('/api/galleries/kashmir/hide')).at(-1)
    expect(JSON.parse(String(unhide?.init?.body))).toEqual({ hidden: false })
    expect(container.querySelector('#native-hidden-title')).toBeNull()
    expect(kashmirVisible()).toBe(true)
  })

  test('Free owners can see every retained gallery even above their editing limit', async () => {
    installLocalStorage()
    signInStorage()
    stubFetch({ galleries: json({ galleries: Array.from({ length: 5 }, (_, index) => accountSummary({ slug: `album-${index}`, title: `Album ${index}` })) }) })
    const { container } = mountAccount({ billing: entitlement('free') })
    await settle()
    // Cloud galleries only: this device's Local records hang on a wall of their own.
    expect(container.querySelectorAll('#native-cloud-list > li')).toHaveLength(5)
    // The plan line at the foot is the warning now — every gallery still lists.
    const foot = container.querySelector('.native-lib-foot')
    expect(foot?.textContent).toContain('5 galleries')
    expect(foot?.textContent).not.toContain('Temporary galleries')
    expect(container.querySelectorAll('.lib-th.is-active')).toHaveLength(0)
    expect(container.querySelector('main .native-account-delete')).toBeNull()
  })

  test('the account record overrides a store Free — a web Visionary is not a Free User', async () => {
    installLocalStorage()
    signInStorage()
    stubFetch({
      galleries: json({ galleries: [accountSummary()] }),
      account: json({ ownerSlug: 'quiet-owner', tier: 'pro', trialEndsAt: null, galleryCount: 3, galleryLimit: 99 }),
    })
    const { container } = mountAccount({ billing: entitlement('free') })
    await settle()

    const foot = container.querySelector('.native-lib-foot')
    expect(foot?.textContent).toContain('Visionary')
    expect(foot?.textContent).not.toContain('Free User')
    expect(foot?.textContent).not.toContain('Explore Visionary')
    // A pro foot carries no temporary clause.
    expect(foot?.textContent).not.toContain('Temporary galleries')
    // The folder row in the add chooser is gated on the same effective tier.
    ;([...container.querySelectorAll('button')].find((button) => button.textContent === 'Add Gallery') as HTMLButtonElement).click()
    await settle()
    const folderRow = [...container.querySelectorAll('button')].find((button) => button.textContent?.includes('A folder on')) as HTMLButtonElement
    expect(folderRow.disabled).toBe(false)
    expect(folderRow.textContent).not.toContain('Visionary')
  })

  test('Android has no folder import, so Add Gallery goes straight to the cloud-link form', async () => {
    installLocalStorage()
    signInStorage()
    stubFetch({ galleries: json({ galleries: [accountSummary()] }) })
    ;(Capacitor as unknown as Record<string, unknown>).getPlatform = () => 'android'
    try {
      const { container } = mountAccount()
      await settle()
      ;([...container.querySelectorAll('button')].find((button) => button.textContent === 'Add Gallery') as HTMLButtonElement).click()
      await settle()
      expect([...container.querySelectorAll('button')].some((button) => button.textContent?.includes('A folder on'))).toBe(false)
      expect([...container.querySelectorAll('button')].some((button) => button.textContent?.includes('A shared cloud link'))).toBe(false)
      expect(container.querySelector('#m-add-gallery-form')).not.toBeNull()
    } finally {
      ;(Capacitor as unknown as Record<string, unknown>).getPlatform = () => 'ios'
    }
  })

  test('an unanswered account record leaves the store entitlement in charge', async () => {
    installLocalStorage()
    signInStorage()
    stubFetch({ galleries: json({ galleries: [accountSummary()] }) })
    const { container } = mountAccount({ billing: entitlement('pro') })
    await settle()

    const foot = container.querySelector('.native-lib-foot')
    expect(foot?.textContent).toContain('Visionary')
    expect(calls.some((call) => new URL(call.url).pathname === '/api/account')).toBe(true)
  })

  test('a server Free with no store entitlement still reads as a Free User', async () => {
    installLocalStorage()
    signInStorage()
    stubFetch({
      galleries: json({ galleries: [accountSummary()] }),
      account: json({ ownerSlug: 'quiet-owner', tier: 'free', trialEndsAt: null, galleryCount: 1, galleryLimit: 9 }),
    })
    // A billing client rides along so the visionary screen can open —
    // without one the screen is gated off entirely.
    const { container } = mountAccount({
      client: {
        presentPaywallIfNeeded: async () => ({ result: 'NOT_PRESENTED', state: { tier: 'free', isPro: false, customerInfo: {} } }),
        presentCustomerCenter: async () => ({ tier: 'free', isPro: false, customerInfo: {} }),
      } as unknown as RevenueCatBilling,
    })
    await settle()

    const foot = container.querySelector('.native-lib-foot')
    // The tier name carries a non-breaking space so the sentence can never
    // split "Free" from "User" at a wrap point.
    expect(foot?.textContent?.replace(/\u00a0/g, ' ')).toContain('Free User')
    expect(foot?.textContent).toContain('1 gallery')
    // C3: the quiet desktop upgrade link rides the foot for every free
    // owner — not a pill, and not only at the limit.
    const upgrade = foot?.querySelector('.admin-upgrade-link') as HTMLButtonElement | null
    expect(upgrade?.textContent).toContain('Explore Visionary')
    upgrade?.click()
    await settle()
    expect(container.textContent).toContain('Camera Roll · Italy')
    ;(container.querySelector('[aria-label="Close"]') as HTMLButtonElement).click()
    await settle()
    // The summary is the door — it opens the same Settings the gear does.
    // (Re-query: closing the sheet re-rendered the Library foot.)
    ;(container.querySelector('.native-lib-foot .native-lib-foot-open') as HTMLButtonElement).click()
    await settle()
    expect(container.querySelector('[aria-label="Back to the library"]')).not.toBeNull()
  })

  test('the hosted count includes hidden galleries', async () => {
    installLocalStorage()
    signInStorage()
    stubFetch({
      galleries: json({ galleries: [
        accountSummary({ slug: 'kashmir' }),
        accountSummary({ slug: 'ladakh', title: 'Ladakh' }),
        accountSummary({ slug: 'secret', title: 'Secret', hiddenAt: '2026-11-01T00:00:00.000Z' }),
      ] }),
      account: json({ ownerSlug: 'quiet-owner', tier: 'pro', trialEndsAt: null, galleryCount: 3, galleryLimit: 99 }),
    })
    const { container } = mountAccount()
    await settle()

    const foot = container.querySelector('.native-lib-foot')
    expect(foot?.textContent).toContain('3 galleries')
    // The hidden row still renders only inside its own disclosure.
    ;(container.querySelector('#native-hidden-title') as HTMLButtonElement).click()
    await settle()
    expect(container.querySelector('[aria-labelledby="native-hidden-title"]')?.textContent).toContain('Secret')
  })

  for (const tier of ['free', 'pro'] as const) test(tier + ': long libraries contain only gallery tiles and never request ads', async () => {
    installLocalStorage()
    signInStorage()
    stubFetch({
      galleries: json({
        galleries: Array.from({ length: 67 }, (_, index) => accountSummary({
          slug: `gallery-${index}`,
          title: `Gallery ${index + 1}`,
        })),
      }),
    })
    const { container } = mountAccount({ billing: entitlement(tier) })
    await settle()
    const pane = container.querySelector('.native-list-card') as HTMLElement
    const rect = {
      x: 0, y: 0, width: 375, height: 812,
      top: 0, left: 0, right: 375, bottom: 812,
      toJSON: () => ({}),
    } as DOMRect
    Object.defineProperties(pane, {
      getBoundingClientRect: { configurable: true, value: () => rect },
      scrollHeight: { configurable: true, value: 9000 },
    })
    dom.dispatchEvent(new dom.Event('resize'))
    await settle()

    const grid = container.querySelector('#native-cloud-list') as HTMLElement
    expect(grid.children).toHaveLength(67)
    expect(grid.querySelectorAll('[data-lib-card]')).toHaveLength(67)
    expect(container.querySelector('[data-account-ad], [data-account-ad-repeat], .native-library-sponsor, [data-library-ad-break]')).toBeNull()
    expect(container.querySelector('.native-library-footer')?.textContent).toContain('Privacy Policy')
    expect(calls.filter(({ url }) => url.includes('/ads/'))).toEqual([])
  })

  test('an untitled gallery shows its humanised slug, never the raw slug (Lane E3)', async () => {
    installLocalStorage()
    signInStorage()
    stubFetch({ galleries: json({ galleries: [accountSummary({ slug: 'inlet-opal-coral', title: '' })] }) })
    const { container } = mountAccount({ billing: entitlement('free') })
    await settle()
    expect(container.querySelector('.lib-card-title-text')?.textContent).toBe('Inlet Opal Coral')
    expect(container.querySelector('.lib-card-menu')?.getAttribute('aria-label')).toBe('Inlet Opal Coral actions')
    expect(container.querySelector('.native-gallery-list')?.textContent).not.toContain('inlet-opal-coral')
  })

  test('names read-only galleries without a shortened internal label', async () => {
    installLocalStorage()
    signInStorage()
    stubFetch({ galleries: json({ galleries: [accountSummary({ readOnly: true })] }) })
    const { container } = mountAccount()
    await settle()
    expect(container.querySelector('.native-gallery-list')?.textContent).toContain('Read-only')
    expect(container.innerHTML).not.toContain('Temp Galleries')
  })

  test('a failed account list shows a quiet retry', async () => {
    installLocalStorage()
    signInStorage()
    stubFetch({ galleries: json({ error: 'The gallery list is temporarily unavailable' }, 503) })
    const { container } = mountAccount()
    await settle()

    const html = container.innerHTML
    expect(html).toContain('Your galleries could not be loaded.')
    expect(html).toContain('Try again')
    // Settings carries no open form even when the list is dead.
    expect(container.querySelector('main')?.textContent).not.toContain('Open another gallery')

    const listCalls = () => calls.filter((call) => call.url === 'https://manorama.xyz/api/galleries').length
    expect(listCalls()).toBe(1)
    const retry = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Try again') as HTMLButtonElement
    retry.click()
    await settle()
    expect(listCalls()).toBe(2)
    expect(container.innerHTML).toContain('Your galleries could not be loaded.')

    await openSettings(container)
    expect(container.querySelector('#settings-owner-address')).not.toBeNull()
  })

  test('a same-owner saved copy waits out the pending account list instead of flickering sections', async () => {
    installLocalStorage()
    signInStorage()
    let resolveAccount!: (response: Response) => void
    const accountResponse = new Promise<Response>((resolve) => { resolveAccount = resolve })
    stubFetch({ galleries: accountResponse })
    const grid: OfflineGridGallery = {
      galleryId: 'offline-gallery:v1:cached',
      owner: 'quiet-owner',
      slug: 'saved-album',
      title: 'Saved Album',
      frames: [{ id: 'cached-one', entryId: 'thumb:cached-one', mimeType: 'image/jpeg', video: false, width: 1200, height: 800, alt: 'Cached photograph', index: 0 }],
    }
    const store = {
      listGalleries: async () => [{ status: 'cached', galleryId: grid.galleryId, owner: grid.owner, slug: grid.slug, title: grid.title, images: 1 }],
      listGridGalleries: async () => [grid],
      readThumbnail: async () => undefined,
      ensureCover: async () => {},
    } as unknown as OfflineGalleryStore
    const { container } = mountAccount({ store })
    await settle()

    // While the account list is in flight the copy may yet be claimed by its
    // Cloud row — the Catalogue holds it out of the Library rather than paint
    // the orphan section first and move it after.
    expect(container.querySelector('[data-cached-gallery="saved-album"]')).toBeNull()
    expect(container.querySelector('[data-cached-library]')).toBeNull()
    expect(calls.some((call) => call.url.includes('cdn.example') || call.url.includes('/api/dropbox/file'))).toBe(false)

    resolveAccount(json({ galleries: [] }))
    await settle()
    expect(container.querySelector('[data-cached-gallery="saved-album"]')?.textContent).toContain('not in the online account list')
  })

  test('a saved copy claimed by its account row keeps the Cloud section and earns the saved badge', async () => {
    installLocalStorage()
    signInStorage()
    stubFetch({ galleries: json({ galleries: [accountSummary({ slug: 'saved-album', title: 'Saved Album' })] }) })
    const galleryId = await offlineGalleryId({ owner: 'quiet-owner', slug: 'saved-album' })
    const grid: OfflineGridGallery = {
      galleryId,
      owner: 'quiet-owner',
      slug: 'saved-album',
      title: 'Saved Album',
      frames: [{ id: 'cached-one', entryId: 'thumb:cached-one', mimeType: 'image/jpeg', video: false, width: 1200, height: 800, alt: 'Cached photograph', index: 0 }],
    }
    const store = {
      listGalleries: async () => [{ status: 'cached' as const, galleryId, owner: 'quiet-owner', slug: 'saved-album', title: 'Saved Album', images: 12 }],
      listGridGalleries: async () => [grid],
      readThumbnail: async () => undefined,
      ensureCover: async () => {},
    } as unknown as OfflineGalleryStore
    const { container } = mountAccount({ store })
    await settle()

    // The gallery stays with its Cloud row — the separate saved section is
    // only for copies whose account row never landed.
    expect(container.querySelector('[data-cached-library]')).toBeNull()
    const card = container.querySelector('[data-lib-card="saved-album"]')
    expect(card).not.toBeNull()
    const badge = card?.querySelector('.lib-badge-saved')
    expect(badge?.textContent).toBe('Saved on this device')
    // The badge states the copy; the grey device word would only repeat it.
    expect(card?.querySelector('.lib-card-sub')?.textContent).not.toContain('On this iPhone')
  })

  test('a vaulted open shows an opening state while the vault decrypts', async () => {
    installLocalStorage()
    signInStorage()
    stubFetch({
      galleries: json({ galleries: [accountSummary()] }),
      fallback: (url) => url.includes('/api/gallery/')
        ? Promise.reject(new TypeError('offline')) as unknown as Response
        : new Response('{}', { status: 404 }),
    })
    let releaseOpen!: () => void
    const store = {
      open: () => new Promise<never>((_, reject) => { releaseOpen = () => reject(new Error('aborted')) }),
      listGalleries: async () => [],
      listGridGalleries: async () => [],
      readThumbnail: async () => undefined,
      ensureCover: async () => {},
    } as unknown as OfflineGalleryStore
    const { container } = mountAccount({ store })
    await settle()

    const title = container.querySelector('.lib-card-title') as HTMLButtonElement
    expect(title).not.toBeNull()
    title.click()
    await settle()
    expect(container.textContent).toContain('Opening gallery…')
    releaseOpen()
    await settle()
  })

  test('cached galleries survive a rejected account list', async () => {
    installLocalStorage()
    signInStorage()
    stubFetch({ galleries: Promise.reject(new Error('offline')) })
    const grid: OfflineGridGallery = {
      galleryId: 'offline-gallery:v1:cached',
      owner: 'quiet-owner',
      slug: 'saved-album',
      title: 'Saved Album',
      frames: [{ id: 'cached-one', entryId: 'thumb:cached-one', mimeType: 'image/jpeg', video: false, width: 1200, height: 800, alt: 'Cached photograph', index: 0 }],
    }
    const store = {
      listGalleries: async () => [{ status: 'cached', galleryId: grid.galleryId, owner: grid.owner, slug: grid.slug, title: grid.title, images: 1 }],
      listGridGalleries: async () => [grid],
      readThumbnail: async () => undefined,
      ensureCover: async () => {},
    } as unknown as OfflineGalleryStore
    const { container } = mountAccount({ store })
    await settle()

    expect(container.querySelector('[data-account]')?.textContent).toContain('could not be loaded')
    const card = container.querySelector('[data-cached-gallery="saved-album"]')
    expect(card).not.toBeNull()
    expect(card?.textContent).toContain('Saved on this device')
    expect(card?.textContent).toContain('account list unavailable')
  })

  test('the kept count follows committed copies, not the stream-only flag', async () => {
    installLocalStorage()
    signInStorage()
    stubFetch({ galleries: json({ galleries: [accountSummary({ slug: 'kashmir' })] }) })
    // A committed vault copy: status cached, images meeting the list's count.
    // It counts as kept only while the gallery is still meant to be kept —
    // the default stream policy alone never earns the word.
    const kashmirId = await offlineGalleryId({ owner: 'quiet-owner', slug: 'kashmir' })
    // Preferences reads window.localStorage, not the SecureStorage fallback
    // globalThis.localStorage the rest of this file stubs.
    window.localStorage.setItem(`CapacitorStorage.${GALLERY_STREAM_ONLY_KEY}`, JSON.stringify({ [galleryPolicyKey('quiet-owner', 'kashmir')]: 'vault' }))
    const store = {
      listGalleries: async () => [
        { status: 'cached', galleryId: kashmirId, owner: 'quiet-owner', slug: 'kashmir', title: 'Kashmir', images: 12 },
      ],
      listGridGalleries: async () => [],
      readThumbnail: async () => undefined,
      ensureCover: async () => {},
    } as unknown as OfflineGalleryStore
    const { container } = mountAccount({ store, billing: entitlement('free') })
    try {
      await settle()

      expect(container.querySelector('.native-lib-foot')?.textContent).toContain('1 gallery on this iPhone')
      // The card agrees — its committed copy speaks through the saved badge,
      // the same green affirmation the Mac prints under the title.
      expect(container.querySelector('.lib-badge-saved')?.textContent).toBe('Saved on this device')
      expect(container.querySelector('.lib-card-sub')?.textContent).not.toContain('On this iPhone')
    } finally {
      // The seed lives in the real localStorage — it must not leak into the
      // next test's policy reads, even when an assertion throws.
      window.localStorage.removeItem(`CapacitorStorage.${GALLERY_STREAM_ONLY_KEY}`)
    }
  })

  test('sign out clears the session, the owner slug, and billing', async () => {
    installLocalStorage()
    signInStorage()
    stubFetch()
    let billingSignedOut = false
    const client = {
      signOut: async () => {
        billingSignedOut = true
      },
    } as unknown as RevenueCatBilling
    const { container } = mountAccount({ client })
    await settle()

    await openSettings(container)
    const signOut = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Sign out') as HTMLButtonElement
    expect(signOut).toBeDefined()
    signOut.click()
    await settle()

    // window.location.reload is a no-op in happy-dom; the storage teardown is
    // the contract that matters here.
    expect(billingSignedOut).toBe(true)
    expect(storage.has(TOKEN_KEY)).toBe(false)
    expect(storage.has(SLUG_KEY)).toBe(false)
  })

  test('sign out erases the sync vault key and this device’s sync notes', async () => {
    installLocalStorage()
    signInStorage()
    installNativeKeyVault('https://manorama.xyz')
    try {
      // A device that entered the sync passphrase holds the vault key.
      const { vaultKey } = await createVault('harbour lights')
      await cacheVaultKey(vaultKey)
      storage.set('manorama.key-shared.v1', '["0123456789abcdef0123456789abcde1"]')
      storage.set('manorama.key-sync-offer-dismissed.v1', '1')
      const vaultKeySlot = () => [...storage.keys()].filter((key) => key.endsWith('manorama.vault-key.v1'))
      expect(vaultKeySlot()).toHaveLength(1)
      stubFetch()
      const { container } = mountAccount({ client: { signOut: async () => {} } as unknown as RevenueCatBilling })
      await settle()

      await openSettings(container)
      ;([...container.querySelectorAll('button')].find((button) => button.textContent === 'Sign out') as HTMLButtonElement).click()
      await settle()

      expect(vaultKeySlot()).toEqual([])
      expect(storage.has('manorama.key-shared.v1')).toBe(false)
      expect(storage.has('manorama.key-sync-offer-dismissed.v1')).toBe(false)
    } finally {
      configureKeyVault({ slot: null, request: null })
    }
  })

  test('delete account asks once, then clears the session and billing', async () => {
    installLocalStorage()
    signInStorage()
    stubFetch({
      fallback: (url) => url === 'https://manorama.xyz/api/account'
        ? json({ ok: true })
        : new Response('{}', { status: 404 }),
    })
    let billingSignedOut = false
    const client = {
      signOut: async () => {
        billingSignedOut = true
      },
    } as unknown as RevenueCatBilling
    const { container } = mountAccount({ client })
    await settle()

    await openSettings(container)
    const entry = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Delete account') as HTMLButtonElement
    expect(entry).toBeDefined()
    entry.click()
    await settle()

    expect(container.innerHTML).toContain('Nothing at the source is touched')
    expect(container.innerHTML).toContain('Settings › Subscriptions')
    const confirm = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Delete permanently') as HTMLButtonElement
    expect(confirm).toBeDefined()
    confirm.click()
    await settle()

    const deletion = calls.find((call) => call.url === 'https://manorama.xyz/api/account' && call.init?.method === 'DELETE')
    expect(deletion).toBeDefined()
    expect(JSON.parse(String(deletion?.init?.body))).toEqual({ confirm: 'quiet-owner' })
    expect((deletion?.init?.headers as Record<string, string>).Authorization).toBe('Bearer session-token-1')

    // window.location.reload is a no-op in happy-dom; the storage teardown is
    // the contract that matters here.
    expect(billingSignedOut).toBe(true)
    expect(storage.has(TOKEN_KEY)).toBe(false)
    expect(storage.has(SLUG_KEY)).toBe(false)
  })

  test('the delete confirmation can be dismissed without a request', async () => {
    installLocalStorage()
    signInStorage()
    stubFetch()
    const { container } = mountAccount()
    await settle()

    await openSettings(container)
    const entry = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Delete account') as HTMLButtonElement
    entry.click()
    await settle()
    expect(container.innerHTML).toContain('Delete permanently')

    const cancel = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Cancel') as HTMLButtonElement
    cancel.click()
    await settle()

    expect(calls.some((call) => call.url === 'https://manorama.xyz/api/account' && call.init?.method === 'DELETE')).toBe(false)
    expect(container.innerHTML).not.toContain('Delete permanently')
    expect(storage.has(TOKEN_KEY)).toBe(true)
  })

  test('a failed deletion keeps the session and says so', async () => {
    installLocalStorage()
    signInStorage()
    stubFetch({
      fallback: (url) => url === 'https://manorama.xyz/api/account'
        ? json({ error: 'Your account could not be deleted right now' }, 503)
        : new Response('{}', { status: 404 }),
    })
    const { container } = mountAccount()
    await settle()

    await openSettings(container)
    const entry = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Delete account') as HTMLButtonElement
    entry.click()
    await settle()
    const confirm = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Delete permanently') as HTMLButtonElement
    confirm.click()
    await settle()

    expect(container.innerHTML).toContain('Your account could not be deleted right now')
    expect(storage.has(TOKEN_KEY)).toBe(true)
    expect(storage.has(SLUG_KEY)).toBe(true)
  })

  test('a missing URL name is recovered before the delete runs', async () => {
    installLocalStorage()
    // Token but no stored slug — the session predates slug persistence.
    storage.set(TOKEN_KEY, 'session-token-1')
    stubFetch({
      fallback: (url, init) => {
        if (url !== 'https://manorama.xyz/api/account') return new Response('{}', { status: 404 })
        return init?.method === 'DELETE' ? json({ ok: true }) : json({ ownerSlug: 'quiet-owner' })
      },
    })
    const { container } = mountAccount()
    await settle()

    await openSettings(container)
    const entry = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Delete account') as HTMLButtonElement
    entry.click()
    await settle()

    // The recovered slug is persisted before the confirm opens — the delete
    // itself will clear it again along with the token.
    expect(storage.get(SLUG_KEY)).toBe('quiet-owner')
    // Recovery fills both the stored address and the editable draft, so the
    // owner is never stranded with a permanently disabled confirmation.
    const confirm = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Delete permanently') as HTMLButtonElement
    expect(confirm.disabled).toBe(false)
    confirm.click()
    await settle()

    const deletion = calls.find((call) => call.url === 'https://manorama.xyz/api/account' && call.init?.method === 'DELETE')
    expect(JSON.parse(String(deletion?.init?.body))).toEqual({ confirm: 'quiet-owner' })
  })

  test('an unrecoverable URL name keeps deletion disabled and says why', async () => {
    installLocalStorage()
    storage.set(TOKEN_KEY, 'session-token-1')
    stubFetch({
      fallback: (url) => url === 'https://manorama.xyz/api/account'
        ? json({})
        : new Response('{}', { status: 404 }),
    })
    const { container } = mountAccount()
    await settle()

    await openSettings(container)
    const entry = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Delete account') as HTMLButtonElement
    entry.click()
    await settle()

    const confirm = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Delete permanently') as HTMLButtonElement
    expect(confirm.disabled).toBe(true)
    expect(container.innerHTML).toContain('could not be recovered')
    expect(calls.some((call) => call.url === 'https://manorama.xyz/api/account' && call.init?.method === 'DELETE')).toBe(false)
  })

  test('a failed billing sign-out after deletion is reported and retriable', async () => {
    installLocalStorage()
    signInStorage()
    stubFetch({
      fallback: (url) => url === 'https://manorama.xyz/api/account'
        ? json({ ok: true })
        : new Response('{}', { status: 404 }),
    })
    let attempts = 0
    const client = {
      signOut: async () => {
        attempts += 1
        if (attempts === 1) throw new Error('revenuecat offline')
      },
    } as unknown as RevenueCatBilling
    const { container } = mountAccount({ client })
    await settle()

    await openSettings(container)
    const entry = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Delete account') as HTMLButtonElement
    entry.click()
    await settle()
    const confirm = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Delete permanently') as HTMLButtonElement
    confirm.click()
    await settle()

    // The account row is gone and the local session is torn down — but the
    // unfinished billing cleanup is reported rather than reloaded over.
    expect(container.innerHTML).toContain('billing sign-out did not finish')
    expect(storage.has(TOKEN_KEY)).toBe(false)

    // A retry owes only the billing cleanup, not a second delete.
    confirm.click()
    await settle()
    expect(attempts).toBe(2)
    const deletes = calls.filter((call) => call.url === 'https://manorama.xyz/api/account' && call.init?.method === 'DELETE')
    expect(deletes).toHaveLength(1)
  })

  test('a link conflict surfaces on the Library and clears when linking again', async () => {
    installLocalStorage()
    signInStorage()
    stubFetch()
    let cleared = 0
    const { container } = mountAccount({
      linkConflict: 'That identity is linked to a different account',
      onClearLinkConflict: () => { cleared += 1 },
    })
    await settle()

    // A cold-start conflict lands on the Library — Settings may never mount.
    expect(container.textContent).toContain('That identity is linked to a different account')

    await openSettings(container)
    expect(container.textContent).toContain('That identity is linked to a different account')
    const linkButtons = [...container.querySelectorAll('button')].filter((button) => button.textContent === 'Link')
    if (linkButtons.length > 0) {
      linkButtons[0].click()
      await settle()
      expect(cleared).toBe(1)
    }
  })

  test('the gear opens Settings directly in one tap', async () => {
    installLocalStorage()
    signInStorage()
    stubFetch()
    const { container } = mountAccount()
    await settle()

    // No drawer, no intermediate menu: the topbar gear is the only affordance
    // and it lands on the full Settings screen.
    expect(container.querySelector('[aria-label="Account menu"]')).toBeNull()
    await openSettings(container)
    expect(container.querySelector('#settings-owner-address')).not.toBeNull()
    expect(container.textContent).toContain('Privacy Policy')
    expect(container.textContent).toContain('Sign out')
    // Shared galleries arrive by deep link — Settings carries no open form.
    expect(container.textContent).not.toContain('Open another gallery')
  })

  for (const status of [200, 409]) {
    test(`the visible cloud-link form opens the ${status === 409 ? 'existing' : 'created'} gallery without duplicate POSTs`, async () => {
      installLocalStorage()
      signInStorage()
      stubFetch({ import: () => json({ galleryUrl: '/quiet-owner/imported' }, status) })
      const { container } = mountAccount()
      await settle()
      const form = await openAddForm(container)
      const input = form.querySelector('input[type="url"]') as HTMLInputElement
      expect(input.type).toBe('url')
      expect(input.required).toBe(true)
      expect(input.getAttribute('autocapitalize')).toBe('none')
      // A non-encrypted source exercises the url: POST shape; encrypted
      // sources deliberately POST a keyless manifest instead (never the
      // keyed URL) and are covered by the encrypted-gallery tests.
      input.value = ' https://www.dropbox.com/scl/fo/lf77cf8mbwls8nwbcvq/example?rlkey=dvtkshg5wmht49rmyvgklri26&dl=0 '
      input.dispatchEvent(new dom.Event('input', { bubbles: true }) as unknown as Event)
      // Name and Caption only render after the link verifies — a change
      // commit runs the check without the typing debounce.
      input.dispatchEvent(new dom.Event('change', { bubbles: true }) as unknown as Event)
      await settle()
      const name = form.querySelector('input[type="text"]') as HTMLInputElement
      expect(name).not.toBeNull()
      name.value = 'Named Album'
      name.dispatchEvent(new dom.Event('input', { bubbles: true }) as unknown as Event)
      await settle()
      form.dispatchEvent(new dom.Event('submit', { bubbles: true, cancelable: true }) as unknown as Event)
      form.dispatchEvent(new dom.Event('submit', { bubbles: true, cancelable: true }) as unknown as Event)
      await settle()
      const imports = calls.filter((call) => call.init?.method === 'POST' && call.url.endsWith('/api/galleries'))
      expect(imports).toHaveLength(1)
      expect(JSON.parse(String(imports[0].init?.body))).toEqual({ url: 'https://www.dropbox.com/scl/fo/lf77cf8mbwls8nwbcvq/example?rlkey=dvtkshg5wmht49rmyvgklri26&dl=0', title: 'Named Album' })
      expect((imports[0].init?.headers as Record<string, string>).Authorization).toBe('Bearer session-token-1')
      expect(galleryCalls().some((call) => call.url.endsWith('/quiet-owner/imported'))).toBe(true)
    })
  }

  test('a rejected cloud link remains editable with one actionable error', async () => {
    installLocalStorage()
    signInStorage()
    stubFetch({ import: () => json({ error: 'Share a public folder first.' }, 422) })
    const { container } = mountAccount()
    await settle()
    const form = await openAddForm(container)
    const input = form.querySelector('input[type="url"]') as HTMLInputElement
    input.value = 'https://drive.google.com/drive/folders/private'
    input.dispatchEvent(new dom.Event('input', { bubbles: true }) as unknown as Event)
    await settle()
    form.dispatchEvent(new dom.Event('submit', { bubbles: true, cancelable: true }) as unknown as Event)
    await settle()
    expect(container.querySelectorAll('[role="alert"]')).toHaveLength(1)
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('Share a public folder first.')
    expect(input.value).toBe('https://drive.google.com/drive/folders/private')
    expect(input.disabled).toBe(false)
    expect((container.querySelector('.m-sheet-foot button[type="submit"]') as HTMLButtonElement).disabled).toBe(false)
  })

  test('an empty offering answers honestly instead of opening a dead paywall', async () => {
    installLocalStorage()
    signInStorage()
    stubFetch()
    let presented = 0
    const client = {
      offerings: async () => null,
      presentPaywallIfNeeded: async () => { presented += 1; return { state: { tier: 'free', isPro: false, customerInfo: {} } } },
    } as unknown as RevenueCatBilling
    const { container } = mountAccount({ billing: entitlement('free'), client })
    await settle()

    await openSettings(container)
    const learn = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Explore Visionary') as HTMLButtonElement
    expect(learn).toBeDefined()
    learn.click()
    await settle()
    // Visiting the Visionary introduction never touches the store.
    expect(presented).toBe(0)
    expect(container.textContent).toContain('Camera Roll · Italy')
    ;[...container.querySelectorAll('button')].find(button => button.textContent === 'Subscription options')!.click()
    await settle()
    const entry = [...container.querySelectorAll('button')].find((button) => button.textContent === 'See price in the App Store') as HTMLButtonElement
    expect(entry).toBeDefined()
    entry.click()
    await settle()

    expect(container.innerHTML).toContain('Subscriptions are unavailable right now. Please try again shortly.')
    // No offering means no store handoff, ever.
    expect(presented).toBe(0)
  })

  test('an unreachable offering answers the same honest note', async () => {
    installLocalStorage()
    signInStorage()
    stubFetch()
    let presented = 0
    const client = {
      offerings: async () => {
        throw new Error('StoreKit unavailable')
      },
      presentPaywallIfNeeded: async () => { presented += 1; return { state: { tier: 'free', isPro: false, customerInfo: {} } } },
    } as unknown as RevenueCatBilling
    const { container } = mountAccount({ billing: entitlement('free'), client })
    await settle()

    await openSettings(container)
    const learn = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Explore Visionary') as HTMLButtonElement
    learn.click()
    await settle()
    expect(container.textContent).toContain('Camera Roll · Italy')
    ;[...container.querySelectorAll('button')].find(button => button.textContent === 'Subscription options')!.click()
    await settle()
    const entry = [...container.querySelectorAll('button')].find((button) => button.textContent === 'See price in the App Store') as HTMLButtonElement
    entry.click()
    await settle()

    // The reason surfaces honestly, and the store is never handed off.
    expect(container.innerHTML).toContain('StoreKit unavailable')
    expect(presented).toBe(0)
  })

  test('a real offering still opens the paywall', async () => {
    installLocalStorage()
    signInStorage()
    stubFetch()
    const info = {} as BillingState['customerInfo']
    let presented = 0
    const client = {
      currentState: { tier: 'free', isPro: false, customerInfo: info },
      offerings: async () => ({ availablePackages: [{}] }),
      presentPaywallIfNeeded: async () => { presented += 1; return { result: 'NOT_PRESENTED', state: { tier: 'free', isPro: false, customerInfo: info } } },
      presentCustomerCenter: async () => ({ tier: 'free', isPro: false, customerInfo: info }),
    } as unknown as RevenueCatBilling
    const { container } = mountAccount({ billing: entitlement('free'), client })
    await settle()

    await openSettings(container)
    const learn = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Explore Visionary') as HTMLButtonElement
    learn.click()
    await settle()
    // The store stays closed until the explicit CTA inside Visionary.
    expect(presented).toBe(0)
    expect(container.textContent).toContain('Camera Roll · Italy')
    ;[...container.querySelectorAll('button')].find(button => button.textContent === 'Subscription options')!.click()
    await settle()
    const entry = [...container.querySelectorAll('button')].find((button) => button.textContent === 'See price in the App Store') as HTMLButtonElement
    entry.click()
    await settle()

    expect(presented).toBe(1)
    expect(container.innerHTML).toContain('You can review the options in the store whenever you are ready.')
    expect(container.innerHTML).not.toContain('Subscriptions are unavailable right now. Please try again shortly.')
  })

  test('the ··· menu rescans a gallery with the session', async () => {
    installLocalStorage()
    signInStorage()
    stubFetch({
      galleries: json({ galleries: [accountSummary({ sourceUrl: 'https://www.dropbox.com/sh/example', createdAt: '2026-01-01T00:00:00Z' })] }),
      mutation: (url, init) => url === 'https://manorama.xyz/api/galleries/kashmir/refresh' && init?.method === 'POST'
        ? json({ gallery: accountSummary({ sourceUrl: 'https://www.dropbox.com/sh/example' }) })
        : undefined,
    })
    const { container } = mountAccount()
    await settle()
    ;(container.querySelector('[aria-label="Kashmir actions"]') as HTMLButtonElement).click()
    await settle()
    // The level-1 sheet mirrors macOS now — refresh lives in the menu only.
    ;([...container.querySelectorAll('.lib-menu button')].find((item) => item.textContent === 'Refresh gallery') as HTMLButtonElement).click()
    await settle()
    const call = calls.find((entry) => entry.url === 'https://manorama.xyz/api/galleries/kashmir/refresh')
    expect(call?.init?.method).toBe('POST')
    expect((call?.init?.headers as Record<string, string>).Authorization).toBe('Bearer session-token-1')
    expect(container.textContent).toContain('Gallery refreshed')
  })

  test('Details keeps the positive download switch and provider-neutral removal', async () => {
    installLocalStorage()
    signInStorage()
    stubFetch({
      galleries: json({ galleries: [accountSummary({ sourceUrl: 'https://www.icloud.com/sharedalbum/#TOKEN' })] }),
      mutation: (url, init) => url === 'https://manorama.xyz/api/galleries/kashmir' && init?.method === 'DELETE'
        ? json({ ok: true })
        : undefined,
    })
    const { container } = mountAccount()
    await settle()
    ;(container.querySelector('[aria-label="Kashmir actions"]') as HTMLButtonElement).click()
    await settle()
    ;([...container.querySelectorAll('.lib-menu button')].find((item) => item.textContent === 'More settings…') as HTMLButtonElement).click()
    await settle()
    const keep = container.querySelector('[role="switch"]') as HTMLButtonElement
    expect(keep.getAttribute('aria-checked')).toBe('false')
    keep.click()
    await settle()
    expect(keep.getAttribute('aria-checked')).toBe('true')
    ;([...container.querySelectorAll('.m-actionrow')].find((row) => row.textContent?.includes('Remove from Library')) as HTMLButtonElement).click()
    await settle()
    const confirmation = container.querySelector('.m-sheet') as HTMLElement
    expect(confirmation.textContent).toContain('Originals remain at their source')
    expect(confirmation.textContent).not.toContain('Dropbox')
    ;(confirmation.querySelector('.m-btn--destructive') as HTMLButtonElement).click()
    await settle()
    const deletion = calls.find((entry) => entry.url === 'https://manorama.xyz/api/galleries/kashmir' && entry.init?.method === 'DELETE')
    expect(deletion).toBeDefined()
    expect(container.querySelector('[data-screen="details"]')).toBeNull()
  })

  test('turning Keep copy off deletes the saved Vault copy', async () => {
    installLocalStorage()
    signInStorage()
    stubFetch({ galleries: json({ galleries: [accountSummary()] }) })
    const galleryId = await offlineGalleryId({ owner: 'quiet-owner', slug: 'kashmir' })
    const grid: OfflineGridGallery = {
      galleryId,
      owner: 'quiet-owner',
      slug: 'kashmir',
      title: 'Kashmir',
      frames: [{ id: 'cached-one', entryId: 'thumb:cached-one', mimeType: 'image/jpeg', video: false, width: 1200, height: 800, alt: 'Cached photograph', index: 0 }],
    }
    const purged: string[] = []
    const store = {
      listGalleries: async () => [{ status: 'cached' as const, galleryId, owner: 'quiet-owner', slug: 'kashmir', title: 'Kashmir', images: 12 }],
      listGridGalleries: async () => [grid],
      readThumbnail: async () => undefined,
      ensureCover: async () => {},
      purgeGallery: async (id: string) => { purged.push(id) },
    } as unknown as OfflineGalleryStore
    // Keeping is on: the seeded 'vault' override is what a copy in the vault
    // means, so the switch starts checked with something to delete.
    window.localStorage.setItem(`CapacitorStorage.${GALLERY_STREAM_ONLY_KEY}`, JSON.stringify({ [galleryPolicyKey('quiet-owner', 'kashmir')]: 'vault' }))
    try {
      const { container } = mountAccount({ store })
      await settle()
      expect(container.querySelector('[data-lib-card="kashmir"] .lib-badge-saved')?.textContent).toBe('Saved on this device')

      ;(container.querySelector('[aria-label="Kashmir actions"]') as HTMLButtonElement).click()
      await settle()
      ;([...container.querySelectorAll('.lib-menu button')].find((item) => item.textContent === 'More settings…') as HTMLButtonElement).click()
      await settle()

      expect(container.textContent).toContain("Turning this off deletes copies saved to this device's Vault.")
      const keep = container.querySelector('[role="switch"]') as HTMLButtonElement
      expect(keep.getAttribute('aria-checked')).toBe('true')

      keep.click()
      await settle()
      expect(keep.getAttribute('aria-checked')).toBe('false')
      expect(purged).toEqual([galleryId])
      // The card falls back to a streaming row — no saved badge, no copy.
      expect(container.querySelector('[data-lib-card="kashmir"] .lib-badge-saved')).toBeNull()
    } finally {
      window.localStorage.removeItem(`CapacitorStorage.${GALLERY_STREAM_ONLY_KEY}`)
    }
  })

  test('turning Keep copy on starts the vault fill immediately', async () => {
    installLocalStorage()
    signInStorage()
    stubFetch({
      galleries: json({ galleries: [accountSummary({ images: [
        { id: 'first', ref: 'first', filename: 'first.jpg', src: 'https://cdn.example/first.jpg', width: 1200, height: 800 },
      ] })] }),
      fallback: (url) => url.includes('/api/gallery/')
        ? new Response(JSON.stringify({
            manifest: {
              slug: 'kashmir', title: 'Kashmir', caption: '', date: '',
              images: [{ id: 'first', ref: 'first', filename: 'first.jpg', src: 'https://cdn.example/first.jpg', width: 1200, height: 800, alt: '', c2pa: false, placeholder: 'data:,' }],
            },
            settings: { title: 'Kashmir', caption: '', date: '', curtainKicker: '', curtainPrompt: '', defaultMode: 'strip', defaultShowArrows: false, defaultShowCaptions: false, imageCaptions: {}, imageAlts: {} },
          }), { status: 200, headers: { 'content-type': 'application/json' } })
        : new Response('{}', { status: 404 }),
    })
    const galleryId = await offlineGalleryId({ owner: 'quiet-owner', slug: 'kashmir' })
    const cached: ({ galleryId?: string } | undefined)[] = []
    const store = {
      listGalleries: async () => [],
      listGridGalleries: async () => [],
      readThumbnail: async () => undefined,
      ensureCover: async () => {},
      cache: async (selection: { galleryId?: string }) => { cached.push(selection); return { status: 'complete' as const, images: 1 } },
      purgeGallery: async () => {},
    } as unknown as OfflineGalleryStore
    try {
      const { container } = mountAccount({ store })
      await settle()
      ;(container.querySelector('[aria-label="Kashmir actions"]') as HTMLButtonElement).click()
      await settle()
      ;([...container.querySelectorAll('.lib-menu button')].find((item) => item.textContent === 'More settings…') as HTMLButtonElement).click()
      await settle()

      const keep = container.querySelector('[role="switch"]') as HTMLButtonElement
      expect(keep.getAttribute('aria-checked')).toBe('false')
      keep.click()
      await settle()

      expect(keep.getAttribute('aria-checked')).toBe('true')
      // Keep is a save choice: the fill ran against this gallery's vault id
      // the moment the switch landed, not the next time it opened.
      expect(cached.map((selection) => selection?.galleryId)).toEqual([galleryId])
      expect(container.querySelector('.admin-toast')?.textContent).toBe('Saved on this iPhone — encrypted, viewable only in manorama.')
    } finally {
      window.localStorage.removeItem(`CapacitorStorage.${GALLERY_STREAM_ONLY_KEY}`)
    }
  })

  test('Details edits and stores a gallery caption', async () => {
    installLocalStorage()
    signInStorage()
    stubFetch({
      galleries: json({ galleries: [accountSummary({ caption: '' })] }),
      mutation: (url, init) => url === 'https://manorama.xyz/api/galleries/kashmir' && init?.method === 'PATCH'
        ? json({ gallery: accountSummary({ caption: 'Morning in the valley' }) })
        : undefined,
    })
    const { container } = mountAccount()
    await settle()

    ;(container.querySelector('[aria-label="Kashmir actions"]') as HTMLButtonElement).click()
    await settle()
    ;([...container.querySelectorAll('.lib-menu button')].find((item) => item.textContent === 'More settings…') as HTMLButtonElement).click()
    await settle()
    expect(container.querySelector('[data-screen="details"]')).not.toBeNull()
    const captionRow = [...container.querySelectorAll('.m-actionrow')].find((row) => row.textContent?.includes('None')) as HTMLButtonElement
    captionRow.click()
    await settle()
    const form = container.querySelector('#m-gallery-metadata-form') as HTMLFormElement
    const input = form.querySelector('textarea') as HTMLTextAreaElement
    input.value = 'Morning in the valley'
    input.dispatchEvent(new dom.Event('input', { bubbles: true }) as unknown as Event)
    await settle()
    form.dispatchEvent(new dom.Event('submit', { bubbles: true, cancelable: true }) as unknown as Event)
    await settle()

    const patch = calls.find((call) => call.url === 'https://manorama.xyz/api/galleries/kashmir' && call.init?.method === 'PATCH')
    expect(JSON.parse(String(patch?.init?.body))).toEqual({ caption: 'Morning in the valley' })
    expect((patch?.init?.headers as Record<string, string>).Authorization).toBe('Bearer session-token-1')
    expect(container.querySelector('[data-screen="details"]')?.textContent).toContain('Morning in the valley')
    expect(container.querySelector('#m-gallery-metadata-form')).toBeNull()
  })

  test('the card menu reads in the contract order, with read-only items disabled', async () => {
    installLocalStorage()
    signInStorage()
    stubFetch({ galleries: json({ galleries: [
      accountSummary({ slug: 'kashmir', title: 'Kashmir', sourceUrl: 'https://www.dropbox.com/sh/example' }),
      accountSummary({ slug: 'temp', title: 'Temp', readOnly: true }),
    ] }) })
    const { container } = mountAccount()
    await settle()

    // Scope to cloud cards: Free also sees its local catalogue.
    expect(container.querySelectorAll('[data-lib-card] .lib-card-menu')).toHaveLength(2)
    expect(container.querySelector('.native-gallery-actions')).toBeNull()

    ;([...container.querySelectorAll('[data-lib-card] .lib-card-menu')] as HTMLButtonElement[])[0].click()
    await settle()
    const items = [...container.querySelectorAll('.lib-menu button')] as HTMLButtonElement[]
    expect(items.map((item) => item.textContent)).toEqual([
      'Pin gallery', 'Hide this gallery', 'Copy link', 'Post to X', 'Reorder photographs', 'Refresh gallery', 'More settings…',
    ])
    // Words, not drawings — the sheet is a list of sentences.
    expect(items.every((item) => item.querySelector('svg') === null)).toBe(true)
    ;(container.querySelector('.m-scrim') as HTMLElement).click()
    await settle()

    // A read-only gallery cannot be reordered or refreshed — both menuitems
    // are disabled with the plan's reason on them.
    ;([...container.querySelectorAll('[data-lib-card] .lib-card-menu')] as HTMLButtonElement[])[1].click()
    await settle()
    const readOnlyItems = [...container.querySelectorAll('.lib-menu button')] as HTMLButtonElement[]
    const reorder = readOnlyItems.find((item) => item.textContent === 'Reorder photographs')!
    const refresh = readOnlyItems.find((item) => item.textContent === 'Refresh gallery')!
    expect(reorder.disabled).toBe(true)
    expect(refresh.disabled).toBe(true)
    expect(reorder.title).toContain('read-only')
    expect(readOnlyItems.find((item) => item.textContent === 'Copy link')!.disabled).toBe(false)
  })

  test('Add is a deliberate sheet and the gear returns to the Library', async () => {
    installLocalStorage()
    signInStorage()
    stubFetch({ galleries: json({ galleries: [accountSummary()] }) })
    const { container } = mountAccount()
    await settle()

    // Add is a deliberate sheet with a labelled provider field, not another
    // always-on workbench form.
    const addForm = await openAddForm(container)
    expect(addForm.querySelector('input[type="url"]')?.getAttribute('aria-label'))
      .toBe('Shared folder or album link — Dropbox, Google Drive, iCloud, MEGA, Ente or Proton Drive')
    ;(container.querySelector('.m-sheet [aria-label="Close"]') as HTMLButtonElement).click()
    await settle()

    // The topbar gear is the sole account affordance — one tap to Settings.
    await openSettings(container)
    expect(container.querySelector('[data-account-drawer]')).toBeNull()
    expect(container.querySelector('#settings-owner-address')).not.toBeNull()
    ;(container.querySelector('[aria-label="Back to the library"]') as HTMLButtonElement).click()
    await settle()
    expect(container.querySelector('.native-library-heading')).not.toBeNull()
  })

  test('the quiet toggle sinks the Library card but never the topbar or a photograph', async () => {
    installLocalStorage()
    signInStorage()
    stubFetch({ galleries: json({ galleries: [accountSummary({
      images: [
        { id: 'first', ref: 'first', filename: 'first.jpg', src: 'https://cdn.example/first.jpg', width: 1200, height: 800 },
        { id: 'second', ref: 'second', filename: 'second.jpg', src: 'https://cdn.example/second.jpg', width: 800, height: 1200 },
      ],
    })] }) })
    const { container } = mountAccount()
    await settle()

    // The toggle sits in the topbar beside the gear — the same round icon
    // chrome — and starts off.
    const toggle = container.querySelector('.lib-quiet-toggle') as HTMLButtonElement
    expect(toggle).not.toBeNull()
    expect(toggle.closest('.native-library-rail')).not.toBeNull()
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    expect(container.querySelector('.native-list-card')?.classList.contains('lib-quiet')).toBe(false)

    toggle.click()
    await settle()

    // The whole card — heading, finding line, every card's words — quiets,
    // while the rail's photographs and the topbar stay at full strength.
    expect(container.querySelector('.native-list-card')?.classList.contains('lib-quiet')).toBe(true)
    expect(toggle.getAttribute('aria-pressed')).toBe('true')
    expect(container.querySelector('.native-library-rail')?.classList.contains('lib-quiet')).toBe(false)
    expect(container.querySelectorAll('#native-cloud-list .native-library-cover-slot .lib-th').length).toBe(1)
    expect(container.querySelectorAll('[data-local-galleries] .native-folder-card .lib-th').length).toBe(2)

    toggle.click()
    await settle()
    expect(container.querySelector('.native-list-card')?.classList.contains('lib-quiet')).toBe(false)
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
  })

})

describe('advertising boundaries', () => {
  test('native and desktop shells never supply placements or query ad policy, including offline', () => {
    for (const path of ['./GalleryList.tsx', './Welcome.tsx', './Settings.tsx',
      '../../desktop/islands/Catalogue.tsx', '../../desktop/islands/OfflineLibrary.tsx']) {
      const code = readFileSync(new URL(path, import.meta.url), 'utf8')
      expect(code).not.toMatch(/accountAd|houseAdFrameFor|adFrameFor|fetchAdVisibility|\/api\/ads\/|\bplate\s*[=,:]|data-library-ad-break/)
    }
  })

  test('the web bundle contains no native advertising integration', () => {
    const appDir = fileURLToPath(new URL('../../app', import.meta.url))
    const sources = (readdirSync(appDir, { recursive: true }) as string[]).filter((file) =>
      /\.(ts|tsx|css)$/.test(file) && !file.includes('app-ads.txt'),
    )
    expect(sources.length).toBeGreaterThan(0)
    const withRented = sources.filter((file) => {
      const source = readFileSync(join(appDir, file), 'utf8')
      return source.includes('native-account-ad') || source.toLowerCase().includes('admob')
    })
    expect(withRented).toHaveLength(0)
  })
})
