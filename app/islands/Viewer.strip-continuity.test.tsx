import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { Window } from 'happy-dom'
import { createElement, useState } from 'hono/jsx'
import { flushSync } from 'hono/jsx/dom'
import { unmountTracker } from '../../test/unmount'
import Viewer from './Viewer'
import { defaultGallerySettings } from '../lib/gallery-settings'
import type { GalleryImage, GalleryMediaItem, VideoItem } from '../../packages/core/imagesource'

const globals = globalThis as Record<string, unknown>
let dom: Window
let prev: Record<string, unknown>
let prevNow: () => number

const STAGE_WIDTH = 390
const STAGE_HEIGHT = 664
const FRAME_WIDTH = 600
const MARGIN = 10
const END_CAP_WIDTH = 300
const COUNT = 5

interface Queryable {
  querySelector: (selector: string) => unknown
  querySelectorAll: (selector: string) => ArrayLike<unknown>
}
interface StubEl {
  dataset: { index?: string }
  style: { transform: string }
  textContent: string | null
  click: () => void
}

const armed = new Map<number, FrameRequestCallback>()
let nextFrameId = 1
let fakeNow = 0

const settle = async () => {
  await new Promise((resolve) => setTimeout(resolve, 0))
  flushSync(() => {})
}

const drainFrames = () => {
  const pending = [...armed.entries()]
  armed.clear()
  for (const [, callback] of pending) callback(fakeNow)
}

const tick = () => {
  fakeNow += 16
  drainFrames()
}

const photo = (id: string): GalleryImage => ({
  id,
  filename: `${id}.jpg`,
  src: `https://example.test/${id}.jpg`,
  width: 1200,
  height: 900,
  alt: `${id} test image`,
  c2pa: false,
  placeholder: 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==',
})

const video = (id: string): VideoItem => ({
  type: 'video', id, filename: `${id}.mp4`, src: `https://example.test/${id}.mp4`,
  mimeType: 'video/mp4', width: 1920, height: 1080,
  poster: { src: `https://example.test/${id}-poster.jpg`, width: 640, height: 360 },
  alt: id, c2pa: false, placeholder: '',
})

const fivePhotos: GalleryMediaItem[] = Array.from({ length: COUNT }, (_, i) => photo(`p${i}`))
const fourPhotosOneVideo: GalleryMediaItem[] = [...fivePhotos.slice(0, 4).map((item) => ({ ...item })), video('v4')]

const SLUG = 'strip-continuity'
const frameWidth = FRAME_WIDTH - MARGIN * 3
const offsetAt = (index: number) => index * frameWidth

const stampGeometry = (root: Queryable) => {
  const stage = root.querySelector('[data-stage]')
  expect(stage).not.toBeNull()
  Object.defineProperty(stage, 'clientWidth', { configurable: true, get: () => STAGE_WIDTH })
  Object.defineProperty(stage, 'clientHeight', { configurable: true, get: () => STAGE_HEIGHT })
  const track = root.querySelector('[data-track]')
  const cap = root.querySelector('[data-endcard]')
  expect(root.querySelector('[data-ad-frame], [data-ad-position]')).toBeNull()
  const frames = Array.from(root.querySelectorAll('.viewer-frame[data-index]')) as unknown as StubEl[]
  expect(frames.length).toBe(COUNT)
  if (cap) {
    Object.defineProperty(cap, 'offsetLeft', { configurable: true, get: () => COUNT * frameWidth + END_CAP_WIDTH / 2 })
    Object.defineProperty(cap, 'offsetWidth', { configurable: true, get: () => END_CAP_WIDTH })
  }
  for (const frame of frames) {
    // Live by dataset.index, not captured at stamp time: the swap
    // re-renders the composed list and hono reuses DOM nodes by
    // position, so a node stamped for one index may serve another.
    Object.defineProperty(frame, 'offsetLeft', { configurable: true, get: () => offsetAt(Number(frame.dataset.index) - 1) })
    Object.defineProperty(frame, 'offsetWidth', { configurable: true, get: () => frameWidth })
  }
  Object.defineProperty(track, 'scrollWidth', {
    configurable: true,
    get: () => COUNT * frameWidth + (cap ? END_CAP_WIDTH : 0),
  })
}

