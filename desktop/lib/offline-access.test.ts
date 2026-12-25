import { expect, test } from 'bun:test'
import {
  blockOfflineGallery,
  createOfflineUnlocker,
  revokeOfflineLibrary,
  unlockOfflineLibrary,
  verifyOfflineLibraryPassword,
  OfflineUnlockError,
  type OfflineUnlockIO,
} from './offline-access'
import { libraryLockBlockedIdHash, type LibraryLockMaterial } from './library-lock-ipc'
import type { Attestation, SavedRow } from './offline-library'
import { snapshotPayload } from './offline-ownership'
import { deriveLibraryKeys, sealSnapshot } from './offline-unlock'
import type { OfflineGalleryLease, OfflineGalleryStore } from '../../native/lib/offline-gallery'

const password = 'correct horse battery staple'
const account = 'account-1'
const device = 'device-1'
const slotA = `account-${'a'.repeat(64)}-${'b'.repeat(64)}`
const slotB = `account-${'a'.repeat(64)}-${'c'.repeat(64)}`
const salt = btoa(String.fromCharCode(...Array(16).fill(3)))
const spec = { alg: 'PBKDF2', dkLen: 32, hash: 'SHA-256', iterations: 600000, normalization: 'NFKC', salt, version: 1 } as const

const row: SavedRow = {
  account,
  hidden: false,
  id: 'gallery-1',
  kind: 'cloud',
  owner: 'owner',
  slug: 'mist',
  sourceDigest: 'a'.repeat(64),
  title: 'Mist',
}
const attestation = (value: SavedRow): Attestation => ({
  kind: value.kind,
  account: value.account,
  id: value.id,
  sourceDigest: value.sourceDigest,
  hidden: value.hidden,
  complete: true,
  confirmed: true,
})
const binding = { account, device, origin: 'https://manorama.xyz', passwordGeneration: 1, snapshotGeneration: 1 }

const fixture = (async () => {
  const sealed = await sealSnapshot(password, binding, snapshotPayload([row]), spec)
  const correct = await deriveLibraryKeys(password, spec)
  return { sealed, correct }
})()

const material = (over: Partial<LibraryLockMaterial> = {}): LibraryLockMaterial => ({
  slot: slotA,
  account,
  backend: 'macos-keychain',
  device,
  origin: 'https://manorama.xyz',
  state: 'active',
  digest: '',
  fingerprint: btoa(String.fromCharCode(...Array(32).fill(2))),
  iat: 100,
  highestIat: 100,
  exp: 700,
  trustedAt: 150,
  observedAt: 150,
  failedAttempts: 0,
  nextAttemptAt: 0,
  passwordGeneration: 1,
  snapshotGeneration: 1,
  kdf: spec,
  ...over,
})

const listeners = () => {
  const map = new Map<string, Set<() => void>>()
  return {
    addEventListener: (type: string, fn: () => void) => {
      const existing = map.get(type) ?? new Set<() => void>()
      existing.add(fn)
      map.set(type, existing)
    },
    removeEventListener: (type: string, fn: () => void) => { map.get(type)?.delete(fn) },
  }
}
const environment = () => ({
  wall: () => 150_000,
  elapsed: () => 0,
  setTimeout: (fn: () => void) => ({ fn }),
  clearTimeout: () => undefined,
  window: listeners(),
})

const lease = (id: string) => {
  const value = { manifest: { id }, committedManifest: { id }, disposed: 0, dispose() { value.disposed++ } }
  return value as unknown as OfflineGalleryLease
}

