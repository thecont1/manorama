import { invoke } from '@tauri-apps/api/core'
import { ONLINE_SESSION_PROOF_MAX_SECONDS, validOfflineGrantExpiry } from './offline-grant'

type Invoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>

const SLOT = /^account-[0-9a-f]{64}-[0-9a-f]{64}$/
const MAX_SAFE = 9007199254740991
const BACKENDS = new Set(['windows-native', 'sync-secret-service', 'macos-keychain'])

const invalid = (): never => { throw Error('Secure storage unavailable') }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)

const exactKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean =>
  Object.keys(value).length === keys.length && Object.keys(value).every((key) => keys.includes(key))

const nonempty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0
const safeInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_SAFE

export const canonicalLibraryLockBase64 = (value: unknown, length: number): value is string => {
  if (typeof value !== 'string') return false
  try {
    const bytes = Uint8Array.from(atob(value), (c) => c.charCodeAt(0))
    if (bytes.length !== length) return false
    let binary = ''
    for (let index = 0; index < bytes.length; index += 8192) {
      binary += String.fromCharCode(...bytes.subarray(index, index + 8192))
    }
    return btoa(binary) === value
  } catch { return false }
}

export type LibraryLockKdf = {
  alg: 'PBKDF2'
  dkLen: 32
  hash: 'SHA-256'
  iterations: 600000
  normalization: 'NFKC'
  salt: string
  version: 1
}

/** Everything the unlock flow may know about the authenticated native
 *  record. The stored verifier is deliberately absent: candidates travel
 *  into native storage, never out. */
export type LibraryLockMaterial = {
  slot: string
  account: string
  backend: 'windows-native' | 'sync-secret-service' | 'macos-keychain'
  blocked?: string[]
  device: string
  origin: 'https://manorama.xyz'
  state: 'active' | 'revoked'
  digest: string
  fingerprint: string
  iat: number
  highestIat: number
  exp: number
  trustedAt: number
  observedAt: number
  failedAttempts: number
  nextAttemptAt: number
  passwordGeneration: number
  snapshotGeneration: number
  kdf: LibraryLockKdf
}

export type LibraryLockEnrollmentProof = {
  account: string
  origin: 'https://manorama.xyz'
  fingerprint: string
  iat: number
  exp: number
  kdf: LibraryLockKdf
  verifier: string
  digest: string
}

export type LibraryLockSessionRebinding = {
  account: string
  fingerprint: string
  iat: number
  exp: number
}

export type LibraryLockPasswordRotation = {
  session: LibraryLockSessionRebinding
  candidate: string
  kdf: LibraryLockKdf
  verifier: string
  digest: string
}

export type LibraryLockSnapshotRefresh = {
  session: LibraryLockSessionRebinding
  candidate: string
  digest: string
}

export type LibraryLockPasswordReset = {
  session: LibraryLockSessionRebinding
  kdf: LibraryLockKdf
  verifier: string
  digest: string
}

export type LibraryLockOutcome = { slot: string; accepted: boolean }

const materialKeys = [
  'slot', 'account', 'backend', 'device', 'origin', 'state', 'digest', 'fingerprint',
  'iat', 'highestIat', 'exp', 'trustedAt', 'observedAt', 'failedAttempts', 'nextAttemptAt',
  'passwordGeneration', 'snapshotGeneration', 'kdf',
] as const
const kdfKeys = ['alg', 'dkLen', 'hash', 'iterations', 'normalization', 'salt', 'version'] as const

const validKdf = (value: unknown): value is LibraryLockKdf => {
  if (!isRecord(value) || !exactKeys(value, kdfKeys)) return false
  return value.alg === 'PBKDF2' && value.dkLen === 32 && value.hash === 'SHA-256' &&
    value.iterations === 600000 && value.normalization === 'NFKC' && value.version === 1 &&
    canonicalLibraryLockBase64(value.salt, 16)
}

export const validLibraryLockBlockedList = (value: unknown): value is string[] => {
  if (!Array.isArray(value)) return false
  if (value.length === 1 && value[0] === '*') return true
  if (value.length === 0 || value.length > 24) return false
  return value.every((entry, index) =>
    typeof entry === 'string' && /^[0-9a-f]{32}$/.test(entry) &&
    (index === 0 || value[index - 1] < entry))
}

