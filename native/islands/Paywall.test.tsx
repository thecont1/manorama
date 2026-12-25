import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { Window } from 'happy-dom'
import { unmountTracker } from '../../test/unmount'
import { overlayDepth } from '../../app/lib/overlay-stack'
import Paywall from './Paywall'
import type { RevenueCatBilling } from '../lib/billing'

/**
 * Minimal happy-dom mount — Paywall's only async boundary is the paywall
 * presentation on mount, so a few macrotask flushes settle it. Browser.open
 * falls back to window.open outside the Capacitor shell, so the test stubs
 * the window, same as native/lib/session.test.ts.
 */

const globals = globalThis as Record<string, unknown>
const mounts = unmountTracker()
let previousWindow: unknown
let previousDocument: unknown
let previousMutationObserver: unknown
let previousHTMLElement: unknown
let previousSVGElement: unknown
let previousAnimationFrame: unknown
let previousCancelAnimationFrame: unknown
let dom: Window

// hono/jsx/dom schedules effects through rAF; step the queue deliberately
// rather than sleeping through it.
type Frame = { id: number; callback: FrameRequestCallback }
let frames: Frame[] = []
let nextFrameId = 0
const runFrames = () => {
  const queued = frames
  frames = []
  for (const frame of queued) frame.callback(0)
}

beforeAll(() => {
  dom = new Window({ url: 'http://localhost/' })
  previousWindow = globals.window
  previousDocument = globals.document
  previousMutationObserver = globals.MutationObserver
  previousHTMLElement = globals.HTMLElement
  previousSVGElement = globals.SVGElement
  previousAnimationFrame = globals.requestAnimationFrame
  previousCancelAnimationFrame = globals.cancelAnimationFrame
  globals.window = dom
  globals.document = dom.document
  globals.MutationObserver = dom.MutationObserver
  // The sheet's overlay stack inerts siblings through instanceof checks.
  globals.HTMLElement = dom.HTMLElement
  // Sheet renders an <svg> close icon; hono's renderer instanceof-checks it.
  globals.SVGElement = dom.SVGElement
  globals.requestAnimationFrame = ((callback: FrameRequestCallback) => {
    nextFrameId += 1
    frames.push({ id: nextFrameId, callback })
    return nextFrameId
  }) as unknown as typeof requestAnimationFrame
  globals.cancelAnimationFrame = ((id: number) => {
    frames = frames.filter((frame) => frame.id !== id)
  }) as unknown as typeof cancelAnimationFrame
})

let initialDepth: number
beforeEach(() => { initialDepth = overlayDepth() })

afterEach(async () => {
  // Sheet releases its entry when its observer sees the host leave the DOM.
  mounts.unmountAll()
  dom.document.body.replaceChildren()
  await settle()
  expect(overlayDepth()).toBe(initialDepth)
})

afterAll(() => {
  globals.window = previousWindow
  globals.document = previousDocument
  globals.MutationObserver = previousMutationObserver
  globals.HTMLElement = previousHTMLElement
  globals.SVGElement = previousSVGElement
  globals.requestAnimationFrame = previousAnimationFrame
  globals.cancelAnimationFrame = previousCancelAnimationFrame
})

