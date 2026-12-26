import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { Capacitor } from '@capacitor/core'
import { Window } from 'happy-dom'
import { flushSync, render } from 'hono/jsx/dom'
import { useState } from 'hono/jsx'
import { coverDrawing, coverPaper, LibraryCover, LibraryRail } from './LibraryRail'
import { LibraryDeviceStatus } from './GalleryList'
import { cacheFillRegistry } from '../lib/cache-fill'
import type { LibraryMediaCell, LibraryMediaLease } from '../lib/library-media'
import type { OfflineGallerySummary } from '../lib/offline-gallery'

/** The rail is a component contract: one cell per photograph at its own
 *  aspect ratio, media only inside the visible window, a 6px drag that pans
 *  without eating the click it followed, and a tap that opens at its own
 *  index. A fake loader records exactly which cells were asked to start
 *  work — the contract is that offscreen cells never are. */

const globals = globalThis as Record<string, unknown>
let dom: Window
let prev: Record<string, unknown>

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
  prev = { window: globals.window, document: globals.document, svg: globals.SVGElement, raf: globals.requestAnimationFrame, caf: globals.cancelAnimationFrame, io: globals.IntersectionObserver, getPlatform: Capacitor.getPlatform }
  // Wording assertions run under happy-dom, where Capacitor reports 'web' —
  // pin 'ios' so device labels resolve to "this iPhone".
  ;(Capacitor as unknown as Record<string, unknown>).getPlatform = () => 'ios'
  dom = new Window({ width: 375, height: 812, url: 'http://localhost/' })
  globals.window = dom
  globals.document = dom.document
  // hono's attribute layer checks `el instanceof SVGElement` once any file
  // has drawn an icon — the class must exist on globalThis for our renders.
  globals.SVGElement = dom.SVGElement
  globals.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    nextFrameId += 1
    frames.push({ id: nextFrameId, callback: cb })
    return nextFrameId
  }) as unknown as typeof requestAnimationFrame
  globals.cancelAnimationFrame = ((id: number) => { frames = frames.filter((f) => f.id !== id) }) as unknown as typeof cancelAnimationFrame
})

afterAll(() => {
  globals.window = prev.window
  globals.document = prev.document
  // Absent before means absent after — assigning undefined back leaves the
  // key present and the next file's `instanceof SVGElement` dies on it.
  if (prev.svg === undefined) delete globals.SVGElement
  else globals.SVGElement = prev.svg
  globals.requestAnimationFrame = prev.raf
  globals.cancelAnimationFrame = prev.caf
  globals.IntersectionObserver = prev.io
  ;(Capacitor as unknown as Record<string, unknown>).getPlatform = prev.getPlatform
})

afterEach(() => {
  cacheFillRegistry.reset()
  dom.document.body.innerHTML = ''
})

const images = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    id: `photo-${index}`,
    filename: `photo-${index}.jpg`,
    src: `https://cdn.example/photo-${index}.jpg`,
    width: index % 2 === 0 ? 1200 : 800,
    height: index % 2 === 0 ? 800 : 1200,
    alt: `Photograph ${index + 1}`,
    placeholder: '',
  }))

type RecordedLoader = {
  cells: LibraryMediaCell[]
  releases: number
  loader: { acquire(cell: LibraryMediaCell): Promise<LibraryMediaLease>; invalidate(id: string): void; release(): void }
}
const recordedLoader = (): RecordedLoader => {
  const recorded: RecordedLoader = {
    cells: [],
    releases: 0,
    loader: {
      acquire: async (cell: LibraryMediaCell) => {
        recorded.cells.push(cell)
        return {
          src: cell.remote,
          kind: cell.remote ? 'remote' : 'none',
          release: () => { recorded.releases += 1 },
        }
      },
      invalidate: () => {},
      release: () => {},
    },
  }
  return recorded
}

test('paper and motif are stable independent draws', () => {
  const a = 'offline-gallery:v1:0000000100000007'
  const b = 'offline-gallery:v1:0000000200000007'
  const c = 'offline-gallery:v1:0000000100000008'
  expect(coverPaper(a)).not.toBe(coverPaper(b))
  expect(coverPaper(a)).toBe(coverPaper(c))
  expect(coverDrawing(a)).toBe(coverDrawing(b))
  expect(coverDrawing(a)).not.toBe(coverDrawing(c))
})

