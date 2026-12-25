import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { Window } from 'happy-dom'
import { unmountTracker } from '../../test/unmount'
import { App } from '@capacitor/app'
import { Capacitor } from '@capacitor/core'
import GalleryList, { loadedGallery } from './GalleryList'

/** The hardware-back chain registers only on Android, so getPlatform is
 *  patched on the plain singleton; the App plugin proxy itself is left real
 *  — its web implementation stores backButton listeners that notifyListeners
 *  then fires, exercising the island's decideBack chain end to end. The
 *  decision is observed two ways: 'return-to-library' bumps accountRevision
 *  and refetches /api/galleries, while a wrong 'exit' calls exitApp — which
 *  throws `unimplemented` on the web impl and surfaces as a rejection. */

/** P2 nav-seam tests: the reducer is the single source of truth for which
 *  surface shows. These exercise the observable transitions — a deep link
 *  wins from any screen, signing out lands on welcome, and the account
 *  surface is the library. */

const globals = globalThis as Record<string, unknown>
const mounts = unmountTracker()

test('a pending selection cannot relabel the loaded gallery preference', () => {
  const manifest = { slug: 'one', title: 'One', caption: '', date: '', images: [] }
  const selection = { owner: 'first', slug: 'one' }
  const displayed = loadedGallery(manifest, selection)
  Object.assign(selection, { owner: 'second', slug: 'two' })
  expect(displayed.manifest).toBe(manifest)
  expect(displayed.scope).toBe(JSON.stringify(['published', 'first', 'one']))
  expect(loadedGallery(manifest, { owner: 'second' }).scope).not.toBe(displayed.scope)
  expect(loadedGallery(manifest, { localId: 'one' }).scope).toBe(JSON.stringify(['local', 'one']))
})
let dom: Window
let prev: Record<string, unknown>

let prevCapGetPlatform: typeof Capacitor.getPlatform

type Frame = { id: number; callback: FrameRequestCallback }
let frames: Frame[] = []
let nextFrameId = 0
const runFrames = () => {
  const queued = frames
  frames = []
  for (const frame of queued) frame.callback(0)
}
const settle = async () => {
  for (let i = 0; i < 8; i += 1) {
    runFrames()
    await new Promise((r) => setTimeout(r, 0))
  }
}

beforeAll(() => {
  prev = { window: globals.window, document: globals.document, raf: globals.requestAnimationFrame, caf: globals.cancelAnimationFrame, gcs: globals.getComputedStyle }
  dom = new Window({ width: 375, height: 812, url: 'http://localhost/' })
  globals.window = dom
  globals.document = dom.document
  globals.getComputedStyle = dom.getComputedStyle.bind(dom)
  globals.SVGElement = dom.SVGElement
  globals.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    nextFrameId += 1
    frames.push({ id: nextFrameId, cb: cb } as Frame & { cb: unknown })
    frames[frames.length - 1].callback = cb
    return nextFrameId
  }) as unknown as typeof requestAnimationFrame
  globals.cancelAnimationFrame = ((id: number) => { frames = frames.filter((f) => f.id !== id) }) as unknown as typeof cancelAnimationFrame
})

beforeAll(() => {
  prevCapGetPlatform = Capacitor.getPlatform
  ;(Capacitor as unknown as Record<string, unknown>).getPlatform = () => 'android'
  process.on('unhandledRejection', (reason) => { rejections.push(reason) })
})

afterAll(() => {
  mounts.unmountAll()
  globals.window = prev.window
  globals.document = prev.document
  globals.requestAnimationFrame = prev.raf
  globals.cancelAnimationFrame = prev.caf
  globals.getComputedStyle = prev.gcs
  ;(Capacitor as unknown as Record<string, unknown>).getPlatform = prevCapGetPlatform
})

const mount = async (props: Record<string, unknown> = {}) => {
  // Let GalleryList release its fold subscription as well as its back handler.
  mounts.unmountAll()
  await (App as unknown as { removeAllListeners(): Promise<void> }).removeAllListeners()
  const container = dom.document.createElement('div')
  dom.document.body.appendChild(container)
  mounts.mount(<GalleryList apiBase="http://api.test" owner="" slug="" {...props} />, container as unknown as HTMLElement)
  await settle()
  return container
}

/** SecureStorage's web fallback reads prefixed localStorage keys — the same
 *  shape the account suite uses, so the island cannot tell the difference. */
const localStorageDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
const storage = new Map<string, string>()
const installLocalStorage = () => {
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
  if (localStorageDescriptor) Object.defineProperty(globalThis, 'localStorage', localStorageDescriptor)
  else delete (globalThis as Record<string, unknown>).localStorage
}

const rejections: unknown[] = []

