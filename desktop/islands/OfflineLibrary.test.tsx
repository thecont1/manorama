import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { useCallback, useState } from 'hono/jsx'
import { Window } from 'happy-dom'
import { flushSync } from 'hono/jsx/dom'
import { unmountTracker } from '../../test/unmount'
import OfflineLibrary from './OfflineLibrary'
import type { OfflineUnlockResult } from '../lib/offline-access'
import type { OfflineGalleryLease } from '../../native/lib/offline-gallery'
import type { OfflineCardDetail } from '../lib/offline-card-details'
import { defaultGallerySettings } from '../../app/lib/gallery-settings'
import type { GalleryManifest, GalleryMediaItem } from '../../app/lib/imagesource'

const globals = globalThis as Record<string, unknown>
let dom: Window
let previous: Record<string, unknown>
const mounts = unmountTracker()

const frames = new Map<number, FrameRequestCallback>()
let nextFrame = 1
const drainFrames = () => {
  const pending = [...frames.entries()]
  frames.clear()
  for (const [, callback] of pending) callback(0)
}
const settle = async () => {
  for (let round = 0; round < 4; round += 1) {
    drainFrames()
    await new Promise((resolve) => setTimeout(resolve, 0))
    flushSync(() => {})
  }
  drainFrames()
}

const image = (id: string): GalleryMediaItem => ({
  id,
  filename: `${id}.jpg`,
  src: `asset://offline/${id}.jpg`,
  width: 1200,
  height: 800,
  alt: `${id} offline photograph`,
  c2pa: false,
  placeholder: 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==',
})

const leaseFor = (id: string, title: string, dispose: () => void = () => {}): OfflineGalleryLease => {
  const manifest: GalleryManifest = {
    id,
    slug: id,
    title,
    caption: '',
    date: '',
    images: [image(`${id}-frame`)],
  }
  return {
    source: 'offline',
    manifest,
    settings: defaultGallerySettings(manifest),
    committedManifest: manifest,
    dispose,
  }
}

type ScopeBehavior = {
  rows?: { id: string; title: string; section?: 'cloud' | 'local' }[]
  hidden?: { id: string; title: string }[]
  open?: (id: string) => Promise<OfflineGalleryLease | undefined>
  cover?: (id: string) => Promise<{ bytes: Uint8Array; mimeType: string } | undefined>
  detail?: (id: string) => Promise<OfflineCardDetail | undefined>
}

const resultFor = (behavior: ScopeBehavior, spies: {
  closes?: () => void
  locks?: () => void
} = {}) => {
  const rows = behavior.rows ?? [{ id: 'row-1', title: 'Kashmir offline' }]
  const hiddenRows = behavior.hidden ?? []
  const calls = { opened: [] as string[], closes: 0, locks: 0, reveals: 0, conceals: 0, covers: [] as string[], details: [] as string[] }
  let revealed = false
  const result = {
    scope: {
      list: async () => ({ rows: rows.map(row => ({ section: 'local', ...row })), hiddenCount: hiddenRows.length }),
      listHidden: async () => (revealed ? hiddenRows : []),
      open: async (id: string) => {
        calls.opened.push(id)
        const row = [...rows, ...hiddenRows].find((entry) => entry.id === id)
        if (hiddenRows.some((entry) => entry.id === id) && !revealed) return undefined
        return behavior.open ? behavior.open(id) : leaseFor(id, row?.title ?? id)
      },
      close: () => {
        calls.closes += 1
        spies.closes?.()
      },
      lock: () => {
        calls.locks += 1
        spies.locks?.()
      },
      cover: async (id: string) => {
        calls.covers.push(id)
        if (hiddenRows.some((entry) => entry.id === id) && !revealed) return undefined
        return behavior.cover ? behavior.cover(id) : undefined
      },
      detail: async (id: string) => {
        calls.details.push(id)
        if (hiddenRows.some((entry) => entry.id === id) && !revealed) return undefined
        return behavior.detail ? behavior.detail(id) : undefined
      },
      reveal: () => {
        calls.reveals += 1
        revealed = true
      },
      conceal: () => {
        calls.conceals += 1
        revealed = false
      },
    },
  } as unknown as OfflineUnlockResult
  return { result, calls }
}