test('unavailable encrypted covers draw a stable borderless motif without a visible error label', async () => {
  const host = dom.document.createElement('div') as unknown as HTMLElement
  dom.document.body.appendChild(host as never)
  const recorded = recordedLoader()
  const media = { kind: 'encrypted', provider: 'mega', sourceKind: 'folder', sourceId: 'folder', nodeId: 'photo' } as const
  const id = 'offline-gallery:v1:00000007'
  const image = { ...images(1)[0], src: '', media }
  try {
    render(<LibraryCover galleryId={id} images={[image]} loader={recorded.loader as never} title="Album" onOpen={() => {}} />, host)
    await settle()
    await settle()
    expect(host.querySelector('.native-doodle-cover svg')?.getAttribute('aria-hidden')).toBe('true')
    expect(host.querySelector('.native-doodle-cover path')?.getAttribute('d')).toBe(coverDrawing(id).paths[0])
    expect(coverDrawing(id).id).not.toBe(coverDrawing('offline-gallery:v1:00000008').id)
    expect(host.textContent).not.toContain('Preview unavailable')
    expect(host.querySelector('.native-cover-note')).toBeNull()
    expect(recorded.cells.every(cell => cell.remote === undefined)).toBe(true)
  } finally { render(null, host); host.remove() }
})

const mount = async (options: {
  count?: number
  onOpen?: (index: number) => void
  loader?: RecordedLoader['loader']
  placeholder?: string
  preview?: boolean
  viewport?: { width: number; height: number; scrollLeft?: number }
} = {}) => {
  const recorded = recordedLoader()
  const opened: number[] = []
  const container = dom.document.createElement('div')
  dom.document.body.appendChild(container)
  const frames = images(options.count ?? 3)
  if (options.placeholder !== undefined && frames[0]) frames[0].placeholder = options.placeholder
  render(
    <LibraryRail
      galleryId="g-1"
      images={frames}
      loader={(options.loader ?? recorded.loader) as never}
      title="Kashmir"
      onOpen={options.onOpen ?? ((index) => opened.push(index))}
      preview={options.preview}
    />,
    container as unknown as HTMLElement,
  )
  if (options.viewport) {
    const rail = container.querySelector('.lib-rail') as unknown as HTMLElement
    Object.defineProperty(rail, 'clientWidth', { configurable: true, value: options.viewport.width })
    Object.defineProperty(rail, 'clientHeight', { configurable: true, value: options.viewport.height })
    rail.scrollLeft = options.viewport.scrollLeft ?? 0
  }
  await settle()
  return { container: container as unknown as HTMLElement, recorded, opened }
}

const pointer = (type: string, init: { clientX?: number; pointerId?: number; button?: number; bubbles?: boolean } = {}) =>
  new dom.Event(type, { bubbles: init.bubbles ?? true }) as unknown as PointerEvent & { clientX: number }
const withX = (event: Event, x: number) => Object.assign(event, { clientX: x, button: 0, pointerId: 1, pointerType: 'mouse' })