const makeIO = async (over: {
  initialMaterial?: LibraryLockMaterial | null
  envelope?: string | null
  evidenceRows?: readonly Attestation[]
  attemptError?: string
} = {}) => {
  const { sealed, correct } = await fixture
  const events: string[] = []
  const attempts: { expectedSlot: string; candidate: string }[] = []
  const evidenceCalls: (readonly SavedRow[])[] = []
  let current = over.initialMaterial === undefined
    ? material({ digest: sealed.digest })
    : over.initialMaterial
  let revision = current?.slot ?? slotA
  const documents = {
    async read(name: string) {
      events.push(`read:${name}`)
      if (name !== 'offline-library.json') return null
      return over.envelope === undefined ? sealed.envelope : over.envelope
    },
  }
  const store: Pick<OfflineGalleryStore, 'open' | 'readThumbnail'> = {
    async open() {
      events.push('store:open')
      return lease(row.id)
    },
    readThumbnail: async () => undefined,
  }
  const io: OfflineUnlockIO = {
    documents: documents as OfflineUnlockIO['documents'],
    async readNativeMaterial() {
      events.push('read:native')
      return current ? { ...current, slot: revision } : null
    },
    async attemptNative(expectedSlot, candidate) {
      events.push('attempt:native')
      attempts.push({ expectedSlot, candidate })
      if (over.attemptError) throw Error(over.attemptError)
      if (!current || expectedSlot !== revision) throw Error('library-lock-stale')
      const accepted = candidate === correct.verifier
      revision = revision === slotA ? slotB : slotA
      current = {
        ...current,
        slot: revision,
        failedAttempts: accepted ? 0 : current.failedAttempts + 1,
        nextAttemptAt: 0,
      }
      return { slot: revision, accepted }
    },
    async evidence(rows) {
      events.push('evidence')
      evidenceCalls.push(rows)
      return over.evidenceRows ?? rows.map(attestation)
    },
    store,
  }
  return { io, events, attempts, evidenceCalls, correct, sealed, current: () => current, revision: () => revision }
}

test('a correct password authenticates natively and opens the scoped snapshot', async () => {
  const f = await makeIO()
  const result = await unlockOfflineLibrary({
    password,
    environment: environment(),
    nowSeconds: 150,
  }, f.io)
  expect(result.revision).toBe(slotB)
  expect(f.attempts).toEqual([{ expectedSlot: slotA, candidate: f.correct.verifier }])
  expect((await result.scope.list()).rows).toEqual([{ id: row.id, title: row.title, section: 'cloud' }])
  expect(f.evidenceCalls[0]).toEqual([row])
  const opened = await result.scope.open(row.id)
  expect(opened).toBeDefined()
  expect(f.events.filter(event => event === 'store:open')).toHaveLength(1)
}, 30000)

test('a wrong password reaches the persistent native attempt and is not a local verifier bypass', async () => {
  const f = await makeIO()
  const failure = await unlockOfflineLibrary({
    password: 'wrong horse battery staple',
    environment: environment(),
    nowSeconds: 150,
  }, f.io).catch(error => error)
  expect(failure).toBeInstanceOf(OfflineUnlockError)
  expect(failure.kind).toBe('incorrect-password')
  expect(f.attempts).toHaveLength(1)
  expect(f.current()?.failedAttempts).toBe(1)
  expect(f.events.some(event => event === 'read:offline-library.json')).toBe(false)
})

test('a native match from a four-character enrollment cannot open the Library or Hidden galleries', async () => {
  const f = await makeIO()
  const matched = async () => ({ slot: slotB, accepted: true })
  await expect(unlockOfflineLibrary({
    password: 'abcd', environment: environment(), nowSeconds: 150,
  }, { ...f.io, attemptNative: matched })).rejects.toMatchObject({ kind: 'incorrect-password' })
  expect(f.events).not.toContain('read:offline-library.json')
  await expect(verifyOfflineLibraryPassword({ password: 'abcd', nowSeconds: 150 }, {
    readNativeMaterial: f.io.readNativeMaterial, verifyNative: matched,
  })).rejects.toMatchObject({ kind: 'incorrect-password' })
})

test('even a sub-minimum wrong password derives a candidate and consumes a native attempt', async () => {
  // '123' is below the six-character enrollment floor: if the minimum ever
  // leaked into verification, this attempt would die before the native
  // counter — a local verifier bypass. Verification deliberately disables
  // enforcement so every plausible wrong answer stays a durable failure.
  const f = await makeIO()
  const failure = await unlockOfflineLibrary({
    password: '123',
    environment: environment(),
    nowSeconds: 150,
  }, f.io).catch(error => error)
  expect(failure.kind).toBe('incorrect-password')
  expect(f.attempts).toHaveLength(1)
})

test('expiry, rollback, throttling, revocation and absence refuse before derivation or mutation', async () => {
  const cases = [
    [{ initialMaterial: material({ digest: (await fixture).sealed.digest }), now: 700 }, 'expired'],
    [{ initialMaterial: material({ digest: (await fixture).sealed.digest }), now: 149 }, 'clock-rollback'],
    [{ initialMaterial: material({ digest: (await fixture).sealed.digest, nextAttemptAt: 200 }), now: 150 }, 'throttled'],
    [{ initialMaterial: material({ digest: (await fixture).sealed.digest, state: 'revoked' as const }), now: 150 }, 'revoked'],
    [{ initialMaterial: null, now: 150 }, 'not-enrolled'],
  ] as const
  for (const [options, kind] of cases) {
    const f = await makeIO({ initialMaterial: options.initialMaterial })
    const failure = await unlockOfflineLibrary({
      password,
      environment: environment(),
      nowSeconds: options.now,
    }, f.io).catch(error => error)
    expect(failure.kind).toBe(kind)
    expect(f.attempts).toHaveLength(0)
  }
})

