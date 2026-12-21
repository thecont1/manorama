import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { Window } from 'happy-dom'
import { unmountTracker } from '../../test/unmount'
import { releaseAllOverlays } from '../../app/lib/overlay-stack'
import { OfflineEnrollmentSheet, type OfflineEnrollmentOperations } from './OfflineEnrollment'
import type { EnrollOfflineLibraryInput, OfflineSessionProof } from '../lib/offline-enrollment'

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

const proof: OfflineSessionProof = {
  account: 'account-1',
  ownerSlug: 'owner',
  origin: 'https://manorama.xyz',
  fingerprint: btoa(String.fromCharCode(...Array(32).fill(2))),
  iat: 100,
  exp: 1000,
}

const tokenEndingAt = (exp: number) => {
  const encode = (value: unknown) => btoa(JSON.stringify(value)).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_')
  return [encode({ alg: 'HS256' }), encode({ sub: proof.account, iat: exp - 3600, exp }), 'a'.repeat(43)].join('.')
}

type EnrollmentCall = EnrollOfflineLibraryInput

const operations = (over: Partial<OfflineEnrollmentOperations> = {}) => ({
  checkStorage: async () => true,
  proveSession: async () => proof,
  buildRows: async () => ({ rows: [], exclusions: [] }),
  enroll: async () => ({ slot: 'slot', rows: 0 }),
  calls: {
    enrollments: [] as EnrollmentCall[],
    checks: 0,
  },
  ...over,
})

const mount = (ops: OfflineEnrollmentOperations, over: Partial<Parameters<typeof OfflineEnrollmentSheet>[0]> = {}) => {
  const enrolled: { slot: string; rows: number; exclusions: number }[] = []
  const container = dom.document.createElement('div') as unknown as HTMLElement
  dom.document.body.appendChild(container as unknown as Parameters<typeof dom.document.body.appendChild>[0])
  mounts.mount(<OfflineEnrollmentSheet
    apiBase="https://manorama.xyz"
    session={{ token: 'token', ownerSlug: 'owner', tier: 'pro' }}
    deviceKind="mac"
    legacyPasswordRequired={false}
    authorized={() => true}
    onClose={() => undefined}
    onEnrolled={(result) => enrolled.push(result)}
    operations={ops}
    {...over}
  />, container)
  return { container, enrolled }
}

const setInput = (input: HTMLInputElement, value: string) => {
  input.value = value
  input.dispatchEvent(new dom.Event('input', { bubbles: true }) as unknown as Event)
}
const submit = (container: HTMLElement) => {
  container.querySelector('form')!.dispatchEvent(new dom.Event('submit', { bubbles: true, cancelable: true }) as unknown as Event)
}
const passwordInputs = (container: HTMLElement) => [...container.querySelectorAll<HTMLInputElement>('.m-sheet input[type="password"]')]
const sheetButton = (container: HTMLElement, text: string) =>
  [...container.querySelectorAll<HTMLButtonElement>('.m-sheet button')].find((button) => button.textContent?.trim() === text)

beforeAll(() => {
  dom = new Window({ width: 1280, height: 840, url: 'http://localhost/' })
  previousWindow = globals.window
  previousDocument = globals.document
  previousGetComputedStyle = globals.getComputedStyle
  previousHTMLElement = globals.HTMLElement
  previousMutationObserver = globals.MutationObserver
  globals.window = dom
  globals.document = dom.document
  globals.getComputedStyle = dom.getComputedStyle.bind(dom)
  globals.SVGElement = dom.SVGElement
  globals.HTMLElement = dom.HTMLElement
  globals.MutationObserver = dom.MutationObserver
  globals.requestAnimationFrame = ((callback: FrameRequestCallback) => {
    nextFrameId += 1
    frames.push({ id: nextFrameId, callback })
    return nextFrameId
  }) as unknown as typeof requestAnimationFrame
  globals.cancelAnimationFrame = ((id: number) => {
    frames = frames.filter((frame) => frame.id !== id)
  }) as unknown as typeof cancelAnimationFrame
})

afterAll(() => {
  globals.window = previousWindow
  globals.document = previousDocument
  globals.getComputedStyle = previousGetComputedStyle
  globals.HTMLElement = previousHTMLElement
  globals.MutationObserver = previousMutationObserver
})

afterEach(() => {
  releaseAllOverlays()
  mounts.unmountAll()
  dom.document.body.innerHTML = ''
  frames = []
})

