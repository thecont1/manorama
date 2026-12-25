import { expect, test } from 'bun:test'
import {
  changeOfflineLibraryPassword,
  OfflineLifecycleError,
  reactivateOfflineLibrary,
  rebindOfflineLibrary,
  refreshOfflineLibrary,
  resetOfflineLibraryPassword,
  syncOfflineLibrarySession,
} from './offline-lifecycle'
import type { OfflineLifecycleIO } from './offline-lifecycle'
import type { LibraryLockMaterial, LibraryLockOutcome, LibraryLockSessionRebinding } from './library-lock-ipc'
import type { OfflineSessionProof, PrivateDocuments } from './offline-enrollment'
import { decryptSnapshot, deriveLibraryKeys, sealSnapshot } from './offline-unlock'
import { decryptOfflineSnapshot, selectOfflineSnapshot } from './offline-snapshot'
import { snapshotPayload } from './offline-ownership'
import type { SavedRow } from './offline-library'

const b64 = (byte: number) => btoa(String.fromCharCode(...Array(32).fill(byte)))
const slotFor = (revision: number) =>
  `account-${'a'.repeat(64)}-${revision.toString(16).padStart(64, '0')}`

const row = (over: Partial<SavedRow> = {}): SavedRow => ({
  account: 'account-1',
  kind: 'cloud',
  id: 'gallery-1',
  sourceDigest: 'a'.repeat(64),
  hidden: false,
  owner: 'owner-1',
  slug: 'gallery-one',
  title: 'Gallery One',
  ...over,
})

const session = (over: Partial<OfflineSessionProof> = {}): OfflineSessionProof => ({
  account: 'account-1',
  ownerSlug: 'owner-1',
  origin: 'https://manorama.xyz',
  fingerprint: b64(7),
  iat: 100,
  exp: 1000,
  ...over,
})

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

class FakeNative {
  material: LibraryLockMaterial
  verifier: string
  revision = 1
  clock = 150
  calls: string[] = []

  constructor(material: LibraryLockMaterial, verifier: string) {
    this.material = clone(material)
    this.verifier = verifier
  }

  io(): Pick<OfflineLifecycleIO,
    'readNativeMaterial' | 'rebindNative' | 'reactivateNative' | 'verifyNative' |
    'rotateNative' | 'resetNative' | 'refreshNative' | 'revokeNative'> {
    return {
      readNativeMaterial: async () => clone(this.material),
      rebindNative: async (slot, next) => this.rebind(slot, next),
      reactivateNative: async (slot, next) => this.reactivate(slot, next),
      verifyNative: async (slot, candidate) => this.verify(slot, candidate),
      rotateNative: async (slot, rotation) => this.rotate(slot, rotation),
      resetNative: async (slot, reset) => this.reset(slot, reset),
      refreshNative: async (slot, refresh) => this.refresh(slot, refresh),
      revokeNative: async (slot) => this.revoke(slot),
    }
  }

  private outcome(mutate: (draft: LibraryLockMaterial) => void): LibraryLockOutcome {
    this.revision += 1
    this.clock += 1
    const slot = slotFor(this.revision)
    const draft = clone(this.material)
    draft.slot = slot
    mutate(draft)
    this.material = draft
    return { slot, accepted: true }
  }

  private sessionPatch(draft: LibraryLockMaterial, next: LibraryLockSessionRebinding) {
    expect(next.account).toBe(this.material.account)
    draft.fingerprint = next.fingerprint
    draft.iat = next.iat
    draft.highestIat = next.iat
    draft.exp = Math.min(this.clock + 2_592_000, 9_007_199_254_740_991)
    draft.trustedAt = this.clock
    draft.observedAt = this.clock
  }

  private rebind(slot: string, next: LibraryLockSessionRebinding) {
    this.calls.push('rebind')
    expect(slot).toBe(this.material.slot)
    expect(this.material.state).toBe('active')
    return this.outcome(draft => this.sessionPatch(draft, next))
  }

