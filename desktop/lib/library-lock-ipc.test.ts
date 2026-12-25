import { expect, test } from 'bun:test'
import {
  attemptLibraryLock,
  blockLibraryLockGallery,
  enrollLibraryLock,
  libraryLockBlockedIdHash,
  libraryLockErrorKind,
  parseLibraryLockMaterial,
  readLibraryLockMaterial,
  rebindLibraryLock,
  reactivateLibraryLock,
  refreshLibraryLock,
  recoverLibraryLock,
  resetLibraryLockPassword,
  revokeLibraryLock,
  rotateLibraryLockPassword,
  verifyLibraryLockPassword,
  type LibraryLockEnrollmentProof,
  type LibraryLockMaterial,
} from './library-lock-ipc'

const b64 = (byte: number) => btoa(String.fromCharCode(...Array(32).fill(byte)))
const salt = btoa(String.fromCharCode(...Array(16).fill(3)))
const slot = `account-${'a'.repeat(64)}-${'b'.repeat(64)}`

const material = (over: Record<string, unknown> = {}): LibraryLockMaterial => ({
  slot,
  account: 'account-1',
  backend: 'macos-keychain',
  device: 'device-1',
  origin: 'https://manorama.xyz',
  state: 'active',
  digest: b64(1),
  fingerprint: b64(2),
  iat: 100,
  highestIat: 100,
  exp: 200,
  trustedAt: 100,
  observedAt: 110,
  failedAttempts: 0,
  nextAttemptAt: 0,
  passwordGeneration: 1,
  snapshotGeneration: 1,
  kdf: { alg: 'PBKDF2', dkLen: 32, hash: 'SHA-256', iterations: 600000, normalization: 'NFKC', salt, version: 1 },
  ...over,
} as LibraryLockMaterial)

const proof = (): LibraryLockEnrollmentProof => ({
  account: 'account-1', origin: 'https://manorama.xyz', fingerprint: b64(2), iat: 100, exp: 200,
  kdf: { alg: 'PBKDF2', dkLen: 32, hash: 'SHA-256', iterations: 600000, normalization: 'NFKC', salt, version: 1 },
  verifier: b64(4), digest: b64(1),
})
const session = () => ({ account: 'account-1', fingerprint: b64(2), iat: 100, exp: 200 })
const rotation = () => ({
  session: session(), candidate: b64(4),
  kdf: { alg: 'PBKDF2', dkLen: 32, hash: 'SHA-256', iterations: 600000, normalization: 'NFKC', salt, version: 1 } as const,
  verifier: b64(5), digest: b64(6),
})
const refresh = () => ({ session: session(), candidate: b64(4), digest: b64(6) })
const reset = () => ({
  session: session(),
  kdf: { alg: 'PBKDF2', dkLen: 32, hash: 'SHA-256', iterations: 600000, normalization: 'NFKC', salt, version: 1 } as const,
  verifier: b64(5), digest: b64(6),
})

test('material accepts exactly the non-secret authenticated shape and null means absent', () => {
  expect(parseLibraryLockMaterial(null)).toBeNull()
  expect(parseLibraryLockMaterial(material())).toEqual(material())
})

test('material accepts an omitted or canonical blocked list and rejects malformed protection evidence', () => {
  const one = '0'.repeat(32)
  const two = 'f'.repeat(32)
  expect(parseLibraryLockMaterial(material({ blocked: [one, two] }))).toEqual(material({ blocked: [one, two] }))
  expect(parseLibraryLockMaterial(material({ blocked: ['*'] }))).toEqual(material({ blocked: ['*'] }))
  for (const blocked of [
    [two, one],
    [one, one],
    [two.toUpperCase()],
    [one.slice(1)],
    Array.from({ length: 25 }, (_, index) => `${index}`.padStart(2, '0').repeat(16)),
    ['*', one],
    [],
    [''],
  ]) {
    expect(() => parseLibraryLockMaterial(material({ blocked }))).toThrow('Secure storage unavailable')
  }
})

test('material rejects verifier leakage, unknown keys, weak KDF parameters and clock inconsistencies', () => {
  for (const bad of [
    { verifier: b64(4) },
    { kdf: { ...material().kdf, iterations: 1 } },
    { state: 'expired' },
    { iat: 101 },
    { exp: 100 },
    { trustedAt: 99 },
    { observedAt: 99 },
    { digest: 'not-base64' },
    { slot: 'active' },
  ]) {
    expect(() => parseLibraryLockMaterial({ ...material(), ...bad })).toThrow('Secure storage unavailable')
  }
  const extraKdf = { ...material().kdf, extra: true }
  expect(() => parseLibraryLockMaterial({ ...material(), kdf: extraKdf })).toThrow('Secure storage unavailable')
})

