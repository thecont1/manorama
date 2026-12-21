import { invoke } from '@tauri-apps/api/core'
import {
  attemptLibraryLock,
  libraryLockErrorKind,
  readLibraryLockMaterial,
  type LibraryLockMaterial,
} from './library-lock-ipc'
import { LIBRARY_PREFS_FILE } from './library-prefs'
import { openSavedSnapshot, type Attestation, type SavedRow } from './offline-library'
import { evidenceForSavedRows } from './offline-ownership'
import { desktopOfflineStore } from './offline-gallery'
import { desktopPrivateDocuments } from './offline-enrollment'
import { deriveLibraryKeys, type GrantClock, type SnapshotBinding } from './offline-unlock'
import type { OfflineGalleryStore } from '../../native/lib/offline-gallery'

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
  evidence(rows: readonly SavedRow[]): Promise<readonly Attestation[]>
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
  let scope
  try {
    scope = await openSavedSnapshot(
      {
        grant: grantFor(material),
        evidence: io.evidence,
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

/** Production unlocker bound to the real native record, private 0600 envelope,
 *  Vault store and cloud-copy evidence inspector. */
export const unlockDesktopOfflineLibrary = createOfflineUnlocker({
  documents: desktopPrivateDocuments,
  readNativeMaterial: () => readLibraryLockMaterial(nativeInvoke),
  attemptNative: (expectedSlot, candidate) => attemptLibraryLock(expectedSlot, candidate, nativeInvoke),
  evidence: (rows) => evidenceForSavedRows(rows, desktopOfflineStore),
  store: desktopOfflineStore,
})
