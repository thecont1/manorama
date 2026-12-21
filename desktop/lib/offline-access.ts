import { convertFileSrc, invoke } from '@tauri-apps/api/core'
import {
  attemptLibraryLock,
  libraryLockErrorKind,
  readLibraryLockMaterial,
  revokeLibraryLock,
  verifyLibraryLockPassword,
  type LibraryLockMaterial,
} from './library-lock-ipc'
import { LIBRARY_PREFS_FILE } from './library-prefs'
import { deserializeLocalCatalogue } from './catalogue'
import { openSavedSnapshot, type Attestation, type SavedLocalRow, type SavedMirrorRow, type SavedRow } from './offline-library'
import { evidenceForSavedRows } from './offline-ownership'
import { openLocalSavedRow } from './offline-local-resolver'
import type { LocalOwnershipProbe, LocalProbeReply } from './offline-local-ownership'
import { desktopOfflineStore } from './offline-gallery'
import { desktopPrivateDocuments } from './offline-enrollment'
import { enqueueOfflineLibraryWork } from './offline-queue'
import { deriveLibraryKeys, type GrantClock, type SnapshotBinding } from './offline-unlock'
import type { OfflineGalleryLease, OfflineGalleryStore } from '../../native/lib/offline-gallery'

const OFFLINE_LIBRARY_FILE = 'offline-library.json'

export type OfflineUnlockErrorKind =
  | 'invalid-input'
  | 'not-enrolled'
  | 'incorrect-password'
  | 'revoked'
  | 'expired'
  | 'clock-rollback'
  | 'throttled'
  | 'stale-revision'
  | 'attempt-refused'
  | 'needs-repair'
  | 'native-unavailable'
  | 'authorization-lost'

export class OfflineUnlockError extends Error {
  constructor(readonly kind: OfflineUnlockErrorKind, message: string, readonly retryAt?: number) {
    super(message)
    this.name = 'OfflineUnlockError'
  }
}

const invalid = (): never => {
  throw new OfflineUnlockError('invalid-input', 'Invalid offline unlock')
}
const repair = (): never => {
  throw new OfflineUnlockError('needs-repair', 'Offline Library access needs repair')
}
const unavailable = (): never => {
  throw new OfflineUnlockError('native-unavailable', 'Secure storage is unavailable')
}

export type OfflineUnlockIO = {
  documents: {
    read(name: typeof OFFLINE_LIBRARY_FILE | typeof LIBRARY_PREFS_FILE): Promise<string | null>
  }
  readNativeMaterial(): Promise<LibraryLockMaterial | null>
  attemptNative(expectedSlot: string, candidate: string): Promise<{ slot: string; accepted: boolean }>
  evidence(rows: readonly SavedRow[], device: string): Promise<readonly Attestation[]>
  /** Live-folder resolver bound by the caller to the authenticated device
   *  identity. It is optional for cloud-only test embeddings; production
   *  supplies it for mirror and explicitly confirmed local rows. */
  openLocal?(row: SavedMirrorRow | SavedLocalRow, device: string): Promise<OfflineGalleryLease | undefined>
  store: Pick<OfflineGalleryStore, 'open'>
}

export type UnlockOfflineLibraryInput = {
  password: string
  /** Synchronous application authorization — for example “no sign-out or
   *  server rejection has been observed”. Native throttling and expiry are
   *  authoritative; this callback is the local revocation/lockout seam. */
  authorized?: () => boolean
  onLock?: () => void
  environment?: Parameters<typeof openSavedSnapshot>[6]
  nowSeconds?: number
}

const readFailure = (error: unknown): never => {
  const kind = libraryLockErrorKind(error)
  if (kind === 'pending' || kind === 'corrupt' || kind === 'repair') repair()
  throw new OfflineUnlockError('native-unavailable', 'Secure storage is unavailable')
}

const attemptFailure = (error: unknown): never => {
  const kind = libraryLockErrorKind(error)
  if (kind === 'pending' || kind === 'corrupt' || kind === 'repair') repair()
  if (kind === 'stale') {
    throw new OfflineUnlockError('stale-revision', 'Offline Library state changed during the attempt')
  }
  if (kind === 'invalid' || kind === 'overflow') {
    throw new OfflineUnlockError('attempt-refused', 'The offline unlock attempt was refused')
  }
  throw new OfflineUnlockError('native-unavailable', 'Secure storage is unavailable')
}

const bindingFor = (material: LibraryLockMaterial): SnapshotBinding => ({
  account: material.account,
  device: material.device,
  origin: material.origin,
  passwordGeneration: material.passwordGeneration,
  snapshotGeneration: material.snapshotGeneration,
})