  private reactivate(slot: string, next: LibraryLockSessionRebinding) {
    this.calls.push('reactivate')
    expect(slot).toBe(this.material.slot)
    expect(this.material.state).toBe('revoked')
    return this.outcome(draft => {
      this.sessionPatch(draft, next)
      draft.state = 'active'
    })
  }

  private verify(slot: string, candidate: string) {
    this.calls.push('verify')
    expect(slot).toBe(this.material.slot)
    const accepted = candidate === this.verifier
    const outcome = this.outcome(draft => {
      draft.failedAttempts = accepted ? 0 : draft.failedAttempts + 1
      draft.nextAttemptAt = accepted ? 0 : this.clock + 2
      draft.observedAt = this.clock
    })
    return { ...outcome, accepted }
  }

  private rotate(slot: string, rotation: {
    session: LibraryLockSessionRebinding
    candidate: string
    kdf: LibraryLockMaterial['kdf']
    verifier: string
    digest: string
  }) {
    this.calls.push('rotate')
    expect(slot).toBe(this.material.slot)
    const accepted = rotation.candidate === this.verifier
    const outcome = this.outcome(draft => {
      if (accepted) {
        this.sessionPatch(draft, rotation.session)
        draft.kdf = clone(rotation.kdf)
        draft.digest = rotation.digest
        draft.failedAttempts = 0
        draft.nextAttemptAt = 0
        draft.passwordGeneration += 1
        draft.snapshotGeneration += 1
      } else {
        draft.failedAttempts += 1
        draft.nextAttemptAt = this.clock + 2
        draft.observedAt = this.clock
      }
    })
    if (accepted) this.verifier = rotation.verifier
    return { ...outcome, accepted }
  }

  private reset(slot: string, reset: {
    session: LibraryLockSessionRebinding
    kdf: LibraryLockMaterial['kdf']
    verifier: string
    digest: string
  }) {
    this.calls.push('reset')
    expect(slot).toBe(this.material.slot)
    this.verifier = reset.verifier
    return this.outcome(draft => {
      this.sessionPatch(draft, reset.session)
      draft.kdf = clone(reset.kdf)
      draft.digest = reset.digest
      draft.failedAttempts = 0
      draft.nextAttemptAt = 0
      draft.passwordGeneration += 1
      draft.snapshotGeneration += 1
      delete draft.blocked
    })
  }

  private refresh(slot: string, refresh: {
    session: LibraryLockSessionRebinding
    candidate: string
    digest: string
  }) {
    this.calls.push('refresh')
    expect(slot).toBe(this.material.slot)
    const accepted = refresh.candidate === this.verifier
    const outcome = this.outcome(draft => {
      if (accepted) {
        this.sessionPatch(draft, refresh.session)
        draft.digest = refresh.digest
        draft.failedAttempts = 0
        draft.nextAttemptAt = 0
        draft.snapshotGeneration += 1
        delete draft.blocked
      } else {
        draft.failedAttempts += 1
        draft.nextAttemptAt = this.clock + 2
        draft.observedAt = this.clock
      }
    })
    return { ...outcome, accepted }
  }

  private revoke(slot: string) {
    this.calls.push('revoke')
    expect(slot).toBe(this.material.slot)
    return this.outcome(draft => { draft.state = 'revoked' })
  }
}

const documents = (initial: Record<string, string> = {}, failWrites = false): PrivateDocuments & { files: Map<string, string> } => {
  const files = new Map(Object.entries(initial))
  return {
    files,
    read: async name => files.get(name) ?? null,
    write: async (name, contents) => {
      if (failWrites) throw Error('write failed')
      files.set(name, contents)
    },
  }
}

