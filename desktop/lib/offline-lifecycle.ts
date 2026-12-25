import { meetsLibraryPasswordMinimum } from './library-password-policy'
import { invoke } from '@tauri-apps/api/core'
import {
  libraryLockErrorKind,
  readLibraryLockMaterial,
  rebindLibraryLock,
  reactivateLibraryLock,
  refreshLibraryLock,
  resetLibraryLockPassword,
  rotateLibraryLockPassword,
  revokeLibraryLock,
  validLibraryLockSessionRebinding,
  verifyLibraryLockPassword,
  type LibraryLockKdf,
  type LibraryLockMaterial,
  type LibraryLockOutcome,
  type LibraryLockSessionRebinding,
} from './library-lock-ipc'
import { desktopPrivateDocuments, type OfflineSessionProof, type PrivateDocuments } from './offline-enrollment'
import { snapshotPayload } from './offline-ownership'
import { deriveLibraryKeys, type SnapshotBinding } from './offline-unlock'
import {
  decryptOfflineSnapshot,
  offlineSnapshotTransitionContainer,
  sealOfflineSnapshot,
  selectOfflineSnapshot,
} from './offline-snapshot'
import { revokeOfflineLibrary } from './offline-access'
import { enqueueOfflineLibraryWork } from './offline-queue'
import { offlineGrantExpiryForTrustedAt } from './offline-grant'
import type { SavedRow } from './offline-library'

const OFFLINE_LIBRARY_FILE = 'offline-library.json'

export type OfflineLifecycleErrorKind =
  | 'invalid-input'
  | 'incorrect-password'
  | 'not-enrolled'
  | 'revoked'
  | 'account-mismatch'
  | 'stale-session'
  | 'stale-revision'
  | 'transition-refused'
  | 'needs-repair'
  | 'native-unavailable'
  | 'authorization-lost'

export class OfflineLifecycleError extends Error {
  constructor(readonly kind: OfflineLifecycleErrorKind, message: string) {
    super(message)
    this.name = 'OfflineLifecycleError'
  }
}

const invalid = (message = 'Invalid offline Library transition'): never => {
  throw new OfflineLifecycleError('invalid-input', message)
}
const repair = (): never => {
  throw new OfflineLifecycleError('needs-repair', 'Offline Library access needs repair')
}
const unavailable = (): never => {
  throw new OfflineLifecycleError('native-unavailable', 'Secure storage is unavailable')
}

const validProof = (session: OfflineSessionProof, nowSeconds: number): boolean =>
  Boolean(session) && typeof session.account === 'string' && session.account.trim().length > 0 &&
  typeof session.ownerSlug === 'string' && session.ownerSlug.trim().length > 0 &&
  session.origin === 'https://manorama.xyz' && Number.isSafeInteger(nowSeconds) &&
  session.iat <= nowSeconds && nowSeconds < session.exp &&
  validLibraryLockSessionRebinding({
    account: session.account,
    fingerprint: session.fingerprint,
    iat: session.iat,
    exp: session.exp,
  })

const sessionBinding = (session: OfflineSessionProof): LibraryLockSessionRebinding => ({
  account: session.account,
  fingerprint: session.fingerprint,
  iat: session.iat,
  exp: session.exp,
})

const readFailure = (error: unknown): never => {
  const kind = libraryLockErrorKind(error)
  if (kind === 'pending' || kind === 'corrupt' || kind === 'repair') return repair()
  return unavailable()
}

const transitionFailure = (error: unknown): never => {
  const kind = libraryLockErrorKind(error)
  if (kind === 'pending' || kind === 'corrupt' || kind === 'repair') return repair()
  if (kind === 'stale') {
    throw new OfflineLifecycleError('stale-revision', 'Offline Library state changed during the transition')
  }
  if (kind === 'invalid' || kind === 'overflow') {
    throw new OfflineLifecycleError('transition-refused', 'The offline Library transition was refused')
  }
  return unavailable()
}

