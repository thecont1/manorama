import { expect, test } from 'bun:test'
import {
  changeOfflineLibraryPassword,
  OfflineLifecycleError,
  reactivateOfflineLibrary,
  rebindOfflineLibrary,
  resetOfflineLibraryPassword,
  syncOfflineLibrarySession,
} from './offline-lifecycle'
import type { OfflineLifecycleIO } from './offline-lifecycle'
import type { LibraryLockMaterial, LibraryLockOutcome, LibraryLockSessionRebinding } from './library-lock-ipc'
import type { OfflineSessionProof, PrivateDocuments } from './offline-enrollment'
import { decryptSnapshot, deriveLibraryKeys, sealSnapshot } from './offline-unlock'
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
    'rotateNative' | 'resetNative' | 'revokeNative'> {
    return {
      readNativeMaterial: async () => clone(this.material),
      rebindNative: async (slot, next) => this.rebind(slot, next),
      reactivateNative: async (slot, next) => this.reactivate(slot, next),
      verifyNative: async (slot, candidate) => this.verify(slot, candidate),
      rotateNative: async (slot, rotation) => this.rotate(slot, rotation),
      resetNative: async (slot, reset) => this.reset(slot, reset),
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
    draft.exp = next.exp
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
    })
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
    iat: 100, highestIat: 100, exp: 1000, trustedAt: 100, observedAt: 100,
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
  expect(result.material.digest).toBe(sealed.digest)
  expect(result.material.passwordGeneration).toBe(1)
  expect(native.calls).toEqual(['rebind'])
  expect(docs.files.get('offline-library.json')).toBe(sealed.envelope)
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
  const { native, sealed } = await fixture('revoked')
  const proof = session({ fingerprint: b64(9), iat: 140 })
  const result = await reactivateOfflineLibrary({ session: proof, nowSeconds: 150 }, native.io())
  expect(result.material.state).toBe('active')
  expect(result.material.digest).toBe(sealed.digest)
  expect(result.material.passwordGeneration).toBe(1)
  expect(result.material.failedAttempts).toBe(0)
  expect(native.calls).toEqual(['reactivate'])
})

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
  const plaintext = await decryptSnapshot(keys.key, {
    account: native.material.account,
    device: native.material.device,
    origin: native.material.origin,
    passwordGeneration: 2,
    snapshotGeneration: 2,
  }, docs.files.get('offline-library.json') as string, native.material.digest)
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
    { session: session({ account: 'account-2' }), nowSeconds: 150 }, native.io(),
  )).rejects.toMatchObject({ kind: 'account-mismatch' })
  await expect(resetOfflineLibraryPassword({
    session: session(), newPassword: 'reset library password', rows: [row({ owner: 'someone-else' })], nowSeconds: 150,
  }, { documents: docs, ...native.io() })).rejects.toMatchObject({ kind: 'invalid-input' })
  expect(native.calls).toEqual([])
})

test('short replacement passwords are rejected before the old password is consumed', async () => {
  const { native, docs, password } = await fixture()
  await expect(changeOfflineLibraryPassword({
    session: session(), currentPassword: password, newPassword: 'short', nowSeconds: 150,
  }, { documents: docs, ...native.io() })).rejects.toMatchObject({ kind: 'invalid-input' })
  expect(native.calls).toEqual([])
})
