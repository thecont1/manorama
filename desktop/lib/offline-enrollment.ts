import { invoke } from '@tauri-apps/api/core'
import { fetchAccountGalleries, fetchAccountGallery, fetchDeviceGalleries } from './account'
import {
  canonicalLibraryLockBase64,
  enrollLibraryLock,
  libraryLockErrorKind,
  readLibraryLockMaterial,
  validLibraryLockEnrollmentProof,
  type LibraryLockEnrollmentProof,
  type LibraryLockMaterial,
} from './library-lock-ipc'
import { LIBRARY_PREFS_FILE, requireLibraryPrefs, serializeLibraryPrefs, verifyPassword, type LibraryPrefs } from './library-prefs'
import { buildCloudOwnershipSnapshot, snapshotPayload, type BuildCloudOwnershipSnapshotInput, type CloudOnlineGalleryLoader, type CloudOwnershipExclusion } from './offline-ownership'
import { desktopOfflineStore } from './offline-gallery'
import { sealOfflineSnapshot } from './offline-snapshot'
import type { SnapshotBinding } from './offline-unlock'
import { normalizeApiBase } from './session'
import { enqueueOfflineLibraryWork } from './offline-queue'
import { offlineGrantExpiryForTrustedAt } from './offline-grant'
import type { SavedRow } from './offline-library'
import { deserializeLocalCatalogue, type LocalCatalogue } from './catalogue'
import {
  buildLocalOwnershipSnapshot,
  type BuildLocalOwnershipSnapshotInput,
  type LocalOwnershipConfirmation,
  type LocalOwnershipExclusion,
  type LocalOwnershipProbe,
  type LocalProbeReply,
  type UnprovenLocalConfirmation,
} from './offline-local-ownership'

const OFFLINE_LIBRARY_FILE = 'offline-library.json'

export type OfflineEnrollmentErrorKind =
  | 'invalid-input'
  | 'incorrect-password'
  | 'already-enrolled'
  | 'needs-repair'
  | 'native-unavailable'
  | 'authorization-lost'

export class OfflineEnrollmentError extends Error {
  constructor(readonly kind: OfflineEnrollmentErrorKind, message: string) {
    super(message)
    this.name = 'OfflineEnrollmentError'
  }
}

const invalid = (message = 'Invalid offline enrollment'): never => {
  throw new OfflineEnrollmentError('invalid-input', message)
}
const repair = (): never => {
  throw new OfflineEnrollmentError('needs-repair', 'Offline Library access needs repair')
}
const unavailable = (): never => {
  throw new OfflineEnrollmentError('native-unavailable', 'Secure storage is unavailable')
}

export type OfflineSessionProof = {
  account: string
  ownerSlug: string
  origin: string
  fingerprint: string
  iat: number
  exp: number
}

/** The smallest private-document surface the cross-store enrollment
 *  transaction needs. Production is the native 0600 private-file writer;
 *  tests can keep every byte in memory. */
export type PrivateDocuments = {
  read(name: typeof LIBRARY_PREFS_FILE | typeof OFFLINE_LIBRARY_FILE): Promise<string | null>
  write(name: typeof LIBRARY_PREFS_FILE | typeof OFFLINE_LIBRARY_FILE, contents: string): Promise<void>
}

export type OfflineEnrollmentIO = {
  documents: PrivateDocuments
  /** The native device identity used inside the authenticated record. The
   *  production command may mint it during an explicit enrollment, but the
   *  unlock path never does. */
  deviceId(): Promise<string>
  readNativeMaterial(): Promise<LibraryLockMaterial | null>
  enrollNative(proof: LibraryLockEnrollmentProof): Promise<{ slot: string }>
}

export type EnrollOfflineLibraryInput = {
  /** Fresh owner-verified online session proof. Its seven-day `exp` only
   *  authenticates the online proof; the native record derives the separate
   *  thirty-day offline grant from its trusted native verification time. */
  session: OfflineSessionProof
  /** The new single Library password. If a legacy Hidden-galleries password
   *  exists, `legacyPassword` must verify against it before migration. */
  password: string
  legacyPassword?: string
  /** Ownership rows already constructed from current online state and
   *  complete Vault custody. They are sealed as canonical plaintext. */
  rows: readonly SavedRow[]
  /** Test/frozen clock in Unix seconds. Native enrollment independently
   *  applies the shell clock; this check only prevents writes we already
   *  know cannot activate. */
  nowSeconds?: number
  /** Synchronous application authorization checked before the first write.
   *  A sign-out already serialized ahead of this work must not be followed
   *  by a fresh grant for the account that was just left. */
  authorized?: () => boolean
}