const mounts = unmountTracker()
const transformX = (root: Queryable) => {
  const track = root.querySelector('[data-track]') as unknown as { style?: { transform?: string } } | null
  const match = /translate3d\((-?[\d.]+)px/.exec(track?.style?.transform ?? '')
  return match ? parseFloat(match[1]) : null
}

beforeAll(() => {
  prev = {
    window: globals.window, document: globals.document,
    raf: globals.requestAnimationFrame, caf: globals.cancelAnimationFrame,
    svg: globals.SVGElement, fetch: globals.fetch, ls: globals.localStorage,
  }
  prevNow = performance.now.bind(performance)
  dom = new Window({ url: `http://localhost/${SLUG}` })
  globals.window = dom
  globals.document = dom.document
  globals.SVGElement = dom.SVGElement
  globals.localStorage = dom.localStorage
  globals.requestAnimationFrame = ((callback: FrameRequestCallback) => {
    const id = nextFrameId++
    armed.set(id, callback)
    return id
  }) as unknown as typeof requestAnimationFrame
  globals.cancelAnimationFrame = ((id: number) => {
    armed.delete(id)
  }) as unknown as typeof cancelAnimationFrame
  globals.fetch = (async () => new Response('{}', { status: 200 })) as unknown as typeof fetch
  ;(dom.window as unknown as { matchMedia: () => { matches: boolean } }).matchMedia = () => ({ matches: false })
  ;(dom.window as unknown as { devicePixelRatio: number }).devicePixelRatio = 1
  performance.now = () => fakeNow
})

afterAll(() => {
  mounts.unmountAll()
  performance.now = prevNow
  globals.window = prev.window
  globals.document = prev.document
  globals.SVGElement = prev.svg
  globals.requestAnimationFrame = prev.raf
  globals.cancelAnimationFrame = prev.caf
  globals.fetch = prev.fetch
  globals.localStorage = prev.ls
})

describe('uninterrupted strip navigation', () => {
  test('replacing the last photograph with a video preserves the current photograph and its offset', async () => {
    const root = dom.document.createElement('div')
    dom.document.body.appendChild(root)
    const q = root as unknown as Queryable

    let setImages: (next: GalleryMediaItem[]) => void = () => {}
    const Harness = () => {
      const [imgs, setImgs] = useState<GalleryMediaItem[]>(fivePhotos)
      setImages = setImgs
      return createElement(Viewer, {
        slug: SLUG,
        galleryTitle: 'Strip continuity',
        images: imgs,
        settings: defaultGallerySettings({ slug: SLUG, title: 'Strip continuity', caption: '', date: '', images: fivePhotos }),
      })
    }
    mounts.mount(createElement(Harness, null), root as unknown as HTMLElement)
    stampGeometry(q)
    // The extra harness layer defers the first settle a beat longer than
    // the direct mount — drain until the track carries a transform.
    for (let round = 0; round < 12 && transformX(q) === null; round += 1) {
      await settle()
      drainFrames()
    }
    await settle()
    dom.dispatchEvent(new dom.Event('resize'))
    drainFrames()
    await settle()
    drainFrames()
    await settle()
    expect(transformX(q)).toBe(0)

    // Page until the position report anchors photograph 2. (Page count
    // to index mapping is the viewer's own business — drive by the
    // reported anchor, not by arithmetic.)
    const arrowRight = () => dom.dispatchEvent(new dom.KeyboardEvent('keydown', { key: 'ArrowRight' }))
    const currentIndex = () => {
      const el = q.querySelector('.viewer-frame[aria-current="true"]') as unknown as StubEl | null
      return el ? Number(el.dataset.index) - 1 : -1
    }
    for (let page = 0; page < 6 && currentIndex() !== 2; page += 1) {
      arrowRight()
      await settle()
      for (let i = 0; i < 80; i += 1) tick()
      await settle()
    }
    expect(currentIndex()).toBe(2)

    const anchoredBefore = transformX(q)
    const ids = () => Array.from(q.querySelectorAll('[data-track] [data-index]'),
      node => (node as HTMLElement).dataset.imageId)
    expect(ids()).toEqual(fivePhotos.map(item => item.id))
    // A change after the current frame must not change its position.
    flushSync(() => setImages(fourPhotosOneVideo))
    await settle()
    for (let i = 0; i < 10; i += 1) tick()
    await settle()

    const current = q.querySelector('.viewer-frame[aria-current="true"]') as unknown as StubEl | null
    expect(current).not.toBeNull()
    expect(Number(current!.dataset.index) - 1).toBe(2)
    expect(transformX(q)).toBe(anchoredBefore)
    expect(ids()).toEqual(fourPhotosOneVideo.map(item => item.id))
    expect(q.querySelector('[data-ad-frame], [data-ad-position]')).toBeNull()
    expect(q.querySelectorAll('[data-endcard]')).toHaveLength(1)
  })
})
