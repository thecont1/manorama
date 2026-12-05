import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { Window } from 'happy-dom'
import { flushSync } from 'hono/jsx/dom'
import { unmountTracker } from '../../../test/unmount'
import OwnerGalleryPanel, { type OwnerGalleryPanelProps } from './OwnerGalleryPanel'

const globals = globalThis as Record<string, unknown>
let dom: Window
let prev: Record<string, unknown>

type Call = { url: string; init?: RequestInit }
let calls: Call[] = []
let assigned: string[] = []
let replaced: string[] = []

beforeAll(() => {
  prev = {
    window: globals.window, document: globals.document,
    raf: globals.requestAnimationFrame, caf: globals.cancelAnimationFrame,
    svg: globals.SVGElement, fetch: globals.fetch,
  }
  dom = new Window({ url: 'http://localhost/thecontrarian/mixed' })
  globals.window = dom
  globals.document = dom.document
  globals.SVGElement = dom.SVGElement
  globals.requestAnimationFrame = ((cb: FrameRequestCallback) => { cb(0); return 1 }) as unknown as typeof requestAnimationFrame
  globals.cancelAnimationFrame = (() => {}) as unknown as typeof cancelAnimationFrame
  globals.fetch = (async (url: unknown, init?: RequestInit) => {
    calls.push({ url: String(url), init })
    return new Response(JSON.stringify({ gallery: { slug: 'renamed', title: 'New name', caption: 'New caption' } }), { status: 200 })
  }) as unknown as typeof fetch
  // The panel navigates on rename and delete — record the calls instead.
  ;(dom.location as unknown as { assign: (u: string) => void }).assign = (u: string) => { assigned.push(u) }
  ;(dom.location as unknown as { replace: (u: string) => void }).replace = (u: string) => { replaced.push(u) }
})

// Mounts leave through the tracker: its drop removes the child via a
// flushed state update, so reconciliation runs effect cleanup — a root
// render(null) skips it exactly like wiping innerHTML does.
const mounts = unmountTracker()

afterAll(() => {
  mounts.unmountAll()
  globals.window = prev.window
  globals.document = prev.document
  globals.SVGElement = prev.svg
  globals.requestAnimationFrame = prev.raf
  globals.cancelAnimationFrame = prev.caf
  globals.fetch = prev.fetch
})

const base: OwnerGalleryPanelProps = {
  owner: 'thecontrarian',
  slug: 'mixed',
  title: 'Mixed album',
  caption: 'A quiet set',
  sourceLabel: 'Dropbox',
  readOnly: false,
  mediaCount: { stills: 24, videos: 1, hidden: 0 },
  libraryHref: '/thecontrarian',
  onReorder: () => {},
  currentPhotoId: () => 'photo-3',
  onTitleSaved: () => {},
}

const mounted = (overrides: Partial<typeof base> = {}) => {
  const container = dom.document.createElement('div')
  dom.document.body.appendChild(container)
  flushSync(() => {
    mounts.mount(<OwnerGalleryPanel {...base} {...overrides} />, container as unknown as HTMLElement)
  })
  return container as unknown as HTMLElement
}

const row = (root: HTMLElement, label: string) =>
  [...root.querySelectorAll<HTMLElement>('.m-actionrow')].find((node) => node.textContent?.includes(label))
const settle = async () => { await new Promise((resolve) => setTimeout(resolve, 0)); flushSync(() => {}) }
const bodies = (method: string) =>
  calls.filter((call) => call.init?.method === method).map((call) => JSON.parse(String(call.init?.body ?? '{}')))