const grantFor = (material: LibraryLockMaterial): GrantClock => ({
  trustedAt: material.trustedAt,
  observedAt: material.observedAt,
  highestIat: material.highestIat,
  iat: material.iat,
  exp: material.exp,
})

/** Authenticate one password attempt through native storage, then open the
 *  digest-pinned encrypted snapshot into the scoped read-only viewer.
 *
 *  Ordering matters: the verifier candidate is the HKDF `verify` output —
 *  never the password or snapshot key — and it is compared only inside the
 *  authenticated native transition, which owns persistent failure counters,
 *  backoff, expiry, clock-rollback refusal and compare-and-swap. The AES-GCM
 *  snapshot key stays in this process. A wrong password is therefore a
 *  durable native failure even when it is shorter than the enrollment floor;
 *  the minimum length is a password-setting policy, not a verification
 *  shortcut. */
export const unlockOfflineLibrary = async (
  input: UnlockOfflineLibraryInput,
  io: OfflineUnlockIO,
) => {
  if (!input || typeof input !== 'object' || typeof input.password !== 'string' ||
      !io || !io.documents || typeof io.readNativeMaterial !== 'function' ||
      typeof io.attemptNative !== 'function' || typeof io.evidence !== 'function' ||
      (io.openLocal !== undefined && typeof io.openLocal !== 'function') ||
      !io.store || typeof io.store.open !== 'function') invalid()
  const nowSeconds = input.nowSeconds ?? Math.floor(Date.now() / 1000)
  if (!Number.isSafeInteger(nowSeconds)) invalid()

  const material = await io.readNativeMaterial().catch((error: unknown) => readFailure(error))
  if (!material) throw new OfflineUnlockError('not-enrolled', 'Offline Library access is not enrolled')
  if (material.state === 'revoked') throw new OfflineUnlockError('revoked', 'Offline Library access was revoked')
  if (nowSeconds >= material.exp) throw new OfflineUnlockError('expired', 'Offline Library access has expired')
  if (nowSeconds < material.observedAt) {
    throw new OfflineUnlockError('clock-rollback', 'The device clock moved backwards')
  }
  if (nowSeconds < material.nextAttemptAt) {
    throw new OfflineUnlockError('throttled', 'Try the Library password again later', material.nextAttemptAt)
  }
  if (input.authorized && input.authorized() !== true) {
    throw new OfflineUnlockError('authorization-lost', 'Offline Library authorization was lost')
  }

  // Verification accepts arbitrary strings so every plausible wrong answer
  // reaches the persistent native counter. Enrollment remains the only place
  // the twelve-character policy is enforced.
  const { verifier, key } = await deriveLibraryKeys(input.password, material.kdf, { enforceMinimum: false })
    .catch(() => invalid())
  const attempt = await io.attemptNative(material.slot, verifier)
    .catch((error: unknown) => attemptFailure(error))
  if (!attempt.accepted) {
    throw new OfflineUnlockError('incorrect-password', 'Incorrect Library password')
  }

  let envelope: string | null = null
  try {
    envelope = await io.documents.read(OFFLINE_LIBRARY_FILE)
  } catch { repair() }
  if (!envelope) throw new OfflineUnlockError('needs-repair', 'Offline Library access needs repair')

  const authorized = input.authorized ?? (() => true)
  const onLock = input.onLock ?? (() => undefined)
  const openLocal = io.openLocal
  let scope
  try {
    scope = await openSavedSnapshot(
      {
        grant: grantFor(material),
        evidence: (rows) => io.evidence(rows, material.device),
        ...(openLocal ? { openLocal: (row: SavedMirrorRow | SavedLocalRow) => openLocal(row, material.device) } : {}),
        authorized,
        onLock,
      },
      bindingFor(material),
      key,
      envelope,
      material.digest,
      io.store,
      input.environment ?? {},
    )
  } catch (error) {
    if (error instanceof OfflineUnlockError) throw error
    repair()
  }
  if (!scope) {
    throw new OfflineUnlockError('authorization-lost', 'Offline Library authorization was lost')
  }
  return { scope, material, revision: attempt.slot }
}

export type OfflineUnlockResult = Awaited<ReturnType<typeof unlockOfflineLibrary>>

export type OfflinePasswordVerificationIO = {
  readNativeMaterial(): Promise<LibraryLockMaterial | null>
  verifyNative(expectedSlot: string, candidate: string): Promise<{ slot: string; accepted: boolean }>
}

/** Verify the Library password for the Hidden re-prompt without opening
 *  anything. The candidate travels the same persistent native transition as
 *  a library attempt — the store records the purpose, and failure counters
 *  and backoff are shared across both prompts exactly because one password
 *  protects both doors. Every refusal the unlock flow can make applies here
 *  too: an expired or revoked grant has no Hidden to reveal either. */