/** Waits for a condition the island's own effect chain will satisfy.
 *
 *  A fixed number of macrotask turns is a race, not a wait. The back
 *  decision bumps accountRevision, the re-render has to commit, and
 *  only then does the effect that re-fetches the account list reach
 *  `fetch`. How many turns that chain needs depends on how busy the
 *  machine is, so a fixed count intermittently reads the count before
 *  the fetch has landed — the decision was right, the wait was short.
 *
 *  The deadline keeps the wait honest: when the condition never
 *  arrives, the caller's own assertion is what reports the failure.
 *  Ten seconds, not two: the render-and-effect chain is wall-clock
 *  sensitive, and a loaded CI machine can stretch each macrotask turn
 *  well past its nominal zero — the 2s cap intermittently expired
 *  before a correct chain had even finished rendering.
 */
const waitUntil = async (condition: () => boolean, timeout = 10_000) => {
  const deadline = Date.now() + timeout
  while (!condition()) {
    if (Date.now() > deadline) return false
    await settle()
  }
  return true
}

const fireBack = async (settled?: () => boolean) => {
  await (App as unknown as { notifyListeners(event: string, data: unknown): Promise<void> })
    .notifyListeners('backButton', {})
  await settle()
  // The decision's observable effect — the account-list refetch — lands
  // through a render and an effect. Wait for that signal instead of for
  // a guessed number of turns.
  if (settled) await waitUntil(settled)
  // A wrong 'exit' rejects through exitApp a few macrotasks after the
  // listener runs — give it time to land before the assertion reads it.
  await new Promise((r) => setTimeout(r, 25))
}

describe('navigation reducer drives the shell surfaces', () => {
  test('the signed-out shell lands on Welcome', async () => {
    const container = await mount()
    expect(container.querySelector('.native-welcome')).not.toBeNull()
    expect(container.querySelector('.viewer-stage')).toBeNull()
  })

  test('a deep link selection dispatches open-gallery (the manifest fetch fires)', async () => {
    const urls: string[] = []
    const prevFetch = globals.fetch
    globals.fetch = async (input: RequestInfo | URL) => {
      urls.push(String(input))
      return new Response('{}', { status: 404 })
    }
    try {
      await mount({ deepLinkSelection: { owner: 'ana', slug: 'coast' } })
    } finally {
      globals.fetch = prevFetch
    }
    expect(urls.some((u) => u.includes('/api/gallery/ana/coast'))).toBe(true)
  })

  test('sign-out clears the session and reloads onto the welcome path', async () => {
    installLocalStorage()
    storage.set('capacitor-storage_manorama.session-token', 'session-token-1')
    const prevFetch = globals.fetch
    globals.fetch = async () => new Response('{}', { status: 404 })
    try {
      const container = await mount()
      ;(container.querySelector('[aria-label="Settings"]') as unknown as HTMLButtonElement).click()
      await settle()
      const signOutButton = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Sign out') as HTMLButtonElement | undefined
      expect(signOutButton).not.toBeUndefined()
      // signOut dispatches signed-out (the reducer's welcome target is
      // covered in packages/core/owner-navigation.test.ts), clears the
      // token, and remounts via location.reload — stub the reload so the
      // assertions are the cleared token and the reload request itself.
      let reloads = 0
      const location = dom.location as unknown as { reload: () => void }
      const prevReload = location.reload
      location.reload = () => { reloads += 1 }
      try {
        signOutButton!.click()
        await settle()
        expect(storage.has('capacitor-storage_manorama.session-token')).toBe(false)
        expect(reloads).toBe(1)
      } finally {
        location.reload = prevReload
      }
    } finally {
      globals.fetch = prevFetch
      storage.clear()
      restoreLocalStorage()
    }
  })
})