const mount = async (result: OfflineUnlockResult, props: Partial<Parameters<typeof OfflineLibrary>[0]> = {}) => {
  const container = dom.document.createElement('div')
  dom.document.body.appendChild(container)
  mounts.mount(<OfflineLibrary result={result} onRequest={() => {}} quiet={false} onQuiet={() => {}} {...props} />, container as unknown as HTMLElement)
  await settle()
  return container as unknown as HTMLElement
}

const buttonByText = (root: HTMLElement, text: string) =>
  [...root.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent?.trim() === text)

const rowButton = (root: HTMLElement, id = 'row-1') => root.querySelector<HTMLButtonElement>(`[data-offline-row="${id}"]`)

beforeAll(() => {
  previous = {
    window: globals.window,
    document: globals.document,
    SVGElement: globals.SVGElement,
    HTMLElement: globals.HTMLElement,
    MutationObserver: globals.MutationObserver,
    requestAnimationFrame: globals.requestAnimationFrame,
    cancelAnimationFrame: globals.cancelAnimationFrame,
    fetch: globals.fetch,
    localStorage: globals.localStorage,
  }
  dom = new Window({ width: 1280, height: 840, url: 'http://localhost/' })
  globals.window = dom
  globals.document = dom.document
  globals.SVGElement = dom.SVGElement
  globals.HTMLElement = dom.HTMLElement
  globals.MutationObserver = dom.MutationObserver
  globals.localStorage = dom.localStorage
  globals.requestAnimationFrame = ((callback: FrameRequestCallback) => {
    const id = nextFrame++
    frames.set(id, callback)
    return id
  }) as unknown as typeof requestAnimationFrame
  globals.cancelAnimationFrame = ((id: number) => { frames.delete(id) }) as unknown as typeof cancelAnimationFrame
  globals.fetch = (async () => new Response('{}', { status: 200 })) as unknown as typeof fetch
  ;(dom.window as unknown as { matchMedia: () => { matches: boolean } }).matchMedia = () => ({ matches: false })
  ;(dom.window as unknown as { devicePixelRatio: number }).devicePixelRatio = 1
})

afterAll(() => {
  mounts.unmountAll()
  globals.window = previous.window
  globals.document = previous.document
  globals.SVGElement = previous.SVGElement
  globals.HTMLElement = previous.HTMLElement
  globals.MutationObserver = previous.MutationObserver
  globals.requestAnimationFrame = previous.requestAnimationFrame
  globals.cancelAnimationFrame = previous.cancelAnimationFrame
  globals.fetch = previous.fetch
  globals.localStorage = previous.localStorage
})

afterEach(() => {
  mounts.unmountAll()
  dom.document.body.innerHTML = ''
  dom.document.body.classList.remove('gallery-entered')
  frames.clear()
})

