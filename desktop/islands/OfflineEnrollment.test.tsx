import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { Window } from 'happy-dom'
import { unmountTracker } from '../../test/unmount'
import { releaseAllOverlays } from '../../app/lib/overlay-stack'
import { OfflineEnrollmentSheet, type OfflineEnrollmentOperations } from './OfflineEnrollment'
import { OfflineEnrollmentError, type EnrollOfflineLibraryInput, type OfflineSessionProof } from '../lib/offline-enrollment'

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

const readyRow = {
  kind: 'cloud' as const,
  account: 'account-1',
  hidden: false,
  id: 'gallery-1',
  owner: 'owner',
  slug: 'mist',
  sourceDigest: 'a'.repeat(64),
  title: 'Mist',
}

const operations = (over: Partial<OfflineEnrollmentOperations> = {}) => ({
  checkStorage: async () => true,
  proveSession: async () => proof,
  buildRows: async () => ({ rows: [readyRow], exclusions: [], confirmations: [] }),
  enroll: async (input: EnrollOfflineLibraryInput) => ({ slot: 'slot', rows: input.rows.length }),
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
    verifyLegacyPassword={async () => true}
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

  test('the password copy names the thirty-day grant from the last online check', async () => {
    const ops = operations()
    const { container } = mount(ops)
    await settle()
    expect(container.textContent).toContain('Offline viewing ends 30 days after the last successful online check')
    expect(container.textContent).not.toContain('ends when this sign-in ends')
  })

  test('password policy and confirmation are enforced before verification or ownership network work', async () => {
    let proofs = 0
    let rows = 0
    const ops = operations({
      proveSession: async () => { proofs += 1; return proof },
      buildRows: async () => { rows += 1; return { rows: [], exclusions: [], confirmations: [] } },
    })
    const { container } = mount(ops)
    await settle()
    const inputs = () => passwordInputs(container)
    setInput(inputs()[0]!, 'abc')
    await settle()
    setInput(inputs()[1]!, 'abc')
    await settle()
    submit(container)
    await settle()
    expect(container.textContent).toContain('Use at least 4 characters')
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
      buildRows: async () => ({ rows: [row], exclusions: [], confirmations: [] }),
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
    expect(container.textContent).toContain('Offline viewing is set up for one saved gallery')
    expect(enrolled).toEqual([])
    sheetButton(container, 'Done')!.click()
    await settle()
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

  test('each field’s eye reveals only its own entry without changing autofill semantics', async () => {
    const ops = operations()
    const { container } = mount(ops, { legacyPasswordRequired: true })
    await settle()
    expect(passwordInputs(container).every((input) => input.type === 'password')).toBe(true)
    expect(passwordInputs(container)[0]!.getAttribute('autocomplete')).toBe('current-password')

    const eye = (label: string) => [...container.querySelectorAll<HTMLButtonElement>('.m-sheet button')]
      .find((button) => button.getAttribute('aria-label') === label)
    expect(eye('Show Library password')).toBeTruthy()
    expect(eye('Show repeated Library password')).toBeTruthy()
    expect(eye('Show current Hidden galleries password')).toBeTruthy()

    eye('Show Library password')!.click()
    await settle()
    const allInputs = () => [...container.querySelectorAll<HTMLInputElement>('.m-sheet .m-passwordwrap input')]
    const library = allInputs().find((input) => input.id.includes('password') && !input.id.includes('repeat') && !input.id.includes('legacy'))!
    expect(library.type).toBe('text')
    expect(allInputs().filter((input) => input.type === 'text')).toHaveLength(1)
    expect(library.getAttribute('autocomplete')).toBe('new-password')
    expect(eye('Hide Library password')?.getAttribute('aria-pressed')).toBe('true')

    eye('Hide Library password')!.click()
    await settle()
    expect(passwordInputs(container).every((input) => input.type === 'password')).toBe(true)
  })

  test('cancel during online preparation aborts before ownership evidence or enrollment', async () => {
    let rows = 0
    let enrollments = 0
    let closed = 0
    const ops = operations({
      proveSession: async (_apiBase, _token, signal) => new Promise<OfflineSessionProof | null>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(Error('aborted')), { once: true })
      }),
      buildRows: async () => { rows += 1; return { rows: [], exclusions: [], confirmations: [] } },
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
      buildRows: async () => { rows += 1; return { rows: [], exclusions: [], confirmations: [] } },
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
    if (enrollCalls !== 1) {
      const err = container.querySelector('.m-error')
    }
    expect(enrollCalls).toBe(1)
    expect(container.textContent).toContain('Protecting offline access')

    const cancel = sheetButton(container, 'Cancel')!
    expect(cancel.disabled).toBe(true)
    cancel.click()
    await settle()
    expect(closed).toBe(0)
    expect(container.querySelector('.m-sheet')).not.toBeNull()

    resolveEnroll({ slot: 'slot', rows: 1 })
    await settle()
    await settle()
    expect(container.textContent).toContain('Offline viewing is set up for one saved gallery')
    expect(enrolled).toHaveLength(0)
    sheetButton(container, 'Done')!.click()
    await settle()
    expect(enrolled).toHaveLength(1)
  })

  test('a failed fresh verification stops before ownership evidence or enrollment', async () => {
    let rows = 0
    let enrollments = 0
    const ops = operations({
      proveSession: async () => null,
      buildRows: async () => { rows += 1; return { rows: [], exclusions: [], confirmations: [] } },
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

  test('an unmirrored folder is shown without paths and binds only after explicit completion', async () => {
    const id = '1c470ee2-4f31-4e1d-94c7-37f8d7cf70cc'
    const candidate = {
      id,
      title: 'Trip',
      sourceKind: 'folder' as const,
      itemCount: 2,
      hidden: false,
      reason: 'mirror-absent' as const,
    }
    const localRow = {
      account: 'account-1',
      hidden: false,
      id,
      kind: 'local' as const,
      sourceDigest: 'c'.repeat(64),
      title: 'Trip',
    }
    const builds: Array<Parameters<OfflineEnrollmentOperations['buildRows']>[0]> = []
    const enrollments: EnrollmentCall[] = []
    const ops = operations({
      buildRows: async (input) => {
        builds.push(input)
        return builds.length === 1
          ? { rows: [], exclusions: [], confirmations: [candidate] }
          : { rows: [localRow], exclusions: [], confirmations: [] }
      },
      enroll: async (input) => { enrollments.push(input); return { slot: 'slot', rows: input.rows.length } },
    })
    const { container, enrolled } = mount(ops)
    await settle()
    const inputs = () => passwordInputs(container)
    setInput(inputs()[0]!, 'correct horse battery')
    await settle()
    setInput(inputs()[1]!, 'correct horse battery')
    await settle()
    submit(container)
    await settle()
    await settle()

    expect(enrollments).toHaveLength(0)
    expect(container.textContent).toContain('Choose local galleries to include')
    expect(container.textContent).toContain('Trip')
    expect(container.textContent).toContain('Folder · 2 photographs')
    expect(container.textContent).toContain('manorama could not find this gallery in your account')
    expect(container.textContent).not.toContain('/photos')
    expect(container.textContent).not.toContain('zeta.jpg')
    const checkbox = container.querySelector<HTMLInputElement>('.offline-enrollment-choice input')!
    expect(dom.document.activeElement).toBe(checkbox)
    expect(checkbox.checked).toBe(false)
    const group = container.querySelector('fieldset')!
    expect(group.querySelector('legend')?.textContent).toBe('Choose local galleries to include')
    expect(group.getAttribute('aria-describedby')).toBeTruthy()
    expect(checkbox.closest('label')?.textContent).toContain('Trip')
    expect(checkbox.closest('label')?.textContent).toContain('manorama could not find this gallery in your account')

    checkbox.click()
    await settle()
    expect(checkbox.checked).toBe(true)
    sheetButton(container, 'Include selected gallery and continue')!.click()
    await settle()
    await settle()

    expect(builds).toHaveLength(2)
    expect(builds[1].confirmation).toEqual({ confirmedIds: [id], complete: true })
    expect(enrollments).toHaveLength(1)
    expect(enrollments[0].rows).toEqual([localRow])
    expect(container.textContent).toContain('Offline viewing is set up for one saved gallery')
    expect(enrolled).toEqual([])
    sheetButton(container, 'Done')!.click()
    await settle()
    expect(enrolled).toEqual([{ slot: 'slot', rows: 1, exclusions: 0 }])
  })

  test('continuing without selecting an unproven folder is an explicit exclusion, not a silent bind', async () => {
    const id = '1c470ee2-4f31-4e1d-94c7-37f8d7cf70cc'
    const builds: Array<Parameters<OfflineEnrollmentOperations['buildRows']>[0]> = []
    const enrollments: EnrollmentCall[] = []
    const ops = operations({
      buildRows: async (input) => {
        builds.push(input)
        return builds.length === 1
          ? { rows: [], exclusions: [], confirmations: [{ id, title: 'Trip', sourceKind: 'card', itemCount: 1, hidden: true, reason: 'mirror-mismatch' }] }
          : { rows: [], exclusions: [{ recordId: id, reason: 'owner-unconfirmed' }], confirmations: [] }
      },
      enroll: async (input) => { enrollments.push(input); return { slot: 'slot', rows: input.rows.length } },
    })
    const { container, enrolled } = mount(ops)
    await settle()
    const inputs = () => passwordInputs(container)
    setInput(inputs()[0]!, 'correct horse battery')
    await settle()
    setInput(inputs()[1]!, 'correct horse battery')
    await settle()
    submit(container)
    await settle()
    await settle()
    expect(container.textContent).toContain('Card · 1 photograph · Hidden')

    sheetButton(container, 'Continue without them')!.click()
    await settle()
    await settle()

    expect(builds[1].confirmation).toEqual({ confirmedIds: [], complete: true })
    expect(enrollments).toHaveLength(0)
    expect(container.textContent).toContain('Offline viewing was not set up')
    expect(enrolled).toEqual([])
  })

  test('a renewed confirmation request after completion fails closed before enrollment', async () => {
    const id = '1c470ee2-4f31-4e1d-94c7-37f8d7cf70cc'
    const candidate = { id, title: 'Trip', sourceKind: 'folder' as const, itemCount: 2, hidden: false, reason: 'mirror-absent' as const }
    let enrollments = 0
    const ops = operations({
      buildRows: async () => ({ rows: [], exclusions: [], confirmations: [candidate] }),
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
    await settle()
    sheetButton(container, 'Continue without them')!.click()
    await settle()
    await settle()

    expect(container.textContent).toContain('Saved galleries could not be checked')
    expect(enrollments).toBe(0)
  })

  test('a wrong legacy password stops before ownership evidence can disclose hidden folder titles', async () => {
    let proofs = 0
    let rows = 0
    const ops = operations({
      proveSession: async () => { proofs += 1; return proof },
      buildRows: async () => { rows += 1; return { rows: [], exclusions: [], confirmations: [] } },
    })
    const { container } = mount(ops, {
      legacyPasswordRequired: true,
      verifyLegacyPassword: async (candidate) => candidate === 'old hidden password',
    })
    await settle()
    const inputs = () => passwordInputs(container)
    setInput(inputs()[0]!, 'wrong password')
    await settle()
    setInput(inputs()[1]!, 'correct horse battery')
    await settle()
    setInput(inputs()[2]!, 'correct horse battery')
    await settle()
    submit(container)
    await settle()

    expect(container.textContent).toContain('The current Hidden galleries password does not match')
    expect(proofs).toBe(0)
    expect(rows).toBe(0)
    expect(container.textContent).not.toContain('Choose local galleries to include')
  })

  test('a slow legacy password check cannot be double submitted', async () => {
    let checks = 0
    let proofs = 0
    let release: ((value: boolean) => void) | undefined
    const ops = operations({
      proveSession: async () => { proofs += 1; return proof },
    })
    const { container } = mount(ops, {
      legacyPasswordRequired: true,
      verifyLegacyPassword: () => {
        checks += 1
        return new Promise<boolean>((resolve) => { release = resolve })
      },
    })
    await settle()
    const inputs = () => passwordInputs(container)
    setInput(inputs()[0]!, 'old hidden password')
    await settle()
    setInput(inputs()[1]!, 'correct horse battery')
    await settle()
    setInput(inputs()[2]!, 'correct horse battery')
    await settle()

    submit(container)
    submit(container)
    expect(checks).toBe(1)
    release?.(true)
    await settle()
    await settle()

    expect(proofs).toBe(1)
  })

  test('closing the sheet during the legacy check never starts enrollment when the check resolves', async () => {
    let proofs = 0
    let rows = 0
    let enrollments = 0
    let release: ((value: boolean) => void) | undefined
    let closed = 0
    const ops = operations({
      proveSession: async () => { proofs += 1; return proof },
      buildRows: async () => { rows += 1; return { rows: [readyRow], exclusions: [], confirmations: [] } },
      enroll: async (input) => { enrollments += 1; return { slot: 'slot', rows: input.rows.length } },
    })
    const { container } = mount(ops, {
      legacyPasswordRequired: true,
      verifyLegacyPassword: () => new Promise<boolean>((resolve) => { release = resolve }),
      onClose: () => { closed += 1 },
    })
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
    // The check is still in flight with no busy state: Cancel closes the sheet.
    sheetButton(container, 'Cancel')!.click()
    await settle()
    expect(closed).toBe(1)

    // The check resolves successfully only now — nothing may start.
    release?.(true)
    await settle()
    expect(proofs).toBe(0)
    expect(rows).toBe(0)
    expect(enrollments).toBe(0)
  })

  test('Back returns to the password step without carrying a confirmation selection forward', async () => {
    const id = '1c470ee2-4f31-4e1d-94c7-37f8d7cf70cc'
    const candidate = { id, title: 'Trip', sourceKind: 'folder' as const, itemCount: 2, hidden: false, reason: 'mirror-absent' as const }
    let builds = 0
    let enrollments = 0
    const ops = operations({
      buildRows: async () => {
        builds += 1
        return { rows: [], exclusions: [], confirmations: [candidate] }
      },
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
    await settle()
    const checkbox = container.querySelector<HTMLInputElement>('.offline-enrollment-choice input')!
    checkbox.click()
    await settle()
    expect(checkbox.checked).toBe(true)

    sheetButton(container, 'Back')!.click()
    await settle()
    expect(passwordInputs(container)).toHaveLength(2)
    expect(passwordInputs(container)[0]!.value).toBe('correct horse battery')
    expect(dom.document.activeElement).toBe(passwordInputs(container)[1])

    submit(container)
    await settle()
    await settle()
    expect(builds).toBe(2)
    expect(container.textContent).toContain('Choose local galleries to include')
    expect(container.querySelector<HTMLInputElement>('.offline-enrollment-choice input')!.checked).toBe(false)
    expect(enrollments).toBe(0)
  })

  test('a failed second pass keeps the completed confirmation state for retry', async () => {
    const id = '1c470ee2-4f31-4e1d-94c7-37f8d7cf70cc'
    const candidate = { id, title: 'Trip', sourceKind: 'folder' as const, itemCount: 2, hidden: false, reason: 'mirror-absent' as const }
    const confirmations: Array<Parameters<OfflineEnrollmentOperations['buildRows']>[0]['confirmation']> = []
    let builds = 0
    let enrollments = 0
    const ops = operations({
      buildRows: async (input) => {
        builds += 1
        confirmations.push(input.confirmation)
        if (builds === 1) return { rows: [], exclusions: [], confirmations: [candidate] }
        if (builds === 2) throw Error('network down')
        return { rows: [readyRow], exclusions: [], confirmations: [] }
      },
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
    await settle()
    const checkbox = container.querySelector<HTMLInputElement>('.offline-enrollment-choice input')!
    checkbox.click()
    await settle()
    sheetButton(container, 'Include selected gallery and continue')!.click()
    await settle()
    await settle()

    expect(container.textContent).toContain('Saved galleries could not be checked')
    expect(container.textContent).toContain('Choose local galleries to include')
    expect(container.querySelector<HTMLInputElement>('.offline-enrollment-choice input')!.checked).toBe(true)
    expect(enrollments).toBe(0)

    sheetButton(container, 'Include selected gallery and continue')!.click()
    await settle()
    await settle()
    expect(confirmations).toEqual([undefined, { confirmedIds: [id], complete: true }, { confirmedIds: [id], complete: true }])
    expect(enrollments).toBe(1)
  })


  test('a native legacy-password rejection after confirmation returns to the existing field', async () => {
    const id = '1c470ee2-4f31-4e1d-94c7-37f8d7cf70cc'
    const candidate = { id, title: 'Trip', sourceKind: 'folder' as const, itemCount: 2, hidden: false, reason: 'mirror-absent' as const }
    let builds = 0
    const ops = operations({
      buildRows: async () => {
        builds += 1
        return builds === 1
          ? { rows: [], exclusions: [], confirmations: [candidate] }
          : { rows: [readyRow], exclusions: [], confirmations: [] }
      },
      enroll: async () => {
        throw new OfflineEnrollmentError('incorrect-password', 'Incorrect Library password')
      },
    })
    const { container } = mount(ops, { legacyPasswordRequired: true })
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
    const checkbox = container.querySelector<HTMLInputElement>('.offline-enrollment-choice input')!
    checkbox.click()
    await settle()
    sheetButton(container, 'Include selected gallery and continue')!.click()
    await settle()
    await settle()

    expect(container.textContent).toContain('The current Hidden galleries password does not match')
    expect(container.textContent).not.toContain('Choose local galleries to include')
    expect(passwordInputs(container)).toHaveLength(3)
    expect(dom.document.activeElement).toBe(passwordInputs(container)[0])
    expect(passwordInputs(container)[0]!.getAttribute('aria-invalid')).toBe('true')
  })


  test('refresh mode verifies the current password, persists a focused summary, and closes only through Done', async () => {
    const order: string[] = []
    const refreshes: Array<Parameters<NonNullable<OfflineEnrollmentOperations['refresh']>>[0]> = []
    const ops = operations({
      verifyPassword: async () => { order.push('password'); return { revision: 'slot-after-password' } },
      buildRows: async () => {
        order.push('rows')
        return {
          rows: [readyRow],
          exclusions: [
            { reason: 'copy-missing', id: 'missing', slug: 'missing' },
            { reason: 'all-concealed', id: 'hidden', slug: 'hidden' },
            { reason: 'stale-copy', id: 'stale', slug: 'stale' },
            { reason: 'online-identity-mismatch', id: 'mismatch', slug: 'mismatch' },
          ],
          confirmations: [],
        }
      },
      refresh: async (input) => { refreshes.push(input); return { revision: 'slot-after-refresh', rows: input.rows.length } },
    })
    const { container, enrolled } = mount(ops, { mode: 'refresh', expectedSlot: 'slot-before' })
    await settle()
    expect(passwordInputs(container)).toHaveLength(1)
    expect(passwordInputs(container)[0]!.getAttribute('autocomplete')).toBe('current-password')
    expect(container.textContent).not.toContain('Repeat Library password')

    setInput(passwordInputs(container)[0]!, 'correct horse battery')
    await settle()
    submit(container)
    await settle()
    await settle()

    expect(order).toEqual(['password', 'rows'])
    expect(refreshes).toHaveLength(1)
    expect(refreshes[0]).toMatchObject({
      password: 'correct horse battery',
      rows: [readyRow],
      expectedSlot: 'slot-after-password',
    })
    expect(container.textContent).toContain('Offline viewing is updated for one saved gallery')
    expect(container.textContent).toContain('One gallery is not saved on this device')
    expect(container.textContent).toContain('One gallery needs updating')
    expect(container.textContent).toContain('One gallery has no visible photographs')
    expect(container.textContent).toContain('One gallery could not be verified')
    const status = container.querySelector<HTMLElement>('[role="status"][aria-live="polite"]')
    expect(status).toBeTruthy()
    expect(dom.document.activeElement).toBe(status)
    expect(enrolled).toEqual([])

    sheetButton(container, 'Done')!.click()
    await settle()
    expect(enrolled).toEqual([{ slot: 'slot-after-refresh', rows: 1, exclusions: 4 }])
  })

  test('refresh over partial online evidence publishes nothing and presents a retry', async () => {
    const refreshes: unknown[] = []
    const ops = operations({
      verifyPassword: async () => ({ revision: 'slot-after-password' }),
      buildRows: async () => ({
        rows: [readyRow],
        exclusions: [{ reason: 'online-unavailable', id: 'offline', slug: 'offline' }],
        confirmations: [],
      }),
      refresh: async (input) => { refreshes.push(input); return { revision: 'slot-after-refresh', rows: input.rows.length } },
    })
    const { container, enrolled } = mount(ops, { mode: 'refresh', expectedSlot: 'slot-before' })
    await settle()
    setInput(passwordInputs(container)[0]!, 'correct horse battery')
    await settle()
    submit(container)
    await settle()
    await settle()

    expect(refreshes).toHaveLength(0)
    expect(container.textContent).toContain('Some saved galleries could not be verified online')
    expect(container.textContent).toContain('Nothing was updated')
    expect(enrolled).toEqual([])
    // The form stays open for a retry — no completion, no Done.
    expect(sheetButton(container, 'Done')).toBeFalsy()
  })

  test('refresh mode shows an actionable zero-result summary without replacing the existing snapshot', async () => {
    let refreshes = 0
    const ops = operations({
      verifyPassword: async () => ({ revision: 'slot-after-password' }),
      buildRows: async () => ({ rows: [], exclusions: [{ reason: 'copy-missing', id: 'missing', slug: 'missing' }], confirmations: [] }),
      refresh: async () => { refreshes += 1; return { revision: 'slot-after-refresh', rows: 0 } },
    })
    const { container, enrolled } = mount(ops, { mode: 'refresh', expectedSlot: 'slot-before' })
    await settle()
    setInput(passwordInputs(container)[0]!, 'correct horse battery')
    await settle()
    submit(container)
    await settle()
    await settle()

    expect(refreshes).toBe(0)
    expect(container.textContent).toContain('Your existing offline Library was left unchanged')
    expect(container.textContent).toContain('Add or repair a saved copy, then update offline viewing again')
    expect(sheetButton(container, 'Done')).toBeTruthy()
    sheetButton(container, 'Done')!.click()
    await settle()
    expect(enrolled).toEqual([{ slot: '', rows: 0, exclusions: 1 }])
  })

  test('refresh wrong password is a persistent-verifier failure before titles or ownership work', async () => {
    let rows = 0
    let verifies = 0
    let proofs = 0
    const ops = operations({
      proveSession: async () => { proofs += 1; return proof },
      verifyPassword: async () => { verifies += 1; throw { kind: 'incorrect-password' } },
      refresh: async () => { throw Error('must not refresh') },
      buildRows: async () => { rows += 1; return { rows: [readyRow], exclusions: [], confirmations: [] } },
    })
    const { container } = mount(ops, { mode: 'refresh', expectedSlot: 'slot-before' })
    await settle()
    setInput(passwordInputs(container)[0]!, 'wrong')
    await settle()
    submit(container)
    await settle()
    await settle()

    expect(rows).toBe(0)
    expect(container.textContent).toContain('The current Library password does not match')
    expect({ proofs, verifies }).toEqual({ proofs: 1, verifies: 1 })
    expect(passwordInputs(container)[0]!.getAttribute('aria-invalid')).toBe('true')
    expect(dom.document.activeElement).toBe(passwordInputs(container)[0])
  })

  test('first enrollment with zero ready rows does not activate an empty grant', async () => {
    let enrollments = 0
    const ops = operations({
      buildRows: async () => ({ rows: [], exclusions: [{ reason: 'copy-missing', id: 'missing', slug: 'missing' }], confirmations: [] }),
      enroll: async () => { enrollments += 1; return { slot: 'slot', rows: 0 } },
    })
    const { container, enrolled } = mount(ops)
    await settle()
    const inputs = () => passwordInputs(container)
    setInput(inputs()[0]!, 'correct horse battery')
    await settle()
    setInput(inputs()[1]!, 'correct horse battery')
    await settle()
    submit(container)
    await settle()
    await settle()

    expect(enrollments).toBe(0)
    expect(container.textContent).toContain('Offline viewing was not set up')
    expect(sheetButton(container, 'Done')).toBeTruthy()
    sheetButton(container, 'Done')!.click()
    await settle()
    expect(enrolled).toEqual([{ slot: '', rows: 0, exclusions: 1 }])
  })

})