const fixture = async (state: 'active' | 'revoked' = 'active', rows: readonly SavedRow[] = [row()]) => {
  const password = 'correct horse battery staple'
  const plaintext = snapshotPayload(rows)
  const binding = {
    account: 'account-1', device: 'device-1', origin: 'https://manorama.xyz' as const,
    passwordGeneration: 1, snapshotGeneration: 1,
  }
  const sealed = await sealSnapshot(password, binding, plaintext)
  const material: LibraryLockMaterial = {
    slot: slotFor(1), account: 'account-1', backend: 'macos-keychain', device: 'device-1',
    origin: 'https://manorama.xyz', state, digest: sealed.digest, fingerprint: b64(7),
    iat: 100, highestIat: 100, exp: 2_592_100, trustedAt: 100, observedAt: 100,
    failedAttempts: 0, nextAttemptAt: 0, passwordGeneration: 1, snapshotGeneration: 1,
    kdf: sealed.spec,
  }
  const native = new FakeNative(material, sealed.verifier)
  const docs = documents({ 'offline-library.json': sealed.envelope })
  return { password, plaintext, sealed, native, docs, rows }
}

test('fresh online proof rebinds an active grant without replacing password material', async () => {
  const { native, docs, sealed } = await fixture()
  const proof = session({ fingerprint: b64(8), iat: 120 })
  const result = await rebindOfflineLibrary({ session: proof, nowSeconds: 150 }, native.io())
  expect(result.material.state).toBe('active')
  expect(result.material.fingerprint).toBe(b64(8))
  expect(result.material.iat).toBe(120)
  expect(result.material.highestIat).toBe(120)
  expect(result.material.exp).toBe(2_592_151)
  expect(result.material.digest).toBe(sealed.digest)
  expect(result.material.passwordGeneration).toBe(1)
  expect(native.calls).toEqual(['rebind'])
  expect(docs.files.get('offline-library.json')).toBe(sealed.envelope)
})

test('the same seven-day token may rebind on day six with expiry derived from trusted native time', async () => {
  const { native, sealed } = await fixture()
  const now = 100 + 6 * 86_400
  native.clock = now - 1
  const proof = session({ iat: 100, exp: 604_900 })
  const result = await rebindOfflineLibrary({ session: proof, nowSeconds: now }, native.io())
  expect(result.material.iat).toBe(100)
  expect(result.material.highestIat).toBe(100)
  expect(result.material.trustedAt).toBe(now)
  expect(result.material.exp).toBe(now + 2_592_000)
  expect(result.material.digest).toBe(sealed.digest)
})

test('session sync never reactivates revocation and account mismatch revokes custody', async () => {
  const revokedFixture = await fixture('revoked')
  expect(await syncOfflineLibrarySession(
    { session: session(), nowSeconds: 150 }, revokedFixture.native.io(),
  )).toBe('revoked')
  expect(revokedFixture.native.calls).toEqual([])
  expect(revokedFixture.native.material.state).toBe('revoked')

  const activeFixture = await fixture()
  expect(await syncOfflineLibrarySession(
    { session: session({ account: 'account-2', iat: 130 }), nowSeconds: 150 }, activeFixture.native.io(),
  )).toBe('account-mismatch-revoked')
  expect(activeFixture.native.calls).toEqual(['revoke'])
})

test('explicit reactivation uses fresh proof and preserves password evidence', async () => {
  const { native, sealed, docs } = await fixture('revoked')
  const proof = session({ fingerprint: b64(9), iat: 140 })
  const result = await reactivateOfflineLibrary({ session: proof, nowSeconds: 150 }, { documents: docs, ...native.io() })
  expect(result.material.state).toBe('active')
  expect(result.material.digest).toBe(sealed.digest)
  expect(result.material.passwordGeneration).toBe(1)
  expect(result.material.failedAttempts).toBe(0)
  expect(native.calls).toEqual(['reactivate'])
})

test('reactivation never activates for an authorization lost after the proof was captured', async () => {
  // The proof is captured, the serialized work starts, the owner signs out
  // mid-wait — the commit-edge check is the only thing standing between
  // that sequence and a grant reactivated for a session that no longer is.
  for (const authorized of [() => false, undefined] as const) {
    const { native, docs } = await fixture('revoked')
    if (!authorized) continue
    await expect(reactivateOfflineLibrary({
      session: session({ fingerprint: b64(9), iat: 140 }), nowSeconds: 150, authorized,
    }, { documents: docs, ...native.io() })).rejects.toMatchObject({ kind: 'authorization-lost' })
    expect(native.calls).toEqual([])
    expect(native.material.state).toBe('revoked')
  }
  // And the live check passing reaches the commit as before.
  const { native, docs } = await fixture('revoked')
  const result = await reactivateOfflineLibrary({
    session: session({ fingerprint: b64(9), iat: 140 }), nowSeconds: 150, authorized: () => true,
  }, { documents: docs, ...native.io() })
  expect(result.material.state).toBe('active')
})