describe('LibraryRail', () => {
  test('every photograph rides the rail at its own aspect ratio', async () => {
    const { container, recorded } = await mount({ count: 3 })
    const cells = [...container.querySelectorAll('.lib-th')]
    expect(cells).toHaveLength(3)
    expect((cells[0] as unknown as HTMLElement).style.getPropertyValue('--ar')).toBe('1200 / 800')
    expect((cells[1] as unknown as HTMLElement).style.getPropertyValue('--ar')).toBe('800 / 1200')
    // Without an observer the fallback lets every cell acquire — the
    // loader's own budgets still bound what is actually held.
    expect(recorded.cells).toHaveLength(3)
    // Each asks by the same key the vault write uses: id's thumbnail entry.
    expect(recorded.cells.map((cell) => cell.entryId)).toEqual([
      'thumb:photo-0', 'thumb:photo-1', 'thumb:photo-2',
    ])
    // Lazy covers are stamped for the exact source rendition they fetch, so
    // a later rendition upgrade cannot be hidden by an older cache hit.
    expect(recorded.cells[0]?.identity).toBe('src:https://cdn.example/photo-0.jpg\nrendition:https://cdn.example/photo-0.jpg')
    // The remote preview is what lands in the <img>.
    const imgs = [...container.querySelectorAll('.lib-th img')]
    expect((imgs[0] as unknown as HTMLImageElement).src).toBe('https://cdn.example/photo-0.jpg')
  })

  test('compact covers acquire only on screen and use decoded pixel budgets', async () => {
    let intersect: (visible: boolean) => void = () => {}
    const observerBefore = globals.IntersectionObserver
    const dpr = dom.devicePixelRatio
    globals.IntersectionObserver = class {
      constructor(callback: IntersectionObserverCallback) {
        intersect = (visible: boolean) => callback([{ isIntersecting: visible }] as IntersectionObserverEntry[], this as unknown as IntersectionObserver)
      }
      observe() {}
      disconnect() {}
    }
    Object.defineProperty(dom, 'devicePixelRatio', { configurable: true, value: 3 })
    const container = dom.document.createElement('div') as unknown as HTMLElement
    dom.document.body.appendChild(container as never)
    const recorded = recordedLoader()
    const opened: number[] = []
    try {
      render(<LibraryCover galleryId="g-1" images={images(3)} loader={recorded.loader as never} title="Kashmir" onOpen={(index) => opened.push(index)} />, container)
      await settle()
      expect(recorded.cells).toHaveLength(0)
      intersect(true)
      await settle()
      expect(recorded.cells.map((cell) => cell.entryId)).toEqual(['thumb:photo-0'])
      const image = container.querySelector('img')!
      Object.defineProperties(image, { naturalWidth: { value: 170 }, naturalHeight: { value: 120 } })
      image.dispatchEvent(new dom.Event('load') as unknown as Event)
      await settle()
      const cover = container.querySelector<HTMLElement>('.native-library-cover')!
      expect(cover.style.maxWidth).toBe(`${170 / 3}px`)
      expect(cover.style.maxHeight).toBe('40px')
      // Decoding changes the pixel ceiling, not the reserved outer slot.
      expect(cover.style.aspectRatio).toBe('1200 / 800')
      container.querySelector<HTMLButtonElement>('[data-lib-cover]')!.click()
      await settle()
      expect(opened).toEqual([0])
      intersect(false)
      await settle()
      expect(recorded.releases).toBe(1)
      expect(container.querySelector('img')).toBeNull()
    } finally {
      render(null, container)
      globals.IntersectionObserver = observerBefore
      Object.defineProperty(dom, 'devicePixelRatio', { configurable: true, value: dpr })
    }
  })

  test('a 1,000-item rail mounts only the visible window', async () => {
    const { container, recorded } = await mount({ count: 1000, viewport: { width: 300, height: 200 } })
    const rail = container.querySelector('.lib-rail') as HTMLElement
    expect(rail.getAttribute('data-rail-total')).toBe('1000')
    expect(container.querySelectorAll('.lib-th').length).toBeLessThan(30)
    expect(recorded.cells.length).toBeLessThan(30)
    expect((container.querySelector('.lib-rail-spacer') as HTMLElement).style.width).not.toBe('300px')

    rail.scrollLeft = 50_000
    rail.dispatchEvent(new dom.Event('scroll', { bubbles: true }) as unknown as Event)
    await settle()
    expect(Number((container.querySelector('.lib-th') as HTMLElement).dataset.at)).toBeGreaterThan(0)
    expect(container.querySelectorAll('.lib-th').length).toBeLessThan(30)
  })

  test('the details preview mounts only the cells the frame can hold, and never pans', async () => {
    const { container, recorded } = await mount({ count: 40, preview: true, viewport: { width: 300, height: 200 } })
    const rail = container.querySelector('.lib-rail') as unknown as HTMLElement
    expect(rail.classList.contains('lib-rail--preview')).toBe(true)
    expect(rail.getAttribute('data-rail-preview')).not.toBeNull()
    // Nothing decoded yet — the window starts at 0 and reaches only the
    // lookahead the collapse-cap grants cells still waiting on bytes, not
    // the viewport-plus-one the scrollable rail mounts.
    expect(Number(rail.dataset.windowStart)).toBe(0)
    expect(Number(rail.dataset.windowEnd)).toBeLessThan(12)
    expect(container.querySelectorAll('.lib-th').length).toBeLessThan(12)
    expect(recorded.cells.length).toBeLessThan(12)

    // A mouse drag — the only gesture the pointer handlers serve — moves
    // nothing on a rail that cannot scroll.
    rail.dispatchEvent(withX(pointer('pointerdown'), 100))
    rail.dispatchEvent(withX(pointer('pointermove'), 10))
    rail.dispatchEvent(withX(pointer('pointerup'), 10))
    await settle()
    expect(rail.scrollLeft).toBe(0)
    expect(rail.classList.contains('lib-rail--dragging')).toBe(false)
  })

  test('a remote placeholder is never loaded as a CSS background', async () => {
    const placeholder = 'https://evil.test/tracker'
    const { container } = await mount({ count: 1, placeholder })
    const cell = container.querySelector<HTMLButtonElement>('.lib-th')!
    expect(cell.style.backgroundImage).toBe('')
  })

  test('a self-contained placeholder paints the cell until bytes land', async () => {
    const placeholder = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 1200 800'%3E%3Crect width='100%25' height='100%25' fill='%23111212'/%3E%3C/svg%3E"
    const { container } = await mount({ count: 3, placeholder })
    const cells = [...container.querySelectorAll<HTMLButtonElement>('.lib-th')]
    // The stored placeholder belongs to photo-0 alone — the other cells keep
    // their empty background.
    expect(cells[0]!.style.getPropertyValue('--ph')).toContain('data:image/svg+xml')
    expect(cells[1]!.style.getPropertyValue('--ph')).toBe('')
    expect(cells[2]!.style.getPropertyValue('--ph')).toBe('')
  })

  test('unloaded cells collapse to the cluster edge; a decode expands and reflows', async () => {
    const { container } = await mount({ count: 3, viewport: { width: 300, height: 200 } })
    const cells = () => [...container.querySelectorAll<HTMLButtonElement>('.lib-th')]
    // Nothing decoded: the strip is an empty cluster and every cell waits at
    // its edge, like the desktop strip's zero-width unloaded items.
    expect(cells().map((cell) => cell.style.width)).toEqual(['0px', '0px', '0px'])
    expect(cells().map((cell) => cell.style.left)).toEqual(['0px', '0px', '0px'])
    const first = cells()[0]!.querySelector('img')!
    Object.defineProperties(first, { naturalWidth: { value: 1200 }, naturalHeight: { value: 800 } })
    first.dispatchEvent(new dom.Event('load') as unknown as Event)
    await settle()
    // The decoded cell takes its aspect-true slot; the rest shift right by
    // exactly its width — the contiguous cluster the desktop shows.
    expect(cells()[0]!.style.width).toBe('300px')
    expect(cells()[1]!.style.left).toBe('300px')
    expect(cells()[2]!.style.left).toBe('300px')
    expect(cells()[2]!.style.width).toBe('0px')
  })

  test('a failed first batch resolves at manifest size so a later image can decode', async () => {
    const { container } = await mount({ count: 20, viewport: { width: 300, height: 200 } })
    const rail = container.querySelector('.lib-rail') as unknown as HTMLElement
    // Every mounted thumb fails — the cells resolve at manifest size, so the
    // strip's width and the window can move past the dead cluster.
    for (const img of container.querySelectorAll('img')) img.dispatchEvent(new dom.Event('error') as unknown as Event)
    await settle()
    rail.scrollLeft = 1400
    rail.dispatchEvent(new dom.Event('scroll') as unknown as Event)
    await settle()
    const at = [...container.querySelectorAll<HTMLButtonElement>('.lib-th')].map((cell) => Number(cell.dataset.at))
    expect(Math.max(...at)).toBeGreaterThan(7)
    // A later cell's successful decode still owns its honest bitmap size.
    const last = [...container.querySelectorAll<HTMLElement>('.lib-th img')].at(-1)!
    Object.defineProperties(last, { naturalWidth: { value: 1600 }, naturalHeight: { value: 800 } })
    last.dispatchEvent(new dom.Event('load') as unknown as Event)
    await settle()
    const decoded = last.closest('.lib-th') as HTMLElement
    expect(decoded.style.width).toBe('400px')
  })

  test('a thumb click opens its own index; rail background opens the first', async () => {
    const { container, opened } = await mount({ count: 3 })
    ;(container.querySelectorAll('.lib-th')[2] as unknown as HTMLElement).click()
    await settle()
    expect(opened).toEqual([2])
    ;(container.querySelector('.lib-rail') as unknown as HTMLElement).click()
    await settle()
    expect(opened).toEqual([2, 0])
  })

  test('a drag past 6px pans and suppresses the click; shorter travel still opens', async () => {
    const { container, opened } = await mount({ count: 3 })
    const rail = container.querySelector('.lib-rail') as unknown as HTMLElement

    // Short travel — an ordinary click still opens.
    rail.dispatchEvent(withX(pointer('pointerdown'), 100))
    rail.dispatchEvent(withX(pointer('pointermove'), 104))
    rail.dispatchEvent(withX(pointer('pointerup'), 104))
    ;(container.querySelectorAll('.lib-th')[0] as unknown as HTMLElement).click()
    await settle()
    expect(opened).toEqual([0])
    expect(rail.classList.contains('lib-rail--dragging')).toBe(false)

    // Real travel — the rail pans and the click it followed opens nothing.
    rail.dispatchEvent(withX(pointer('pointerdown'), 100))
    rail.dispatchEvent(withX(pointer('pointermove'), 90))
    rail.dispatchEvent(withX(pointer('pointerup'), 90))
    expect(rail.classList.contains('lib-rail--dragging')).toBe(false)
    expect(rail.scrollLeft).toBe(10)
    ;(container.querySelectorAll('.lib-th')[0] as unknown as HTMLElement).click()
    await settle()
    expect(opened).toEqual([0])

    // The click after that is free again.
    ;(container.querySelectorAll('.lib-th')[0] as unknown as HTMLElement).click()
    await settle()
    expect(opened).toEqual([0, 0])
  })

  test('mounted cells acquire media only while the rail is on the page', async () => {
    class StubObserver {
      static all: StubObserver[] = []
      readonly targets = new Set<unknown>()
      constructor(private readonly callback: IntersectionObserverCallback) {
        StubObserver.all.push(this)
      }
      observe(el: unknown) { this.targets.add(el) }
      unobserve(el: unknown) { this.targets.delete(el) }
      disconnect() { this.targets.clear() }
      takeRecords() { return [] }
      fire(visible: unknown[]) {
        const entries = [...this.targets].map((target) => ({
          target,
          isIntersecting: visible.includes(target),
        } as IntersectionObserverEntry))
        this.callback(entries, this as unknown as IntersectionObserver)
      }
    }
    StubObserver.all = []
    globals.IntersectionObserver = StubObserver as unknown as typeof IntersectionObserver
    const recorded = recordedLoader()
    const container = dom.document.createElement('div')
    dom.document.body.appendChild(container)
    render(<LibraryRail galleryId="g-1" images={images(3)} loader={recorded.loader as never} title="Kashmir" onOpen={() => {}} />, container as unknown as HTMLElement)
    await settle()

    const rail = (container as unknown as HTMLElement).querySelector('.lib-rail')
    const pageGate = StubObserver.all[0]
    expect(pageGate).toBeTruthy()
    expect(pageGate!.targets.has(rail)).toBe(true)
    expect(recorded.cells).toHaveLength(0)

    pageGate!.fire([rail])
    await settle()
    expect(recorded.cells.map((cell) => cell.entryId)).toEqual(['thumb:photo-0', 'thumb:photo-1', 'thumb:photo-2'])

    pageGate!.fire([])
    await settle()
    expect(recorded.releases).toBe(3)

    pageGate!.fire([rail])
    await settle()
    expect(recorded.cells.map((cell) => cell.entryId)).toEqual([
      'thumb:photo-0', 'thumb:photo-1', 'thumb:photo-2',
      'thumb:photo-0', 'thumb:photo-1', 'thumb:photo-2',
    ])
    delete globals.IntersectionObserver
  })

  test('a cache-fill arrival re-acquires its cell', async () => {
    const { recorded } = await mount({ count: 3 })
    const before = recorded.cells.length
    cacheFillRegistry.publish({ galleryId: 'g-1', item: { id: 'photo-1', entryId: 'thumb:photo-1', mimeType: 'image/jpeg', index: 1 } })
    await settle()
    expect(recorded.cells.length).toBe(before + 1)
    expect(recorded.cells[recorded.cells.length - 1].entryId).toBe('thumb:photo-1')
    // An arrival for another gallery asks nothing of this rail.
    cacheFillRegistry.publish({ galleryId: 'other', item: { id: 'photo-0', entryId: 'thumb:photo-0', mimeType: 'image/jpeg', index: 0 } })
    await settle()
    expect(recorded.cells.length).toBe(before + 1)
  })

  test('a pre-commit catalog refresh does not pull the fill meter backwards', async () => {
    const container = dom.document.createElement('div') as unknown as HTMLElement
    dom.document.body.appendChild(container as unknown as Parameters<typeof dom.document.body.appendChild>[0])
    const initial: OfflineGallerySummary = { status: 'cached', galleryId: 'g-1', owner: 'owner', slug: 'gallery', title: 'Gallery', images: 2 }
    let refresh: (summary: OfflineGallerySummary | undefined) => void = () => {}
    const Harness = () => {
      const [summary, setSummary] = useState<OfflineGallerySummary | undefined>(initial)
      refresh = setSummary
      return <LibraryDeviceStatus galleryId="g-1" imageCount={3} streamOnly={false} summary={summary} />
    }
    render(<Harness />, container)
    await settle()
    expect(container.textContent).toContain('Saving 2 of 3')
    cacheFillRegistry.publish({ galleryId: 'g-1', item: { id: 'photo-1', entryId: 'thumb:photo-1', mimeType: 'image/jpeg', index: 1 } })
    await settle()
    flushSync(() => refresh(undefined))
    await settle()
    expect(container.textContent).toContain('Saving 2 of 3')
  })

  test('an authoritative catalog removal resets the saved status', async () => {
    const container = dom.document.createElement('div') as unknown as HTMLElement
    dom.document.body.appendChild(container as unknown as Parameters<typeof dom.document.body.appendChild>[0])
    const initial: OfflineGallerySummary = { status: 'cached', galleryId: 'g-1', owner: 'owner', slug: 'gallery', title: 'Gallery', images: 1 }
    let refresh: (summary: OfflineGallerySummary | undefined) => void = () => {}
    const Harness = () => {
      const [summary, setSummary] = useState<OfflineGallerySummary | undefined>(initial)
      refresh = setSummary
      return <LibraryDeviceStatus galleryId="g-1" imageCount={1} streamOnly={false} summary={summary} />
    }
    render(<Harness />, container)
    await settle()
    expect(container.textContent).toContain('On this iPhone')
    flushSync(() => refresh(undefined))
    await settle()
    expect(container.textContent).not.toContain('On this iPhone')
  })

  test('a batched viewport exit-and-return still loads the rail', async () => {
    class StubObserver {
      static instances: StubObserver[] = []
      readonly targets = new Set<unknown>()
      constructor(private readonly callback: IntersectionObserverCallback) {
        StubObserver.instances.push(this)
      }
      observe(el: unknown) { this.targets.add(el) }
      unobserve(el: unknown) { this.targets.delete(el) }
      disconnect() { this.targets.clear() }
      takeRecords() { return [] }
      fireBatch(entries: Array<{ target: unknown; isIntersecting: boolean }>) {
        this.callback(entries as IntersectionObserverEntry[], this as unknown as IntersectionObserver)
      }
    }
    globals.IntersectionObserver = StubObserver as unknown as typeof IntersectionObserver
    const { container, recorded } = await mount({ count: 3 })
    const [gate] = StubObserver.instances
    const rail = container.querySelector('.lib-rail') as unknown

    gate.fireBatch([{ target: rail, isIntersecting: true }])
    await settle()
    const initial = recorded.cells.length
    expect(initial).toBeGreaterThan(0)

    gate.fireBatch([{ target: rail, isIntersecting: false }])
    await settle()
    expect(recorded.releases).toBe(initial)

    gate.fireBatch([
      { target: rail, isIntersecting: false },
      { target: rail, isIntersecting: true },
    ])
    await settle()
    expect(recorded.cells.length).toBeGreaterThan(initial)
    delete globals.IntersectionObserver
  })
})
