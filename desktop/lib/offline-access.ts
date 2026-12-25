import { meetsLibraryPasswordMinimum } from './library-password-policy'
import { convertFileSrc, invoke } from '@tauri-apps/api/core'
import {
  attemptLibraryLock,
  blockLibraryLockGallery,
  libraryLockBlockedIdHash,
  libraryLockErrorKind,
  readLibraryLockMaterial,
  revokeLibraryLock,
  verifyLibraryLockPassword,
  type LibraryLockMaterial,
} from './library-lock-ipc'
import { LIBRARY_PREFS_FILE } from './library-prefs'
import { deserializeLocalCatalogue } from './catalogue'
import { homeCardOrder } from '../../packages/core/library-layout'
import { openSavedSnapshotPlaintext, type Attestation, type SavedLocalRow, type SavedMirrorRow, type SavedRow } from './offline-library'
import { decryptOfflineSnapshot } from './offline-snapshot'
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
  localHomeOrder?(device: string): Promise<readonly string[]>
  /** Live-folder resolver bound by the caller to the authenticated device
   *  identity. It is optional for cloud-only test embeddings; production
   *  supplies it for mirror and explicitly confirmed local rows. */
  openLocal?(row: SavedMirrorRow | SavedLocalRow, device: string): Promise<OfflineGalleryLease | undefined>
  store: Pick<OfflineGalleryStore, 'open' | 'readThumbnail'>
}

