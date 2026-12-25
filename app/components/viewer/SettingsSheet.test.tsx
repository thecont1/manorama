import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { Window } from 'happy-dom'
import { flushSync } from 'hono/jsx/dom'
import { unmountTracker } from '../../../test/unmount'
import SettingsSheet from './SettingsSheet'
import { releaseAllOverlays } from '../../lib/overlay-stack'
import type { SettingsSheetProps } from './SettingsSheet'

/**
 * The Settings popover's two pages: the View page every role sees, and
 * the Gallery settings drill-in an owner gets through `galleryPanel`.
 * Escape and Back share one rule — inside the gallery page they step back
 * to the view page first, and only the view page closes the sheet.
 */

const globals = globalThis as Record<string, unknown>
let dom: Window
let prev: Record<string, unknown>

const base: SettingsSheetProps = {
  open: true,
  onClose: () => {},
  mode: 'strip',
  onMode: () => {},
  background: 'dark',
  onBackground: () => {},
  arrowsOn: true,
  onArrows: () => {},
  fullscreenAvailable: false,
  fullscreenActive: false,
  onFullscreen: () => {},
  showShortcuts: false,
  onOpenShortcuts: () => {},
}

/** Mounts the sheet into a detached container with the base props. */
const mounted = (overrides: Partial<SettingsSheetProps> = {}) => {
  const container = dom.document.createElement('div')
  dom.document.body.appendChild(container)
  /** Re-renders the mounted sheet with prop overrides. */
  const renderSheet = (props: Partial<SettingsSheetProps>) => {
    flushSync(() => {
      mounts.mount(<SettingsSheet {...base} {...overrides} {...props} />, container as unknown as HTMLElement)
    })
  }
  renderSheet({})
  return { root: container as unknown as HTMLElement, renderSheet }
}

// Mounts leave through the tracker: its drop removes the child via a
// flushed state update, so reconciliation runs effect cleanup — a root
// render(null) skips it exactly like wiping innerHTML does.
const mounts = unmountTracker()

/** The popover's sheet element. */
const sheet = (root: HTMLElement) => root.querySelector<HTMLElement>('.m-sheet')
/** One of the sheet's two pages — both stay mounted; `hidden` marks the inactive one. */
const page = (root: HTMLElement, name: 'view' | 'gallery') =>
  root.querySelector<HTMLElement>(`[data-settings-page="${name}"]`)
/** The action row whose text carries `label`. */
const row = (root: HTMLElement, label: string) =>
  [...root.querySelectorAll<HTMLElement>(`.m-actionrow`)].find((node) => node.textContent?.includes(label))
/** Lets hono's async effect re-arm settle between interactions. */
const settle = async () => { await new Promise((resolve) => setTimeout(resolve, 0)); flushSync(() => {}) }
/** Dispatches a real Escape at the document — the sheet's own path. */
const escape = () => dom.document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))

beforeAll(() => {
  prev = {
    window: globals.window, document: globals.document, fetch: globals.fetch,
  }
  dom = new Window({ url: 'http://localhost/thecontrarian/mixed' })
  globals.window = dom
  globals.document = dom.document
  // SVGElement, the rAF pair, HTMLElement and MutationObserver stay
  // installed after this file — see gallery-settings-order.test.tsx.
  globals.SVGElement = dom.SVGElement
  globals.HTMLElement = dom.HTMLElement
  globals.MutationObserver = dom.MutationObserver
  globals.requestAnimationFrame = ((cb: FrameRequestCallback) => { cb(0); return 1 }) as unknown as typeof requestAnimationFrame
  globals.cancelAnimationFrame = (() => {}) as unknown as typeof cancelAnimationFrame
  globals.fetch = (async () => new Response('{}', { status: 200 })) as unknown as typeof fetch
})

afterAll(() => {
  globals.window = prev.window
  globals.document = prev.document
  globals.fetch = prev.fetch
})

afterEach(() => {
  releaseAllOverlays()
  mounts.unmountAll()
  dom.document.body.innerHTML = ''
})