export const verifyOfflineLibraryPassword = async (
  input: { password: string; nowSeconds?: number },
  io: OfflinePasswordVerificationIO,
): Promise<{ revision: string }> => {
  if (!input || typeof input !== 'object' || typeof input.password !== 'string' ||
      !io || typeof io.readNativeMaterial !== 'function' || typeof io.verifyNative !== 'function') invalid()
  const nowSeconds = input.nowSeconds ?? Math.floor(Date.now() / 1000)
  if (!Number.isSafeInteger(nowSeconds)) invalid()

  const material = await io.readNativeMaterial().catch((error: unknown) => readFailure(error))
  if (!material) throw new OfflineUnlockError('not-enrolled', 'Offline Library access is not enrolled')
  if (material.state === 'revoked') throw new OfflineUnlockError('revoked', 'Offline Library access was revoked')
  if (nowSeconds >= material.exp) throw new OfflineUnlockError('expired', 'Offline Library access has expired')
  if (nowSeconds < material.observedAt) {
    throw new OfflineUnlockError('clock-rollback', 'The device clock moved backwards')
  }
  if (nowSeconds < material.nextAttemptAt) {
    throw new OfflineUnlockError('throttled', 'Try the Library password again later', material.nextAttemptAt)
  }

  const { verifier } = await deriveLibraryKeys(input.password, material.kdf, { enforceMinimum: false })
    .catch(() => invalid())
  const attempt = await io.verifyNative(material.slot, verifier)
    .catch((error: unknown) => attemptFailure(error))
  if (!attempt.accepted) {
    throw new OfflineUnlockError('incorrect-password', 'Incorrect Library password')
  }
  return { revision: attempt.slot }
}

export type OfflineRevocationIO = {
  readNativeMaterial(): Promise<LibraryLockMaterial | null>
  revokeNative(expectedSlot: string): Promise<{ slot: string; accepted: boolean }>
}

export type OfflineRevocation = 'absent' | 'already-revoked' | 'revoked'

/** Revoke the device-local offline grant and verify that the authenticated
 *  record actually reached the revoked state. Revocation never deletes Vault
 *  media or Hidden protection; it ends only the expiring Library grant. A
 *  failure is deliberately explicit because best-effort sign-out cleanup
 *  cannot prove that offline access ended. */
export const revokeOfflineLibrary = async (io: OfflineRevocationIO): Promise<OfflineRevocation> => {
  if (!io || typeof io.readNativeMaterial !== 'function' || typeof io.revokeNative !== 'function') invalid()
  const material = await io.readNativeMaterial().catch((error: unknown) => readFailure(error))
  if (!material) return 'absent'
  if (material.state === 'revoked') return 'already-revoked'

  const outcome = await io.revokeNative(material.slot).catch((error: unknown) => attemptFailure(error))
  if (!outcome.accepted) repair()

  const after = await io.readNativeMaterial().catch((error: unknown) => readFailure(error))
  const unchanged = after !== null
    && after.slot === outcome.slot
    && after.state === 'revoked'
    && after.account === material.account
    && after.backend === material.backend
    && after.device === material.device
    && after.origin === material.origin
    && after.fingerprint === material.fingerprint
    && after.iat === material.iat
    && after.exp === material.exp
    && after.highestIat === material.highestIat
    && after.digest === material.digest
    && after.passwordGeneration === material.passwordGeneration
    && after.snapshotGeneration === material.snapshotGeneration
    && after.failedAttempts === material.failedAttempts
    && after.nextAttemptAt === material.nextAttemptAt
    && after.trustedAt === material.trustedAt
    && after.observedAt >= material.observedAt
    && after.kdf.alg === material.kdf.alg
    && after.kdf.hash === material.kdf.hash
    && after.kdf.iterations === material.kdf.iterations
    && after.kdf.salt === material.kdf.salt
    && after.kdf.dkLen === material.kdf.dkLen
    && after.kdf.normalization === material.kdf.normalization
    && after.kdf.version === material.kdf.version
  if (!unchanged) repair()
  return 'revoked'
}

/** Serialize attempts per native store. Without this, two overlapping correct
 *  attempts can race the compare-and-swap revision: the first commits and the
 *  second is merely stale even though its password was right. Serialization
 *  is UI ordering only — the native transition remains authoritative. */
export const createOfflineUnlocker = (io: OfflineUnlockIO) => {
  let tail = Promise.resolve()
  return (input: UnlockOfflineLibraryInput) => {
    const run = tail.then(() => unlockOfflineLibrary(input, io))
    tail = run.then(() => undefined, () => undefined)
    return run
  }
}