describe('the web owner panel', () => {
  test('renders the header meta and every management row', () => {
    const root = mounted()
    expect(root.textContent).not.toContain('This gallery')
    expect(root.textContent).toContain('Mixed album')
    expect(root.textContent).toContain('24 photographs · 1 video · Dropbox')
    for (const label of ['Copy link', 'Name', 'Caption', 'Address', 'Reorder photographs', 'Refresh gallery contents', 'Remove from Library']) {
      expect(row(root, label)).toBeTruthy()
    }
    // The remove row carries the source reassurance as its value — the
    // separate footnote paragraph is gone.
    expect(row(root, 'Remove from Library')?.querySelector('.m-actionrow-value')?.textContent).toBe('Photographs stay in Dropbox')
    expect(root.querySelector('.m-owner-panel-note')).toBeNull()
  })

  test('a present caption reads in full on the head — the row never ellipsizes it', () => {
    const root = mounted()
    expect(root.querySelector('.m-owner-panel-cap')?.textContent).toBe('A quiet set')
    // The Caption row keeps only its empty state — a real caption never
    // appears inside an m-actionrow-value cell where it would truncate.
    expect(row(root, 'Caption')?.querySelector('.m-actionrow-value')).toBeNull()
    const bare = mounted({ caption: '' })
    expect(bare.querySelector('.m-owner-panel-cap')).toBeNull()
    expect(row(bare, 'Caption')?.querySelector('.m-actionrow-value')?.textContent).toBe('None')
  })

  test('the Open row only renders when a host asks for it', () => {
    const inside = mounted()
    expect(row(inside, 'Open gallery')).toBeFalsy()
    const library = mounted({ onOpen: () => {} })
    expect(row(library, 'Open gallery')).toBeTruthy()
  })

  test('the View source row only renders when the host provides it', () => {
    const plain = mounted()
    expect(row(plain, 'View source')).toBeFalsy()
    const sourced = mounted({ onOpenSource: () => {} })
    expect(row(sourced, 'View source')).toBeTruthy()
  })

  test('name and caption PATCH their own field and report through onTitleSaved', async () => {
    calls = []
    const saved: string[] = []
    const root = mounted({ onTitleSaved: (title: string) => saved.push(title) })
    flushSync(() => row(root, 'Name')?.click())
    const input = root.querySelector<HTMLInputElement>('.m-owner-edit input')!
    input.value = 'New name'
    flushSync(() => input.dispatchEvent(new dom.window.Event('input', { bubbles: true }) as unknown as Event))
    flushSync(() => { [...root.querySelectorAll('button')].find((b) => b.textContent === 'Save')?.click() })
    await settle()
    expect(bodies('PATCH')).toEqual([{ title: 'New name' }])
    expect(saved).toEqual(['New name'])

    flushSync(() => row(root, 'Caption')?.click())
    const area = root.querySelector<HTMLTextAreaElement>('.m-owner-edit textarea')!
    area.value = 'New caption'
    flushSync(() => area.dispatchEvent(new dom.window.Event('input', { bubbles: true }) as unknown as Event))
    flushSync(() => { [...root.querySelectorAll('button')].find((b) => b.textContent === 'Save')?.click() })
    await settle()
    expect(bodies('PATCH')).toEqual([{ title: 'New name' }, { caption: 'New caption' }])
  })

  test('an invalid address shows its message without fetching', async () => {
    calls = []
    const root = mounted()
    flushSync(() => row(root, 'Address')?.click())
    const input = root.querySelector<HTMLInputElement>('.m-owner-edit input')!
    input.value = 'Not A Slug!'
    flushSync(() => input.dispatchEvent(new dom.window.Event('input', { bubbles: true }) as unknown as Event))
    flushSync(() => { [...root.querySelectorAll('button')].find((b) => b.textContent === 'Save')?.click() })
    await settle()
    expect(root.querySelector('[role="alert"]')?.textContent).toBe('Use lowercase letters, numbers, and single hyphens for the gallery URL')
    expect(calls).toEqual([])
  })

  test('a valid address PATCHes newSlug and replaces the location', async () => {
    calls = []; replaced = []
    const root = mounted()
    flushSync(() => row(root, 'Address')?.click())
    const input = root.querySelector<HTMLInputElement>('.m-owner-edit input')!
    input.value = 'renamed'
    flushSync(() => input.dispatchEvent(new dom.window.Event('input', { bubbles: true }) as unknown as Event))
    flushSync(() => { [...root.querySelectorAll('button')].find((b) => b.textContent === 'Save')?.click() })
    await settle()
    expect(bodies('PATCH')).toEqual([{ newSlug: 'renamed' }])
    expect(replaced).toEqual(['/thecontrarian/renamed?photo=photo-3'])
  })

  test('Refresh gallery contents POSTs bare for an ordinary source', async () => {
    calls = []
    const root = mounted()
    flushSync(() => row(root, 'Refresh gallery contents')?.click())
    await settle()
    const refresh = calls.filter((call) => call.url === '/api/galleries/mixed/refresh')
    expect(refresh.length).toBe(1)
    expect(refresh[0].init?.method).toBe('POST')
    expect(refresh[0].init?.body).toBeUndefined()
  })

  test('a pending refresh counts elapsed seconds so a long scan reads as work', async () => {
    const realFetch = globals.fetch
    let release!: (response: Response) => void
    const gate = new Promise<Response>((resolve) => { release = resolve })
    globals.fetch = (async (url: unknown, init?: RequestInit) => {
      calls.push({ url: String(url), init })
      if (String(url).includes('/refresh')) return gate
      return new Response('{}', { status: 200 })
    }) as unknown as typeof fetch
    try {
      const root = mounted()
      flushSync(() => row(root, 'Refresh gallery contents')?.click())
      await settle()
      expect(row(root, 'Refreshing')?.textContent).toContain('Refreshing…')
      await new Promise((resolve) => setTimeout(resolve, 1100))
      flushSync(() => {})
      expect(row(root, 'Refreshing')?.textContent).toMatch(/Refreshing… \d+s/)
      // A failed scan lands on the error state — which also retires the
      // elapsed ticker, proving the busy UI cannot linger after settle.
      release(new Response(JSON.stringify({ error: 'scan failed' }), { status: 500 }))
      await settle()
      expect(row(root, 'Refresh gallery contents')).toBeTruthy()
      expect(root.querySelector('[role="alert"]')?.textContent).toBe('scan failed')
    } finally {
      globals.fetch = realFetch
    }
  })

  test('a stalled refresh hits the client deadline and recovers', async () => {
    const realFetch = globals.fetch
    const realTimeout = AbortSignal.timeout
    const controller = new AbortController()
    let timeoutMs = -1
    // AbortSignal.timeout's real delay is two minutes — hand the panel a
    // signal this test fires itself, and record the budget it was given.
    ;(AbortSignal as unknown as { timeout: (ms: number) => AbortSignal }).timeout = (ms: number) => {
      timeoutMs = ms
      return controller.signal
    }
    globals.fetch = (async (url: unknown, init?: RequestInit) => {
      calls.push({ url: String(url), init })
      if (String(url).includes('/refresh')) {
        // The stall this guards: a fetch that never resolves and never
        // errors on its own — only the abort signal can end it.
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('The operation timed out.', 'TimeoutError')))
        })
      }
      return new Response('{}', { status: 200 })
    }) as unknown as typeof fetch
    try {
      calls = []
      const root = mounted()
      flushSync(() => row(root, 'Refresh gallery contents')?.click())
      await settle()
      expect(row(root, 'Refreshing')).toBeTruthy()
      const refresh = calls.find((call) => call.url === '/api/galleries/mixed/refresh')
      expect(refresh?.init?.signal).toBe(controller.signal)
      expect(timeoutMs).toBe(120_000)
      controller.abort()
      await settle()
      expect(row(root, 'Refresh gallery contents')).toBeTruthy()
      expect(root.querySelector('[role="alert"]')?.textContent).toBe(
        'That refresh is taking too long. The gallery may still be updating, so check your Library or try again.',
      )
    } finally {
      globals.fetch = realFetch
      ;(AbortSignal as unknown as { timeout: (ms: number) => AbortSignal }).timeout = realTimeout
    }
  })

  test('a successful refresh with onRefreshed idles the row and runs the callback once', async () => {
    calls = []; assigned = []
    let refreshed = 0
    const root = mounted({ onRefreshed: () => { refreshed += 1 } })
    flushSync(() => row(root, 'Refresh gallery contents')?.click())
    await settle()
    expect(refreshed).toBe(1)
    expect(row(root, 'Refresh gallery contents')).toBeTruthy()
    expect(row(root, 'Refreshing')).toBeFalsy()
    // The host owns what happens next — no same-URL navigation.
    expect(assigned).toEqual([])
  })

  test('a successful refresh without onRefreshed falls back to idle when navigation never lands', async () => {
    calls = []; assigned = []
    const root = mounted()
    flushSync(() => row(root, 'Refresh gallery contents')?.click())
    await settle()
    // The SSR reload is attempted at the same photograph…
    expect(assigned).toEqual(['/thecontrarian/mixed?photo=photo-3'])
    // …but the row stays busy only until the fallback proves the page
    // is still alive — a shell that swallowed the navigation must not
    // leave "Refreshing…" counting forever.
    expect(row(root, 'Refreshing')).toBeTruthy()
    await new Promise((resolve) => setTimeout(resolve, 5_100))
    flushSync(() => {})
    expect(row(root, 'Refresh gallery contents')).toBeTruthy()
    expect(row(root, 'Refreshing')).toBeFalsy()
  }, 15_000)

  test('an encrypted source without the key explains instead of fetching', async () => {
    calls = []
    // No fragment — the manifest URL is keyless, so the key must come from
    // this device's store, which is empty in the test.
    const root = mounted({ galleryId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', sourceUrl: 'https://mega.nz/folder/28NkBZqD' })
    flushSync(() => row(root, 'Refresh gallery contents')?.click())
    await settle()
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('does not hold the key')
    expect(calls).toEqual([])
  })

  test('read-only galleries refuse every mutation but still open and share', async () => {
    calls = []
    let reordered = false
    let opened = false
    const root = mounted({ readOnly: true, onReorder: () => { reordered = true }, onOpen: () => { opened = true } })
    expect(root.textContent).toContain('Read-only')
    expect(root.textContent).not.toContain('expires')
    for (const label of ['Name', 'Caption', 'Address', 'Reorder photographs', 'Refresh gallery contents', 'Remove from Library']) {
      const button = row(root, label) as HTMLButtonElement
      expect(button.disabled).toBe(true)
      flushSync(() => button.click())
    }
    await settle()
    expect(calls).toEqual([])
    expect(reordered).toBe(false)
    expect(root.querySelector('.m-owner-edit')).toBeNull()
    expect(root.querySelector('.m-owner-confirm')).toBeNull()
    expect((row(root, 'Copy link') as HTMLButtonElement).disabled).toBe(false)
    flushSync(() => row(root, 'Open gallery')?.click())
    expect(opened).toBe(true)
    expect(root.querySelector('.m-owner-panel-lock a')?.getAttribute('href')).toBe('/thecontrarian')
  })

  test('remove asks inline, then DELETEs and lands on the library', async () => {
    calls = []; assigned = []
    const root = mounted()
    flushSync(() => row(root, 'Remove from Library')?.click())
    expect(root.textContent).toContain('Remove “Mixed album”?')
    flushSync(() => { [...root.querySelectorAll('button')].find((b) => b.textContent === 'Remove')?.click() })
    await settle()
    expect(calls.filter((call) => call.init?.method === 'DELETE').map((call) => call.url)).toEqual(['/api/galleries/mixed'])
    expect(assigned).toEqual(['/thecontrarian'])
  })

  test('Escape in an editor cancels the edit only', () => {
    const root = mounted()
    flushSync(() => row(root, 'Name')?.click())
    const input = root.querySelector<HTMLInputElement>('.m-owner-edit input')!
    const editor = input.closest('[data-escape-owner]')
    expect(editor).toBeTruthy()
    // The marker is what keeps the sheet's capture-phase Escape handler
    // from closing the popover; stopPropagation covers the viewer's own.
    flushSync(() => input.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }) as unknown as Event))
    expect(root.querySelector('.m-owner-edit')).toBeNull()
    expect(row(root, 'Name')).toBeTruthy()
    // And the panel itself is still mounted — nothing closed underneath.
    expect(root.querySelector('.m-owner-panel')).toBeTruthy()
  })
})