test('commands use narrow names and validate their structured answers', async () => {
  const calls: { command: string; args?: Record<string, unknown> }[] = []
  const invoke = async <T>(command: string, args?: Record<string, unknown>): Promise<T> => {
    calls.push({ command, args })
    if (command === 'library_lock_material') return material() as T
    if (command === 'library_lock_enroll') return { slot } as T
    return { slot, accepted: true } as T
  }
  expect(await readLibraryLockMaterial(invoke)).toEqual(material())
  expect(await enrollLibraryLock(proof(), invoke)).toEqual({ slot })
  expect(await attemptLibraryLock(slot, b64(4), invoke)).toEqual({ slot, accepted: true })
  expect(await verifyLibraryLockPassword(slot, b64(4), invoke)).toEqual({ slot, accepted: true })
  expect(await rebindLibraryLock(slot, session(), invoke)).toEqual({ slot, accepted: true })
  expect(await reactivateLibraryLock(slot, session(), invoke)).toEqual({ slot, accepted: true })
  expect(await rotateLibraryLockPassword(slot, rotation(), invoke)).toEqual({ slot, accepted: true })
  expect(await refreshLibraryLock(slot, refresh(), invoke)).toEqual({ slot, accepted: true })
  expect(await resetLibraryLockPassword(slot, reset(), invoke)).toEqual({ slot, accepted: true })
  expect(await blockLibraryLockGallery(slot, '0'.repeat(32), invoke)).toEqual({ slot, accepted: true })
  expect(await revokeLibraryLock(slot, invoke)).toEqual({ slot, accepted: true })
  expect(calls).toEqual([
    { command: 'library_lock_material', args: undefined },
    { command: 'library_lock_enroll', args: { proof: proof() } },
    { command: 'library_lock_attempt', args: { expectedSlot: slot, candidate: b64(4) } },
    { command: 'library_lock_verify_password', args: { expectedSlot: slot, candidate: b64(4) } },
    { command: 'library_lock_rebind', args: { expectedSlot: slot, session: session() } },
    { command: 'library_lock_reactivate', args: { expectedSlot: slot, session: session() } },
    { command: 'library_lock_rotate_password', args: { expectedSlot: slot, rotation: rotation() } },
    { command: 'library_lock_refresh', args: { expectedSlot: slot, refresh: refresh() } },
    { command: 'library_lock_reset_password', args: { expectedSlot: slot, reset: reset() } },
    { command: 'library_lock_block', args: { expectedSlot: slot, idHash: '0'.repeat(32) } },
    { command: 'library_lock_revoke', args: { expectedSlot: slot } },
  ])
})

test('command inputs and malformed outcomes fail before or after IPC exactly once', async () => {
  let count = 0
  const invoke = async <T>(): Promise<T> => { count += 1; return { slot, accepted: 'yes' } as T }
  await expect(attemptLibraryLock('active', b64(4), invoke)).rejects.toThrow('Invalid offline unlock attempt')
  await expect(attemptLibraryLock(slot, 'not-base64', invoke)).rejects.toThrow('Invalid offline unlock attempt')
  await expect(rebindLibraryLock(slot, { ...session(), exp: 100 }, invoke)).rejects.toThrow('Invalid offline session rebinding')
  await expect(rebindLibraryLock(slot, { ...session(), account: '' }, invoke)).rejects.toThrow('Invalid offline session rebinding')
  await expect(rebindLibraryLock(slot, { fingerprint: b64(2), iat: 100, exp: 200 } as never, invoke)).rejects.toThrow('Invalid offline session rebinding')
  await expect(blockLibraryLockGallery(slot, 'not-hex', invoke)).rejects.toThrow('Invalid offline gallery protection')
  await expect(rotateLibraryLockPassword(slot, { ...rotation(), candidate: 'x' }, invoke)).rejects.toThrow('Invalid Library password rotation')
  await expect(refreshLibraryLock(slot, { ...refresh(), extra: true } as never, invoke)).rejects.toThrow('Invalid offline Library refresh')
  await expect(resetLibraryLockPassword(slot, { ...reset(), extra: true } as never, invoke)).rejects.toThrow('Invalid Library password reset')
  expect(count).toBe(0)
  await expect(attemptLibraryLock(slot, b64(4), invoke)).rejects.toThrow('Secure storage unavailable')
  expect(count).toBe(1)
})

test('enrollment rejects inconsistent proof without touching native storage', async () => {
  let count = 0
  const invoke = async <T>(): Promise<T> => { count += 1; return { slot } as T }
  await expect(enrollLibraryLock({ ...proof(), exp: 100 }, invoke)).rejects.toThrow('Invalid offline enrollment')
  await expect(enrollLibraryLock({ ...proof(), verifier: 'x' }, invoke)).rejects.toThrow('Invalid offline enrollment')
  expect(count).toBe(0)
})

test('recover invokes only the narrow recovery command and error kinds parse stably', async () => {
  const calls: string[] = []
  await recoverLibraryLock(async <T>(command: string): Promise<T> => { calls.push(command); return undefined as T })
  expect(calls).toEqual(['library_lock_recover'])
  expect(libraryLockErrorKind(new Error('library-lock-pending'))).toBe('pending')
  expect(libraryLockErrorKind('library-lock-stale')).toBe('stale')
  expect(libraryLockErrorKind(new Error('something else'))).toBeUndefined()
})

test('blocked id hashes are SHA-256 UTF-8 prefixes, never slugs or joined metadata', async () => {
  await expect(libraryLockBlockedIdHash('gallery-1')).resolves.toBe('24e1c5ac9c39f564dfbcd1ecc64dd1e1')
  await expect(libraryLockBlockedIdHash('é')).resolves.toBe('4a99557e4033c3539de2eb65472017ca')
  await expect(libraryLockBlockedIdHash('')).rejects.toThrow('Invalid offline gallery protection')
})
