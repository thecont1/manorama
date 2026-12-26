import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { Window } from 'happy-dom'
import { flushSync } from 'hono/jsx/dom'
import { unmountTracker } from '../../test/unmount'
import Viewer from './Viewer'
import { defaultGallerySettings } from '../lib/gallery-settings'
import type { GalleryMediaItem } from '../../packages/core/imagesource'

/**
 * The curtain's Library exit.
 *
 * A veil with nowhere to go is a dead end: a visitor who followed a link
 * and wants back had to enter the gallery first to find the chrome's
 * Library pill. While the curtain is down the viewer now mounts a clone
 * of the raised chrome's top bar — same pill, same 3s idle clock — that
 * wakes on pointer movement or focus and unmounts when the veil lifts.
 */

const settle = async () => {
  await new Promise((resolve) => setTimeout(resolve, 0))
  flushSync(() => {})
}

const globals = globalThis as Record<string, unknown>
let dom: Window
let prev: Record<string, unknown>

const SLUG = 'curtain-library'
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

const mountViewer = (props: {
  onReturnToGalleries?: () => void
  libraryHref?: string
  viewerRole?: 'owner' | 'member' | 'visitor'
  suspended?: boolean
  onStageGround?: (ground: 'light' | 'dark' | null) => void
}): HTMLElement => {
  const root = dom.document.createElement('div')
  dom.document.body.appendChild(root)
  mounts.mount(
    <Viewer
      slug={SLUG}
      galleryTitle="Curtain"
      images={images}
      settings={defaultGallerySettings({ slug: SLUG, title: 'Curtain', caption: '', date: '', images })}
      {...props}
    />,
    root as unknown as HTMLElement,
  )
  return root as unknown as HTMLElement
}

// Mounts leave through the tracker: its drop removes the child via a
// flushed state update, so reconciliation runs effect cleanup — a root
// render(null) skips it exactly like wiping innerHTML does.
const mounts = unmountTracker()

const curtainEl = () => {
  const curtain = dom.document.createElement('section')
  curtain.setAttribute('data-curtain', '')
  dom.document.body.appendChild(curtain)
  return curtain
}

const pointermove = () => dom.window.dispatchEvent(new dom.window.Event('pointermove'))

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
  ;(dom.window as unknown as { matchMedia: () => { matches: boolean } }).matchMedia = () => ({ matches: false })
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

