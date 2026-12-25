import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { Window } from 'happy-dom'
import { useState } from 'hono/jsx'
import { unmountTracker } from '../../test/unmount'
import { releaseAllOverlays } from '../../app/lib/overlay-stack'
import { OfflineLibrarySecurity, type OfflineSecurityOperations } from './OfflineLibrarySecurity'
import { OfflineLifecycleError } from '../lib/offline-lifecycle'
import type { OfflineSessionProof } from '../lib/offline-enrollment'
import type { DesktopSession } from '../lib/session'
import type { SavedRow } from '../lib/offline-library'

const globals = globalThis as Record<string, unknown>

type Frame = { id: number; callback: FrameRequestCallback }
let frames: Frame[] = []
let nextFrameId = 0
const runFrames = () => {
  const queued = frames
  frames = []
  for (const frame of queued) frame.callback(0)
}
const settle = async () => {
  for (let round = 0; round < 6; round += 1) {
    runFrames()
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

const mounts = unmountTracker()
let dom: Window
let previousWindow: unknown
let previousDocument: unknown
let previousGetComputedStyle: unknown
let previousHTMLElement: unknown
let previousMutationObserver: unknown
let previousSVGElement: unknown
let previousRAF: unknown
let previousCancelRAF: unknown

const proof: OfflineSessionProof = {
  account: 'account-1',
  ownerSlug: 'owner',
  origin: 'https://manorama.xyz',
  fingerprint: btoa(String.fromCharCode(...Array(32).fill(2))),
  iat: 100,
  exp: 1000,
}

const startSession: DesktopSession = { token: 'start-token', ownerSlug: 'owner', tier: 'pro' }
const freshSession: DesktopSession = { token: 'fresh-token', ownerSlug: 'owner', tier: 'pro' }

const cloudRow: SavedRow = {
  kind: 'cloud', account: 'account-1', id: 'gallery-1', sourceDigest: 'a'.repeat(64),
  hidden: false, owner: 'owner', slug: 'kashmir', title: 'Kashmir',
}
const localRow: SavedRow = {
  kind: 'local', account: 'account-1', id: 'local-1', sourceDigest: 'b'.repeat(64),
  hidden: false, title: 'Unmirrored folder',
}

type ChangeCall = { session: OfflineSessionProof; currentPassword: string; newPassword: string }
type ResetCall = { session: OfflineSessionProof; newPassword: string; rows: readonly SavedRow[] }
type BuildRowsInput = Parameters<OfflineSecurityOperations['buildRows']>[0]

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

const operations = (over: Partial<OfflineSecurityOperations> = {}) => {
  const calls = {
    changes: [] as ChangeCall[],
    resets: [] as ResetCall[],
    rowBuilds: [] as BuildRowsInput[],
    proofs: [] as string[],
    authentications: [] as { provider: string; signal: AbortSignal }[],
  }
  const behavior: OfflineSecurityOperations = {
    proveSession: async () => proof,
    buildRows: async () => ({ rows: [], exclusions: [], confirmations: [] }),
    changePassword: async () => ({ revision: 'slot-2' }),
    resetPassword: async () => ({ revision: 'slot-3', rows: 0 }),
    authenticate: async () => freshSession,
    ...over,
  }
  const ops: OfflineSecurityOperations & { calls: typeof calls } = {
    calls,
    proveSession: (apiBase, token, signal) => { calls.proofs.push(token); return behavior.proveSession(apiBase, token, signal) },
    buildRows: (input, signal) => { calls.rowBuilds.push(input); return behavior.buildRows(input, signal) },
    changePassword: (input) => { calls.changes.push(input); return behavior.changePassword(input) },
    resetPassword: (input) => { calls.resets.push(input); return behavior.resetPassword(input) },
    authenticate: (provider, apiBase, signal) => {
      calls.authentications.push({ provider, signal })
      return behavior.authenticate(provider, apiBase, signal)
    },
  }
  return ops
}

const mount = (
  ops: OfflineSecurityOperations,
  over: Partial<Parameters<typeof OfflineLibrarySecurity>[0]> = {},
) => {
  const changed: string[] = []
  const closed: boolean[] = []
  const container = dom.document.createElement('div') as unknown as HTMLElement
  dom.document.body.appendChild(container as unknown as Parameters<typeof dom.document.body.appendChild>[0])
  let rotateSession: (next: DesktopSession) => void = () => undefined
  const Harness = () => {
    const [live, setLive] = useState<DesktopSession>(startSession)
    rotateSession = setLive
    return <OfflineLibrarySecurity
      apiBase="https://manorama.xyz"
      session={live}
      expectedAccount="account-1"
      authorized={() => true}
      onClose={() => closed.push(true)}
      onChanged={(message) => changed.push(message)}
      operations={ops}
      {...over}
    />
  }
  mounts.mount(<Harness />, container)
  return { container, changed, closed, rotateSession: (next: DesktopSession) => rotateSession(next) }
}

const setInput = (input: HTMLInputElement, value: string) => {
  input.value = value
  input.dispatchEvent(new dom.window.Event('input', { bubbles: true }) as unknown as Event)
}

const submitForm = (container: HTMLElement) => {
  const form = container.querySelector('form')!
  form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }) as unknown as Event)
}

