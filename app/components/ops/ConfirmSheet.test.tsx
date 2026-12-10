import 'hono/jsx/dom'
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { Window } from 'happy-dom'
import { useState } from 'hono/jsx'
import { unmountTracker } from '../../../test/unmount'
import { overlayDepth, pushOverlay, releaseAllOverlays } from '../../lib/overlay-stack'
import { OpsConfirmSheet } from './ConfirmSheet'

const globals = globalThis as Record<string, unknown>
let dom: Window
let prev: Record<string, unknown>
let container: HTMLDivElement
const mounts = unmountTracker()

const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0)) }
const escape = () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))

beforeAll(() => {
  prev = {
    window: globals.window,
    document: globals.document,
    KeyboardEvent: globals.KeyboardEvent,
    MouseEvent: globals.MouseEvent,
    HTMLElement: globals.HTMLElement,
    Element: globals.Element,
    MutationObserver: globals.MutationObserver,
    requestAnimationFrame: globals.requestAnimationFrame,
    cancelAnimationFrame: globals.cancelAnimationFrame,
  }
  dom = new Window({ url: 'http://localhost/opman' })
  globals.window = dom
  globals.document = dom.document
  globals.KeyboardEvent = dom.KeyboardEvent
  globals.MouseEvent = dom.MouseEvent
  globals.HTMLElement = dom.HTMLElement
  globals.Element = dom.Element
  globals.MutationObserver = dom.MutationObserver
  globals.requestAnimationFrame = (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0)
  globals.cancelAnimationFrame = (id: number) => clearTimeout(id)
  container = document.createElement('div')
  document.body.appendChild(container)
})

afterAll(() => {
  globals.window = prev.window
  globals.document = prev.document
  globals.KeyboardEvent = prev.KeyboardEvent
  globals.MouseEvent = prev.MouseEvent
  globals.HTMLElement = prev.HTMLElement
  globals.Element = prev.Element
  globals.MutationObserver = prev.MutationObserver
  globals.requestAnimationFrame = prev.requestAnimationFrame
  globals.cancelAnimationFrame = prev.cancelAnimationFrame
})

afterEach(() => {
  mounts.unmountAll()
  releaseAllOverlays()
  document.body.innerHTML = ''
  container = document.createElement('div')
  document.body.appendChild(container)
})

const sheetProps = {
  accountId: 'acct_confirm',
  displayName: 'Confirm Owner',
  action: 'delete' as const,
  busy: false,
  onConfirm: () => {},
}

describe('OpsConfirmSheet lifecycle', () => {
  test('opening focuses the input; Escape unmounts, drains the overlay, and restores focus', async () => {
    const Demo = () => {
      const [open, setOpen] = useState(false)
      return (
        <>
          <button id="confirm-opener" type="button" onClick={() => setOpen(true)}>Delete</button>
          {open ? <OpsConfirmSheet {...sheetProps} onCancel={() => setOpen(false)} /> : null}
        </>
      )
    }
    const baseDepth = overlayDepth()
    mounts.mount(<Demo />, container)
    const opener = container.querySelector<HTMLButtonElement>('#confirm-opener')!
    opener.focus()
    opener.click()
    await settle()

    const input = container.querySelector<HTMLInputElement>('.ops-sheet-input')
    expect(input).not.toBeNull()
    expect(document.activeElement).toBe(input)
    expect(overlayDepth()).toBe(baseDepth + 1)
    expect(container.querySelector('[role="alertdialog"]')).not.toBeNull()

    escape()
    await settle()
    expect(container.querySelector('[role="alertdialog"]')).toBeNull()
    expect(overlayDepth()).toBe(baseDepth)
    expect(document.activeElement).toBe(opener)
  })

  test('nested in a drawer, Escape closes only the confirm sheet', async () => {
    const outer = document.createElement('div')
    outer.className = 'drawer-host'
    document.body.appendChild(outer)
    let drawerEscapes = 0
    const releaseDrawer = pushOverlay({ host: outer, onEscape: () => { drawerEscapes += 1 } })
    const depthWithDrawer = overlayDepth()

    const Demo = () => {
      const [open, setOpen] = useState(true)
      return open ? <OpsConfirmSheet {...sheetProps} onCancel={() => setOpen(false)} /> : null
    }
    mounts.mount(<Demo />, container)
    await settle()
    expect(container.querySelector('[role="alertdialog"]')).not.toBeNull()
    expect(overlayDepth()).toBe(depthWithDrawer + 1)

    escape()
    await settle()
    expect(container.querySelector('[role="alertdialog"]')).toBeNull()
    expect(drawerEscapes).toBe(0)
    expect(overlayDepth()).toBe(depthWithDrawer)
    expect(outer.isConnected).toBe(true)

    releaseDrawer()
  })
})