const validSession = (session: OfflineSessionProof, nowSeconds: number): boolean =>
  Boolean(session) &&
  typeof session.account === 'string' && session.account.trim().length > 0 &&
  typeof session.ownerSlug === 'string' && session.ownerSlug.trim().length > 0 &&
  session.origin === 'https://manorama.xyz' &&
  canonicalLibraryLockBase64(session.fingerprint, 32) &&
  Number.isSafeInteger(session.iat) && Number.isSafeInteger(session.exp) &&
  session.iat >= 0 && session.iat <= nowSeconds && nowSeconds < session.exp &&
  session.iat < session.exp && session.exp - session.iat <= 604800

// `unavailable`/`absent` are the credential store's own answers; anything
// without a library-lock kind is a defect in the enrollment exchange —
// a serialization or argument failure — and must never be masked as a
// storage refusal, which sends the owner hunting their device settings for
// what is actually an application bug. (The macOS bridge once refused every
// real proof this way: its integer check misread NSNumber 1 as a boolean,
// and the owner saw "Secure storage is unavailable" for a parse error.)
const readFailure = (error: unknown): never => {
  const kind = libraryLockErrorKind(error)
  if (kind === 'pending' || kind === 'corrupt' || kind === 'repair') repair()
  if (kind === 'unavailable' || kind === 'absent') unavailable()
  return invalid('Offline viewing could not be set up')
}

const enrollFailure = (error: unknown): never => {
  const kind = libraryLockErrorKind(error)
  if (kind === 'pending' || kind === 'corrupt' || kind === 'repair' || kind === 'stale') repair()
  if (kind === 'invalid' || kind === 'overflow') invalid()
  if (kind === 'unavailable' || kind === 'absent') unavailable()
  return invalid('Offline viewing could not be set up')
}

const sameKdf = (material: LibraryLockMaterial, spec: LibraryLockEnrollmentProof['kdf']): boolean =>
  material.kdf.alg === spec.alg && material.kdf.dkLen === spec.dkLen &&
  material.kdf.hash === spec.hash && material.kdf.iterations === spec.iterations &&
  material.kdf.normalization === spec.normalization && material.kdf.salt === spec.salt &&
  material.kdf.version === spec.version

const writePrefsReplacing = async (
  documents: PrivateDocuments,
  expected: string | null,
  contents: string,
): Promise<void> => {
  // This is the strongest ordering the current private-file command offers:
  // a same-process serialization point, an exact pre-write comparison, an
  // atomic replacement and exact read-back. Native enrollment remains the
  // access-control fact if an outside writer wins a race against this file.
  try {
    if (await documents.read(LIBRARY_PREFS_FILE) !== expected) repair()
    await documents.write(LIBRARY_PREFS_FILE, contents)
    if (await documents.read(LIBRARY_PREFS_FILE) !== contents) repair()
  } catch (error) {
    if (error instanceof OfflineEnrollmentError) throw error
    repair()
  }
}

/** Commit a fresh offline enrollment across the encrypted snapshot file,
 *  the authenticated native record and the preferences marker.
 *
 *  Ordering is deliberate:
 *
 *  1. every input and both current stores are validated before a write;
 *  2. the canonical encrypted envelope is written and read back;
 *  3. native enrollment publishes the authenticated record through its own
 *     crash-safe pending transaction;
 *  4. the exact committed material is re-authenticated and compared with
 *     the session, binding and envelope digest;
 *  5. only then does the v2 preferences marker replace the legacy file.
 *
 *  There is no compensating delete after a partial commit. Deleting state
 *  after a crash can be the operation an attacker wanted, so every failure
 *  leaves the fail-closed repair surface to the authenticated native
 *  recovery flow. */
