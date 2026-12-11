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
  test('places the first row across three columns in a ≤560px pane without changing DOM order', async () => {
    const { list } = await mountGrid([
      card('one', 1200, 800),
      card('two', 800, 1200),
      card('three', 1200, 1200),
      card('four', 1000, 1000),
    ])
    await measureAtWidth(list, 371)

    expect(list.dataset.masonry).toBe('on')
    expect(list.style.getPropertyValue('--native-library-cols')).toBe('3')
    const tiles = [...list.querySelectorAll<HTMLElement>('[data-tile]')]
    expect(tiles.slice(0, 3).map((tile) => tile.style.gridColumn)).toEqual(['1 / span 1', '2 / span 1', '3 / span 1'])
    expect(tiles.map((tile) => tile.dataset.tile)).toEqual(['one', 'two', 'three', 'four'])
    expect(tiles.every((tile) => tile.style.gridRow.includes('span'))).toBe(true)
  })

  test('a panorama spans every column while later tiles remain in feed order', async () => {
    const { list } = await mountGrid([
      card('portrait', 800, 1200),
      card('ordinary', 1200, 800),
      card('pano', 2400, 800),
      card('after', 1000, 1000),
    ])
    await measureAtWidth(list, 371)

    const pano = list.querySelector<HTMLElement>('[data-tile="pano"]')!
    expect(pano.style.gridColumn).toBe('1 / -1')
    expect(list.querySelector<HTMLElement>('[data-tile="after"]')?.style.gridRow).not.toBe('')
  })

  test('a feed break spans the grid without becoming a numbered gallery tile', async () => {
    const adBreak = (
      <li class="native-library-ad-break" data-library-ad-break="1" role="presentation">
        <aside class="native-account-ad"><span>Advertisement</span></aside>
      </li>
    )
    const { list } = await mountGrid([
      card('one', 1200, 800),
      card('two', 800, 1200),
      adBreak as ReturnType<typeof card>,
      card('three', 1200, 1200),
    ])
    await measureAtWidth(list, 371)

    const item = list.querySelector<HTMLElement>('.native-library-ad-break')!
    expect(item.style.gridColumn).toBe('1 / -1')
    expect(item.dataset.posinset).toBeUndefined()
    expect(item.getAttribute('aria-posinset')).toBeNull()
    const tiles = [...list.querySelectorAll<HTMLElement>('[data-tile]')]
    expect(tiles.map((tile) => tile.dataset.posinset)).toEqual(['1', '2', '3'])
    expect(tiles.map((tile) => tile.getAttribute('aria-setsize'))).toEqual(['3', '3', '3'])
    expect(tiles[2]?.style.gridRow).not.toBe('')
  })

  test('above 560px the hook clears masonry placement and leaves the CSS breakpoints in charge', async () => {
    const { list } = await mountGrid([card('one', 1200, 800), card('two', 800, 1200)])
    await measureAtWidth(list, 371)
    expect(list.dataset.masonry).toBe('on')
    await measureAtWidth(list, 700)

    expect(list.dataset.masonry).toBeUndefined()
    expect(list.style.getPropertyValue('--native-library-cols')).toBe('')
    for (const tile of list.querySelectorAll<HTMLElement>('[data-tile]')) {
      expect(tile.style.gridColumn).toBe('')
      expect(tile.style.gridRow).toBe('')
    }
  })
})
