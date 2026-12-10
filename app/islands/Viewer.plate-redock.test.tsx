import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { Window } from 'happy-dom'
import { createElement, Fragment, useState } from 'hono/jsx'
import { flushSync } from 'hono/jsx/dom'
import { unmountTracker } from '../../test/unmount'
import Viewer from './Viewer'
import { defaultGallerySettings } from '../lib/gallery-settings'
import { HOUSE_AD_FRAME, plateMediaPositionsFor } from '../../packages/core/adframe'
import type { GalleryImage, GalleryMediaItem, VideoItem } from '../../packages/core/imagesource'

/**
 * Plate PLACEMENT can change under a live strip without any count
 * changing: the UTC day seed rolls over at midnight, or same-length
 * image resolution re-derives the photo indexes (a video taking a slot).
 * The composed plate then sits elsewhere, shifting every later frame —
 * cached bounds and the current scroll offset describe the OLD layout.
 * The placement-change layout effect must dirty the bounds and re-dock
 * the anchored photograph, mirroring the plate-resolve re-dock.
 *
 * happy-dom has no layout, so geometry is stamped by hand with LIVE
 * getters over the current plate position: flipping the stamped layout
 * before the state update means the effect reads the NEW offsets, the
 * same values a browser would measure after reflow.
 */

const globals = globalThis as Record<string, unknown>
let dom: Window
let prev: Record<string, unknown>
let prevNow: () => number

const STAGE_WIDTH = 390
const STAGE_HEIGHT = 664
const FRAME_WIDTH = 600
const MARGIN = 10
const PLATE_WIDTH = 300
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
// Same length, one photograph fewer: the video takes the last slot, so
// the policy runs over 4 photographs and the plate lands at photo
// position 2 (the only slot in [2, 2]) regardless of seed.
const fourPhotosOneVideo: GalleryMediaItem[] = [...fivePhotos.slice(0, 4).map((item) => ({ ...item })), video('v4')]

// Pick a slug whose TODAY seed puts the 5-photograph plate at position
// 3 (after the anchor at 2), so the move to position 2 crosses the
// anchor and its offset genuinely changes by one plate width. The
// search is deterministic and unbounded (numbered candidates), so it
// always finds a slug satisfying the premise for today's UTC day —
// no silent fallback to a slug that would fail the premise checks.
const dayKey = new Date().toISOString().slice(0, 10)
const SLUG = ((): string => {
  for (let i = 0; ; i += 1) {
    const candidate = `plate-redock-${i}`
    if (plateMediaPositionsFor([0, 1, 2, 3, 4], `${candidate}:${dayKey}`)[0] === 3) return candidate
  }
})()
const FIRST_PLATE_POS = 3
const SECOND_PLATE_POS = 2

// The stamped layout the live getters read. Flipped BEFORE the images
// state update so layout effects measuring during that commit already
// see the new geometry — exactly what post-reflow reads would return.
let stampedPlatePos = FIRST_PLATE_POS
const frameWidth = FRAME_WIDTH - MARGIN * 3
const offsetAt = (index: number) => {
  let left = index * frameWidth
  if (index >= stampedPlatePos) left += PLATE_WIDTH
  return left
}

const stampGeometry = (root: Queryable) => {
  const stage = root.querySelector('[data-stage]')
  expect(stage).not.toBeNull()
  Object.defineProperty(stage, 'clientWidth', { configurable: true, get: () => STAGE_WIDTH })
  Object.defineProperty(stage, 'clientHeight', { configurable: true, get: () => STAGE_HEIGHT })
  const track = root.querySelector('[data-track]')
  const cap = root.querySelector('[data-endcard]')
  const plateEl = root.querySelector('[data-ad-frame]')
  expect(plateEl).not.toBeNull()
  Object.defineProperty(plateEl, 'offsetLeft', { configurable: true, get: () => offsetAt(stampedPlatePos) - PLATE_WIDTH })
  Object.defineProperty(plateEl, 'offsetWidth', { configurable: true, get: () => PLATE_WIDTH })
  const frames = Array.from(root.querySelectorAll('.viewer-frame[data-index]')) as unknown as StubEl[]
  expect(frames.length).toBe(COUNT)
  if (cap) {
    Object.defineProperty(cap, 'offsetLeft', { configurable: true, get: () => COUNT * frameWidth + PLATE_WIDTH + END_CAP_WIDTH / 2 })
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
    get: () => COUNT * frameWidth + PLATE_WIDTH + (cap ? END_CAP_WIDTH : 0),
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

describe('the plate-placement re-dock', () => {
  test('a placement move re-docks the anchored photograph under the new layout', async () => {
    stampedPlatePos = FIRST_PLATE_POS
    // Sanity on the premise: today’s seed really puts the plate at 3,
    // and the 4-photograph strip puts it at 2.
    expect(plateMediaPositionsFor([0, 1, 2, 3, 4], `${SLUG}:${dayKey}`)).toEqual([FIRST_PLATE_POS])
    expect(plateMediaPositionsFor([0, 1, 2, 3], `${SLUG}:${dayKey}`)).toEqual([SECOND_PLATE_POS])

    const root = dom.document.createElement('div')
    dom.document.body.appendChild(root)
    const q = root as unknown as Queryable

    let setImages: (next: GalleryMediaItem[]) => void = () => {}
    const Harness = () => {
      const [imgs, setImgs] = useState<GalleryMediaItem[]>(fivePhotos)
      setImages = setImgs
      return createElement(Viewer, {
        slug: SLUG,
        galleryTitle: 'Plate redock',
        images: imgs,
        plate: HOUSE_AD_FRAME,
        settings: defaultGallerySettings({ slug: SLUG, title: 'Plate redock', caption: '', date: '', images: fivePhotos }),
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

    // Anchored on photograph 2 (index) under the first layout: the
    // plate at position 3 does not shift it — 2 * 570.
    const anchoredBefore = offsetAt(2)

    // Same-length swap: a video takes the last slot. Flip the stamped
    // layout first (post-reflow truth), then update state — the
    // placement-change effect must re-dock photograph 2 at its NEW
    // offset (now behind the plate): 2 * 570 + 300. Without the
    // re-dock the strip would sit a plate-width short.
    stampedPlatePos = SECOND_PLATE_POS
    flushSync(() => setImages(fourPhotosOneVideo))
    await settle()
    for (let i = 0; i < 10; i += 1) tick()
    await settle()

    const current = q.querySelector('.viewer-frame[aria-current="true"]') as unknown as StubEl | null
    expect(current).not.toBeNull()
    expect(Number(current!.dataset.index) - 1).toBe(2)
    expect(Math.abs(transformX(q)! - -offsetAt(2))).toBeLessThan(0.001)
    expect(offsetAt(2)).toBe(anchoredBefore + PLATE_WIDTH)
  })
})