export type OfflineLifecycleIO = {
  documents: PrivateDocuments
  readNativeMaterial(): Promise<LibraryLockMaterial | null>
  rebindNative(expectedSlot: string, session: LibraryLockSessionRebinding): Promise<LibraryLockOutcome>
  reactivateNative(expectedSlot: string, session: LibraryLockSessionRebinding): Promise<LibraryLockOutcome>
  verifyNative(expectedSlot: string, candidate: string): Promise<LibraryLockOutcome>
  rotateNative(expectedSlot: string, rotation: {
    session: LibraryLockSessionRebinding
    candidate: string
    kdf: LibraryLockKdf
    verifier: string
    digest: string
  }): Promise<LibraryLockOutcome>
  resetNative(expectedSlot: string, reset: {
    session: LibraryLockSessionRebinding
    kdf: LibraryLockKdf
    verifier: string
    digest: string
  }): Promise<LibraryLockOutcome>
  refreshNative(expectedSlot: string, refresh: {
    session: LibraryLockSessionRebinding
    candidate: string
    digest: string
  }): Promise<LibraryLockOutcome>
  revokeNative(expectedSlot: string): Promise<LibraryLockOutcome>
}

const readMaterial = async (io: Pick<OfflineLifecycleIO, 'readNativeMaterial'>) =>
  io.readNativeMaterial().catch((error: unknown) => readFailure(error))

const requireProof = (session: OfflineSessionProof, nowSeconds?: number): void => {
  if (!validProof(session, nowSeconds ?? Math.floor(Date.now() / 1000))) invalid()
}

/** Activation may never resurrect a grant whose authenticated snapshot file
 *  is gone or no longer selected by the native digest: reactivation would
 *  otherwise advertise an offline Library whose first unlock necessarily
 *  fails. Reset is the deliberate rebuild path and therefore does not call
 *  this helper. */
const requirePinnedSnapshot = async (documents: PrivateDocuments, digest: string): Promise<void> => {
  let stored: string | null = null
  try {
    stored = await documents.read(OFFLINE_LIBRARY_FILE)
  } catch { repair() }
  if (typeof stored !== 'string' || !stored) repair()
  await selectOfflineSnapshot(stored as string, digest).catch(() => repair())
}

const requireNewPassword = (password: string): void => {
  if (!meetsLibraryPasswordMinimum(password)) invalid()
}

const requireMatchingMaterial = (
  material: LibraryLockMaterial | null,
  session: OfflineSessionProof,
): LibraryLockMaterial => {
  if (!material) throw new OfflineLifecycleError('not-enrolled', 'Offline Library access is not enrolled')
  if (material.account !== session.account) {
    throw new OfflineLifecycleError('account-mismatch', 'Offline Library access belongs to another account')
  }
  if (session.iat < material.highestIat) {
    throw new OfflineLifecycleError('stale-session', 'The verified session is older than the recorded issuance')
  }
  return material
}

const sameKdf = (material: LibraryLockMaterial, spec: LibraryLockKdf): boolean =>
  material.kdf.alg === spec.alg && material.kdf.dkLen === spec.dkLen &&
  material.kdf.hash === spec.hash && material.kdf.iterations === spec.iterations &&
  material.kdf.normalization === spec.normalization && material.kdf.salt === spec.salt &&
  material.kdf.version === spec.version

const samePasswordState = (before: LibraryLockMaterial, after: LibraryLockMaterial): boolean =>
  after.digest === before.digest && after.passwordGeneration === before.passwordGeneration &&
  after.snapshotGeneration === before.snapshotGeneration && sameKdf(after, before.kdf)

const sameIdentity = (before: LibraryLockMaterial, after: LibraryLockMaterial): boolean =>
  after.account === before.account && after.backend === before.backend &&
  after.device === before.device && after.origin === before.origin

