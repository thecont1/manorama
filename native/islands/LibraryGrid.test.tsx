import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { Window } from 'happy-dom'
import { render } from 'hono/jsx/dom'
import { NativeLibraryGrid } from './LibraryGrid'

const globals = globalThis as Record<string, unknown>
let dom: Window
let previous: Record<string, unknown>

type Frame = { id: number; callback: FrameRequestCallback }
let frames: Frame[] = []
let nextFrameId = 0
const runFrames = () => {
  const queued = frames
  frames = []
  for (const frame of queued) frame.callback(0)
}
const settle = async () => {
  for (let index = 0; index < 6; index += 1) {
    runFrames()
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

type Observer = {
  callback: ResizeObserverCallback
  elements: Element[]
  fire(): void
  disconnect(): void
}
let observers: Observer[] = []

beforeAll(() => {
  previous = {
    window: globals.window,
    document: globals.document,
    HTMLElement: globals.HTMLElement,
    SVGElement: globals.SVGElement,
    ResizeObserver: globals.ResizeObserver,
    requestAnimationFrame: globals.requestAnimationFrame,
    cancelAnimationFrame: globals.cancelAnimationFrame,
  }
  dom = new Window({ width: 375, height: 812, url: 'http://localhost/' })
  globals.window = dom
  globals.document = dom.document
  globals.HTMLElement = dom.HTMLElement
  globals.SVGElement = dom.SVGElement
  globals.requestAnimationFrame = ((callback: FrameRequestCallback) => {
    nextFrameId += 1
    frames.push({ id: nextFrameId, callback })
    return nextFrameId
  }) as unknown as typeof requestAnimationFrame
  globals.cancelAnimationFrame = ((id: number) => {
    frames = frames.filter((frame) => frame.id !== id)
  }) as unknown as typeof cancelAnimationFrame
  globals.ResizeObserver = class {
    callback: ResizeObserverCallback
    elements: Element[] = []
    constructor(callback: ResizeObserverCallback) {
      this.callback = callback
      observers.push(this as unknown as Observer)
    }
    observe(element: Element) { this.elements.push(element) }
    unobserve() {}
    disconnect() {}
    fire() { this.callback([], this as unknown as ResizeObserver) }
  } as unknown as typeof ResizeObserver
})

afterAll(() => {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete globals[key]
    else globals[key] = value
  }
})

afterEach(() => {
  observers = []
  dom.document.body.innerHTML = ''
})

const card = (slug: string, width: number, height: number) => (
  <li data-tile={slug}>
    <article class="lib-card native-library-compact-card" data-cover-width={String(width)} data-cover-height={String(height)}>
      <div class="native-library-cover-slot"><button class="native-library-cover">cover</button></div>
      <div class="lib-card-head"><button class="lib-card-title">{slug}</button></div>
    </article>
  </li>
)

const mountGrid = async (tiles: ReturnType<typeof card>[]) => {
  const container = dom.document.createElement('div') as unknown as HTMLElement
  dom.document.body.appendChild(container as never)
  render(<NativeLibraryGrid>{tiles}</NativeLibraryGrid>, container)
  await settle()
  return { container, list: container.querySelector('ul') as HTMLUListElement }
}

const measureAtWidth = async (list: HTMLUListElement, width: number) => {
  Object.defineProperty(list, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({ width, height: 0, x: 0, y: 0, top: 0, left: 0, right: width, bottom: 0, toJSON: () => ({}) }),
  })
  const observer = observers.find((entry) => entry.elements.includes(list))
  observer?.fire()
  await settle()
}

