import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { Window } from 'happy-dom'
import { flushSync } from 'hono/jsx/dom'
import { unmountTracker } from '../../test/unmount'
import OfflineLibrary from './OfflineLibrary'
import type { OfflineUnlockResult } from '../lib/offline-access'
import type { OfflineGalleryLease } from '../../native/lib/offline-gallery'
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
  rows?: { id: string; title: string }[]
  open?: (id: string) => Promise<OfflineGalleryLease | undefined>
}

const resultFor = (behavior: ScopeBehavior, spies: {
  closes?: () => void
  locks?: () => void
} = {}) => {
  const rows = behavior.rows ?? [{ id: 'row-1', title: 'Kashmir offline' }]
  const calls = { opened: [] as string[], closes: 0, locks: 0 }
  const result = {
    scope: {
      list: async () => rows,
      open: async (id: string) => {
        calls.opened.push(id)
        return behavior.open ? behavior.open(id) : leaseFor(id, rows.find((row) => row.id === id)?.title ?? id)
      },
      close: () => {
        calls.closes += 1
        spies.closes?.()
      },
      lock: () => {
        calls.locks += 1
        spies.locks?.()
      },
    },
  } as unknown as OfflineUnlockResult
  return { result, calls }
}

const mount = async (result: OfflineUnlockResult, props: Partial<Parameters<typeof OfflineLibrary>[0]> = {}) => {
  const container = dom.document.createElement('div')
  dom.document.body.appendChild(container)
  mounts.mount(<OfflineLibrary result={result} onGoOnline={() => {}} onSignOut={() => {}} {...props} />, container as unknown as HTMLElement)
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
    expect(container.querySelector('.offline-library-list')).not.toBeNull()
    expect(buttonByText(container, 'Go online')).not.toBeNull()
    expect(buttonByText(container, 'Sign out')).not.toBeNull()
    expect(buttonByText(container, 'Lock')).not.toBeNull()
  })

  test('opening a row mounts the scoped read-only viewer and keeps offline actions available', async () => {
    const { result, calls } = resultFor({ rows: [{ id: 'row-1', title: 'Kashmir offline' }] })
    const container = await mount(result)
    rowButton(container)!.click()
    await settle()

    expect(calls.opened).toEqual(['row-1'])
    expect(container.querySelector('.gallery-shell')).not.toBeNull()
    expect(container.querySelector('.viewer-stage')).not.toBeNull()
    expect(container.querySelector('.offline-viewer-actions')).not.toBeNull()
    expect(container.textContent).toContain('Offline')
    expect(buttonByText(container, 'Go online')).not.toBeNull()
    expect(buttonByText(container, 'Sign out')).not.toBeNull()
    expect(buttonByText(container, 'Lock')).not.toBeNull()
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
})
