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

const mountViewer = (): HTMLElement => {
  const root = dom.document.createElement('div')
  dom.document.body.appendChild(root)
  mounts.mount(
    <Viewer
      slug={SLUG}
      galleryTitle="Fullscreen"
      images={images}
      settings={defaultGallerySettings({ slug: SLUG, title: 'Fullscreen', caption: '', date: '', images })}
    />,
    root as unknown as HTMLElement,
  )
  return root as unknown as HTMLElement
}

let fullscreenCalls: number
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
    coarse = true
    capability = true
    ;(dom.window as unknown as { matchMedia: (q: string) => { matches: boolean } }).matchMedia =
      (query: string) => ({ matches: query === '(pointer: coarse)' ? coarse : false })
    Object.defineProperty(dom.document, 'fullscreenEnabled', { configurable: true, get: () => capability })
    Object.defineProperty(dom.document, 'fullscreenElement', { configurable: true, get: () => null })
    const proto = (dom.window as unknown as { HTMLElement: { prototype: Record<string, unknown> } }).HTMLElement.prototype
    proto.requestFullscreen = function requestFullscreen(this: Element) {
      fullscreenCalls += 1
      return Promise.resolve()
    }
  })

  test('a coarse-pointer curtain lift requests fullscreen on the stage', async () => {
    const curtain = curtainEl()
    mountViewer()
    await settle()
    curtain.click()
    await settle()
    expect(curtain.classList.contains('fading')).toBe(true)
    expect(fullscreenCalls).toBe(1)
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