test('password change and reset never commit for an authorization lost mid-ceremony', async () => {
  const active = await fixture()
  await expect(changeOfflineLibraryPassword({
    session: session({ fingerprint: b64(9), iat: 140 }),
    currentPassword: active.password,
    newPassword: 'a replacement library password',
    authorized: () => false,
    nowSeconds: 150,
  }, { documents: active.docs, ...active.native.io() })).rejects.toMatchObject({ kind: 'authorization-lost' })

  const fresh = await fixture()
  await expect(resetOfflineLibraryPassword({
    session: session({ fingerprint: b64(9), iat: 140 }),
    newPassword: 'a replacement library password',
    rows: fresh.rows,
    authorized: () => false,
    nowSeconds: 150,
  }, { documents: fresh.docs, ...fresh.native.io() })).rejects.toMatchObject({ kind: 'authorization-lost' })
})

test('reactivation refuses a missing or mismatched snapshot before any native activation', async () => {
  for (const replacement of [null, 'bytes another generation wrote'] as const) {
    const { native, docs } = await fixture('revoked')
    if (replacement === null) docs.files.delete('offline-library.json')
    else docs.files.set('offline-library.json', replacement)
    await expect(reactivateOfflineLibrary({
      session: session({ fingerprint: b64(9), iat: 140 }), nowSeconds: 150,
    }, { documents: docs, ...native.io() })).rejects.toMatchObject({ kind: 'needs-repair' })
    expect(native.calls).toEqual([])
    expect(native.material.state).toBe('revoked')
  }
})

test('password reset rebuilds the snapshot even when the pinned file is missing', async () => {
  const { native, docs, rows } = await fixture('revoked')
  docs.files.delete('offline-library.json')
  const result = await resetOfflineLibraryPassword({
    session: session({ fingerprint: b64(10), iat: 140 }),
    newPassword: 'a replacement library password',
    rows,
    nowSeconds: 150,
  }, { documents: docs, ...native.io() })
  expect(result.rows).toBe(rows.length)
  expect(native.material.state).toBe('revoked')
  expect(docs.files.get('offline-library.json')).toBeTruthy()
  const stored = docs.files.get('offline-library.json')!
  const selection = await selectOfflineSnapshot(stored, native.material.digest)
  expect(selection.payload).toBe(stored)
})

test('mutation protection survives session and rotation transitions and clears only on rebuilt reset', async () => {
  const hash = '0'.repeat(32)
  const active = await fixture()
  active.native.material.blocked = [hash]
  const rebound = await rebindOfflineLibrary({
    session: session({ fingerprint: b64(8), iat: 120 }), nowSeconds: 150,
  }, active.native.io())
  expect(rebound.material.blocked).toEqual([hash])

  await changeOfflineLibraryPassword({
    session: session({ fingerprint: b64(9), iat: 140 }),
    currentPassword: active.password,
    newPassword: 'a completely new library password',
    nowSeconds: 150,
  }, { documents: active.docs, ...active.native.io() })
  expect(active.native.material.blocked).toEqual([hash])

  await resetOfflineLibraryPassword({
    session: session({ fingerprint: b64(10), iat: 160 }),
    newPassword: 'reset library password',
    rows: active.rows,
    nowSeconds: 170,
  }, { documents: active.docs, ...active.native.io() })
  expect(active.native.material.blocked).toBeUndefined()

  const revoked = await fixture('revoked')
  revoked.native.material.blocked = [hash]
  const reactivated = await reactivateOfflineLibrary({
    session: session({ fingerprint: b64(11), iat: 180 }), nowSeconds: 190,
  }, { documents: revoked.docs, ...revoked.native.io() })
  expect(reactivated.material.blocked).toEqual([hash])
}, 30000)