const sameBlocked = (before: LibraryLockMaterial, after: LibraryLockMaterial): boolean => {
  const left = before.blocked ?? []
  const right = after.blocked ?? []
  return left.length === right.length && left.every((entry, index) => entry === right[index])
}

const verifySessionCommit = (
  before: LibraryLockMaterial,
  after: LibraryLockMaterial | null,
  slot: string,
  session: OfflineSessionProof,
): LibraryLockMaterial => {
  if (!after || after.slot !== slot || !sameIdentity(before, after) ||
      after.fingerprint !== session.fingerprint || after.iat !== session.iat ||
      after.highestIat !== session.iat || after.exp !== offlineGrantExpiryForTrustedAt(after.trustedAt) ||
      after.trustedAt !== after.observedAt || after.observedAt < before.observedAt ||
      after.failedAttempts !== before.failedAttempts || after.nextAttemptAt !== before.nextAttemptAt ||
      !samePasswordState(before, after) || !sameBlocked(before, after)) repair()
  return after as LibraryLockMaterial
}

const verifyPasswordCommit = (
  before: LibraryLockMaterial,
  after: LibraryLockMaterial | null,
  slot: string,
  session: OfflineSessionProof,
  spec: LibraryLockKdf,
  digest: string,
  resetRows: boolean,
): LibraryLockMaterial => {
  if (!after || after.slot !== slot || !sameIdentity(before, after) ||
      after.state !== before.state ||
      after.fingerprint !== session.fingerprint || after.iat !== session.iat ||
      after.highestIat !== session.iat || after.exp !== offlineGrantExpiryForTrustedAt(after.trustedAt) ||
      after.trustedAt !== after.observedAt || after.observedAt < before.observedAt ||
      after.failedAttempts !== 0 || after.nextAttemptAt !== 0 ||
      after.digest !== digest || !sameKdf(after, spec) ||
      after.passwordGeneration !== before.passwordGeneration + 1 ||
      after.snapshotGeneration !== before.snapshotGeneration + 1 ||
      (resetRows ? after.blocked !== undefined : !sameBlocked(before, after))) repair()
  return after as LibraryLockMaterial
}

const verifyRefreshCommit = (
  before: LibraryLockMaterial,
  after: LibraryLockMaterial | null,
  slot: string,
  session: OfflineSessionProof,
  digest: string,
): LibraryLockMaterial => {
  if (!after || after.slot !== slot || !sameIdentity(before, after) ||
      after.state !== 'active' ||
      after.fingerprint !== session.fingerprint || after.iat !== session.iat ||
      after.highestIat !== session.iat || after.exp !== offlineGrantExpiryForTrustedAt(after.trustedAt) ||
      after.trustedAt !== after.observedAt || after.observedAt < before.observedAt ||
      after.failedAttempts !== 0 || after.nextAttemptAt !== 0 ||
      after.digest !== digest || !sameKdf(after, before.kdf) ||
      after.passwordGeneration !== before.passwordGeneration ||
      after.snapshotGeneration !== before.snapshotGeneration + 1 ||
      after.blocked !== undefined) repair()
  return after as LibraryLockMaterial
}

/** Replace the binding of an active grant after server verification. The
 *  seven-day proof is only the online authentication input; native code
 *  derives the separate thirty-day offline expiry from trusted native time. This never
 *  reactivates a revoked grant. */
export const rebindOfflineLibrary = async (
  input: { session: OfflineSessionProof; nowSeconds?: number },
  io: Pick<OfflineLifecycleIO, 'readNativeMaterial' | 'rebindNative'>,
): Promise<{ material: LibraryLockMaterial; revision: string }> => {
  requireProof(input.session, input.nowSeconds)
  const before = requireMatchingMaterial(await readMaterial(io), input.session)
  if (before.state !== 'active') throw new OfflineLifecycleError('revoked', 'Offline Library access was revoked')
  const outcome = await io.rebindNative(before.slot, sessionBinding(input.session))
    .catch((error: unknown) => transitionFailure(error))
  const after = verifySessionCommit(
    before, await readMaterial(io), outcome.slot, input.session)
  if (after.state !== 'active') repair()
  return { material: after, revision: outcome.slot }
}