describe('the curtain Library pill', () => {
  // Mounted viewers and curtains append to the shared body — clear the
  // field so selectors can never match a previous test's tree.
  beforeEach(() => {
    mounts.unmountAll()
    dom.document.body.innerHTML = ''
    dom.document.body.classList.remove('gallery-entered')
  })

  test('it stays tucked until a pointer moves, then wakes like the raised chrome', async () => {
    curtainEl()
    const root = mountViewer({ onReturnToGalleries: () => {} })
    await settle()

    const bar = root.querySelector<HTMLElement>('[data-veil-chrome]')!
    expect(bar).not.toBeNull()
    expect(bar.classList.contains('is-visible')).toBe(false)
    expect(bar.getAttribute('aria-hidden')).toBe('true')

    pointermove()
    await settle()
    expect(bar.classList.contains('is-visible')).toBe(true)
    expect(bar.hasAttribute('aria-hidden')).toBe(false)
  })

  test('a desktop pill calls back instead of dismissing the curtain', async () => {
    const curtain = curtainEl()
    let returned = 0
    const root = mountViewer({ onReturnToGalleries: () => { returned += 1 } })
    pointermove()
    await settle()

    root.querySelector<HTMLElement>('[data-veil-chrome] [data-chrome-library]')!.click()
    await settle()
    expect(returned).toBe(1)
    expect(curtain.classList.contains('fading')).toBe(false)
    expect(curtain.hidden).not.toBe(true)
  })

  test('a web member gets the same Library href the raised chrome offers', async () => {
    curtainEl()
    const root = mountViewer({ libraryHref: '/thecontrarian', viewerRole: 'member' })
    await settle()
    const link = root.querySelector('a[data-chrome-library]')
    expect(link?.getAttribute('href')).toBe('/thecontrarian')
  })

  test('a visitor with no library gets no dead-end pill', async () => {
    curtainEl()
    const root = mountViewer({ libraryHref: '/thecontrarian', viewerRole: 'visitor' })
    pointermove()
    await settle()
    expect(root.querySelector('[data-veil-chrome]')).toBeNull()
  })

  test('a curtain already dissolving keeps the pill tucked away', async () => {
    const curtain = curtainEl()
    const root = mountViewer({ onReturnToGalleries: () => {} })
    await settle()
    curtain.classList.add('fading')
    pointermove()
    await settle()
    const bar = root.querySelector<HTMLElement>('[data-veil-chrome]')!
    expect(bar.classList.contains('is-visible')).toBe(false)
  })

  test('an entered gallery never renders the curtain chrome', async () => {
    // No curtain at all — the viewer counts the veil as already lifted.
    const root = mountViewer({ onReturnToGalleries: () => {} })
    pointermove()
    await settle()
    expect(root.querySelector('[data-veil-chrome]')).toBeNull()
  })

  test('the ground reported to the host is dark under the veil and the canvas once it lifts', async () => {
    const storage = globals.localStorage
    globals.localStorage = dom.localStorage
    dom.localStorage.setItem(`manorama:view:${SLUG}`, JSON.stringify({ background: 'light' }))
    const veiled: (string | null)[] = []
    curtainEl()
    mountViewer({ onStageGround: (ground) => { veiled.push(ground) } })
    await settle()
    expect(veiled.at(-1)).toBe('dark')
    mounts.unmountAll()
    expect(veiled.at(-1)).toBeNull()

    dom.document.body.innerHTML = ''
    const entered: (string | null)[] = []
    mountViewer({ onStageGround: (ground) => { entered.push(ground) } })
    await settle()
    expect(entered.at(-1)).toBe('light')
    dom.localStorage.clear()
    globals.localStorage = storage
  })

  test('a curtain hidden before hydration counts as gallery entry', async () => {
    // curtain-boot finishes a pre-hydration tap before the island exists;
    // the mounting viewer must adopt that entry rather than reviving the veil.
    const curtain = curtainEl()
    curtain.hidden = true
    const root = mountViewer({ onReturnToGalleries: () => {} })
    await settle()
    expect(root.querySelector('[data-veil-chrome]')).toBeNull()
  })

  test('a curtain fading before hydration finishes as gallery entry', async () => {
    const curtain = curtainEl()
    curtain.classList.add('fading')
    const root = mountViewer({ onReturnToGalleries: () => {} })
    await settle()
    expect(curtain.hidden).toBe(true)
    expect(root.querySelector('[data-veil-chrome]')).toBeNull()
  })

  test('a boot-handed dismissal enters the gallery instead of stranding the veil', async () => {
    // The swipe that straddles hydration: boot completes it and hands the
    // dismissal over through manorama:curtain-dismiss. The island must run
    // its own entry — without it the veil hides while the viewer state
    // never enters, and the curtain chrome hangs around forever.
    const curtain = curtainEl()
    const root = mountViewer({ onReturnToGalleries: () => {} })
    pointermove()
    await settle()
    expect(root.querySelector('[data-veil-chrome]')).not.toBeNull()

    curtain.dispatchEvent(new dom.window.CustomEvent('manorama:curtain-dismiss'))
    await settle()
    expect(curtain.classList.contains('fading')).toBe(true)

    const fadeEnd = new dom.window.Event('transitionend')
    Object.defineProperty(fadeEnd, 'propertyName', { value: 'opacity' })
    curtain.dispatchEvent(fadeEnd)
    await settle()
    expect(curtain.hidden).toBe(true)
    expect(root.querySelector('[data-veil-chrome]')).toBeNull()
  })
})