export type UnlockOfflineLibraryInput = {
  password: string
  /** Synchronous application authorization — for example “no sign-out or
   *  server rejection has been observed”. Native throttling and expiry are
   *  authoritative; this callback is the local revocation/lockout seam. */
  authorized?: () => boolean
  onLock?: () => void
  environment?: Parameters<typeof openSavedSnapshotPlaintext>[4]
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
 *  check the minimum after that attempt, never as a verification
 *  shortcut. */
export const unlockOfflineLibrary = async (
  input: UnlockOfflineLibraryInput,
  io: OfflineUnlockIO,
) => {
  if (!input || typeof input !== 'object' || typeof input.password !== 'string' ||
      !io || !io.documents || typeof io.readNativeMaterial !== 'function' ||
      typeof io.attemptNative !== 'function' || typeof io.evidence !== 'function' ||
      (io.openLocal !== undefined && typeof io.openLocal !== 'function') ||
      !io.store || typeof io.store.open !== 'function' ||
      typeof io.store.readThumbnail !== 'function') invalid()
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
  // reaches the persistent native counter. A short password cannot unlock
  // even if an earlier build enrolled it.
  const { verifier, key } = await deriveLibraryKeys(input.password, material.kdf, { enforceMinimum: false })
    .catch(() => invalid())
  const attempt = await io.attemptNative(material.slot, verifier)
    .catch((error: unknown) => attemptFailure(error))
  if (!attempt.accepted || !meetsLibraryPasswordMinimum(input.password)) {
    throw new OfflineUnlockError('incorrect-password', 'Incorrect Library password')
  }

  // The attempt itself advanced the authenticated revision. Re-read that
  // exact revision before opening anything: evidence and mutation protection
  // speak from live native state, never from the pre-attempt copy, and any
  // binding movement is terminal rather than an opportunity to guess.
  const liveMaterial = await io.readNativeMaterial().catch((error: unknown) => readFailure(error))
  if (!liveMaterial) repair()
  const live = liveMaterial as LibraryLockMaterial
  const sameBinding = live.slot === attempt.slot
    && live.account === material.account
    && live.backend === material.backend
    && live.device === material.device
    && live.origin === material.origin
    && live.state === 'active'
    && live.digest === material.digest
    && live.fingerprint === material.fingerprint
    && live.iat === material.iat
    && live.highestIat === material.highestIat
    && live.exp === material.exp
    && live.passwordGeneration === material.passwordGeneration
    && live.snapshotGeneration === material.snapshotGeneration
  if (!sameBinding) repair()

  const binding = bindingFor(live)
  const blockedEvidence = async (rows: readonly SavedRow[]): Promise<readonly Attestation[]> => {
    const current = await io.readNativeMaterial().catch((error: unknown) => readFailure(error))
    if (!current) throw new OfflineUnlockError('authorization-lost', 'Offline Library authorization was lost')
    const unchanged = current.account === live.account
      && current.backend === live.backend
      && current.device === live.device
      && current.origin === live.origin
      && current.state === live.state
      && current.digest === live.digest
      && current.fingerprint === live.fingerprint
      && current.iat === live.iat
      && current.highestIat === live.highestIat
      && current.exp === live.exp
      && current.passwordGeneration === live.passwordGeneration
      && current.snapshotGeneration === live.snapshotGeneration
    if (!unchanged) throw new OfflineUnlockError('authorization-lost', 'Offline Library authorization was lost')
    const blocked = current.blocked ?? []
    if (blocked.includes('*')) return []
    const denied = new Set(blocked)
    const allowed: SavedRow[] = []
    for (const row of rows) {
      if (!denied.has(await libraryLockBlockedIdHash(row.id))) allowed.push(row)
    }
    return io.evidence(allowed, current.device)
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
    const decrypted = await decryptOfflineSnapshot(key, binding, envelope, live.digest)
    scope = await openSavedSnapshotPlaintext(
      {
        grant: grantFor(live),
        evidence: blockedEvidence,
        localHomeOrder: io.localHomeOrder ? () => io.localHomeOrder!(live.device) : undefined,
        ...(openLocal ? { openLocal: (row: SavedMirrorRow | SavedLocalRow) => openLocal(row, live.device) } : {}),
        authorized,
        onLock,
      },
      live.account,
      decrypted.plaintext,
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
  return { scope, material: live, revision: attempt.slot }
}

export type OfflineUnlockResult = Awaited<ReturnType<typeof unlockOfflineLibrary>>

export type OfflinePasswordVerificationIO = {
  readNativeMaterial(): Promise<LibraryLockMaterial | null>
  verifyNative(expectedSlot: string, candidate: string): Promise<{ slot: string; accepted: boolean }>
}

/** Verify the Library password for a Hidden re-prompt without opening
 *  anything. The candidate travels the purpose-tagged native attempt —
 *  failure counters, backoff and clock-rollback refusal are shared with the
 *  unlock prompt exactly because one password protects both doors. Grant
 *  expiry and revocation deliberately do NOT refuse here: Hidden protection
 *  outlives the offline grant by design, which is why revocation keeps the
 *  verifier. A dead grant still exposes nothing — offline, the scope is
 *  already locked; online, this proof only opens a display section. */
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
  if (!attempt.accepted || !meetsLibraryPasswordMinimum(input.password)) {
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

export type OfflineBlockIO = {
  readNativeMaterial(): Promise<LibraryLockMaterial | null>
  blockNative(expectedSlot: string, idHash: string): Promise<{ slot: string; accepted: boolean }>
}

const sameKdf = (left: LibraryLockMaterial['kdf'], right: LibraryLockMaterial['kdf']): boolean =>
  left.alg === right.alg && left.hash === right.hash && left.iterations === right.iterations &&
  left.salt === right.salt && left.dkLen === right.dkLen && left.normalization === right.normalization &&
  left.version === right.version

/** Commit immediate mutation protection for one stable gallery id. An
 *  unenrolled device is a confirmed no-op; otherwise the native authenticated
 *  commit must be re-read and proven additive before the caller may perform
 *  the cloud mutation. Any uncertainty refuses the mutation. */
const commitBlockedGalleryHash = async (idHash: string, io: OfflineBlockIO, material: LibraryLockMaterial): Promise<void> => {
  const outcome = await io.blockNative(material.slot, idHash).catch((error: unknown) => attemptFailure(error))
  if (!outcome.accepted) repair()

  const after = await io.readNativeMaterial().catch((error: unknown) => readFailure(error))
  const beforeBlocked = material.blocked ?? []
  const afterBlocked = after?.blocked ?? []
  const additive = beforeBlocked.includes('*')
    ? afterBlocked.includes('*')
    : afterBlocked.includes('*') || beforeBlocked.every((entry) => afterBlocked.includes(entry))
  const unchanged = after !== null
    && after.slot === outcome.slot
    && additive
    && (afterBlocked.includes(idHash) || afterBlocked.includes('*'))
    && after.account === material.account
    && after.backend === material.backend
    && after.device === material.device
    && after.origin === material.origin
    && after.state === material.state
    && after.digest === material.digest
    && after.fingerprint === material.fingerprint
    && after.iat === material.iat
    && after.exp === material.exp
    && after.highestIat === material.highestIat
    && after.passwordGeneration === material.passwordGeneration
    && after.snapshotGeneration === material.snapshotGeneration
    && after.failedAttempts === material.failedAttempts
    && after.nextAttemptAt === material.nextAttemptAt
    && after.trustedAt === material.trustedAt
    && after.observedAt >= material.observedAt
    && sameKdf(after.kdf, material.kdf)
  if (!unchanged) repair()
}

export const blockOfflineGalleryHash = async (idHash: string, io: OfflineBlockIO): Promise<void> => {
  if (!io || typeof io.readNativeMaterial !== 'function' || typeof io.blockNative !== 'function') invalid()
  if (!/^[0-9a-f]{32}$/.test(idHash)) invalid()
  const material = await io.readNativeMaterial().catch((error: unknown) => readFailure(error))
  if (!material) return
  await commitBlockedGalleryHash(idHash, io, material)
}

export const blockOfflineGallery = async (id: string, io: OfflineBlockIO): Promise<void> => {
  if (!io || typeof io.readNativeMaterial !== 'function' || typeof io.blockNative !== 'function') invalid()
  const material = await io.readNativeMaterial().catch((error: unknown) => readFailure(error))
  if (!material) return
  // Missing stable ids are harmless only while there is no enrollment to
  // protect. Once enrolled, a known mutation without one must be refused
  // rather than silently bypassing protection.
  if (typeof id !== 'string' || !id.trim()) invalid()
  await commitBlockedGalleryHash(await libraryLockBlockedIdHash(id.trim()), io, material)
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
const readCatalogueForOfflineProof = async () => {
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
  localHomeOrder: async device => {
    const catalogue = await readCatalogueForOfflineProof()
    if (!catalogue || catalogue.deviceId !== device) return []
    return homeCardOrder(catalogue.galleries).map(record => record.id)
  },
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

/** Production immediate protection binding. The cloud mutation caller runs
 *  only after this native commit has been re-read as additive; an unenrolled
 *  device is the confirmed no-op. */
export const blockDesktopOfflineGallery = (id: string): Promise<void> =>
  enqueueOfflineLibraryWork(() => blockOfflineGallery(id, {
    readNativeMaterial: () => readLibraryLockMaterial(nativeInvoke),
    blockNative: (expectedSlot, idHash) => blockLibraryLockGallery(expectedSlot, idHash, nativeInvoke),
  }))

export const blockDesktopOfflineGalleryHash = (idHash: string): Promise<void> =>
  enqueueOfflineLibraryWork(() => blockOfflineGalleryHash(idHash, {
    readNativeMaterial: () => readLibraryLockMaterial(nativeInvoke),
    blockNative: (expectedSlot, hash) => blockLibraryLockGallery(expectedSlot, hash, nativeInvoke),
  }))