/** Explicitly re-enable offline viewing after revocation. This is separate
 *  from ordinary session synchronization so sign-in alone never silently
 *  reverses a sign-out or server rejection. */
export const reactivateOfflineLibrary = async (
  input: { session: OfflineSessionProof; nowSeconds?: number; authorized?: () => boolean },
  io: Pick<OfflineLifecycleIO, 'documents' | 'readNativeMaterial' | 'reactivateNative'>,
): Promise<{ material: LibraryLockMaterial; revision: string }> => {
  requireProof(input.session, input.nowSeconds)
  const before = requireMatchingMaterial(await readMaterial(io), input.session)
  if (before.state !== 'revoked') {
    throw new OfflineLifecycleError('transition-refused', 'Offline Library access is not revoked')
  }
  await requirePinnedSnapshot(io.documents, before.digest)
  // The proof was verified before this work was enqueued; the commit itself
  // must not land for a sign-in the owner has already left. The same check
  // the refresh transition runs immediately before its native commit —
  // the slot compare-and-swap remains the safeguard against a revocation
  // serialized after it.
  if (input.authorized && input.authorized() !== true) {
    throw new OfflineLifecycleError('authorization-lost', 'Offline Library authorization was lost')
  }
  const outcome = await io.reactivateNative(before.slot, sessionBinding(input.session))
    .catch((error: unknown) => transitionFailure(error))
  const after = verifySessionCommit(
    before, await readMaterial(io), outcome.slot, input.session)
  if (after.state !== 'active') repair()
  return { material: after, revision: outcome.slot }
}

export type OfflineSessionSync =
  | 'absent'
  | 'revoked'
  | 'rebound'
  | 'account-mismatch-revoked'

/** Synchronize a freshly verified sign-in with the device record. Active
 *  grants rebind; revoked grants stay revoked; a record belonging to another
 *  immutable account is revoked immediately because account switching must
 *  not inherit custody. */
export const syncOfflineLibrarySession = async (
  input: { session: OfflineSessionProof; nowSeconds?: number },
  io: Pick<OfflineLifecycleIO, 'readNativeMaterial' | 'rebindNative' | 'revokeNative'>,
): Promise<OfflineSessionSync> => {
  requireProof(input.session, input.nowSeconds)
  const material = await readMaterial(io)
  if (!material) return 'absent'
  if (material.account !== input.session.account) {
    await revokeOfflineLibrary(io)
    return 'account-mismatch-revoked'
  }
  if (material.state === 'revoked') return 'revoked'
  await rebindOfflineLibrary(input, io)
  return 'rebound'
}

const bindingFor = (material: LibraryLockMaterial): SnapshotBinding => ({
  account: material.account,
  device: material.device,
  origin: material.origin,
  passwordGeneration: material.passwordGeneration,
  snapshotGeneration: material.snapshotGeneration,
})

const nextBindingFor = (material: LibraryLockMaterial): SnapshotBinding => ({
  ...bindingFor(material),
  passwordGeneration: material.passwordGeneration + 1,
  snapshotGeneration: material.snapshotGeneration + 1,
})

const writeActivatedEnvelope = async (
  documents: PrivateDocuments,
  envelope: string,
  readback: () => Promise<LibraryLockMaterial | null>,
  expected: LibraryLockMaterial,
): Promise<void> => {
  // Native has already committed. A failure here is therefore repair state,
  // never a compensating native rollback or delete: the authenticated record
  // is the truthful high-water mark and recovery must be explicit.
  try {
    await documents.write(OFFLINE_LIBRARY_FILE, envelope)
    if (await documents.read(OFFLINE_LIBRARY_FILE) !== envelope) repair()
    const material = await readback()
    if (!material || material.slot !== expected.slot || material.digest !== expected.digest ||
        material.state !== expected.state || material.passwordGeneration !== expected.passwordGeneration ||
        material.snapshotGeneration !== expected.snapshotGeneration) repair()
  } catch (error) {
    if (error instanceof OfflineLifecycleError) throw error
    repair()
  }
}