test('a transition read-back that drops mutation protection is repair', async () => {
  const hash = '0'.repeat(32)
  const { native } = await fixture()
  native.material.blocked = [hash]
  const base = native.io()
  const io = {
    ...base,
    rebindNative: async (slot: string, next: LibraryLockSessionRebinding) => {
      const outcome = await base.rebindNative(slot, next)
      delete native.material.blocked
      return outcome
    },
  }
  await expect(rebindOfflineLibrary({
    session: session({ fingerprint: b64(8), iat: 120 }), nowSeconds: 150,
  }, io)).rejects.toMatchObject({ kind: 'needs-repair' })
}, 30000)

test('password rotation atomically replaces verifier, digest, binding and envelope', async () => {
  const { native, docs, password, rows } = await fixture()
  const result = await changeOfflineLibraryPassword({
    session: session({ fingerprint: b64(9), iat: 140 }),
    currentPassword: password,
    newPassword: 'a completely new library password',
    nowSeconds: 150,
  }, { documents: docs, ...native.io() })
  expect(result.revision).toBe(native.material.slot)
  expect(native.calls).toEqual(['verify', 'rotate'])
  expect(native.material.passwordGeneration).toBe(2)
  expect(native.material.snapshotGeneration).toBe(2)
  expect(native.material.failedAttempts).toBe(0)
  expect(native.material.iat).toBe(140)

  const replacement = docs.files.get('offline-library.json')
  expect(replacement).toBeTruthy()
  expect(replacement).not.toBe('')
  const keys = await deriveLibraryKeys('a completely new library password', native.material.kdf)
  const plaintext = await decryptSnapshot(keys.key, {
    account: native.material.account,
    device: native.material.device,
    origin: native.material.origin,
    passwordGeneration: 2,
    snapshotGeneration: 2,
  }, replacement as string, native.material.digest)
  expect(plaintext).toBe(snapshotPayload(rows))
})

test('a wrong old password consumes the native verifier but rotates and writes nothing', async () => {
  const { native, docs, sealed } = await fixture()
  const before = docs.files.get('offline-library.json')
  await expect(changeOfflineLibraryPassword({
    session: session(),
    currentPassword: 'wrong password',
    newPassword: 'a completely new library password',
    nowSeconds: 150,
  }, { documents: docs, ...native.io() })).rejects.toMatchObject({ kind: 'incorrect-password' })
  expect(native.calls).toEqual(['verify'])
  expect(native.material.digest).toBe(sealed.digest)
  expect(native.material.passwordGeneration).toBe(1)
  expect(native.material.failedAttempts).toBe(1)
  expect(docs.files.get('offline-library.json')).toBe(before)
})

test('forgotten-password reset rebuilds rows online while preserving revocation', async () => {
  const replacementRow = row({ id: 'gallery-2', slug: 'gallery-two', title: 'Gallery Two' })
  const { native, docs } = await fixture('revoked')
  const result = await resetOfflineLibraryPassword({
    session: session({ fingerprint: b64(9), iat: 140 }),
    newPassword: 'reset library password',
    rows: [replacementRow],
    nowSeconds: 150,
  }, { documents: docs, ...native.io() })
  expect(result.rows).toBe(1)
  expect(native.calls).toEqual(['reset'])
  expect(native.material.state).toBe('revoked')
  expect(native.material.passwordGeneration).toBe(2)

  const keys = await deriveLibraryKeys('reset library password', native.material.kdf)
  const plaintext = (await decryptOfflineSnapshot(keys.key, {
    account: native.material.account,
    device: native.material.device,
    origin: native.material.origin,
    passwordGeneration: 2,
    snapshotGeneration: 2,
  }, docs.files.get('offline-library.json') as string, native.material.digest)).plaintext
  expect(plaintext).toBe(snapshotPayload([replacementRow]))
})

