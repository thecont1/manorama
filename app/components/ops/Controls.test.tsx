import 'hono/jsx/dom'
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { Window } from 'happy-dom'
import { unmountTracker } from '../../../test/unmount'
import { releaseAllOverlays } from '../../lib/overlay-stack'
import { OpsControls } from './Controls'

const globals = globalThis as Record<string, unknown>
let dom: Window
let prev: Record<string, unknown>
let container: HTMLDivElement
const mounts = unmountTracker()

const settle = async () => { for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 0)) }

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
    fetch: globals.fetch,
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
  globals.fetch = prev.fetch
})

afterEach(() => {
  mounts.unmountAll()
  releaseAllOverlays()
  document.body.innerHTML = ''
  container = document.createElement('div')
  document.body.appendChild(container)
  globals.fetch = prev.fetch
})

describe('OpsControls mutation refresh failures', () => {
  test('a saved grant with a failed overview reload is not reported as a clean success', async () => {
    let overviewCalls = 0
    let changed = 0
    globals.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url === '/api/admin/overview') {
        overviewCalls += 1
        if (overviewCalls === 1) {
          return new Response(JSON.stringify({ users: { users: [] } }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        return new Response(JSON.stringify({ error: 'overview unavailable' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (url === '/api/admin/users/acct_new/master' && init?.method === 'PUT') {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response('unexpected request', { status: 500 })
    }) as typeof fetch

    mounts.mount(<OpsControls selfAccountId="acct_self" onChanged={() => { changed += 1 }} />, container)
    ;(container.querySelector('.ops-controls-bar') as HTMLButtonElement).click()
    await settle()
    expect(overviewCalls).toBe(1)

    expect(container.textContent).not.toContain('Suppress')
    const typeId = async (input: HTMLInputElement) => {
      input.value = 'acct_new'
      input.dispatchEvent(new (dom as unknown as { Event: typeof Event }).Event('input', { bubbles: true }))
      await settle()
    }
    await typeId(container.querySelector<HTMLInputElement>('[aria-label="Account ID for master grant"]')!)
    container.querySelector<HTMLButtonElement>('.ops-grant-row button')!.click()
    await settle()
    await typeId(document.querySelector<HTMLInputElement>('[aria-label="Type the account ID to confirm"]')!)
    const confirm = document.querySelector<HTMLButtonElement>('.ops-sheet-actions button:last-child')!
    expect(confirm.disabled).toBe(false)
    confirm.click()
    await settle()

    const status = container.querySelector('.ops-status')?.textContent ?? ''
    expect(status).toContain('The master grant was saved, but the refreshed controls could not be loaded')
    expect(status).not.toContain('Master access granted')
    expect(overviewCalls).toBe(2)
    // The mutation did happen, so the outer console still refreshes its own
    // metrics; only the stale controls list is not described as fresh.
    expect(changed).toBe(1)
  })
})
