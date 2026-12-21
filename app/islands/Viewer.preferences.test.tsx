import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { Window } from 'happy-dom'
import { flushSync } from 'hono/jsx/dom'
import { unmountTracker } from '../../test/unmount'
import Viewer from './Viewer'
import { defaultGallerySettings } from '../lib/gallery-settings'
import type { GalleryMediaItem } from '../../packages/core/imagesource'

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

const slug = 'viewer-preferences'
const images: GalleryMediaItem[] = [{
  id: 'frame-1',
  filename: 'frame-1.jpg',
  src: 'https://example.test/frame-1.jpg',
  width: 1200,
  height: 800,
  alt: 'frame 1',
  c2pa: false,
  placeholder: 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==',
}]

const mountViewer = async (persistPreferences?: boolean) => {
  const root = dom.document.createElement('div')
  dom.document.body.appendChild(root)
  mounts.mount(
    <Viewer
      slug={slug}
      galleryTitle="Preferences"
      images={images}
      settings={defaultGallerySettings({ slug, title: 'Preferences', caption: '', date: '', images })}
      persistPreferences={persistPreferences}
    />,
    root as unknown as HTMLElement,
  )
  await settle()
  return root as unknown as HTMLElement
}

const openSettings = async (root: HTMLElement) => {
  root.querySelector<HTMLElement>('.m-chrome-pill[aria-label="Gallery Settings"]')!.click()
  await settle()
}

const chooseLayout = async (root: HTMLElement, label: string) => {
  const option = [...root.querySelectorAll<HTMLButtonElement>('[role="radio"]')]
    .find((button) => button.textContent?.trim() === label)
  expect(option).not.toBeNull()
  option!.click()
  await settle()
}

beforeAll(() => {
  previous = {
    window: globals.window,
    document: globals.document,
    SVGElement: globals.SVGElement,
    requestAnimationFrame: globals.requestAnimationFrame,
    cancelAnimationFrame: globals.cancelAnimationFrame,
    fetch: globals.fetch,
    localStorage: globals.localStorage,
  }
  dom = new Window({ url: `http://localhost/${slug}` })
  globals.window = dom
  globals.document = dom.document
  globals.SVGElement = dom.SVGElement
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
  globals.requestAnimationFrame = previous.requestAnimationFrame
  globals.cancelAnimationFrame = previous.cancelAnimationFrame
  globals.fetch = previous.fetch
  globals.localStorage = previous.localStorage
})

describe('viewer preference persistence', () => {
  beforeEach(() => {
    mounts.unmountAll()
    dom.document.body.innerHTML = ''
    dom.window.localStorage.clear()
    frames.clear()
  })

  test('the default web behavior still remembers a layout choice', async () => {
    const root = await mountViewer()
    await openSettings(root)
    await chooseLayout(root, 'Scroll')
    expect(dom.window.localStorage.getItem(`manorama:view:${slug}`)).toContain('"mode":"vertical"')
  })

  test('a host can make layout and canvas choices ephemeral for a read-only offline session', async () => {
    const root = await mountViewer(false)
    await openSettings(root)
    await chooseLayout(root, 'Scroll')
    const canvas = [...root.querySelectorAll<HTMLButtonElement>('[role="radio"]')]
      .find((button) => button.textContent?.trim() === 'Light')
    expect(canvas).not.toBeNull()
    canvas!.click()
    await settle()
    expect(dom.window.localStorage.getItem(`manorama:view:${slug}`)).toBeNull()
  })
})