describe('NativeLibraryGrid', () => {
  const boxes = (list: HTMLUListElement) => [...list.querySelectorAll<HTMLElement>('[data-tile]')].map((tile) => ({
    slug: tile.dataset.tile,
    x: parseFloat(tile.style.getPropertyValue('--wall-x')),
    y: parseFloat(tile.style.getPropertyValue('--wall-y')),
    width: parseFloat(tile.style.getPropertyValue('--wall-w')),
    height: parseFloat(tile.style.getPropertyValue('--wall-h')),
  }))

  test('hangs justified rows from manifest proportions and preserves feed order', async () => {
    const { list } = await mountGrid([
      card('one', 1200, 800),
      card('two', 800, 1200),
      card('three', 1200, 1200),
      card('four', 1000, 1000),
    ])
    // An unmeasured pane keeps the stylesheet's plain grid.
    expect(list.dataset.wall).toBeUndefined()
    await measureAtWidth(list, 371)

    expect(list.dataset.masonry).toBeUndefined()
    expect(list.classList.contains('native-library-grid')).toBe(true)
    expect(Number(list.dataset.wall)).toBeGreaterThan(0)
    const tiles = boxes(list)
    expect(tiles.map((tile) => tile.slug)).toEqual(['one', 'two', 'three', 'four'])
    expect(tiles[0].x).toBe(0)
    expect(tiles[0].y).toBe(0)
    expect(Math.abs(tiles[0].width / tiles[0].height - 1.5)).toBeLessThan(0.05)
    expect(Math.abs(tiles[1].width / tiles[1].height - (2 / 3))).toBeLessThan(0.05)
    expect(Math.abs(tiles[2].width / tiles[2].height - 1)).toBeLessThan(0.05)
    // Reading order is row-major: nothing later sits above anything earlier.
    for (let index = 1; index < tiles.length; index++) expect(tiles[index].y).toBeGreaterThanOrEqual(tiles[index - 1].y)
    const firstRow = tiles.filter((tile) => tile.y === 0)
    expect(Math.abs(firstRow.at(-1)!.x + firstRow.at(-1)!.width - 371)).toBeLessThan(0.5)
    const last = tiles.at(-1)!
    expect(Math.abs(parseFloat(list.style.getPropertyValue('--wall-height')) - (last.y + last.height))).toBeLessThan(0.05)
  })

  test('a panorama keeps its own proportions instead of a square slot', async () => {
    const { list } = await mountGrid([
      card('portrait', 800, 1200),
      card('ordinary', 1200, 800),
      card('pano', 2400, 800),
      card('after', 1000, 1000),
    ])
    await measureAtWidth(list, 371)

    const pano = boxes(list).find((tile) => tile.slug === 'pano')!
    expect(Math.abs(pano.width / pano.height - 3)).toBeLessThan(0.05)
    expect(list.querySelector<HTMLElement>('[data-tile="pano"]')!.style.gridColumn).toBe('')
    expect(list.querySelector<HTMLElement>('[data-tile="after"]')?.getAttribute('aria-posinset')).toBe('4')
  })


  test('every gallery has a consecutive accessible position', async () => {
    const { list } = await mountGrid([
      card('one', 1200, 800),
      card('two', 800, 1200),
      card('three', 1200, 1200),
    ])
    await measureAtWidth(list, 371)

    expect(list.children).toHaveLength(3)
    const tiles = [...list.querySelectorAll<HTMLElement>('[data-tile]')]
    expect(tiles.map((tile) => tile.dataset.posinset)).toEqual(['1', '2', '3'])
    expect(tiles.map((tile) => tile.getAttribute('aria-setsize'))).toEqual(['3', '3', '3'])
    expect(tiles[2]?.getAttribute('aria-posinset')).toBe('3')
  })

  test('resizing re-hangs the wall and an unmeasurable pane returns to the grid', async () => {
    const { list } = await mountGrid([card('one', 1200, 800), card('two', 800, 1200), card('three', 1200, 800)])
    await measureAtWidth(list, 371)
    expect(observers.some(entry => entry.elements.includes(list))).toBe(true)
    const narrow = boxes(list)
    await measureAtWidth(list, 900)
    const wide = boxes(list)

    expect(wide.map((tile) => tile.slug)).toEqual(narrow.map((tile) => tile.slug))
    expect(wide).not.toEqual(narrow)
    expect(new Set(wide.map((tile) => tile.y)).size).toBeLessThanOrEqual(new Set(narrow.map((tile) => tile.y)).size)
    expect(list.dataset.masonry).toBeUndefined()
    for (const tile of list.querySelectorAll<HTMLElement>('[data-tile]')) {
      expect(tile.style.gridColumn).toBe('')
      expect(tile.style.gridRow).toBe('')
    }

    await measureAtWidth(list, 0)
    expect(list.dataset.wall).toBeUndefined()
    expect(list.style.getPropertyValue('--wall-height')).toBe('')
  })
})