export const parseLibraryLockMaterial = (value: unknown): LibraryLockMaterial | null => {
  if (value === null) return null
  if (!isRecord(value)) invalid()
  const input = value as Record<string, unknown>
  const keys = Object.keys(input)
  if ((keys.length !== materialKeys.length && keys.length !== materialKeys.length + 1) ||
      !keys.every((key) => (materialKeys as readonly string[]).includes(key) || key === 'blocked') ||
      (keys.length === materialKeys.length + 1 && !keys.includes('blocked'))) invalid()
  const body = input
  if (!SLOT.test(typeof body.slot === 'string' ? body.slot : '') ||
      !nonempty(body.account) || typeof body.backend !== 'string' || !BACKENDS.has(body.backend) ||
      !nonempty(body.device) || body.origin !== 'https://manorama.xyz' ||
      (body.state !== 'active' && body.state !== 'revoked') ||
      !canonicalLibraryLockBase64(body.digest, 32) || !canonicalLibraryLockBase64(body.fingerprint, 32) ||
      !validKdf(body.kdf)) invalid()
  if (body.blocked !== undefined && !validLibraryLockBlockedList(body.blocked)) invalid()
  const times = [body.iat, body.highestIat, body.exp, body.trustedAt, body.observedAt,
    body.failedAttempts, body.nextAttemptAt, body.passwordGeneration, body.snapshotGeneration]
  if (!times.every(safeInteger)) invalid()
  const iat = body.iat as number
  const highestIat = body.highestIat as number
  const exp = body.exp as number
  const trustedAt = body.trustedAt as number
  const observedAt = body.observedAt as number
  const passwordGeneration = body.passwordGeneration as number
  const snapshotGeneration = body.snapshotGeneration as number
  if (iat !== highestIat || !validOfflineGrantExpiry({ iat, exp, trustedAt }) ||
      trustedAt > observedAt ||
      passwordGeneration === 0 || snapshotGeneration === 0) invalid()
  return body as unknown as LibraryLockMaterial
}

const validSessionWindow = (value: { account?: unknown; fingerprint: unknown; iat: unknown; exp: unknown }): boolean =>
  (value.account === undefined || nonempty(value.account)) &&
  canonicalLibraryLockBase64(value.fingerprint, 32) && safeInteger(value.iat) && safeInteger(value.exp) &&
  value.iat < value.exp && value.exp - value.iat <= ONLINE_SESSION_PROOF_MAX_SECONDS

export const validLibraryLockEnrollmentProof = (proof: LibraryLockEnrollmentProof): boolean =>
  isRecord(proof) && exactKeys(proof, ['account', 'origin', 'fingerprint', 'iat', 'exp', 'kdf', 'verifier', 'digest']) &&
  nonempty(proof.account) && proof.origin === 'https://manorama.xyz' &&
  canonicalLibraryLockBase64(proof.verifier, 32) && canonicalLibraryLockBase64(proof.digest, 32) &&
  validKdf(proof.kdf) && validSessionWindow(proof)

export const validLibraryLockSessionRebinding = (session: LibraryLockSessionRebinding): boolean =>
  isRecord(session) && exactKeys(session, ['account', 'fingerprint', 'iat', 'exp']) && validSessionWindow(session)

const validLibraryLockPasswordRotation = (rotation: LibraryLockPasswordRotation): boolean =>
  isRecord(rotation) && exactKeys(rotation, ['session', 'candidate', 'kdf', 'verifier', 'digest']) &&
  validLibraryLockSessionRebinding(rotation.session) && canonicalLibraryLockBase64(rotation.candidate, 32) &&
  canonicalLibraryLockBase64(rotation.verifier, 32) && canonicalLibraryLockBase64(rotation.digest, 32) && validKdf(rotation.kdf)

const validLibraryLockSnapshotRefresh = (refresh: LibraryLockSnapshotRefresh): boolean =>
  isRecord(refresh) && exactKeys(refresh, ['session', 'candidate', 'digest']) &&
  validLibraryLockSessionRebinding(refresh.session) &&
  canonicalLibraryLockBase64(refresh.candidate, 32) && canonicalLibraryLockBase64(refresh.digest, 32)

const validLibraryLockPasswordReset = (reset: LibraryLockPasswordReset): boolean =>
  isRecord(reset) && exactKeys(reset, ['session', 'kdf', 'verifier', 'digest']) &&
  validLibraryLockSessionRebinding(reset.session) &&
  canonicalLibraryLockBase64(reset.verifier, 32) && canonicalLibraryLockBase64(reset.digest, 32) && validKdf(reset.kdf)

const parseOutcome = (value: unknown): LibraryLockOutcome => {
  if (!isRecord(value) || !exactKeys(value, ['slot', 'accepted']) ||
      typeof value.slot !== 'string' || !SLOT.test(value.slot) || typeof value.accepted !== 'boolean') invalid()
  return { slot: (value as { slot: string }).slot, accepted: (value as { accepted: boolean }).accepted }
}

const parseEnrollmentOutcome = (value: unknown): { slot: string } => {
  if (!isRecord(value) || !exactKeys(value, ['slot']) ||
      typeof value.slot !== 'string' || !SLOT.test(value.slot)) invalid()
  return { slot: (value as { slot: string }).slot }
}

/** Stable machine-readable native failure kind, when the shell supplied one. */
export const libraryLockErrorKind = (error: unknown): string | undefined => {
  const text = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  return /library-lock-(unavailable|absent|corrupt|stale|pending|invalid|repair|overflow)/.exec(text)?.[1]
}

export const readLibraryLockMaterial = async (invokeCommand: Invoke = invoke): Promise<LibraryLockMaterial | null> =>
  parseLibraryLockMaterial(await invokeCommand('library_lock_material'))