test('known authorization loss happens before the native attempt; loss during open is terminal for access', async () => {
  const before = await makeIO()
  const denied = await unlockOfflineLibrary({
    password,
    authorized: () => false,
    environment: environment(),
    nowSeconds: 150,
  }, before.io).catch(error => error)
  expect(denied.kind).toBe('authorization-lost')
  expect(before.attempts).toHaveLength(0)

  const during = await makeIO()
  let allowed = true
  const originalEvidence = during.io.evidence
  during.io.evidence = async (rows, device) => {
    allowed = false
    return originalEvidence(rows, device)
  }
  let locks = 0
  const result = await unlockOfflineLibrary({
    password,
    authorized: () => allowed,
    onLock: () => { locks += 1 },
    environment: environment(),
    nowSeconds: 150,
  }, during.io)
  expect(during.attempts).toHaveLength(1)
  expect((await result.scope.list()).rows).toEqual([])
  expect(locks).toBe(1)
  expect((await result.scope.list()).rows).toEqual([])
  expect(locks).toBe(1)
})

test('a missing or tampered envelope is repair state after the accepted native attempt', async () => {
  for (const envelope of [null, 'tampered']) {
    const f = await makeIO({ envelope })
    const failure = await unlockOfflineLibrary({
      password,
      environment: environment(),
      nowSeconds: 150,
    }, f.io).catch(error => error)
    expect(failure.kind).toBe('needs-repair')
    expect(f.attempts).toHaveLength(1)
  }
})

test('native stale, pending and unavailable failures keep distinct repair semantics', async () => {
  for (const [nativeError, kind] of [
    ['library-lock-stale', 'stale-revision'],
    ['library-lock-pending', 'needs-repair'],
    ['library-lock-unavailable', 'native-unavailable'],
  ] as const) {
    const f = await makeIO({ attemptError: nativeError })
    const failure = await unlockOfflineLibrary({
      password,
      environment: environment(),
      nowSeconds: 150,
    }, f.io).catch(error => error)
    expect(failure.kind).toBe(kind)
  }
})

test('the serialized unlocker lets a queued correct attempt use the revision committed by a prior failure', async () => {
  const f = await makeIO()
  const unlock = createOfflineUnlocker(f.io)
  const wrong = unlock({ password: 'wrong horse battery staple', environment: environment(), nowSeconds: 150 })
  const right = unlock({ password, environment: environment(), nowSeconds: 150 })
  const wrongResult = await wrong.catch(error => error)
  expect(wrongResult.kind).toBe('incorrect-password')
  const result = await right
  expect(result.scope).toBeDefined()
  expect(f.attempts).toHaveLength(2)
  expect(f.attempts[0].expectedSlot).toBe(slotA)
  expect(f.attempts[1].expectedSlot).toBe(slotB)
}, 30000)

test('blocked rows are excluded from live evidence on list and open without weakening the snapshot join', async () => {
  for (const blocked of [[await libraryLockBlockedIdHash(row.id)], ['*']]) {
    const f = await makeIO({ initialMaterial: material({ digest: (await fixture).sealed.digest, blocked }) })
    const result = await unlockOfflineLibrary({ password, environment: environment(), nowSeconds: 150 }, f.io)
    expect((await result.scope.list()).rows).toEqual([])
    if (blocked[0] === '*') expect(f.evidenceCalls).toHaveLength(0)
    else {
      expect(f.evidenceCalls.length).toBeGreaterThan(0)
      expect(f.evidenceCalls.every((rows) => rows.length === 0)).toBe(true)
    }
    expect(await result.scope.open(row.id)).toBeUndefined()
    expect(f.events.filter(event => event === 'store:open')).toHaveLength(0)
  }
}, 30000)

test('a live native binding change fails closed during evidence instead of trusting launch-time material', async () => {
  const base = await makeIO()
  let reads = 0
  const io: OfflineUnlockIO = {
    ...base.io,
    async readNativeMaterial() {
      reads += 1
      const value = await base.io.readNativeMaterial()
      if (value && reads > 2) return { ...value, digest: 'changed-after-unlock' }
      return value
    },
  }
  let locks = 0
  const result = await unlockOfflineLibrary({
    password,
    environment: environment(),
    nowSeconds: 150,
    onLock: () => { locks += 1 },
  }, io)
  expect((await result.scope.list()).rows).toEqual([])
  expect(locks).toBe(1)
}, 30000)