const buttonByText = (container: HTMLElement, text: string): HTMLButtonElement | null =>
  [...container.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent?.trim() === text) ?? null

const passwordInputs = (container: HTMLElement) =>
  [...container.querySelectorAll<HTMLInputElement>('.m-field input')]

/** The reset path up to the interactive ceremony: forgot, then the provider
 *  button. The deferred authenticate is returned so the test controls when —
 *  and whether — the browser round trip completes. */
const beginReset = async (container: HTMLElement) => {
  buttonByText(container, 'Forgot the current password?')!.click()
  await settle()
  buttonByText(container, 'Continue with Dropbox')!.click()
  await settle()
}

describe('OfflineLibrarySecurity', () => {
  beforeAll(() => {
    dom = new Window() as unknown as Window
    previousWindow = globals.window
    previousDocument = globals.document
    previousGetComputedStyle = globals.getComputedStyle
    previousHTMLElement = globals.HTMLElement
    previousMutationObserver = globals.MutationObserver
    previousSVGElement = globals.SVGElement
    previousRAF = globals.requestAnimationFrame
    previousCancelRAF = globals.cancelAnimationFrame
    globals.window = dom
    globals.document = dom.document
    globals.getComputedStyle = (element: Element) => dom.getComputedStyle(element as unknown as Parameters<typeof dom.getComputedStyle>[0])
    globals.HTMLElement = dom.HTMLElement
    globals.MutationObserver = dom.MutationObserver
    globals.SVGElement = dom.SVGElement
    globals.requestAnimationFrame = (callback: FrameRequestCallback) => {
      nextFrameId += 1
      frames.push({ id: nextFrameId, callback })
      return nextFrameId
    }
    globals.cancelAnimationFrame = (id: number) => {
      frames = frames.filter((frame) => frame.id !== id)
    }
  })

  afterAll(() => {
    globals.window = previousWindow
    globals.document = previousDocument
    globals.getComputedStyle = previousGetComputedStyle
    globals.HTMLElement = previousHTMLElement
    globals.MutationObserver = previousMutationObserver
    globals.SVGElement = previousSVGElement
    globals.requestAnimationFrame = previousRAF
    globals.cancelAnimationFrame = previousCancelRAF
  })

  afterEach(() => {
    mounts.unmountAll()
    releaseAllOverlays()
    frames = []
  })

  test('change validation happens before any verification or rotation work', async () => {
    const ops = operations()
    const { container } = mount(ops)
    await settle()
    const inputs = () => passwordInputs(container)
    expect(inputs()).toHaveLength(3)
    setInput(inputs()[1], 'short')
    setInput(inputs()[2], 'short')
    await settle()
    submitForm(container)
    await settle()
    expect(container.textContent).toContain('Enter the current Library password.')
    expect(ops.calls.changes).toHaveLength(0)

    setInput(inputs()[0], 'the current password')
    setInput(inputs()[1], 'a long enough new password')
    setInput(inputs()[2], 'a different long password')
    await settle()
    submitForm(container)
    await settle()
    expect(container.textContent).toContain('The repeated password does not match')
    expect(ops.calls.changes).toHaveLength(0)
  })

  test('a successful change re-proves the current token and rotates through one operation', async () => {
    const ops = operations()
    const { container, changed } = mount(ops)
    await settle()
    const inputs = () => passwordInputs(container)
    setInput(inputs()[0], 'the current password')
    setInput(inputs()[1], 'a long enough new password')
    setInput(inputs()[2], 'a long enough new password')
    await settle()
    submitForm(container)
    await settle()
    expect(ops.calls.proofs).toEqual(['start-token'])
    expect(ops.calls.changes).toHaveLength(1)
    expect(ops.calls.changes[0].session).toEqual(proof)
    expect(ops.calls.changes[0].currentPassword).toBe('the current password')
    expect(ops.calls.changes[0].newPassword).toBe('a long enough new password')
    expect(changed).toEqual(['The Library password was changed.'])
  })

  test('a change refuses a proof for a different account before any rotation', async () => {
    const ops = operations({ proveSession: async () => ({ ...proof, account: 'account-2' }) })
    const { container, changed } = mount(ops)
    await settle()
    const inputs = () => passwordInputs(container)
    setInput(inputs()[0], 'the current password')
    setInput(inputs()[1], 'a long enough new password')
    setInput(inputs()[2], 'a long enough new password')
    await settle()
    submitForm(container)
    await settle()
    expect(container.textContent).toContain('different account')
    expect(ops.calls.changes).toHaveLength(0)
    expect(changed).toHaveLength(0)
  })

  test('a wrong current password is associated with the current field and focus lands there', async () => {
    const ops = operations({
      changePassword: async () => { throw new OfflineLifecycleError('incorrect-password', 'Incorrect Library password') },
    })
    const { container, changed } = mount(ops)
    await settle()
    const inputs = () => passwordInputs(container)
    setInput(inputs()[0], 'the wrong password')
    setInput(inputs()[1], 'a long enough new password')
    setInput(inputs()[2], 'a long enough new password')
    await settle()
    submitForm(container)
    await settle()
    expect(container.textContent).toContain('The current Library password does not match.')
    expect(changed).toHaveLength(0)
    const currentInput = passwordInputs(container)[0]
    expect(currentInput.getAttribute('aria-invalid')).toBe('true')
    expect(dom.document.activeElement).toBe(currentInput)
  })

  test('a failed fresh verification stops before the rotation', async () => {
    const ops = operations({ proveSession: async () => null })
    const { container, changed } = mount(ops)
    await settle()
    const inputs = () => passwordInputs(container)
    setInput(inputs()[0], 'the current password')
    setInput(inputs()[1], 'a long enough new password')
    setInput(inputs()[2], 'a long enough new password')
    await settle()
    submitForm(container)
    await settle()
    expect(container.textContent).toContain('Your sign-in could not be verified')
    expect(ops.calls.changes).toHaveLength(0)
    expect(changed).toHaveLength(0)
  })

  test('the reset begins a proof-only provider ceremony and waits for it', async () => {
    const gate = deferred<DesktopSession>()
    const ops = operations({ authenticate: () => gate.promise })
    const { container } = mount(ops)
    await settle()
    await beginReset(container)
    expect(ops.calls.authentications).toHaveLength(1)
    expect(ops.calls.authentications[0].provider).toBe('dropbox')
    expect(container.textContent).toContain('Finish signing in in your browser')
  })

  test('a session refresh alone never opens the password step', async () => {
    const gate = deferred<DesktopSession>()
    const ops = operations({ authenticate: () => gate.promise })
    const { container, rotateSession } = mount(ops)
    await settle()
    await beginReset(container)
    expect(container.textContent).toContain('Finish signing in in your browser')
    // A deep-link re-authentication replacing the session object is not the
    // ceremony this sheet started — the password step stays closed.
    rotateSession({ token: 'refreshed-token', ownerSlug: 'owner', tier: 'pro' })
    await settle()
    expect(container.textContent).toContain('Finish signing in in your browser')
    expect(container.textContent).not.toContain('Choose the new Library password')
    expect(passwordInputs(container)).toHaveLength(0)
  })

  test('a completed same-account ceremony opens the password step of the reset', async () => {
    const gate = deferred<DesktopSession>()
    const ops = operations({ authenticate: () => gate.promise })
    const { container } = mount(ops)
    await settle()
    await beginReset(container)
    gate.resolve(freshSession)
    await settle()
    expect(container.textContent).toContain('Choose the new Library password')
    expect(passwordInputs(container).length).toBeGreaterThan(0)
    // The ceremony token was verified — as proof of control, nothing more.
    expect(ops.calls.proofs).toEqual(['fresh-token'])
  })

  test('a ceremony for a different account returns to the providers and never opens the password step', async () => {
    const gate = deferred<DesktopSession>()
    const ops = operations({
      authenticate: () => gate.promise,
      proveSession: async () => ({ ...proof, account: 'account-2' }),
    })
    const { container } = mount(ops)
    await settle()
    await beginReset(container)
    gate.resolve(freshSession)
    await settle()
    expect(container.textContent).toContain('different account')
    expect(container.textContent).not.toContain('Choose the new Library password')
    expect(buttonByText(container, 'Continue with Dropbox')).not.toBeNull()
  })

  test('Back during the pending sign-in aborts the ceremony and a late completion is ignored', async () => {
    const gate = deferred<DesktopSession>()
    const ops = operations({ authenticate: () => gate.promise })
    const { container } = mount(ops)
    await settle()
    await beginReset(container)
    const signal = ops.calls.authentications[0].signal
    expect(signal.aborted).toBe(false)
    buttonByText(container, 'Back')!.click()
    await settle()
    expect(signal.aborted).toBe(true)
    expect(container.textContent).not.toContain('Finish signing in in your browser')
    expect(buttonByText(container, 'Continue with Dropbox')).not.toBeNull()
    // The browser round trip completing after the abort entitles nothing.
    gate.resolve(freshSession)
    await settle()
    expect(container.textContent).not.toContain('Choose the new Library password')
    expect(ops.calls.proofs).toHaveLength(0)
  })

  test('a successful reset re-proves the current original token and rebuilds rows with it', async () => {
    const gate = deferred<DesktopSession>()
    const ops = operations({
      authenticate: () => gate.promise,
      buildRows: async () => ({ rows: [cloudRow], exclusions: [], confirmations: [] }),
      resetPassword: async () => ({ revision: 'slot-3', rows: 1 }),
    })
    const { container, changed } = mount(ops)
    await settle()
    await beginReset(container)
    gate.resolve(freshSession)
    await settle()
    const inputs = () => passwordInputs(container)
    setInput(inputs()[0], 'a long enough new password')
    setInput(inputs()[1], 'a long enough new password')
    await settle()
    submitForm(container)
    await settle()
    expect(ops.calls.resets).toHaveLength(1)
    expect(ops.calls.resets[0].session).toEqual(proof)
    expect(ops.calls.resets[0].rows).toEqual([cloudRow])
    // The commit proof and the row rebuild both used the original session
    // token — the proof-only ceremony token never replaces either.
    expect(ops.calls.rowBuilds).toHaveLength(1)
    expect(ops.calls.rowBuilds[0].token).toBe('start-token')
    expect(ops.calls.proofs).toEqual(['fresh-token', 'start-token'])
    expect(changed).toHaveLength(1)
    expect(changed[0]).toContain('reset')
  })

  test('a successful reset on a revoked grant says offline viewing is still turned off', async () => {
    const ops = operations({
      buildRows: async () => ({ rows: [cloudRow], exclusions: [], confirmations: [] }),
      resetPassword: async () => ({ revision: 'slot-3', rows: 1 }),
    })
    const { container, changed } = mount(ops, { grantState: 'revoked' })
    await settle()
    await beginReset(container)
    await settle()
    const inputs = passwordInputs(container)
    setInput(inputs[0], 'a long enough new password')
    setInput(inputs[1], 'a long enough new password')
    await settle()
    submitForm(container)
    await settle()
    expect(ops.calls.resets).toHaveLength(1)
    expect(changed[0]).toContain('Offline viewing is still turned off')
    expect(changed[0]).not.toContain('Offline viewing now covers')
  })

  test('snapshot repair explains why the reset proof is needed', async () => {
    const ops = operations()
    const { container } = mount(ops, { initialMode: 'reset', resetContext: 'snapshot-repair' })
    await settle()
    expect(container.textContent).toContain('cannot open the offline gallery list')
    expect(container.textContent).toContain('It may be missing or changed')
    expect(container.textContent).toContain('Rebuilding it requires a new Library password')
  })

  test('a rotated session token invalidates the entitlement before submit', async () => {
    const gate = deferred<DesktopSession>()
    const ops = operations({ authenticate: () => gate.promise })
    const { container, rotateSession } = mount(ops)
    await settle()
    await beginReset(container)
    gate.resolve(freshSession)
    await settle()
    expect(container.textContent).toContain('Choose the new Library password')
    rotateSession({ token: 'rotated-token', ownerSlug: 'owner', tier: 'pro' })
    await settle()
    const inputs = () => passwordInputs(container)
    setInput(inputs()[0], 'a long enough new password')
    setInput(inputs()[1], 'a long enough new password')
    await settle()
    submitForm(container)
    await settle()
    // The entitlement was bound to the original token: a rotation underneath
    // invalidates it before any verification, row or reset work — and the
    // sheet returns to the provider step with the way back in plain words.
    expect(container.textContent).toContain('The sign-in proof expired. Sign in again to reset the password.')
    expect(container.textContent).toContain('Continue with Dropbox')
    expect(ops.calls.resets).toHaveLength(0)
    expect(ops.calls.rowBuilds).toHaveLength(0)
    // The only proof on record is the ceremony's own verification of the
    // fresh token — the submit never reached its re-proof of the original.
    expect(ops.calls.proofs).toEqual(['fresh-token'])
  })

  test('losing authorization before submit runs no verification, no rows and no reset', async () => {
    const gate = deferred<DesktopSession>()
    const ops = operations({ authenticate: () => gate.promise })
    let live = true
    const { container } = mount(ops, { authorized: () => live })
    await settle()
    await beginReset(container)
    gate.resolve(freshSession)
    await settle()
    expect(container.textContent).toContain('Choose the new Library password')
    live = false
    const inputs = () => passwordInputs(container)
    setInput(inputs()[0], 'a long enough new password')
    setInput(inputs()[1], 'a long enough new password')
    await settle()
    submitForm(container)
    await settle()
    expect(ops.calls.resets).toHaveLength(0)
    expect(ops.calls.rowBuilds).toHaveLength(0)
    expect(ops.calls.proofs).toEqual(['fresh-token'])
    expect(container.textContent).toContain('locked')
  })

  test('an unproven local gallery binds only after explicit confirmation in the reset flow', async () => {
    const candidate = {
      id: 'local-1',
      title: 'Unmirrored folder',
      sourceKind: 'folder' as const,
      itemCount: 12,
      hidden: false,
      reason: 'mirror-absent' as const,
    }
    const gate = deferred<DesktopSession>()
    const ops = operations({
      authenticate: () => gate.promise,
      buildRows: async (input) => {
        if (!input.confirmation) return { rows: [], exclusions: [], confirmations: [candidate] }
        return { rows: [localRow], exclusions: [], confirmations: [] }
      },
      resetPassword: async () => ({ revision: 'slot-3', rows: 1 }),
    })
    const { container } = mount(ops)
    await settle()
    await beginReset(container)
    gate.resolve(freshSession)
    await settle()
    const inputs = () => passwordInputs(container)
    setInput(inputs()[0], 'a long enough new password')
    setInput(inputs()[1], 'a long enough new password')
    await settle()
    submitForm(container)
    await settle()
    expect(ops.calls.resets).toHaveLength(0)
    expect(container.textContent).toContain('Unmirrored folder')
    expect(container.textContent).not.toContain('/drop')
    const checkbox = container.querySelector<HTMLInputElement>('.offline-enrollment-choice input[type="checkbox"]')!
    checkbox.click()
    await settle()
    submitForm(container)
    await settle()
    expect(ops.calls.rowBuilds).toHaveLength(2)
    expect(ops.calls.resets).toHaveLength(1)
    expect(ops.calls.resets[0].rows).toEqual([localRow])
  })
})