describe('OfflineLibrary', () => {
  test('saved rows are keyboard-focusable actions rather than bare text', async () => {
    const { result } = resultFor({ rows: [{ id: 'row-1', title: 'Kashmir offline' }] })
    const container = await mount(result)
    const row = rowButton(container)
    expect(row).not.toBeNull()
    expect(row?.getAttribute('type')).toBe('button')
    expect(container.querySelector('.lib-compact-grid')).not.toBeNull()
    const actions = container.querySelectorAll('[data-offline-actions] button')
    expect([...actions].map(button => button.textContent?.trim())).toEqual(['Sync Library', 'Lock Library'])
  })

  test('Lock Library ends only the viewing scope', async () => {
    const { result, calls } = resultFor({ rows: [] })
    const container = await mount(result)
    buttonByText(container, 'Lock Library')!.click()
    expect(calls.locks).toBe(1)
  })

  test('the common rail requests only the chosen capability and keeps saved sources distinct', async () => {
    const { result } = resultFor({ rows: [
      { id: 'c', title: 'Cloud trip', section: 'cloud' },
      { id: 'l', title: 'Local trip', section: 'local' },
    ] })
    const requests: string[] = []
    const container = await mount(result, { onRequest: action => requests.push(action), quiet: true })
    expect(container.querySelector('.admin-rail .admin-brand-mark')).not.toBeNull()
    expect(container.querySelector('.gallery-list.lib-quiet')).not.toBeNull()
    expect(container.querySelector('[aria-labelledby="offline-cloud-title"]')?.textContent).toContain('Cloud trip')
    expect(container.querySelector('[aria-labelledby="offline-local-title"]')?.textContent).toContain('Local trip')
    const headings = [...container.querySelectorAll('.gallery-list .lib-section-title')]
    expect(headings.map(item => item.id)).toEqual(['offline-local-title', 'offline-cloud-title'])
    const local = container.querySelector<HTMLButtonElement>('#offline-local-title')!
    local.click()
    await settle()
    expect(local.getAttribute('aria-expanded')).toBe('false')
    expect(container.querySelector('[data-offline-row="l"]')).toBeNull()
    expect(container.querySelector('[data-offline-row="c"]')).not.toBeNull()
    local.click()
    await settle()
    expect(container.querySelector('[data-offline-row="l"]')).not.toBeNull()
    expect(requests).toEqual([])
    container.querySelector<HTMLButtonElement>('.admin-settings-pill')!.click()
    container.querySelector<HTMLButtonElement>('.admin-add-pill')!.click()
    buttonByText(container, 'Sync Library')!.click()
    expect(requests).toEqual(['settings', 'add', 'sync'])
  })

  test('rows wear the compact-grid anatomy and probe one scoped cover each', async () => {
    const { result, calls } = resultFor({
      rows: [{ id: 'row-1', title: 'Kashmir offline' }, { id: 'row-2', title: 'Second' }],
    })
    const container = await mount(result)
    const grid = container.querySelector('.lib-compact-grid')
    expect(grid).not.toBeNull()
    const cards = [...container.querySelectorAll('.lib-compact-card')]
    expect(cards).toHaveLength(2)
    // Every card is the single control — one tab stop per gallery, with
    // the cover slot and the title inside it.
    for (const card of cards) {
      const control = card.querySelector('button[data-offline-row]')
      expect(control).not.toBeNull()
      expect(control?.querySelector('.lib-compact-cover')).not.toBeNull()
      expect(control?.querySelector('.lib-card-title')).not.toBeNull()
    }
    expect(calls.covers.sort()).toEqual(['row-1', 'row-2'])
    // The fixture vaults nothing — every tile is the honest unpainted
    // surface rather than a hole or a broken image.
    expect(container.querySelectorAll('.offline-cover-empty')).toHaveLength(2)
    expect(container.querySelector('.lib-compact-cover img')).toBeNull()
  })

  test('a vaulted cover paints through an object URL and its bytes are zeroed at the blob', async () => {
    const bytes = new Uint8Array([255, 216, 255, 224])
    const { result } = resultFor({
      rows: [{ id: 'row-1', title: 'Kashmir offline' }],
      cover: async () => ({ bytes, mimeType: 'image/jpeg' }),
    })
    const container = await mount(result)
    await settle()
    // The bytes handed to the blob are zeroed in place — the vault copy
    // never lingers in the renderer once the object URL exists.
    expect([...bytes].every(byte => byte === 0)).toBe(true)
    const img = container.querySelector<HTMLImageElement>('.lib-compact-cover img')
    expect(img).not.toBeNull()
    expect(img?.src.startsWith('blob:')).toBe(true)
    expect(container.querySelector('.offline-cover-empty')).toBeNull()
  })

  test('a warmed cloud detail renders the online count-and-source line', async () => {
    const { result, calls } = resultFor({
      rows: [{ id: 'row-1', title: 'Kashmir offline' }],
      detail: async () => ({ stills: 24, videos: 1, hidden: 2, source: 'Dropbox' }),
    })
    const container = await mount(result)
    await settle()
    expect(calls.details).toEqual(['row-1'])
    const sub = container.querySelector('.offline-library-card-sub')
    expect(sub?.textContent).toBe('24 photographs · 1 video · 2 hidden · from Dropbox')
  })

  test('a warmed folder detail renders the count and the coloured device pill', async () => {
    const { result } = resultFor({
      rows: [{ id: 'row-1', title: 'Uganda' }],
      detail: async () => ({ stills: 41, videos: 0, hidden: 0, device: { label: 'Mac 1', colour: 3 } }),
    })
    const container = await mount(result)
    await settle()
    const sub = container.querySelector('.offline-library-card-sub')
    expect(sub?.textContent).toContain('41 photographs')
    const pill = sub?.querySelector('.device-pill')
    expect(pill?.textContent).toBe('Mac 1')
    expect(pill?.getAttribute('data-colour')).toBe('3')
  })

  test('an unwarmed row simply carries no detail line', async () => {
    const { result, calls } = resultFor({ rows: [{ id: 'row-1', title: 'Kashmir offline' }] })
    const container = await mount(result)
    await settle()
    expect(calls.details).toEqual(['row-1'])
    expect(container.querySelector('.offline-library-card-sub')).toBeNull()
  })

  test('opening a row mounts the scoped read-only viewer with no session actions floating over it', async () => {
    const { result, calls } = resultFor({ rows: [{ id: 'row-1', title: 'Kashmir offline' }] })
    const container = await mount(result)
    rowButton(container)!.click()
    await settle()

    expect(calls.opened).toEqual(['row-1'])
    expect(container.querySelector('.gallery-shell')).not.toBeNull()
    expect(container.querySelector('.viewer-stage')).not.toBeNull()
    // Session verbs are Library-level (owner decision, 24 Dec 2026): the
    // viewer's temporary chrome answers only what can be done with the
    // photograph, so no accessory rides the top bar — the Library capsule
    // is the only pill up there, and Sync Library and Lock Library
    // wait one click away on the Library screen.
    expect(container.querySelector('[data-offline-actions]')).toBeNull()
    const topChrome = container.querySelector('[data-chrome-top]')
    expect(topChrome).not.toBeNull()
    expect(topChrome?.querySelectorAll('.m-chrome-pill:not([data-chrome-library])').length).toBe(0)
    for (const label of ['Sync Library', 'Lock Library', 'Sign out']) {
      expect(topChrome?.textContent ?? '').not.toContain(label)
    }
    expect(topChrome?.textContent ?? '').not.toContain('Offline')
    expect(container.querySelector('[data-settings-role]')).toBeNull()
    expect(container.textContent).not.toContain('More Settings')
    expect(container.textContent).not.toContain('Reorder')
  })

  test('the viewer Library exit closes the scoped lease and returns to the eligible rows', async () => {
    const { result, calls } = resultFor({ rows: [{ id: 'row-1', title: 'Kashmir offline' }] })
    const container = await mount(result)
    rowButton(container)!.click()
    await settle()

    container.querySelector<HTMLElement>('[data-veil-chrome] [data-chrome-library]')?.click()
    await settle()
    expect(calls.closes).toBe(1)
    expect(container.querySelector('.gallery-shell')).toBeNull()
    expect(rowButton(container)).not.toBeNull()
  })

  test('a reachable account waits for the open gallery to close', async () => {
    const { result } = resultFor({ rows: [{ id: 'row-1', title: 'Kashmir offline' }] })
    const requests: string[] = []
    const container = dom.document.createElement('div') as unknown as HTMLElement
    dom.document.body.appendChild(container as unknown as Parameters<typeof dom.document.body.appendChild>[0])
    let arrive = () => {}
    const Host = () => {
      const [connect, setConnect] = useState(false)
      arrive = () => setConnect(true)
      // The Library's host stops connecting as soon as it takes over.
      const onRequest = useCallback((action: string) => { requests.push(action); setConnect(false) }, [])
      return <OfflineLibrary result={result} onRequest={onRequest} quiet={false} onQuiet={() => {}} connect={connect} />
    }
    mounts.mount(<Host />, container)
    await settle()
    rowButton(container)!.click()
    await settle()
    arrive()
    await settle()
    expect(container.querySelector('.gallery-shell')).not.toBeNull()
    expect(requests).toEqual([])
    container.querySelector<HTMLElement>('[data-veil-chrome] [data-chrome-library]')?.click()
    await settle()
    expect(requests).toEqual(['sync'])
  })

  test('a row the scope cannot open stays listed with an explanatory local error', async () => {
    const { result, calls } = resultFor({
      rows: [{ id: 'row-1', title: 'Kashmir offline' }],
      open: async () => undefined,
    })
    const container = await mount(result)
    rowButton(container)!.click()
    await settle()

    expect(calls.opened).toEqual(['row-1'])
    expect(container.querySelector('.gallery-shell')).toBeNull()
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('not available offline')
    expect(rowButton(container)).not.toBeNull()
  })

  test('offline section titles use Library typography and count only their own eligible rows', async () => {
    const { result } = resultFor({
      rows: Array.from({ length: 12 }, (_, i) => ({ id: String(i), title: 'Local ' + i })),
      hidden: [{ id: 'hidden-1', title: 'Private one' }, { id: 'hidden-2', title: 'Private two' }],
    })
    const container = await mount(result)
    const local = container.querySelector('button.lib-section-title#offline-local-title')
    expect(local?.textContent?.trim()).toBe('Local galleries (12)')
    expect(container.querySelectorAll('ul[aria-labelledby="offline-local-title"] li')).toHaveLength(12)
    const hidden = container.querySelector('button.lib-section-title.lib-hidden-toggle#offline-hidden-title')
    expect(hidden?.textContent).toContain('Hidden galleries')
    expect(hidden?.querySelector('.lib-hidden-count')?.textContent).toBe('(2)')
    expect(hidden?.querySelector('.lib-hidden-chevron')).not.toBeNull()
    expect(container.textContent).not.toContain('Private one')
  })

  test('no hidden section renders when the scope reports no hidden rows', async () => {
    const { result } = resultFor({ rows: [{ id: 'row-1', title: 'Kashmir offline' }] })
    const container = await mount(result)
    expect(container.querySelector('.offline-hidden-toggle')).toBeNull()
  })

  test('the hidden section keeps its titles collapsed until one deliberate expansion', async () => {
    const { result, calls } = resultFor({
      rows: [{ id: 'row-1', title: 'Kashmir offline' }],
      hidden: [{ id: 'hidden-1', title: 'Hidden album' }],
    })
    const container = await mount(result)
    const toggle = container.querySelector<HTMLButtonElement>('.offline-hidden-toggle')
    expect(toggle).not.toBeNull()
    expect(toggle?.getAttribute('aria-expanded')).toBe('false')
    expect(toggle?.textContent).toContain('(1)')
    expect(container.textContent).not.toContain('Hidden album')

    // The owner proved themselves at the unlock gate — expansion reveals
    // directly, with no second proof and no password field anywhere.
    toggle!.click()
    await settle()
    expect(container.querySelector('input[type="password"]')).toBeNull()
    expect(calls.reveals).toBe(1)
    expect(container.textContent).toContain('Hidden album')
  })

  test('expanding reveals hidden rows and collapsing conceals them again', async () => {
    const { result, calls } = resultFor({
      rows: [{ id: 'row-1', title: 'Kashmir offline' }],
      hidden: [{ id: 'hidden-1', title: 'Hidden album' }],
    })
    const container = await mount(result)
    container.querySelector<HTMLButtonElement>('.offline-hidden-toggle')!.click()
    await settle()

    expect(calls.reveals).toBe(1)
    expect(container.querySelector<HTMLButtonElement>('.offline-hidden-toggle')?.getAttribute('aria-expanded')).toBe('true')
    const hiddenRow = container.querySelector<HTMLButtonElement>('[data-offline-row="hidden-1"]')
    expect(hiddenRow).not.toBeNull()

    container.querySelector<HTMLButtonElement>('.offline-hidden-toggle')!.click()
    await settle()
    expect(calls.conceals).toBe(1)
    expect(container.querySelector('[data-offline-row="hidden-1"]')).toBeNull()
    expect(container.querySelector<HTMLButtonElement>('.offline-hidden-toggle')?.getAttribute('aria-expanded')).toBe('false')
  })

  test('a revealed hidden row opens through the same scoped viewer', async () => {
    const { result, calls } = resultFor({
      rows: [{ id: 'row-1', title: 'Kashmir offline' }],
      hidden: [{ id: 'hidden-1', title: 'Hidden album' }],
    })
    const container = await mount(result)
    container.querySelector<HTMLButtonElement>('.offline-hidden-toggle')!.click()
    await settle()

    container.querySelector<HTMLButtonElement>('[data-offline-row="hidden-1"]')!.click()
    await settle()
    expect(calls.opened).toEqual(['hidden-1'])
    expect(container.querySelector('.viewer-stage')).not.toBeNull()
  })

  test('a refresh that crosses concealment never republishes hidden rows', async () => {
    const { result } = resultFor({
      rows: [{ id: 'row-1', title: 'Kashmir offline' }],
      hidden: [{ id: 'hidden-1', title: 'Hidden album' }],
    })
    let releaseRefresh!: () => void
    const refreshGate = new Promise<void>((resolve) => { releaseRefresh = resolve })
    const scope = result.scope as unknown as { listHidden: () => Promise<{ id: string; title: string }[]> }
    const originalListHidden = scope.listHidden.bind(scope)
    let hiddenLists = 0
    scope.listHidden = async () => {
      hiddenLists += 1
      const hidden = await originalListHidden()
      if (hiddenLists === 2) await refreshGate
      return hidden
    }
    const container = await mount(result)
    container.querySelector<HTMLButtonElement>('.offline-hidden-toggle')!.click()
    await settle()
    expect(container.querySelector('[data-offline-row="hidden-1"]')).not.toBeNull()

    // Closing any viewer refreshes the Library in place. Park that refresh
    // inside its second listHidden call, conceal the section, then let the
    // older fetch answer: its rows belong to the abandoned reveal state.
    rowButton(container, 'row-1')!.click()
    await settle()
    container.querySelector<HTMLElement>('[data-veil-chrome] [data-chrome-library]')!.click()
    await settle()
    expect(hiddenLists).toBe(2)
    container.querySelector<HTMLButtonElement>('.offline-hidden-toggle')!.click()
    await settle()
    expect(container.querySelector('[data-offline-row="hidden-1"]')).toBeNull()
    releaseRefresh()
    await settle()
    expect(container.querySelector('[data-offline-row="hidden-1"]')).toBeNull()
    expect(container.querySelector<HTMLButtonElement>('.offline-hidden-toggle')?.getAttribute('aria-expanded')).toBe('false')
  })

  test('a collapse during the pending reveal never publishes hidden rows', async () => {
    const { result } = resultFor({
      rows: [{ id: 'row-1', title: 'Kashmir offline' }],
      hidden: [{ id: 'hidden-1', title: 'Hidden album' }],
    })
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const scope = result.scope as unknown as { listHidden: () => Promise<{ id: string; title: string }[]> }
    const originalListHidden = scope.listHidden.bind(scope)
    scope.listHidden = async () => { await gate; return originalListHidden() }
    const container = await mount(result)
    container.querySelector<HTMLButtonElement>('.offline-hidden-toggle')!.click()
    await settle()
    // The list is still in flight — collapse before it answers. The rows
    // fetched for the abandoned expansion must never publish behind it.
    container.querySelector<HTMLButtonElement>('.offline-hidden-toggle')!.click()
    await settle()
    release()
    await settle()
    expect(container.textContent).not.toContain('Hidden album')
    expect(container.querySelector('[data-offline-row="hidden-1"]')).toBeNull()
    expect(container.querySelector<HTMLButtonElement>('.offline-hidden-toggle')?.getAttribute('aria-expanded')).toBe('false')
  })

  test('a re-expansion after collapse still publishes the current rows once', async () => {
    const { result, calls } = resultFor({
      rows: [{ id: 'row-1', title: 'Kashmir offline' }],
      hidden: [{ id: 'hidden-1', title: 'Hidden album' }],
    })
    const container = await mount(result)
    container.querySelector<HTMLButtonElement>('.offline-hidden-toggle')!.click()
    await settle()
    container.querySelector<HTMLButtonElement>('.offline-hidden-toggle')!.click()
    await settle()
    expect(container.querySelector('[data-offline-row="hidden-1"]')).toBeNull()
    container.querySelector<HTMLButtonElement>('.offline-hidden-toggle')!.click()
    await settle()
    expect(calls.reveals).toBe(2)
    expect(container.querySelector('[data-offline-row="hidden-1"]')).not.toBeNull()
    expect(container.querySelector<HTMLButtonElement>('.offline-hidden-toggle')?.getAttribute('aria-expanded')).toBe('true')
  })

  test('a truly empty Library points at online Settings → Update offline Library', async () => {
    const { result } = resultFor({ rows: [], hidden: [] })
    const container = await mount(result)
    expect(container.textContent).toContain('No galleries are saved on this device yet')
    expect(container.textContent).toContain('Settings → Update offline Library')
  })

  test('a Hidden-only Library never contradicts itself with an empty message', async () => {
    const { result } = resultFor({ rows: [], hidden: [{ id: 'hidden-1', title: 'Hidden album' }] })
    const container = await mount(result)
    expect(container.textContent).not.toContain('No galleries are saved on this device yet')
    expect(container.textContent).not.toContain('No saved galleries are available offline')
    expect(container.querySelector('#offline-local-title')).toBeNull()
    // The Hidden section itself is still there — the Library is not empty.
    expect(container.querySelector('.offline-hidden-toggle')).not.toBeNull()
  })
})