export const enrollLibraryLock = async (
  proof: LibraryLockEnrollmentProof,
  invokeCommand: Invoke = invoke,
): Promise<{ slot: string }> => {
  if (!validLibraryLockEnrollmentProof(proof)) throw Error('Invalid offline enrollment')
  return parseEnrollmentOutcome(await invokeCommand('library_lock_enroll', { proof }))
}

export const attemptLibraryLock = async (
  expectedSlot: string,
  candidate: string,
  invokeCommand: Invoke = invoke,
): Promise<LibraryLockOutcome> => {
  if (!SLOT.test(expectedSlot) || !canonicalLibraryLockBase64(candidate, 32)) throw Error('Invalid offline unlock attempt')
  return parseOutcome(await invokeCommand('library_lock_attempt', { expectedSlot, candidate }))
}

/** Verify the same password for the Hidden-gallery prompt. This is not an
 *  offline-Library unlock: the native core keeps the grant's state/expiry
 *  gate exclusive to `attemptLibraryLock`. */
export const verifyLibraryLockPassword = async (
  expectedSlot: string,
  candidate: string,
  invokeCommand: Invoke = invoke,
): Promise<LibraryLockOutcome> => {
  if (!SLOT.test(expectedSlot) || !canonicalLibraryLockBase64(candidate, 32)) throw Error('Invalid Library password verification')
  return parseOutcome(await invokeCommand('library_lock_verify_password', { expectedSlot, candidate }))
}

export const rebindLibraryLock = async (
  expectedSlot: string,
  session: LibraryLockSessionRebinding,
  invokeCommand: Invoke = invoke,
): Promise<LibraryLockOutcome> => {
  if (!SLOT.test(expectedSlot) || !validLibraryLockSessionRebinding(session)) throw Error('Invalid offline session rebinding')
  return parseOutcome(await invokeCommand('library_lock_rebind', { expectedSlot, session }))
}

export const reactivateLibraryLock = async (
  expectedSlot: string,
  session: LibraryLockSessionRebinding,
  invokeCommand: Invoke = invoke,
): Promise<LibraryLockOutcome> => {
  if (!SLOT.test(expectedSlot) || !validLibraryLockSessionRebinding(session)) throw Error('Invalid offline reactivation')
  return parseOutcome(await invokeCommand('library_lock_reactivate', { expectedSlot, session }))
}

export const rotateLibraryLockPassword = async (
  expectedSlot: string,
  rotation: LibraryLockPasswordRotation,
  invokeCommand: Invoke = invoke,
): Promise<LibraryLockOutcome> => {
  if (!SLOT.test(expectedSlot) || !validLibraryLockPasswordRotation(rotation)) throw Error('Invalid Library password rotation')
  return parseOutcome(await invokeCommand('library_lock_rotate_password', { expectedSlot, rotation }))
}

export const refreshLibraryLock = async (
  expectedSlot: string,
  refresh: LibraryLockSnapshotRefresh,
  invokeCommand: Invoke = invoke,
): Promise<LibraryLockOutcome> => {
  if (!SLOT.test(expectedSlot) || !validLibraryLockSnapshotRefresh(refresh)) throw Error('Invalid offline Library refresh')
  return parseOutcome(await invokeCommand('library_lock_refresh', { expectedSlot, refresh }))
}

export const resetLibraryLockPassword = async (
  expectedSlot: string,
  reset: LibraryLockPasswordReset,
  invokeCommand: Invoke = invoke,
): Promise<LibraryLockOutcome> => {
  if (!SLOT.test(expectedSlot) || !validLibraryLockPasswordReset(reset)) throw Error('Invalid Library password reset')
  return parseOutcome(await invokeCommand('library_lock_reset_password', { expectedSlot, reset }))
}

export const libraryLockBlockedIdHash = async (id: string): Promise<string> => {
  if (typeof id !== 'string' || !id.trim()) throw Error('Invalid offline gallery protection')
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(id))
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('').slice(0, 32)
}

export const blockLibraryLockGallery = async (
  expectedSlot: string,
  idHash: string,
  invokeCommand: Invoke = invoke,
): Promise<LibraryLockOutcome> => {
  if (!SLOT.test(expectedSlot) || !/^[0-9a-f]{32}$/.test(idHash)) throw Error('Invalid offline gallery protection')
  return parseOutcome(await invokeCommand('library_lock_block', { expectedSlot, idHash }))
}

export const revokeLibraryLock = async (
  expectedSlot: string,
  invokeCommand: Invoke = invoke,
): Promise<LibraryLockOutcome> => {
  if (!SLOT.test(expectedSlot)) throw Error('Invalid offline revocation')
  return parseOutcome(await invokeCommand('library_lock_revoke', { expectedSlot }))
}

export const recoverLibraryLock = async (invokeCommand: Invoke = invoke): Promise<void> => {
  await invokeCommand('library_lock_recover')
}