/** Change the Library password after online verification plus the old
 *  password. The old candidate is first submitted to the persistent native
 *  verifier so decryption failure can mean only envelope corruption, never a
 *  zero-cost local password bypass. Native rotation then atomically installs
 *  the fresh binding, verifier, digest and generations before the new
 *  envelope replaces the old one. */
export const changeOfflineLibraryPassword = async (
  input: {
    session: OfflineSessionProof
    currentPassword: string
    newPassword: string
    authorized?: () => boolean
    nowSeconds?: number
  },
  io: Pick<OfflineLifecycleIO,
    'documents' | 'readNativeMaterial' | 'verifyNative' | 'rotateNative'>,
): Promise<{ revision: string }> => {
  requireProof(input.session, input.nowSeconds)
  if (typeof input.currentPassword !== 'string') invalid()
  requireNewPassword(input.newPassword)
  const initial = requireMatchingMaterial(await readMaterial(io), input.session)
  const currentKeys = await deriveLibraryKeys(input.currentPassword, initial.kdf, { enforceMinimum: false })
    .catch(() => invalid())
  const verified = await io.verifyNative(initial.slot, currentKeys.verifier)
    .catch((error: unknown) => transitionFailure(error))
  if (!verified.accepted || !meetsLibraryPasswordMinimum(input.currentPassword)) {
    throw new OfflineLifecycleError('incorrect-password', 'Incorrect Library password')
  }
  const before = requireMatchingMaterial(await readMaterial(io), input.session)
  if (before.slot !== verified.slot || before.state !== initial.state ||
      before.digest !== initial.digest || !sameKdf(before, initial.kdf)) repair()

  let plaintext = ''
  let priorIndex
  let priorRowCount
  try {
    const envelope = await io.documents.read(OFFLINE_LIBRARY_FILE)
    if (!envelope) repair()
    const decrypted = await decryptOfflineSnapshot(currentKeys.key, bindingFor(before), envelope as string, before.digest)
    plaintext = decrypted.plaintext
    priorIndex = decrypted.index
    priorRowCount = decrypted.rowCount
  } catch (error) {
    if (error instanceof OfflineLifecycleError) throw error
    repair()
  }

  const binding = nextBindingFor(before)
  const sealed = await sealOfflineSnapshot(input.newPassword, binding, plaintext,
    priorIndex ? { index: priorIndex, ...(priorRowCount === undefined ? {} : { rowCount: priorRowCount }) } : {})
    .catch((error: unknown) => invalid(error instanceof Error ? error.message : 'Invalid Library password'))
  // The password was proven and the snapshot resealed for a sign-in the
  // commit must still belong to — the ceremony's proof predates the
  // serialized work, so authorization is rechecked at the commit edge,
  // exactly as in the refresh transition.
  if (input.authorized && input.authorized() !== true) {
    throw new OfflineLifecycleError('authorization-lost', 'Offline Library authorization was lost')
  }
  const outcome = await io.rotateNative(before.slot, {
    session: sessionBinding(input.session),
    candidate: currentKeys.verifier,
    kdf: sealed.spec,
    verifier: sealed.verifier,
    digest: sealed.digest,
  }).catch((error: unknown) => transitionFailure(error))
  if (!outcome.accepted) {
    throw new OfflineLifecycleError('incorrect-password', 'Incorrect Library password')
  }
  const after = verifyPasswordCommit(
    before, await readMaterial(io), outcome.slot, input.session, sealed.spec, sealed.digest, false)
  await writeActivatedEnvelope(io.documents, sealed.envelope, () => readMaterial(io), after)
  return { revision: outcome.slot }
}