const settle = async () => {
  for (let round = 0; round < 8; round += 1) {
    runFrames()
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

const billing = {
  presentPaywallIfNeeded: async () => ({
    result: 'NOT_PRESENTED',
    state: { tier: 'free', isPro: false, customerInfo: {} },
  }),
  presentCustomerCenter: async () => ({ tier: 'free', isPro: false, customerInfo: {} }),
} as unknown as RevenueCatBilling

describe('paywall legal links', () => {
  test('Terms of Use and Privacy Policy open through the in-app browser', async () => {
    const opened: string[] = []
    dom.open = ((url: string) => {
      opened.push(url)
      return null
    }) as typeof dom.open
    const container = dom.document.createElement('div') as unknown as HTMLElement
    dom.document.body.appendChild(container as unknown as Parameters<typeof dom.document.body.appendChild>[0])
    mounts.mount(<Paywall billing={billing} onClose={() => {}} />, container)
    await settle()

    const terms = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Terms of Use')
    const privacy = [...container.querySelectorAll('button')].find((button) => button.textContent === 'Privacy Policy')
    expect(terms).toBeDefined()
    expect(privacy).toBeDefined()
    ;(terms as HTMLButtonElement).click()
    ;(privacy as HTMLButtonElement).click()
    await settle()

    // Guideline 3.1.2: the standard EULA and the privacy policy must be
    // reachable in-app wherever a subscription is offered.
    expect(opened).toEqual([
      'https://www.apple.com/legal/internet-services/itunes/dev/stdeula/',
      'https://manorama.xyz/privacy',
    ])
  })

  test('a subscriber gets a calm status, not the sales comparison (Lane D)', async () => {
    let presented = 0
    let manageOpened = 0
    const pro = {
      currentState: { tier: 'pro', isPro: true, customerInfo: {} },
      presentPaywallIfNeeded: async () => { presented += 1; return billing.presentPaywallIfNeeded() },
      presentCustomerCenter: async () => { manageOpened += 1; return { tier: 'pro', isPro: true, customerInfo: {} } },
    } as unknown as RevenueCatBilling
    const container = dom.document.createElement('div') as unknown as HTMLElement
    dom.document.body.appendChild(container as unknown as Parameters<typeof dom.document.body.appendChild>[0])
    mounts.mount(<Paywall billing={pro} onClose={() => {}} />, container)
    await settle()
    expect(container.innerHTML).toContain("You're subscribed.")
    expect(container.innerHTML).not.toContain('Galleries, cloud + local')
    expect(container.innerHTML).not.toContain('native-visionary-compare')
    // The primary action manages the live subscription through Customer
    // Center — re-presenting the paywall to a subscriber (present()) can
    // show no options for an active subscription. Select the SHEET FOOTER
    // button specifically: the quiet legal line carries its own
    // "Manage subscription" button, and clicking the first match in DOM
    // order could hit that one instead of the footer primary.
    const cta = container.querySelector('.m-sheet-foot button')
    expect(cta?.textContent).toBe('Manage subscription')
    ;(cta as HTMLButtonElement).click()
    await settle()
    expect(manageOpened).toBe(1)
    expect(presented).toBe(0)
    // The quiet line still carries manage + legal.
    expect(container.querySelector('.native-visionary-legal')?.textContent).toContain('Manage subscription')
    expect(container.querySelector('.native-visionary-legal')?.textContent).toContain('Terms of Use')
  })

  test('a free owner gets the short Free/Visionary comparison (Lane D)', async () => {
    const container = dom.document.createElement('div') as unknown as HTMLElement
    dom.document.body.appendChild(container as unknown as Parameters<typeof dom.document.body.appendChild>[0])
    mounts.mount(<Paywall billing={billing} onClose={() => {}} />, container)
    await settle()
    const table = container.querySelector('.native-visionary-compare')
    expect(table?.textContent).toContain('Free')
    expect(table?.textContent).toContain('Visionary')
    expect(table?.textContent).toContain('Galleries, cloud + local')
    expect(container.innerHTML).not.toContain("You're subscribed.")
    expect(container.querySelector('.native-visionary-legal')).not.toBeNull()
  })

  test('mounting never opens the store; only the explicit CTA does', async () => {
    let presented = 0
    let offerings = 0
    const client = {
      currentState: { tier: 'free', isPro: false, customerInfo: {} },
      offerings: async () => { offerings += 1; return { availablePackages: [{}] } },
      presentPaywallIfNeeded: async () => { presented += 1; return { result: 'NOT_PRESENTED', state: { tier: 'free', isPro: false, customerInfo: {} } } },
      presentCustomerCenter: async () => ({ tier: 'free', isPro: false, customerInfo: {} }),
    } as unknown as RevenueCatBilling
    const container = dom.document.createElement('div') as unknown as HTMLElement
    dom.document.body.appendChild(container as unknown as Parameters<typeof dom.document.body.appendChild>[0])
    mounts.mount(<Paywall billing={client} onClose={() => {}} />, container)
    await settle()

    // P9: Visionary is an introduction first — the store stays closed until
    // the explicit CTA is tapped.
    expect(presented).toBe(0)
    expect(offerings).toBe(0)
    const cta = [...container.querySelectorAll('button')].find((button) => button.textContent === 'See price in the App Store') as HTMLButtonElement
    expect(cta).toBeDefined()
    cta.click()
    await settle()
    expect(offerings).toBe(1)
    expect(presented).toBe(1)
    expect(container.innerHTML).toContain('You can review the options in the store whenever you are ready.')
  })
})