export const enrollOfflineLibrary = async (
  input: EnrollOfflineLibraryInput,
  io: OfflineEnrollmentIO,
): Promise<{ slot: string; rows: number }> => {
  if (!input || typeof input !== 'object') invalid()
  const nowSeconds = input.nowSeconds ?? Math.floor(Date.now() / 1000)
  if (!Number.isSafeInteger(nowSeconds) || !validSession(input.session, nowSeconds) ||
      !Array.isArray(input.rows) || input.rows.length === 0) invalid()
  if (!io || !io.documents || typeof io.deviceId !== 'function' ||
      typeof io.readNativeMaterial !== 'function' || typeof io.enrollNative !== 'function') invalid()
  if (input.authorized && input.authorized() !== true) {
    throw new OfflineEnrollmentError('authorization-lost', 'Offline Library authorization was lost')
  }

  let nativeBefore: LibraryLockMaterial | null = null
  try {
    nativeBefore = await io.readNativeMaterial()
  } catch (error) {
    if (error instanceof OfflineEnrollmentError) throw error
    readFailure(error)
  }
  if (nativeBefore !== null) {
    throw new OfflineEnrollmentError('already-enrolled', 'Offline Library access is already enrolled')
  }

  let before: string | null = null
  let prefs: LibraryPrefs = { version: 1, hidden: [] }
  try {
    before = await io.documents.read(LIBRARY_PREFS_FILE)
    prefs = requireLibraryPrefs(before)
  } catch { repair() }
  if (prefs.version !== 1 || prefs.lockRequired) repair()
  if (prefs.hiddenPassword) {
    if (!input.legacyPassword || !await verifyPassword(input.legacyPassword, prefs.hiddenPassword)) {
      throw new OfflineEnrollmentError('incorrect-password', 'Incorrect Library password')
    }
  }

  const account = input.session.account
  let plaintext = ''
  let rowCount = 0
  try {
    if (input.rows.some(row => row.account !== account || (row.kind === 'cloud' && row.owner !== input.session.ownerSlug))) invalid()
    rowCount = input.rows.length
    plaintext = snapshotPayload(input.rows)
  } catch (error) {
    if (error instanceof OfflineEnrollmentError) throw error
    invalid()
  }
  if (typeof input.password !== 'string' || Array.from(input.password.normalize('NFKC')).length < 4) invalid()
  let device = ''
  try {
    device = await io.deviceId()
  } catch { unavailable() }
  if (typeof device !== 'string' || !device.trim()) repair()

  const binding: SnapshotBinding = {
    account,
    device,
    origin: input.session.origin,
    passwordGeneration: 1,
    snapshotGeneration: 1,
  }

  const sealed = await sealOfflineSnapshot(input.password, binding, plaintext, { rows: input.rows })
    .catch((error: unknown) => invalid(error instanceof Error ? error.message : 'Invalid offline enrollment'))

  try {
    await io.documents.write(OFFLINE_LIBRARY_FILE, sealed.envelope)
    if (await io.documents.read(OFFLINE_LIBRARY_FILE) !== sealed.envelope) repair()
  } catch (error) {
    if (error instanceof OfflineEnrollmentError) throw error
    repair()
  }

  const nativeProof: LibraryLockEnrollmentProof = {
    account,
    origin: input.session.origin as 'https://manorama.xyz',
    fingerprint: input.session.fingerprint,
    iat: input.session.iat,
    exp: input.session.exp,
    kdf: sealed.spec,
    verifier: sealed.verifier,
    digest: sealed.digest,
  }
  if (!validLibraryLockEnrollmentProof(nativeProof)) invalid()

  const outcome = await io.enrollNative(nativeProof)
    .catch((error: unknown) => enrollFailure(error))

  const material = await io.readNativeMaterial()
    .catch((error: unknown) => readFailure(error))
  if (!material || material.slot !== outcome.slot || material.account !== account ||
      material.device !== device || material.origin !== input.session.origin ||
      material.state !== 'active' || material.digest !== sealed.digest ||
      material.fingerprint !== input.session.fingerprint ||
      material.iat !== input.session.iat || material.highestIat !== input.session.iat ||
      material.exp !== offlineGrantExpiryForTrustedAt(material.trustedAt) ||
      material.passwordGeneration !== 1 || material.snapshotGeneration !== 1 ||
      material.blocked !== undefined || !sameKdf(material, sealed.spec)) repair()

  const { hiddenPassword: _legacy, ...rest } = prefs
  const after = serializeLibraryPrefs({ ...rest, version: 2, lockRequired: true })
  await writePrefsReplacing(io.documents, before, after)

  // Final read-back is part of activation, not a diagnostic: all three
  // stores must still describe the exact transaction that was committed.
  try {
    if (await io.documents.read(OFFLINE_LIBRARY_FILE) !== sealed.envelope ||
        await io.documents.read(LIBRARY_PREFS_FILE) !== after) repair()
    const finalMaterial = await io.readNativeMaterial()
    if (!finalMaterial || finalMaterial.slot !== outcome.slot ||
        finalMaterial.digest !== sealed.digest || finalMaterial.state !== 'active') repair()
  } catch (error) {
    if (error instanceof OfflineEnrollmentError) throw error
    repair()
  }
  return { slot: outcome.slot, rows: rowCount }
}

