import { libraryPasswordError, meetsLibraryPasswordMinimum } from './library-password-policy'
import { requireLibraryPrefs, serializeLibraryPrefs, verifyPassword } from './library-prefs'
import { validOfflineGrantExpiry } from './offline-grant'

// Snapshot cryptography is independent of Vault media encryption. These
// helpers take a verified binding, never a bearer or a native MAC key.
const utf8 = new TextEncoder()
const domain = 'manorama.library-lock.v1'
const bytes = (n: number) => crypto.getRandomValues(new Uint8Array(n))
const encode = (value: Uint8Array): string => {
  let binary = ''
  for (let i = 0; i < value.length; i += 8192) binary += String.fromCharCode(...value.subarray(i, i + 8192))
  return btoa(binary)
}
const decode = (s: string, length?: number) => {
  if (typeof s !== 'string') throw Error('Invalid encoding')
  const raw = Uint8Array.from(atob(s), c => c.charCodeAt(0))
  if (encode(raw) !== s || (length !== undefined && raw.length !== length)) throw Error('Invalid encoding')
  return raw
}
export const digestSnapshotText = async (text: string) => encode(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8.encode(text))))
const digest = digestSnapshotText
const parameters = {
  version: 1, alg: 'PBKDF2', hash: 'SHA-256', iterations: 600000, dkLen: 32, normalization: 'NFKC',
} as const
export type PasswordSpec = typeof parameters & { salt: string }
export type SnapshotBinding = {
  account: string; device: string; origin: string; passwordGeneration: number; snapshotGeneration: number
}
const associatedData = (binding: SnapshotBinding) => {
  const { account, device, origin, passwordGeneration, snapshotGeneration } = binding
  if (![account, device, origin].every(x => typeof x === 'string' && x.trim()) ||
      ![passwordGeneration, snapshotGeneration].every(x => Number.isSafeInteger(x) && x > 0)) throw Error('Invalid binding')
  return utf8.encode(JSON.stringify([domain, account, device, origin, passwordGeneration, snapshotGeneration]))
}

// Only call after native record authentication. Pin all v1 parameters even
// then: a future cost change requires an explicit new format. Exported so a
// future native candidate can be compared byte-for-byte against this derive.
export const deriveLibraryKeys = async (password: string, spec: PasswordSpec, options: { enforceMinimum?: boolean } = {}) => {
  if (Object.keys(spec).length !== 7 ||
      Object.entries(parameters).some(([k, v]) => spec[k as keyof PasswordSpec] !== v)) throw Error('Unsupported password policy')
  const salt = decode(spec.salt, 16)
  const normalized = password.normalize('NFKC')
  // Owner-approved usability floor, not a strength guarantee. Native backoff
  // limits attempts through the app only. A copied offline-library.json has
  // no retry budget: its protection depends on password strength and the
  // fixed v1 derivation cost. Attempt paths check length after native accounting.
  if (options.enforceMinimum !== false && !meetsLibraryPasswordMinimum(password)) throw Error(libraryPasswordError)
  const input = utf8.encode(normalized)
  try {
    const base = await crypto.subtle.importKey('raw', input, 'PBKDF2', false, ['deriveBits'])
    const raw = new Uint8Array(await crypto.subtle.deriveBits({
      name: 'PBKDF2', salt, iterations: spec.iterations, hash: spec.hash,
    }, base, 256))
    try {
      const root = await crypto.subtle.importKey('raw', raw, 'HKDF', false, ['deriveBits', 'deriveKey'])
      const hkdf = (label: string) => ({ name: 'HKDF', hash: 'SHA-256', salt, info: utf8.encode(domain + '/' + label) })
      const verifier = encode(new Uint8Array(await crypto.subtle.deriveBits(hkdf('verify'), root, 256)))
      const key = await crypto.subtle.deriveKey(hkdf('snapshot'), root, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
      return { verifier, key }
    } finally { raw.fill(0) }
  } finally { input.fill(0) }
}

export async function sealSnapshot(password: string, binding: SnapshotBinding, snapshot: string,
  spec: PasswordSpec = { ...parameters, salt: encode(bytes(16)) }) {
  const additionalData = associatedData(binding)
  const { verifier, key } = await deriveLibraryKeys(password, spec)
  const iv = bytes(12)
  const plaintext = utf8.encode(snapshot)
  try {
    const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, key, plaintext)
    const envelope = JSON.stringify({ version: 1, nonce: encode(iv), ciphertext: encode(new Uint8Array(ciphertext)) })
    return { spec, verifier, envelope, digest: await digest(envelope) }
  } finally { plaintext.fill(0) }
}

// Authenticated envelope opening independent of password verification: the
// digest pins the exact sealed bytes, the envelope must be canonical v1, and
// decryption binds the same domain AAD. Callers holding a snapshot key —
// rather than a password attempt — use this directly.
export async function decryptSnapshot(key: CryptoKey, binding: SnapshotBinding, envelope: string, expectedDigest: string) {
  const additionalData = associatedData(binding)
  if (await digest(envelope) !== expectedDigest) throw Error('Snapshot needs repair')
  const { version, nonce, ciphertext } = JSON.parse(envelope)
  if (version !== 1 || JSON.stringify({ version, nonce, ciphertext }) !== envelope) throw Error('Invalid snapshot')
  const iv = decode(nonce, 12)
  const body = decode(ciphertext)
  const plaintext = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData }, key, body))
  try { return new TextDecoder('utf-8', { fatal: true }).decode(plaintext) }
  finally { plaintext.fill(0) }
}