/** Reset a forgotten password after fresh online proof for the same
 *  immutable account. The rows must be rebuilt from current online custody:
 *  without the old password there is deliberately no attempt to decrypt the
 *  prior snapshot. Active/revoked state is preserved exactly. */
export const resetOfflineLibraryPassword = async (
  input: {
    session: OfflineSessionProof
    newPassword: string
    rows: readonly SavedRow[]
    expectedSlot?: string
    authorized?: () => boolean
    nowSeconds?: number
  },
  io: Pick<OfflineLifecycleIO, 'documents' | 'readNativeMaterial' | 'resetNative'>,
): Promise<{ revision: string; rows: number }> => {
  requireProof(input.session, input.nowSeconds)
  requireNewPassword(input.newPassword)
  if (!Array.isArray(input.rows)) invalid()
  const before = requireMatchingMaterial(await readMaterial(io), input.session)
  if (input.expectedSlot !== undefined && before.slot !== input.expectedSlot) {
    throw new OfflineLifecycleError('stale-revision', 'Offline Library state changed during preparation')
  }
  if (input.rows.some(row => row.account !== input.session.account || (row.kind === 'cloud' && row.owner !== input.session.ownerSlug))) invalid()
  let plaintext = ''
  try {
    plaintext = snapshotPayload(input.rows)
  } catch { invalid() }

  const binding = nextBindingFor(before)
  const sealed = await sealOfflineSnapshot(input.newPassword, binding, plaintext, { rows: input.rows })
    .catch((error: unknown) => invalid(error instanceof Error ? error.message : 'Invalid Library password'))
  if (input.authorized && input.authorized() !== true) {
    throw new OfflineLifecycleError('authorization-lost', 'Offline Library authorization was lost')
  }
  const outcome = await io.resetNative(before.slot, {
    session: sessionBinding(input.session),
    kdf: sealed.spec,
    verifier: sealed.verifier,
    digest: sealed.digest,
  }).catch((error: unknown) => transitionFailure(error))
  const after = verifyPasswordCommit(
    before, await readMaterial(io), outcome.slot, input.session, sealed.spec, sealed.digest, true)
  await writeActivatedEnvelope(io.documents, sealed.envelope, () => readMaterial(io), after)
  return { revision: outcome.slot, rows: input.rows.length }
}

const requireRefreshMaterial = (
  material: LibraryLockMaterial | null,
  session: OfflineSessionProof,
  nowSeconds: number,
): LibraryLockMaterial => {
  const current = requireMatchingMaterial(material, session)
  if (current.state !== 'active') throw new OfflineLifecycleError('revoked', 'Offline Library access was revoked')
  if (nowSeconds >= current.exp) throw new OfflineLifecycleError('transition-refused', 'Offline Library access has expired')
  return current
}

const sameSnapshotState = (left: LibraryLockMaterial, right: LibraryLockMaterial): boolean =>
  sameIdentity(left, right) && left.state === right.state && left.digest === right.digest &&
  left.fingerprint === right.fingerprint && left.iat === right.iat && left.highestIat === right.highestIat &&
  left.exp === right.exp && left.trustedAt === right.trustedAt &&
  left.passwordGeneration === right.passwordGeneration && left.snapshotGeneration === right.snapshotGeneration &&
  sameKdf(left, right.kdf) && sameBlocked(left, right)

const writePreparedContainer = async (
  documents: PrivateDocuments,
  current: string,
  previous: string,
): Promise<string> => {
  const container = offlineSnapshotTransitionContainer(current, previous)
  try {
    await documents.write(OFFLINE_LIBRARY_FILE, container)
    if (await documents.read(OFFLINE_LIBRARY_FILE) !== container) repair()
  } catch (error) {
    if (error instanceof OfflineLifecycleError) throw error
    repair()
  }
  return container
}