/** Owner-verified online loader for cloud custody evidence. Hidden items
 *  must be requested explicitly: the bearer session is what lets the server
 *  answer them, and a public manifest cannot verify custody of a copy that
 *  correctly records hidden state. */
export const desktopCloudOnlineLoader = (
  apiBase: string,
  token: string,
  fetcher: typeof fetch = fetch,
  signal?: AbortSignal,
): CloudOnlineGalleryLoader => async ({ owner, slug }) =>
  fetchAccountGallery(apiBase, owner, slug, token, fetcher, signal, { includeHidden: true })

/** Fetch the account's current summaries and build cloud rows through the
 *  real Vault inspector and owner-verified online manifests. This step is
 *  intentionally outside the cross-store transaction: network freshness is
 *  gathered first, then the local commit is short and ordered. */
export const buildDesktopCloudOwnership = async (input: {
  apiBase: string
  token: string
  account: string
  owner: string
  fetcher?: typeof fetch
  signal?: AbortSignal
}) => {
  const fetcher = input.fetcher ?? fetch
  const summaries = await fetchAccountGalleries(input.apiBase, input.token, fetcher, input.signal)
  return buildCloudOwnershipSnapshot({
    account: input.account,
    owner: input.owner,
    summaries,
    inspector: desktopOfflineStore,
    loadOnline: desktopCloudOnlineLoader(input.apiBase, input.token, fetcher, input.signal),
  })
}

/** The enrollment-time ownership snapshot across every supported source.
 *  Cloud rows come first because their locators are already the Vault's;
 *  mirror and confirmed-local rows follow in catalogue order. Exclusions
 *  are diagnostic only — none carries a path or item name — while
 *  `confirmations` is the privacy-safe list the owner must explicitly
 *  settle before an unmirrored folder can become a `local` row. */
export type DesktopOwnershipSnapshot = {
  rows: SavedRow[]
  exclusions: Array<CloudOwnershipExclusion | LocalOwnershipExclusion>
  confirmations: UnprovenLocalConfirmation[]
}

export const combineOwnershipSnapshots = async (input: {
  account: string
  owner: string
  summaries: BuildCloudOwnershipSnapshotInput['summaries']
  mirrors: BuildLocalOwnershipSnapshotInput['mirrors']
  catalogue: LocalCatalogue | null
  nativeDeviceId: string
  probe: LocalOwnershipProbe
  confirmation?: LocalOwnershipConfirmation
  inspector?: BuildCloudOwnershipSnapshotInput['inspector']
  loadOnline: CloudOnlineGalleryLoader
}): Promise<DesktopOwnershipSnapshot> => {
  const cloudPromise = buildCloudOwnershipSnapshot({
    account: input.account,
    owner: input.owner,
    summaries: input.summaries,
    inspector: input.inspector ?? desktopOfflineStore,
    loadOnline: input.loadOnline,
  })
  const folderPromise = input.catalogue
    ? buildLocalOwnershipSnapshot({
        account: input.account,
        catalogue: input.catalogue,
        nativeDeviceId: input.nativeDeviceId,
        mirrors: input.mirrors,
        probe: input.probe,
        ...(input.confirmation ? { confirmation: input.confirmation } : {}),
      })
    : Promise.resolve({ rows: [], exclusions: [], confirmations: [] })
  const [cloud, folder] = await Promise.all([cloudPromise, folderPromise])
  return {
    rows: [...cloud.rows, ...folder.rows],
    exclusions: [...cloud.exclusions, ...folder.exclusions],
    confirmations: folder.confirmations,
  }
}