describe('the Settings popover pages', () => {
  test('book opt-in requires both a compatible host and Spread, and is labelled', () => {
    let enabled = false
    const { root, renderSheet } = mounted({ spreadAvailable: true })
    const toggle = () => [...root.querySelectorAll<HTMLButtonElement>('[role="switch"]')]
      .find(button => button.textContent?.includes('Spread in book pose'))
    expect(toggle()).toBeUndefined()
    const choose = (on: boolean) => { enabled = on }
    renderSheet({ spreadAvailable: false, onAutoSpreadInBookPose: choose })
    expect(toggle()).toBeUndefined()
    renderSheet({ onAutoSpreadInBookPose: choose })
    expect(toggle()?.getAttribute('aria-checked')).toBe('false')
    expect(root.ownerDocument.getElementById(toggle()!.getAttribute('aria-describedby')!)?.textContent).toContain('book fold')
    toggle()!.click()
    expect(enabled).toBe(true)
    renderSheet({ autoSpreadInBookPose: enabled, onAutoSpreadInBookPose: choose })
    expect(toggle()?.getAttribute('aria-checked')).toBe('true')
  })

  test('Spread is offered only where its two-pane layout is available', () => {
    const options = (root: HTMLElement) => [...root.querySelectorAll<HTMLElement>('[aria-label="Layout"] [role="radio"]')]
    const available = mounted({ mode: 'spread', spreadAvailable: true })
    expect(options(available.root).map((option) => option.textContent)).toEqual(['Strip', 'Scroll', 'One by one', 'Spread'])
    expect(options(available.root)[3].getAttribute('aria-checked')).toBe('true')

    const compact = mounted({ mode: 'strip', spreadAvailable: false })
    expect(options(compact.root).map((option) => option.textContent)).toEqual(['Strip', 'Scroll', 'One by one'])
  })

  test('a visitor sees the role actions and no Gallery settings row', () => {
    const { root } = mounted({
      actions: <button type="button" class="m-actionrow">Sign in</button>,
    })
    expect(sheet(root)?.textContent).toContain('Settings')
    expect(sheet(root)?.textContent).toContain('View')
    expect(sheet(root)?.textContent).toContain('Sign in')
    expect(row(root, 'More Settings')).toBeUndefined()
  })

  test('an owner drills into More Settings and Back returns to the view page', async () => {
    const { root } = mounted({
      quickPanel: <div class="m-owner-panel" data-testid="quick-panel">quick rows</div>,
      galleryPanel: <div class="m-owner-panel" data-testid="owner-panel">panel body</div>,
      galleryIntro: <div class="m-owner-panel-head">Mixed album</div>,
    })
    // The role slot is the quick rows plus the More Settings row — `actions`
    // would be ignored even if a caller passed both.
    expect(row(root, 'More Settings')).toBeTruthy()
    expect(root.querySelector('[data-testid="quick-panel"]')).not.toBeNull()

    flushSync(() => row(root, 'More Settings')?.click())
    await settle()
    expect(sheet(root)?.textContent).toContain('More Settings')
    expect(root.querySelector('[data-testid="owner-panel"]')).not.toBeNull()
    // The quick panel stays mounted under `hidden` — its in-flight
    // refresh survives the drill instead of being discarded.
    expect(page(root, 'view')?.hasAttribute('hidden')).toBe(true)
    expect(root.querySelector('[data-testid="quick-panel"]')).not.toBeNull()
    expect(root.querySelector('.m-owner-panel-head')?.textContent).toBe('Mixed album')
    // Focus moved to the gallery page heading.
    expect(dom.document.activeElement?.textContent).toBe('More Settings')

    // Back returns to the view page and focus returns to the row.
    const back = [...root.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === 'Gallery Settings')!
    flushSync(() => back.click())
    await settle()
    expect(page(root, 'view')?.hasAttribute('hidden')).toBe(false)
    expect(page(root, 'gallery')?.hasAttribute('hidden')).toBe(true)
    expect(root.querySelector('[data-testid="quick-panel"]')).not.toBeNull()
    expect(dom.document.activeElement?.closest('.m-actionrow')?.textContent).toContain('More Settings')
  })

  test('Escape inside the gallery page steps back before it closes the sheet', async () => {
    let closed = 0
    const { root } = mounted({
      onClose: () => { closed += 1 },
      galleryPanel: <div class="m-owner-panel">panel body</div>,
    })
    flushSync(() => row(root, 'More Settings')?.click())
    await settle()
    escape()
    await settle()
    // Still open — the gallery page consumed the Escape as a Back.
    expect(closed).toBe(0)
    expect(page(root, 'view')?.hasAttribute('hidden')).toBe(false)
    escape()
    await settle()
    expect(closed).toBe(1)
  })

  test('reopening always lands on the view page', async () => {
    const { root, renderSheet } = mounted({ galleryPanel: <div class="m-owner-panel">panel</div> })
    flushSync(() => row(root, 'More Settings')?.click())
    await settle()
    expect(root.querySelector('.m-owner-panel')).not.toBeNull()
    // Close and reopen the same mounted sheet — the drill-in is per-open.
    renderSheet({ open: false })
    await settle()
    renderSheet({ open: true })
    await settle()
    expect(page(root, 'gallery')?.hasAttribute('hidden')).toBe(true)
    expect(page(root, 'view')?.hasAttribute('hidden')).toBe(false)
  })

  test('the Keyboard shortcuts row appears only for a fine pointer and calls back', () => {
    let opened = 0
    const { root } = mounted({ showShortcuts: true, onOpenShortcuts: () => { opened += 1 } })
    const shortcuts = row(root, 'Keyboard shortcuts')
    expect(shortcuts).toBeTruthy()
    flushSync(() => shortcuts?.click())
    expect(opened).toBe(1)

    const { root: touch } = mounted({ showShortcuts: false, onOpenShortcuts: () => { opened += 1 } })
    expect(row(touch, 'Keyboard shortcuts')).toBeUndefined()
  })
})