const nativeInvoke = async <T>(command: string, args?: Record<string, unknown>): Promise<T> =>
  invoke<T>(command, args)

const desktopLocalOwnershipProbe: LocalOwnershipProbe = async (rootPath, itemIds) =>
  nativeInvoke<LocalProbeReply>('probe_local_gallery_root', {
    path: rootPath,
    itemIds: [...itemIds],
  })

const unavailableLocalOwnershipProbe: LocalOwnershipProbe = async () => {
  throw Error('Local gallery grants are unavailable')
}

/** Re-read the renderer-untrusted catalogue for one proof. Malformed or
 *  unreadable state is no local evidence at all; cloud custody must not be
 *  poisoned by a damaged folder catalogue, and nothing is repaired offline. */
const readCatalogueForOfflineProof = async (): Promise<unknown> => {
  try {
    const contents = await nativeInvoke<string | null>('read_private_file', { name: 'catalogue.json' })
    return contents === null ? null : deserializeLocalCatalogue(contents)
  } catch {
    return null
  }
}

/** Restore the shell's runtime folder scopes after authentication. The shell
 *  still independently requires picker provenance; this command cannot create
 *  a root, only re-activate roots the picker previously approved. Without it
 *  the macOS probe correctly refuses to call those roots live. */
const restoreLocalRootAccess = async (): Promise<boolean> => {
  try {
    await nativeInvoke('register_saved_gallery_roots')
    return true
  } catch {
    return false
  }
}

const desktopOfflineEvidence = async (rows: readonly SavedRow[], device: string): Promise<readonly Attestation[]> => {
  if (!rows.some((row) => row.kind !== 'cloud')) return evidenceForSavedRows(rows, desktopOfflineStore)
  const [catalogue, restored] = await Promise.all([
    readCatalogueForOfflineProof(),
    restoreLocalRootAccess(),
  ])
  return evidenceForSavedRows(rows, desktopOfflineStore, {
    catalogue,
    nativeDeviceId: device,
    probe: restored ? desktopLocalOwnershipProbe : unavailableLocalOwnershipProbe,
  })
}

const openDesktopLocalSavedRow = async (
  row: SavedMirrorRow | SavedLocalRow,
  device: string,
): Promise<OfflineGalleryLease | undefined> => {
  if (!(await restoreLocalRootAccess())) return undefined
  return openLocalSavedRow(row, {
    catalogue: await readCatalogueForOfflineProof(),
    nativeDeviceId: device,
    probe: desktopLocalOwnershipProbe,
    srcFor: convertFileSrc,
  })
}

const productionOfflineUnlocker = createOfflineUnlocker({
  documents: desktopPrivateDocuments,
  readNativeMaterial: () => readLibraryLockMaterial(nativeInvoke),
  attemptNative: (expectedSlot, candidate) => attemptLibraryLock(expectedSlot, candidate, nativeInvoke),
  evidence: desktopOfflineEvidence,
  openLocal: openDesktopLocalSavedRow,
  store: desktopOfflineStore,
})

/** Production unlocker bound to the real native record, private 0600 envelope,
 *  Vault store and cloud-copy evidence inspector. It shares the renderer-side
 *  ordering point with lifecycle maintenance and revocation. */
export const unlockDesktopOfflineLibrary: typeof productionOfflineUnlocker = (input) =>
  enqueueOfflineLibraryWork(() => productionOfflineUnlocker(input))

/** Production Hidden-verification binding. It shares the renderer ordering
 *  point with unlocks so a re-prompt cannot race a revocation or rotation:
 *  the native compare-and-swap is authoritative, and serialization only
 *  keeps the renderer's own error reporting honest. */
export const verifyDesktopOfflineLibraryPassword = (
  input: { password: string; nowSeconds?: number },
): Promise<{ revision: string }> =>
  enqueueOfflineLibraryWork(() => verifyOfflineLibraryPassword(input, {
    readNativeMaterial: () => readLibraryLockMaterial(nativeInvoke),
    verifyNative: (expectedSlot, candidate) => verifyLibraryLockPassword(expectedSlot, candidate, nativeInvoke),
  }))

/** Production revocation binding for sign-out, explicit disablement and known
 *  server rejection. Callers must serialize this before clearing the online
 *  session so a failure can be surfaced rather than silently leaving a live
 *  offline grant behind. */
export const revokeDesktopOfflineLibrary = (): Promise<OfflineRevocation> =>
  enqueueOfflineLibraryWork(() => revokeOfflineLibrary({
    readNativeMaterial: () => readLibraryLockMaterial(nativeInvoke),
    revokeNative: (expectedSlot) => revokeLibraryLock(expectedSlot, nativeInvoke),
  }))