const desktopLocalOwnershipProbe: LocalOwnershipProbe = async (rootPath, itemIds) =>
  nativeInvoke<LocalProbeReply>('probe_local_gallery_root', {
    path: rootPath,
    itemIds: [...itemIds],
  })

/** Read the local catalogue for enrollment evidence. Absence is an empty
 *  local library; malformed JSON or a malformed record invalidates the
 *  whole build rather than silently enrolling only the cloud half. */
const readDesktopCatalogue = async (): Promise<LocalCatalogue | null> => {
  const contents = await nativeInvoke<string | null>('read_private_file', { name: 'catalogue.json' })
  if (contents === null) return null
  const catalogue = deserializeLocalCatalogue(contents)
  if (!catalogue) throw Error('Local catalogue could not be verified')
  return catalogue
}

/** Gather current cloud, mirror and local ownership evidence while online.
 *  Everything here is refreshed on every call, including the optional
 *  confirmation pass: ownership must describe the state the owner has just
 *  settled, not a stale first-pass snapshot. */
export const buildDesktopOwnership = async (input: {
  apiBase: string
  token: string
  account: string
  owner: string
  confirmation?: LocalOwnershipConfirmation
  fetcher?: typeof fetch
  signal?: AbortSignal
}): Promise<DesktopOwnershipSnapshot> => {
  const fetcher = input.fetcher ?? fetch
  const [summaries, catalogue] = await Promise.all([
    fetchAccountGalleries(input.apiBase, input.token, fetcher, input.signal),
    readDesktopCatalogue(),
  ])
  if (!catalogue || catalogue.galleries.length === 0) {
    const cloud = await buildCloudOwnershipSnapshot({
      account: input.account,
      owner: input.owner,
      summaries,
      inspector: desktopOfflineStore,
      loadOnline: desktopCloudOnlineLoader(input.apiBase, input.token, fetcher, input.signal),
    })
    return { rows: cloud.rows, exclusions: cloud.exclusions, confirmations: [] }
  }
  const [mirrors, nativeDeviceId] = await Promise.all([
    fetchDeviceGalleries(input.apiBase, input.token, fetcher, input.signal),
    nativeInvoke<string>('device_id'),
  ])
  return combineOwnershipSnapshots({
    account: input.account,
    owner: input.owner,
    summaries,
    mirrors,
    catalogue,
    nativeDeviceId,
    probe: desktopLocalOwnershipProbe,
    ...(input.confirmation ? { confirmation: input.confirmation } : {}),
    loadOnline: desktopCloudOnlineLoader(input.apiBase, input.token, fetcher, input.signal),
  })
}

const nativeInvoke = async <T>(command: string, args?: Record<string, unknown>): Promise<T> =>
  invoke<T>(command, args)

export const desktopPrivateDocuments: PrivateDocuments = {
  read: (name) => nativeInvoke<string | null>('read_private_file', { name }),
  write: async (name, contents) => {
    await nativeInvoke<void>('write_private_file', { name, contents })
  },
}

/** Production enrollment IO. The explicit device-id command runs inside the
 *  enrollment commit and may mint the identity on a first explicit enrollment;
 *  the unlock path never mints or guesses one. */
export const enrollDesktopOfflineLibrary = async (
  input: EnrollOfflineLibraryInput,
): Promise<{ slot: string; rows: number }> =>
  enqueueOfflineLibraryWork(() => enrollOfflineLibrary(input, {
    documents: desktopPrivateDocuments,
    deviceId: async () => {
      const device = await nativeInvoke<unknown>('device_id')
      if (typeof device !== 'string') throw Error('Secure storage unavailable')
      return device
    },
    readNativeMaterial: () => readLibraryLockMaterial(nativeInvoke),
    enrollNative: (proof) => enrollLibraryLock(proof, nativeInvoke),
  }))

/** The API origin must still be the production origin pinned by the native
 *  record. Centralizing the check keeps a development server from producing
 *  an envelope that can never activate. */
export const enrollmentCapableApiBase = (apiBase: string): boolean => {
  try {
    return new URL(normalizeApiBase(apiBase)).origin === 'https://manorama.xyz'
  } catch { return false }
}