export async function openSnapshot(password: string, binding: SnapshotBinding, sealed: Awaited<ReturnType<typeof sealSnapshot>>) {
  const { verifier, key } = await deriveLibraryKeys(password, sealed.spec)
  const expected = decode(sealed.verifier, 32)
  const actual = decode(verifier, 32)
  let diff = 0
  for (let i = 0; i < 32; i++) diff |= actual[i] ^ expected[i]
  if (diff !== 0) throw Error('Incorrect Library password')
  return decryptSnapshot(key, binding, sealed.envelope, sealed.digest)
}

export type GrantClock = {
  trustedAt: number; observedAt: number; highestIat: number; iat: number; exp: number
}

// All persisted times use Unix seconds. The process baseline is volatile;
// a restored complete machine state cannot be distinguished from the past.
export function clockGuard(wall = Date.now, elapsed = () => performance.now()) {
  const start = wall()
  const anchor = elapsed()
  return (grant: GrantClock) => {
    const now = Math.floor(wall() / 1000)
    const delta = elapsed() - anchor
    const { iat, exp, trustedAt, observedAt, highestIat } = grant
    return [iat, exp, trustedAt, observedAt, highestIat, now].every(t => Number.isSafeInteger(t) && t >= 0) &&
      iat === highestIat && iat <= trustedAt && trustedAt <= observedAt && observedAt <= now &&
      now < exp && validOfflineGrantExpiry({ iat, exp, trustedAt }) && delta >= 0 && Math.floor((start + delta) / 1000) <= now
  }
}

// Native staging must install the pending marker *before* its first other
// write. A rejected operation is deliberately not rolled back: both prompts
// remain blocked until verified recovery. There is no fallback verifier.
type MigrationStore = {
  readPrefs(): Promise<string | null>
  begin(): Promise<void>
  stagePassword(binding: SnapshotBinding, data: Pick<Awaited<ReturnType<typeof sealSnapshot>>, 'spec' | 'verifier' | 'digest'>): Promise<void>
  verifyStaged(binding: SnapshotBinding, digest: string): Promise<boolean>
  stageEnvelope(envelope: string): Promise<void>
  readEnvelope(): Promise<string | null>
  replacePrefs(expected: string, contents: string): Promise<void>
  activate(): Promise<void>
}

// Internal transaction for verified setup, not an IPC signing surface.
export async function migrateLegacy(store: MigrationStore, original: string, replacement: string,
  binding: SnapshotBinding, snapshot: string) {
  const before = await store.readPrefs()
  const prefs = requireLibraryPrefs(before)
  const { hiddenPassword, ...rest } = prefs
  if (!before || prefs.version !== 1 || !hiddenPassword || !await verifyPassword(original, hiddenPassword)) {
    throw Error('Incorrect Library password')
  }
  const { envelope, ...record } = await sealSnapshot(replacement, binding, snapshot)
  const after = serializeLibraryPrefs({ ...rest, version: 2, lockRequired: true })
  await store.begin()
  await store.stagePassword(binding, record)
  await store.stageEnvelope(envelope)
  if (!await store.verifyStaged(binding, record.digest) || await store.readEnvelope() !== envelope) {
    throw Error('Library needs repair')
  }
  await store.replacePrefs(before, after)
  if (await store.readPrefs() !== after) throw Error('Library needs repair')
  await store.activate()
}

// One queue for both prompts. Native storage owns the authenticated record
// and compare-and-swap. Neither the deadline nor a successful check is cached.
type AttemptState = { revision: string; failedAttempts: number; nextAttemptAt: number }
export function attemptQueue(store: {
  read(): Promise<AttemptState>
  finish(revision: string, success: boolean, now: number): Promise<void>
}, now = () => Math.floor(Date.now() / 1000)) {
  let tail = Promise.resolve()
  return (verify: () => Promise<boolean>) => {
    const run = tail.then(async () => {
      const previous = await store.read()
      if (!previous.revision || ![previous.failedAttempts, previous.nextAttemptAt].every(n => Number.isSafeInteger(n) && n >= 0)) {
        throw Error('Library needs repair')
      }
      const started = now()
      if (started < previous.nextAttemptAt) throw Error('Try again later')
      const success = await verify()
      const at = now()
      if (at < started) throw Error('Clock moved backwards')
      const count = success ? 0 : previous.failedAttempts + 1
      const deadline = success ? 0 : at + Math.min(2 ** count, 60)
      await store.finish(previous.revision, success, at)
      const saved = await store.read()
      if (!saved.revision || saved.revision === previous.revision || saved.failedAttempts !== count ||
          saved.nextAttemptAt !== deadline) throw Error('Secure storage unavailable')
      return success
    })
    tail = run.then(() => {}, () => {})
    return run
  }
}