test('an interrupted envelope write after native rotation is repair, never a native rollback', async () => {
  const { native, docs, password } = await fixture()
  const failing = documents(Object.fromEntries(docs.files), true)
  await expect(changeOfflineLibraryPassword({
    session: session({ fingerprint: b64(9), iat: 140 }),
    currentPassword: password,
    newPassword: 'a completely new library password',
    nowSeconds: 150,
  }, { documents: failing, ...native.io() })).rejects.toMatchObject({ kind: 'needs-repair' })
  expect(native.calls).toEqual(['verify', 'rotate'])
  expect(native.material.passwordGeneration).toBe(2)
  expect(failing.files.get('offline-library.json')).toBe(docs.files.get('offline-library.json'))
})

test('older issuance, account mismatch and malformed rows fail before native work', async () => {
  const { native, docs } = await fixture()
  await expect(rebindOfflineLibrary(
    { session: session({ iat: 99 }), nowSeconds: 150 }, native.io(),
  )).rejects.toMatchObject({ kind: 'stale-session' })
  await expect(reactivateOfflineLibrary(
    { session: session({ account: 'account-2' }), nowSeconds: 150 }, { documents: docs, ...native.io() },
  )).rejects.toMatchObject({ kind: 'account-mismatch' })
  await expect(resetOfflineLibraryPassword({
    session: session(), newPassword: 'reset library password', rows: [row({ owner: 'someone-else' })], nowSeconds: 150,
  }, { documents: docs, ...native.io() })).rejects.toMatchObject({ kind: 'invalid-input' })
  expect(native.calls).toEqual([])
})

test('short replacement passwords are rejected before the old password is consumed', async () => {
  const { native, docs, password } = await fixture()
  await expect(changeOfflineLibraryPassword({
    session: session(), currentPassword: password, newPassword: 'abcde', nowSeconds: 150,
  }, { documents: docs, ...native.io() })).rejects.toMatchObject({ kind: 'invalid-input' })
  await expect(resetOfflineLibraryPassword({
    session: session(), newPassword: 'abcde', rows: [row()], nowSeconds: 150,
  }, { documents: docs, ...native.io() })).rejects.toMatchObject({ kind: 'invalid-input' })
  expect(native.calls).toEqual([])
})


test('password-confirmed refresh adds a rebuilt gallery while preserving password material', async () => {
  const added = row({ id: 'gallery-2', slug: 'gallery-two', title: 'Gallery Two' })
  const { native, docs, password, rows } = await fixture()
  native.material.blocked = ['0'.repeat(32)]
  const verifierBefore = native.verifier
  const kdfBefore = JSON.stringify(native.material.kdf)
  const result = await refreshOfflineLibrary({
    session: session({ fingerprint: b64(9), iat: 140 }),
    password,
    rows: [...rows, added],
    expectedSlot: native.material.slot,
    authorized: () => true,
    nowSeconds: 150,
  }, { documents: docs, ...native.io() })
  expect(result.rows).toBe(2)
  expect(native.calls).toEqual(['verify', 'refresh'])
  expect(native.material.passwordGeneration).toBe(1)
  expect(native.material.snapshotGeneration).toBe(2)
  expect(native.material.blocked).toBeUndefined()
  expect(native.verifier).toBe(verifierBefore)
  expect(JSON.stringify(native.material.kdf)).toBe(kdfBefore)

  const stored = docs.files.get('offline-library.json') as string
  const keys = await deriveLibraryKeys(password, native.material.kdf)
  const opened = await decryptOfflineSnapshot(keys.key, {
    account: native.material.account,
    device: native.material.device,
    origin: native.material.origin,
    passwordGeneration: 1,
    snapshotGeneration: 2,
  }, stored, native.material.digest)
  expect(opened.plaintext).toBe(snapshotPayload([...rows, added]))
  expect(opened.index?.length).toBe(2)
  expect(stored).not.toContain('Gallery Two')
})

