import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { Window } from 'happy-dom'
import { readFileSync } from 'node:fs'

/** The hydrate guard's buffered-input regression: hono's DOM renderer binds
 *  listeners synchronously at render() but data-hono-live waits one frame,
 *  so a click landing in that frame reaches the real handler AND would be
 *  buffered for replay — a double-fire — unless the guard suppresses the
 *  original delivery when it buffers. */

const globals = globalThis as Record<string, unknown>
let dom: Window
let prev: Record<string, unknown>

beforeAll(() => {
  prev = {
    window: globals.window, document: globals.document,
    MouseEvent: globals.MouseEvent, WheelEvent: globals.WheelEvent, PointerEvent: globals.PointerEvent,
    getComputedStyle: globals.getComputedStyle, CustomEvent: globals.CustomEvent,
  }
  dom = new Window({ url: 'http://localhost/thecontrarian/mixed' })
  globals.window = dom
  globals.document = dom.document
  globals.MouseEvent = dom.MouseEvent
  globals.WheelEvent = dom.WheelEvent
  globals.PointerEvent = dom.PointerEvent
  globals.CustomEvent = dom.CustomEvent
  globals.getComputedStyle = dom.getComputedStyle.bind(dom)
  const source = readFileSync(new URL('../public/hydrate-guard.js', import.meta.url), 'utf8')
  // The guard is a bare IIFE written against window globals — evaluate it
  // once against the stubbed window, exactly as the browser would.
  new Function(source)()
})

afterAll(() => {
  for (const key of Object.keys(prev)) globals[key] = prev[key]
})

const island = (html: string) => {
  dom.document.body.innerHTML = html
  return dom.document.body.firstElementChild as unknown as HTMLElement
}

// happy-dom's dispatchEvent is typed against its own Event class; the
// structural cast keeps the test honest without fighting the type lattice.
type happydomTarget = { dispatchEvent: (event: object) => boolean }
const click = (el: Element) => {
  const event = new dom.MouseEvent('click', { bubbles: true, cancelable: true })
  ;(el as unknown as happydomTarget).dispatchEvent(event as unknown as object)
  return event
}

describe('the hydrate guard buffer', () => {
  test('a click buffered in the listener-bound gap fires its action exactly once after replay', () => {
    const host = island('<div component-name="/app/islands/Viewer.tsx"><button type="button" class="act">go</button></div>')
    const button = host.querySelector('button')!
    let fired = 0
    // The island's own listener — bound at render(), before the frame that
    // stamps data-hono-live. This is the gap the regression lives in.
    button.addEventListener('click', () => { fired += 1 })
    const original = click(button)
    // Suppressed at capture time: the real handler must not have run yet.
    expect(fired).toBe(0)
    expect(original.defaultPrevented).toBe(true)
    // Hydration completes — the stamp and the live event release the buffer.
    host.setAttribute('data-hono-live', '')
    ;(dom.window as unknown as happydomTarget).dispatchEvent(new dom.CustomEvent('hono:island-live', { detail: { island: host } }) as unknown as object)
    expect(fired).toBe(1)
  })

  test('an anchor click inside a cold island is neither buffered nor suppressed', () => {
    const host = island('<div component-name="/app/islands/Viewer.tsx"><a href="/x">go</a></div>')
    const anchor = host.querySelector('a')!
    let fired = 0
    anchor.addEventListener('click', () => { fired += 1 })
    const original = click(anchor)
    expect(fired).toBe(1)
    expect(original.defaultPrevented).toBe(false)
    host.setAttribute('data-hono-live', '')
    ;(dom.window as unknown as happydomTarget).dispatchEvent(new dom.CustomEvent('hono:island-live', { detail: { island: host } }) as unknown as object)
    expect(fired).toBe(1)
  })

  test('a live island receives clicks directly with nothing buffered', () => {
    const host = island('<div component-name="/app/islands/Viewer.tsx" data-hono-live><button type="button">go</button></div>')
    const button = host.querySelector('button')!
    let fired = 0
    button.addEventListener('click', () => { fired += 1 })
    const original = click(button)
    expect(fired).toBe(1)
    expect(original.defaultPrevented).toBe(false)
  })
})