test('blocking is a confirmed no-op when unenrolled and a verified additive native commit otherwise', async () => {
  let mutations = 0
  await blockOfflineGallery(row.id, {
    readNativeMaterial: async () => null,
    blockNative: async () => { mutations += 1; throw Error('must not block') },
  })
  expect(mutations).toBe(0)

  const before = material()
  const hash = await libraryLockBlockedIdHash(row.id)
  let reads = 0
  const calls: string[][] = []
  await blockOfflineGallery(row.id, {
    async readNativeMaterial() {
      reads += 1
      return reads === 1 ? before : { ...before, slot: slotB, blocked: [hash], observedAt: 151 }
    },
    async blockNative(expectedSlot, idHash) {
      calls.push([expectedSlot, idHash])
      return { slot: slotB, accepted: true }
    },
  })
  expect(calls).toEqual([[slotA, hash]])
  expect(reads).toBe(2)
})

test('a missing stable id is a no-op only while unenrolled and never bypasses enrolled protection', async () => {
  let mutations = 0
  await blockOfflineGallery('', {
    readNativeMaterial: async () => null,
    blockNative: async () => { mutations += 1; throw Error('must not block') },
  })
  expect(mutations).toBe(0)

  const failure = await blockOfflineGallery('  ', {
    readNativeMaterial: async () => material(),
    blockNative: async () => { mutations += 1; throw Error('must not block') },
  }).catch(error => error)
  expect(failure.kind).toBe('invalid-input')
  expect(mutations).toBe(0)
})

test('blocking refuses the mutation when native read-back is not additive protection', async () => {
  const before = material()
  const hash = await libraryLockBlockedIdHash(row.id)
  for (const after of [
    { ...before, slot: slotB },
    { ...before, slot: slotB, blocked: [hash], state: 'revoked' as const },
    { ...before, slot: slotB, blocked: [hash], digest: btoa(String.fromCharCode(...Array(32).fill(9))) },
  ]) {
    let reads = 0
    const failure = await blockOfflineGallery(row.id, {
      async readNativeMaterial() {
        reads += 1
        return reads === 1 ? before : after
      },
      blockNative: async () => ({ slot: slotB, accepted: true }),
    }).catch(error => error)
    expect(failure.kind).toBe('needs-repair')
  }
})

test('revocation commits through native storage and verifies the authenticated read-back', async () => {
  const before = material()
  let reads = 0
  const revocations: string[] = []
  const result = await revokeOfflineLibrary({
    async readNativeMaterial() {
      reads += 1
      return reads === 1 ? before : { ...before, slot: slotB, state: 'revoked', observedAt: 151 }
    },
    async revokeNative(expectedSlot) {
      revocations.push(expectedSlot)
      return { slot: slotB, accepted: true }
    },
  })
  expect(result).toBe('revoked')
  expect(revocations).toEqual([slotA])
  expect(reads).toBe(2)
})

test('revocation is absent or idempotent without a mutation and tampered read-back is repair', async () => {
  expect(await revokeOfflineLibrary({
    readNativeMaterial: async () => null,
    revokeNative: async () => { throw Error('must not revoke') },
  })).toBe('absent')
  expect(await revokeOfflineLibrary({
    readNativeMaterial: async () => material({ state: 'revoked' }),
    revokeNative: async () => { throw Error('must not revoke') },
  })).toBe('already-revoked')

  let reads = 0
  const failure = await revokeOfflineLibrary({
    async readNativeMaterial() {
      reads += 1
      return reads === 1 ? material() : { ...material(), slot: slotB, state: 'revoked', digest: btoa(String.fromCharCode(...Array(32).fill(9))) }
    },
    revokeNative: async () => ({ slot: slotB, accepted: true }),
  }).catch(error => error)
  expect(failure.kind).toBe('needs-repair')
})