test('a refresh CAS failure leaves the previously authenticated snapshot readable', async () => {
  const added = row({ id: 'gallery-2', slug: 'gallery-two', title: 'Gallery Two' })
  const { native, docs, password, rows, sealed } = await fixture()
  const base = native.io()
  const io = {
    ...base,
    refreshNative: async () => { throw Error('library-lock-stale') },
  }
  await expect(refreshOfflineLibrary({
    session: session({ fingerprint: b64(9), iat: 140 }),
    password,
    rows: [...rows, added],
    expectedSlot: native.material.slot,
    authorized: () => true,
    nowSeconds: 150,
  }, { documents: docs, ...io })).rejects.toMatchObject({ kind: 'stale-revision' })

  const stored = docs.files.get('offline-library.json') as string
  expect(JSON.parse(stored).version).toBe(2)
  const keys = await deriveLibraryKeys(password, native.material.kdf)
  const opened = await decryptOfflineSnapshot(keys.key, {
    account: native.material.account,
    device: native.material.device,
    origin: native.material.origin,
    passwordGeneration: 1,
    snapshotGeneration: 1,
  }, stored, native.material.digest)
  expect(opened.plaintext).toBe(snapshotPayload(rows))
  expect((await selectOfflineSnapshot(stored, sealed.digest)).payload).toBe(sealed.envelope)
})

test('a wrong refresh password consumes the native verifier and publishes neither envelope', async () => {
  const { native, docs, rows } = await fixture()
  const before = docs.files.get('offline-library.json')
  await expect(refreshOfflineLibrary({
    session: session(), password: 'wrong password', rows,
    expectedSlot: native.material.slot, authorized: () => true, nowSeconds: 150,
  }, { documents: docs, ...native.io() })).rejects.toMatchObject({ kind: 'incorrect-password' })
  expect(native.calls).toEqual(['verify'])
  expect(native.material.failedAttempts).toBe(1)
  expect(docs.files.get('offline-library.json')).toBe(before)
})

test('refresh requires active state, nonempty rebuilt rows and the retained preparation revision', async () => {
  const revoked = await fixture('revoked')
  await expect(refreshOfflineLibrary({
    session: session(), password: revoked.password, rows: revoked.rows,
    expectedSlot: revoked.native.material.slot, authorized: () => true, nowSeconds: 150,
  }, { documents: revoked.docs, ...revoked.native.io() })).rejects.toMatchObject({ kind: 'revoked' })

  const active = await fixture()
  await expect(refreshOfflineLibrary({
    session: session(), password: active.password, rows: [],
    expectedSlot: active.native.material.slot, authorized: () => true, nowSeconds: 150,
  }, { documents: active.docs, ...active.native.io() })).rejects.toMatchObject({ kind: 'invalid-input' })
  await expect(refreshOfflineLibrary({
    session: session(), password: active.password, rows: active.rows,
    expectedSlot: slotFor(99), authorized: () => true, nowSeconds: 150,
  }, { documents: active.docs, ...active.native.io() })).rejects.toMatchObject({ kind: 'stale-revision' })
  expect(active.native.calls).toEqual([])
})

test('authorization loss before refresh commit leaves the previous snapshot selected', async () => {
  const { native, docs, password, rows, sealed } = await fixture()
  let allowed = true
  const writingDocs = {
    files: docs.files,
    read: docs.read,
    write: async (name: 'library-prefs.json' | 'offline-library.json', contents: string) => {
      await docs.write(name, contents)
      if (name === 'offline-library.json' && contents.includes('"previous"')) allowed = false
    },
  }
  await expect(refreshOfflineLibrary({
    session: session({ fingerprint: b64(9), iat: 140 }), password, rows,
    expectedSlot: native.material.slot, authorized: () => allowed, nowSeconds: 150,
  }, { documents: writingDocs, ...native.io() })).rejects.toMatchObject({ kind: 'authorization-lost' })
  expect(native.calls).toEqual(['verify'])
  const stored = docs.files.get('offline-library.json') as string
  expect(JSON.parse(stored).version).toBe(2)
  expect((await selectOfflineSnapshot(stored, sealed.digest)).payload).toBe(sealed.envelope)
})