describe('hardware back sees the gallery on the nav stack', () => {
  const accountListFetches = (urls: string[]) =>
    urls.filter((u) => /\/api\/galleries(\?|$)/.test(u)).length

  // A real gallery payload so fetchGallery succeeds and the Viewer mounts —
  // the same shape the shell-navigation fixture serves.
  const photo = (index: number) => ({
    id: `nav-${index}`,
    filename: `nav-${index}.svg`,
    src: `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="90"/>')}`,
    width: 64,
    height: 90,
    alt: `Nav photograph ${index + 1}`,
    c2pa: false,
    placeholder: `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="90"/>')}`,
  })
  const galleryPayload = JSON.stringify({
    manifest: { slug: 'coast', title: 'Coast', caption: '', date: '2026-10-28', images: [photo(0), photo(1)] },
    settings: { title: 'Coast', caption: '', date: '2026-10-28', curtainKicker: '', curtainPrompt: '', defaultMode: 'strip', defaultShowArrows: false, defaultShowCaptions: false, imageCaptions: {}, imageAlts: {} },
  })
  const mockFetch = (urls: string[]) => async (input: RequestInfo | URL) => {
    const url = String(input)
    urls.push(url)
    if (url.includes('/api/gallery/')) return new Response(galleryPayload, { status: 200, headers: { 'content-type': 'application/json' } })
    // The link verify is its own call — before the create catch-all,
    // which also matches the /api/galleries prefix.
    if (url.includes('/api/galleries/scan')) return new Response(JSON.stringify({ scan: { title: 'Coast' } }), { status: 200, headers: { 'content-type': 'application/json' } })
    // The account list and the create call share the endpoint — one body
    // answers both: an empty list, and a galleryUrl the create can parse.
    if (url.includes('/api/galleries')) return new Response(JSON.stringify({ galleries: [], galleryUrl: 'http://api.test/ana/coast' }), { status: 200, headers: { 'content-type': 'application/json' } })
    return new Response('{}', { status: 404 })
  }

  test('a manually opened gallery returns to library instead of exiting', async () => {
    installLocalStorage()
    storage.set('capacitor-storage_manorama.session-token', 'session-token-1')
    const urls: string[] = []
    const prevFetch = globals.fetch
    globals.fetch = mockFetch(urls)
    try {
      const rejectedBefore = rejections.length
      const container = await mount()
      // The manual open is the Add flow. This suite runs as Android, which
      // has no folder import, so Add goes straight to the cloud link form —
      // paste a link, name it, and the create call resolves into the same
      // enterGallery the reducer sees.
      ;(container.querySelector('.m-btn--primary') as unknown as HTMLButtonElement).click()
      await settle()
      expect([...container.querySelectorAll('button')].some((button) => button.textContent?.includes('A shared cloud link'))).toBe(false)
      const form = container.querySelector('#m-add-gallery-form')
      expect(form).not.toBeNull()
      const fire = (input: HTMLInputElement, value: string) => {
        input.value = value
        input.dispatchEvent(new dom.Event('input', { bubbles: true }) as unknown as Event)
      }
      const inputs = [...form!.querySelectorAll('input')] as unknown as HTMLInputElement[]
      fire(inputs[0], 'https://www.dropbox.com/scl/fo/folder/key')
      // The Name field only appears once the link verifies — a change
      // commit runs the check without the typing debounce.
      inputs[0]!.dispatchEvent(new dom.Event('change', { bubbles: true }) as unknown as Event)
      await settle()
      const verified = [...form!.querySelectorAll('input')] as unknown as HTMLInputElement[]
      fire(verified[1]!, 'coast')
      await settle()
      ;(form as unknown as { dispatchEvent(event: Event): boolean }).dispatchEvent(new dom.Event('submit', { bubbles: true, cancelable: true }) as unknown as Event)
      await settle()
      expect(urls.some((u) => u.includes('/api/gallery/ana/coast'))).toBe(true)
      // The manifest resolved and the real Viewer mounted — back must take
      // it down again via 'return-to-library', not exit.
      expect(container.querySelector('.viewer-stage')).not.toBeNull()
      const listFetches = accountListFetches(urls)
      await fireBack(() => accountListFetches(urls) > listFetches)
      // 'return-to-library' bumps accountRevision — a fresh account-list
      // fetch is the observable proof; a wrong 'exit' would have thrown
      // through exitApp instead.
      expect(accountListFetches(urls)).toBeGreaterThan(listFetches)
      expect(rejections.length).toBe(rejectedBefore)
      expect(container.querySelector('.viewer-stage')).toBeNull()
    } finally {
      globals.fetch = prevFetch
      storage.clear()
      restoreLocalStorage()
    }
    // The back-decision wait allows a 10s CI-sized deadline — the test must
    // outlive it or a slow runner fails on the harness timeout instead of
    // the real assertion.
  }, 30_000)

  test('a valid initial selection seeds the stack the same way', async () => {
    installLocalStorage()
    storage.set('capacitor-storage_manorama.session-token', 'session-token-1')
    const urls: string[] = []
    const prevFetch = globals.fetch
    globals.fetch = mockFetch(urls)
    try {
      const rejectedBefore = rejections.length
      const container = await mount({ owner: 'ana', slug: 'coast' })
      expect(urls.some((u) => u.includes('/api/gallery/ana/coast'))).toBe(true)
      expect(container.querySelector('.viewer-stage')).not.toBeNull()
      const listFetches = accountListFetches(urls)
      await fireBack(() => accountListFetches(urls) > listFetches)
      expect(accountListFetches(urls)).toBeGreaterThan(listFetches)
      expect(rejections.length).toBe(rejectedBefore)
      expect(container.querySelector('.viewer-stage')).toBeNull()
    } finally {
      globals.fetch = prevFetch
      storage.clear()
      restoreLocalStorage()
    }
    // Same 10s internal deadline — see the companion test above.
  }, 30_000)
})
