import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { Window } from 'happy-dom'
import { flushSync } from 'hono/jsx/dom'
import { unmountTracker } from '../../test/unmount'
import Viewer from './Viewer'
import { defaultGallerySettings } from '../lib/gallery-settings'
import type { GalleryMediaItem } from '../../packages/core/imagesource'

/**
 * Mobile fullscreen entry.
 *
 * The curtain lift is the gallery-open gesture — the one moment a mobile
 * browser accepts an element fullscreen request without a second prompt.
 * Touch devices should open straight into the immersive stage; fine
 * pointers keep the manual toggle, and platforms without element
 * fullscreen (iPhone Safari) must entry cleanly regardless.
 */

const settle = async () => {
  await new Promise((resolve) => setTimeout(resolve, 0))
  flushSync(() => {})
}

const globals = globalThis as Record<string, unknown>
let dom: Window
let prev: Record<string, unknown>

const SLUG = 'mobile-fullscreen'
const images: GalleryMediaItem[] = [{
  id: 'frame-1',
  filename: 'frame-1.jpg',
  src: 'https://example.test/frame-1.jpg',
  width: 2267,
  height: 1700,
  alt: 'frame 1',
  c2pa: false,
  placeholder: 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==',
}]

const mounts = unmountTracker()

const curtainEl = () => {
  const curtain = dom.document.createElement('section')
  curtain.setAttribute('data-curtain', '')
  dom.document.body.appendChild(curtain)
  return curtain
}

const mountViewer = ({ allowFullscreen = true } = {}): HTMLElement => {
  const root = dom.document.createElement('div')
  dom.document.body.appendChild(root)
  mounts.mount(
    <Viewer
      slug={SLUG}
      galleryTitle="Fullscreen"
      images={images}
      allowFullscreen={allowFullscreen}
      settings={defaultGallerySettings({ slug: SLUG, title: 'Fullscreen', caption: '', date: '', images })}
    />,
    root as unknown as HTMLElement,
  )
  return root as unknown as HTMLElement
}

// The curtain handlers only read pointerId/clientX/clientY, so a
// duck-typed Event stands in for the PointerEvent happy-dom lacks.
const pointerEvent = (type: string, x: number, y: number): Event => {
  const event = new dom.window.Event(type, { bubbles: true }) as unknown as Record<string, unknown>
  event.pointerId = 1
  event.clientX = x
  event.clientY = y
  return event as unknown as Event
}

let fullscreenCalls: number
let fullscreenTargets: Element[]
let coarse = true
let capability = true

beforeAll(() => {
  prev = {
    window: globals.window, document: globals.document,
    raf: globals.requestAnimationFrame, caf: globals.cancelAnimationFrame,
    svg: globals.SVGElement, fetch: globals.fetch,
  }
  dom = new Window({ url: `http://localhost/${SLUG}` })
  globals.window = dom
  globals.document = dom.document
  globals.SVGElement = dom.SVGElement
  globals.requestAnimationFrame = ((cb: FrameRequestCallback) => { cb(0); return 1 }) as unknown as typeof requestAnimationFrame
  globals.cancelAnimationFrame = (() => {}) as unknown as typeof cancelAnimationFrame
  globals.fetch = (async () => new Response('{}', { status: 200 })) as unknown as typeof fetch
  ;(dom.window as unknown as { devicePixelRatio: number }).devicePixelRatio = 1
})

afterAll(() => {
  mounts.unmountAll()
  globals.window = prev.window
  globals.document = prev.document
  globals.SVGElement = prev.svg
  globals.requestAnimationFrame = prev.raf
  globals.cancelAnimationFrame = prev.caf
  globals.fetch = prev.fetch
})

describe('mobile fullscreen entry', () => {
  beforeEach(() => {
    mounts.unmountAll()
    dom.document.body.innerHTML = ''
    dom.document.body.classList.remove('gallery-entered')
    fullscreenCalls = 0
    fullscreenTargets = []
    coarse = true
    capability = true
    ;(dom.window as unknown as { matchMedia: (q: string) => { matches: boolean } }).matchMedia =
      (query: string) => ({ matches: query === '(pointer: coarse)' ? coarse : false })
    Object.defineProperty(dom.document, 'fullscreenEnabled', { configurable: true, get: () => capability })
    Object.defineProperty(dom.document, 'fullscreenElement', { configurable: true, get: () => null })
    const proto = (dom.window as unknown as { HTMLElement: { prototype: Record<string, unknown> } }).HTMLElement.prototype
    proto.requestFullscreen = function requestFullscreen(this: Element) {
      fullscreenCalls += 1
      fullscreenTargets.push(this)
      return Promise.resolve()
    }
  })

  test('a coarse-pointer curtain lift requests fullscreen on the whole viewer surface', async () => {
    const curtain = curtainEl()
    mountViewer()
    await settle()
    curtain.click()
    await settle()
    expect(curtain.classList.contains('fading')).toBe(true)
    expect(fullscreenCalls).toBe(1)
    // The target wraps stage, chrome, picker and sheets — never the
    // bare stage, which would leave every control behind in windowed
    // mode while the photographs go immersive.
    const target = fullscreenTargets[0]
    expect(target.classList.contains('viewer-fullscreen-root')).toBe(true)
    expect(target.contains(dom.document.querySelector('[data-stage]') as unknown as Node)).toBe(true)
    expect(target.contains(dom.document.querySelector('.m-chrome') as unknown as Node)).toBe(true)
  })

  test('a fine pointer keeps the manual toggle — no automatic request', async () => {
    coarse = false
    const curtain = curtainEl()
    mountViewer()
    await settle()
    curtain.click()
    await settle()
    expect(curtain.classList.contains('fading')).toBe(true)
    expect(fullscreenCalls).toBe(0)
  })

  test('an upward swipe release requests fullscreen even when the curtain already fades', async () => {
    const curtain = curtainEl()
    mountViewer()
    await settle()
    // The boot script — or an early touchmove — can start the dissolve
    // before the release lands; dismiss() then has nothing left to do.
    curtain.classList.add('fading')
    curtain.dispatchEvent(pointerEvent('pointerdown', 200, 300) as never)
    curtain.dispatchEvent(pointerEvent('pointerup', 200, 240) as never)
    await settle()
    expect(fullscreenCalls).toBe(1)
    expect(fullscreenTargets[0].classList.contains('viewer-fullscreen-root')).toBe(true)
  })

  test('a host with fullscreen disabled — native or desktop — never triggers a request', async () => {
    const curtain = curtainEl()
    mountViewer({ allowFullscreen: false })
    await settle()
    curtain.click()
    await settle()
    expect(curtain.classList.contains('fading')).toBe(true)
    expect(fullscreenCalls).toBe(0)
  })

  test('without element fullscreen — iPhone Safari — entry proceeds untouched', async () => {
    capability = false
    const curtain = curtainEl()
    mountViewer()
    await settle()
    curtain.click()
    await settle()
    expect(curtain.classList.contains('fading')).toBe(true)
    expect(fullscreenCalls).toBe(0)
  })
})