/** Rebuild and refresh the encrypted snapshot after online proof plus the
 *  current Library password. The persistent native attempt happens before
 *  callers may rely on any locally displayed row titles; the transitional
 *  two-envelope container is written before native commit so a rejected CAS
 *  or interruption leaves the previously authenticated snapshot selectable. */
export const refreshOfflineLibrary = async (
  input: {
    session: OfflineSessionProof
    password: string
    rows: readonly SavedRow[]
    expectedSlot: string
    authorized: () => boolean
    nowSeconds?: number
  },
  io: Pick<OfflineLifecycleIO, 'documents' | 'readNativeMaterial' | 'verifyNative' | 'refreshNative'>,
): Promise<{ revision: string; rows: number }> => {
  const nowSeconds = input.nowSeconds ?? Math.floor(Date.now() / 1000)
  requireProof(input.session, nowSeconds)
  if (!Number.isSafeInteger(nowSeconds) || typeof input.password !== 'string' ||
      typeof input.expectedSlot !== 'string' || !input.expectedSlot || typeof input.authorized !== 'function' ||
      !Array.isArray(input.rows) || input.rows.length === 0) invalid()
  if (input.authorized() !== true) {
    throw new OfflineLifecycleError('authorization-lost', 'Offline Library authorization was lost')
  }
  const initial = requireRefreshMaterial(await readMaterial(io), input.session, nowSeconds)
  if (initial.slot !== input.expectedSlot) {
    throw new OfflineLifecycleError('stale-revision', 'Offline Library state changed during preparation')
  }

  // The candidate is a persistent native attempt before any plaintext-derived
  // confirmation is allowed to be shown. Failure counters and throttling are
  // therefore identical to unlock and rotation.
  const keys = await deriveLibraryKeys(input.password, initial.kdf, { enforceMinimum: false })
    .catch(() => invalid())
  const verified = await io.verifyNative(initial.slot, keys.verifier)
    .catch((error: unknown) => transitionFailure(error))
  if (!verified.accepted || !meetsLibraryPasswordMinimum(input.password)) {
    throw new OfflineLifecycleError('incorrect-password', 'Incorrect Library password')
  }

  const before = requireRefreshMaterial(await readMaterial(io), input.session, nowSeconds)
  if (before.slot !== verified.slot || !sameSnapshotState(initial, before)) repair()
  if (input.authorized() !== true) {
    throw new OfflineLifecycleError('authorization-lost', 'Offline Library authorization was lost')
  }
  if (input.rows.some(row => row.account !== input.session.account || (row.kind === 'cloud' && row.owner !== input.session.ownerSlug))) invalid()

  let plaintext = ''
  try {
    plaintext = snapshotPayload(input.rows)
  } catch { invalid() }
  const binding: SnapshotBinding = {
    ...bindingFor(before),
    snapshotGeneration: before.snapshotGeneration + 1,
  }
  const sealed = await sealOfflineSnapshot(input.password, binding, plaintext, {
    rows: input.rows,
    spec: before.kdf,
  }).catch((error: unknown) => invalid(error instanceof Error ? error.message : 'Invalid Library password'))
  if (sealed.verifier !== keys.verifier) invalid()

  let stored: string | null = null
  try {
    stored = await io.documents.read(OFFLINE_LIBRARY_FILE)
  } catch { repair() }
  if (typeof stored !== 'string' || !stored) repair()
  const previous = (await selectOfflineSnapshot(stored as string, before.digest)).payload
  await writePreparedContainer(io.documents, sealed.envelope, previous)

  // Authorization and revision are checked after all preparation and the
  // publication write, immediately before the native commit. Any concurrent
  // enrollment mutation advances the authenticated slot and makes this CAS
  // impossible rather than merely overwriting evidence.
  if (input.authorized() !== true) {
    throw new OfflineLifecycleError('authorization-lost', 'Offline Library authorization was lost')
  }
  const immediate = requireRefreshMaterial(await readMaterial(io), input.session, nowSeconds)
  if (immediate.slot !== before.slot || !sameSnapshotState(before, immediate)) {
    throw new OfflineLifecycleError('stale-revision', 'Offline Library state changed during the transition')
  }

  const outcome = await io.refreshNative(before.slot, {
    session: sessionBinding(input.session),
    candidate: keys.verifier,
    digest: sealed.digest,
  }).catch((error: unknown) => transitionFailure(error))
  if (!outcome.accepted) {
    throw new OfflineLifecycleError('incorrect-password', 'Incorrect Library password')
  }
  const after = verifyRefreshCommit(
    before, await readMaterial(io), outcome.slot, input.session, sealed.digest)
  await writeActivatedEnvelope(io.documents, sealed.envelope, () => readMaterial(io), after)
  return { revision: outcome.slot, rows: input.rows.length }
}