describe('OfflineEnrollmentSheet', () => {
  test('an unqualified credential store blocks the form before any password or enrollment write', async () => {
    let enrollments = 0
    const ops = operations({
      checkStorage: async () => false,
      enroll: async () => { enrollments += 1; return { slot: 'slot', rows: 0 } },
    })
    const { container } = mount(ops)
    await settle()
    expect(container.textContent).toContain('Offline viewing is not available on this device')
    expect(passwordInputs(container)).toHaveLength(0)
    expect(enrollments).toBe(0)
  })

  test('the password copy names when the current sign-in ends', async () => {
    const exp = Math.floor(Date.now() / 1000) + 1800
    const ops = operations()
    const { container } = mount(ops, { session: { token: tokenEndingAt(exp), ownerSlug: 'owner', tier: 'pro' } })
    await settle()
    const expected = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(exp * 1000))
    expect(container.textContent).toContain(`Offline viewing ends when this sign-in ends, on ${expected}`)
  })

  test('password policy and confirmation are enforced before verification or ownership network work', async () => {
    let proofs = 0
    let rows = 0
    const ops = operations({
      proveSession: async () => { proofs += 1; return proof },
      buildRows: async () => { rows += 1; return { rows: [], exclusions: [] } },
    })
    const { container } = mount(ops)
    await settle()
    const inputs = () => passwordInputs(container)
    setInput(inputs()[0]!, 'short')
    await settle()
    setInput(inputs()[1]!, 'short')
    await settle()
    submit(container)
    await settle()
    expect(container.textContent).toContain('Use at least 12 characters')
    expect(proofs).toBe(0)
    expect(rows).toBe(0)

    setInput(inputs()[0]!, 'correct horse battery')
    await settle()
    setInput(inputs()[1]!, 'correct horse staple')
    await settle()
    submit(container)
    await settle()
    expect(container.textContent).toContain('The repeated password does not match the Library password')
    expect(proofs).toBe(0)
    expect(rows).toBe(0)
  })

  test('editing the legacy password clears its validation error', async () => {
    const ops = operations()
    const { container } = mount(ops, { legacyPasswordRequired: true })
    await settle()
    submit(container)
    await settle()
    expect(container.querySelector('.m-error')?.textContent).toContain('current Hidden galleries password')
    const legacy = passwordInputs(container)[0]!
    expect(legacy.getAttribute('aria-invalid')).toBe('true')
    setInput(legacy, 'old hidden password')
    await settle()
    expect(container.querySelector('.m-error')).toBeNull()
    expect(passwordInputs(container)[0]!.getAttribute('aria-invalid')).toBeNull()
  })

  test('success passes fresh proof, ownership rows, legacy verification input and authorization through one commit', async () => {
    const enrollments: EnrollmentCall[] = []
    const row = {
      kind: 'cloud' as const,
      account: 'account-1',
      hidden: false,
      id: 'gallery-1',
      owner: 'owner',
      slug: 'mist',
      sourceDigest: 'a'.repeat(64),
      title: 'Mist',
    }
    const ops = operations({
      buildRows: async () => ({ rows: [row], exclusions: [] }),
      enroll: async (input) => { enrollments.push(input); return { slot: 'slot', rows: input.rows.length } },
    })
    const { container, enrolled } = mount(ops, { legacyPasswordRequired: true })
    await settle()
    const inputs = () => passwordInputs(container)
    setInput(inputs()[0]!, 'old hidden password')
    await settle()
    setInput(inputs()[1]!, 'correct horse battery')
    await settle()
    setInput(inputs()[2]!, 'correct horse battery')
    await settle()
    submit(container)
    await settle()
    await settle()

    expect(enrollments).toHaveLength(1)
    expect(enrollments[0]).toMatchObject({
      session: proof,
      password: 'correct horse battery',
      legacyPassword: 'old hidden password',
      rows: [row],
    })
    expect(enrolled).toEqual([{ slot: 'slot', rows: 1, exclusions: 0 }])
  })

  test('a validation error is associated with the repeat field and focus lands there', async () => {
    const ops = operations()
    const { container } = mount(ops)
    await settle()
    const inputs = () => passwordInputs(container)
    setInput(inputs()[0]!, 'correct horse battery')
    await settle()
    setInput(inputs()[1]!, 'correct horse staple')
    await settle()
    submit(container)
    await settle()

    const repeatInput = passwordInputs(container)[1]!
    const error = container.querySelector<HTMLElement>('.m-error')!
    expect(error.textContent).toContain('The repeated password does not match the Library password')
    expect(repeatInput.getAttribute('aria-invalid')).toBe('true')
    expect(repeatInput.getAttribute('aria-describedby')).toContain(error.id)
    expect(dom.document.activeElement).toBe(repeatInput)
  })

  test('the show-password control reveals every password entry without changing autofill semantics', async () => {
    const ops = operations()
    const { container } = mount(ops, { legacyPasswordRequired: true })
    await settle()
    expect(passwordInputs(container).every((input) => input.type === 'password')).toBe(true)
    expect(passwordInputs(container)[0]!.getAttribute('autocomplete')).toBe('current-password')

    sheetButton(container, 'Show passwords')!.click()
    await settle()
    const shown = [...container.querySelectorAll<HTMLInputElement>('.m-sheet input[type="text"]')]
    expect(shown).toHaveLength(3)
    expect(shown.every((input) => input.getAttribute('autocomplete')?.includes('password'))).toBe(true)
    expect(sheetButton(container, 'Hide passwords')?.getAttribute('aria-pressed')).toBe('true')
  })

  test('cancel during online preparation aborts before ownership evidence or enrollment', async () => {
    let rows = 0
    let enrollments = 0
    let closed = 0
    const ops = operations({
      proveSession: async (_apiBase, _token, signal) => new Promise<OfflineSessionProof | null>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(Error('aborted')), { once: true })
      }),
      buildRows: async () => { rows += 1; return { rows: [], exclusions: [] } },
      enroll: async () => { enrollments += 1; return { slot: 'slot', rows: 0 } },
    })
    const { container } = mount(ops, { onClose: () => { closed += 1 } })
    await settle()
    const inputs = () => passwordInputs(container)
    setInput(inputs()[0]!, 'correct horse battery')
    await settle()
    setInput(inputs()[1]!, 'correct horse battery')
    await settle()
    submit(container)
    await settle()
    expect(container.textContent).toContain('Checking your sign-in')

    sheetButton(container, 'Cancel')!.click()
    await settle()
    await settle()
    expect(closed).toBe(1)
    expect(rows).toBe(0)
    expect(enrollments).toBe(0)
  })

  test('Escape uses the same cancellation path as Cancel during online preparation', async () => {
    let rows = 0
    let enrollments = 0
    let closed = 0
    const ops = operations({
      proveSession: async (_apiBase, _token, signal) => new Promise<OfflineSessionProof | null>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(Error('aborted')), { once: true })
      }),
      buildRows: async () => { rows += 1; return { rows: [], exclusions: [] } },
      enroll: async () => { enrollments += 1; return { slot: 'slot', rows: 0 } },
    })
    const { container } = mount(ops, { onClose: () => { closed += 1 } })
    await settle()
    const inputs = () => passwordInputs(container)
    setInput(inputs()[0]!, 'correct horse battery')
    await settle()
    setInput(inputs()[1]!, 'correct horse battery')
    await settle()
    submit(container)
    await settle()
    expect(container.textContent).toContain('Checking your sign-in')

    dom.document.dispatchEvent(new dom.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }) as unknown as Parameters<typeof dom.document.dispatchEvent>[0])
    await settle()
    await settle()
    expect(closed).toBe(1)
    expect(rows).toBe(0)
    expect(enrollments).toBe(0)
  })

  test('the ordered local commit cannot be cancelled once it starts', async () => {
    let closed = 0
    let resolveEnroll: (value: { slot: string; rows: number }) => void = () => {}
    let enrollCalls = 0
    const ops = operations({
      enroll: async () => {
        enrollCalls += 1
        return new Promise<{ slot: string; rows: number }>((resolve) => { resolveEnroll = resolve })
      },
    })
    const { container, enrolled } = mount(ops, { onClose: () => { closed += 1 } })
    await settle()
    const inputs = () => passwordInputs(container)
    setInput(inputs()[0]!, 'correct horse battery')
    await settle()
    setInput(inputs()[1]!, 'correct horse battery')
    await settle()
    submit(container)
    await settle()
    await settle()
    expect(enrollCalls).toBe(1)
    expect(container.textContent).toContain('Protecting offline access')

    const cancel = sheetButton(container, 'Cancel')!
    expect(cancel.disabled).toBe(true)
    cancel.click()
    await settle()
    expect(closed).toBe(0)
    expect(container.querySelector('.m-sheet')).not.toBeNull()

    resolveEnroll({ slot: 'slot', rows: 0 })
    await settle()
    await settle()
    expect(enrolled).toHaveLength(1)
  })

  test('a failed fresh verification stops before ownership evidence or enrollment', async () => {
    let rows = 0
    let enrollments = 0
    const ops = operations({
      proveSession: async () => null,
      buildRows: async () => { rows += 1; return { rows: [], exclusions: [] } },
      enroll: async () => { enrollments += 1; return { slot: 'slot', rows: 0 } },
    })
    const { container } = mount(ops)
    await settle()
    const inputs = () => passwordInputs(container)
    setInput(inputs()[0]!, 'correct horse battery')
    await settle()
    setInput(inputs()[1]!, 'correct horse battery')
    await settle()
    submit(container)
    await settle()
    expect(container.textContent).toContain('sign-in could not be verified')
    expect(rows).toBe(0)
    expect(enrollments).toBe(0)
    expect((dom.document.activeElement as unknown as HTMLElement | null)?.textContent).toContain('sign-in could not be verified')
  })
})