const makeVerifyIO = async (over: {
  initialMaterial?: LibraryLockMaterial | null
  verifyError?: string
} = {}) => {
  const { correct } = await fixture
  const events: string[] = []
  const attempts: { expectedSlot: string; candidate: string }[] = []
  let current = over.initialMaterial === undefined ? material() : over.initialMaterial
  let revision = current?.slot ?? slotA
  const io = {
    async readNativeMaterial() {
      events.push('read:native')
      return current ? { ...current, slot: revision } : null
    },
    async verifyNative(expectedSlot: string, candidate: string) {
      events.push('verify:native')
      attempts.push({ expectedSlot, candidate })
      if (over.verifyError) throw Error(over.verifyError)
      if (!current || expectedSlot !== revision) throw Error('library-lock-stale')
      const accepted = candidate === correct.verifier
      revision = revision === slotA ? slotB : slotA
      current = {
        ...current,
        slot: revision,
        failedAttempts: accepted ? 0 : current.failedAttempts + 1,
        nextAttemptAt: 0,
      }
      return { slot: revision, accepted }
    },
  }
  return { io, events, attempts, correct, current: () => current }
}

test('hidden verification accepts the correct password through the persistent native verifier', async () => {
  const f = await makeVerifyIO()
  const result = await verifyOfflineLibraryPassword({ password, nowSeconds: 150 }, f.io)
  expect(result.revision).toBe(slotB)
  expect(f.attempts).toEqual([{ expectedSlot: slotA, candidate: f.correct.verifier }])
  expect(f.current()?.failedAttempts).toBe(0)
}, 30000)

test('hidden verification counts a wrong password without exposing which check failed', async () => {
  const f = await makeVerifyIO()
  const failure = await verifyOfflineLibraryPassword({ password: 'wrong horse battery staple', nowSeconds: 150 }, f.io)
    .catch(error => error)
  expect(failure).toBeInstanceOf(OfflineUnlockError)
  expect(failure.kind).toBe('incorrect-password')
  expect(f.current()?.failedAttempts).toBe(1)
}, 30000)

test('hidden verification derives a candidate for a sub-minimum wrong password too', async () => {
  // Same door, same rule: '123' never enrolled anywhere, but the Hidden
  // re-prompt shares the unlock's persistent counter, so the attempt must
  // reach it. verifyOfflineLibraryPassword independently disables the
  // enrollment floor — intended, since both prompts guard one password.
  const f = await makeVerifyIO()
  const failure = await verifyOfflineLibraryPassword({ password: '123', nowSeconds: 150 }, f.io)
    .catch(error => error)
  expect(failure).toBeInstanceOf(OfflineUnlockError)
  expect(failure.kind).toBe('incorrect-password')
  expect(f.attempts).toHaveLength(1)
  expect(f.current()?.failedAttempts).toBe(1)
}, 30000)

test('hidden verification outlives expiry and revocation but refuses rollback, throttling and absence first', async () => {
  // Hidden protection survives the grant: the verifier is kept at
  // revocation exactly so the online section can still re-authenticate.
  for (const overMaterial of [{ exp: 700, state: 'active' as const }, { state: 'revoked' as const }]) {
    const f = await makeVerifyIO({ initialMaterial: material(overMaterial) })
    const result = await verifyOfflineLibraryPassword({ password, nowSeconds: 700 }, f.io)
    expect(result.revision).toBe(slotB)
  }

  const cases: [Partial<LibraryLockMaterial> | null, number, string][] = [
    [{ observedAt: 150 }, 149, 'clock-rollback'],
    [{ nextAttemptAt: 200 }, 150, 'throttled'],
    [null, 150, 'not-enrolled'],
  ]
  for (const [overMaterial, now, kind] of cases) {
    const initial = overMaterial === null ? null : material(overMaterial)
    const f = await makeVerifyIO({ initialMaterial: initial })
    const failure = await verifyOfflineLibraryPassword({ password, nowSeconds: now }, f.io).catch(error => error)
    expect(failure).toBeInstanceOf(OfflineUnlockError)
    expect(failure.kind).toBe(kind)
    expect(f.attempts).toEqual([])
  }
}, 30000)

test('hidden verification classifies native pending, stale and unavailable failures', async () => {
  const pending = await makeVerifyIO({ verifyError: 'library-lock-pending' })
  const first = await verifyOfflineLibraryPassword({ password, nowSeconds: 150 }, pending.io).catch(error => error)
  expect(first.kind).toBe('needs-repair')
  const stale = await makeVerifyIO({ verifyError: 'library-lock-stale' })
  const second = await verifyOfflineLibraryPassword({ password, nowSeconds: 150 }, stale.io).catch(error => error)
  expect(second.kind).toBe('stale-revision')
  const other = await makeVerifyIO({ verifyError: 'library-lock-overflow' })
  const third = await verifyOfflineLibraryPassword({ password, nowSeconds: 150 }, other.io).catch(error => error)
  expect(third.kind).toBe('attempt-refused')
}, 30000)