const nativeInvoke = async <T>(command: string, args?: Record<string, unknown>): Promise<T> =>
  invoke<T>(command, args)

const desktopLifecycleIO: OfflineLifecycleIO = {
  documents: desktopPrivateDocuments,
  readNativeMaterial: () => readLibraryLockMaterial(nativeInvoke),
  rebindNative: (expectedSlot, session) => rebindLibraryLock(expectedSlot, session, nativeInvoke),
  reactivateNative: (expectedSlot, session) => reactivateLibraryLock(expectedSlot, session, nativeInvoke),
  verifyNative: (expectedSlot, candidate) => verifyLibraryLockPassword(expectedSlot, candidate, nativeInvoke),
  rotateNative: (expectedSlot, rotation) => rotateLibraryLockPassword(expectedSlot, rotation, nativeInvoke),
  resetNative: (expectedSlot, reset) => resetLibraryLockPassword(expectedSlot, reset, nativeInvoke),
  refreshNative: (expectedSlot, refresh) => refreshLibraryLock(expectedSlot, refresh, nativeInvoke),
  revokeNative: (expectedSlot) => revokeLibraryLock(expectedSlot, nativeInvoke),
}

export const syncDesktopOfflineLibrarySession = (
  input: { session: OfflineSessionProof; nowSeconds?: number },
) => enqueueOfflineLibraryWork(() => syncOfflineLibrarySession(input, desktopLifecycleIO))

export const reactivateDesktopOfflineLibrary = (
  input: { session: OfflineSessionProof; nowSeconds?: number; authorized?: () => boolean },
) => enqueueOfflineLibraryWork(() => reactivateOfflineLibrary(input, desktopLifecycleIO))

export const changeDesktopOfflineLibraryPassword = (
  input: {
    session: OfflineSessionProof
    currentPassword: string
    newPassword: string
    authorized?: () => boolean
    nowSeconds?: number
  },
) => enqueueOfflineLibraryWork(() => changeOfflineLibraryPassword(input, desktopLifecycleIO))

export const resetDesktopOfflineLibraryPassword = (
  input: {
    session: OfflineSessionProof
    newPassword: string
    rows: readonly SavedRow[]
    expectedSlot?: string
    authorized?: () => boolean
    nowSeconds?: number
  },
) => enqueueOfflineLibraryWork(() => resetOfflineLibraryPassword(input, desktopLifecycleIO))

/** Fresh authenticated revision read for preparation-time capture. Password
 *  attempts, rebinds and blocks all rotate the slot, so any revision a
 *  render captured earlier is already stale. */
export const readDesktopOfflineLibraryRevision = async (): Promise<string | null> =>
  (await readLibraryLockMaterial(nativeInvoke).catch(() => null))?.slot ?? null

export const refreshDesktopOfflineLibrary = (
  input: {
    session: OfflineSessionProof
    password: string
    rows: readonly SavedRow[]
    expectedSlot: string
    authorized: () => boolean
    nowSeconds?: number
  },
) => enqueueOfflineLibraryWork(() => refreshOfflineLibrary(input, desktopLifecycleIO))
