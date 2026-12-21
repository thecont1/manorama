import { expect, test } from 'bun:test'
import {
  desktopCloudOnlineLoader,
  enrollOfflineLibrary,
  OfflineEnrollmentError,
  type OfflineEnrollmentIO,
  type OfflineSessionProof,
  type PrivateDocuments,
} from './offline-enrollment'
import { hashPassword, serializeLibraryPrefs } from './library-prefs'
import type { LibraryLockEnrollmentProof, LibraryLockMaterial } from './library-lock-ipc'
import { decryptSnapshot, deriveLibraryKeys } from './offline-unlock'
import { snapshotPayload } from './offline-ownership'
import type { SavedRow } from './offline-library'

const b64 = (byte: number) => btoa(String.fromCharCode(...Array(32).fill(byte)))
const slot = `account-${'a'.repeat(64)}-${'b'.repeat(64)}`
const password = 'correct horse battery staple'

const session = (over: Partial<OfflineSessionProof> = {}): OfflineSessionProof => ({
  account: 'account-1',
  ownerSlug: 'owner',
  origin: 'https://manorama.xyz',
  fingerprint: b64(2),
  iat: 100,
  exp: 700,
  ...over,
})

const row = (over: Partial<SavedRow> = {}): SavedRow => ({
  account: 'account-1',
  hidden: false,
  id: 'gallery-1',
  kind: 'cloud',
  owner: 'owner',
  slug: 'mist',
  sourceDigest: 'a'.repeat(64),
  title: 'Mist',
  ...over,
})

const materialFrom = (proof: LibraryLockEnrollmentProof, device: string): LibraryLockMaterial => ({
  slot,
  account: proof.account,
  backend: 'macos-keychain',
  device,
  origin: proof.origin,
  state: 'active',
  digest: proof.digest,
  fingerprint: proof.fingerprint,
  iat: proof.iat,
  highestIat: proof.iat,
  exp: proof.exp,
  trustedAt: 150,
  observedAt: 150,
  failedAttempts: 0,
  nextAttemptAt: 0,
  passwordGeneration: 1,
  snapshotGeneration: 1,
  kdf: proof.kdf,
})

const fixture = (options: {
  prefs?: string | null
  material?: LibraryLockMaterial | null
  nativeReadError?: string
  enrollError?: string
  failPrefsWrite?: boolean
} = {}) => {
  const files = new Map<string, string>()
  if (options.prefs !== undefined && options.prefs !== null) files.set('library-prefs.json', options.prefs)
  const events: string[] = []
  let nativeMaterial = options.material ?? null
  let enrolledProof: LibraryLockEnrollmentProof | undefined
  const documents: PrivateDocuments = {
    async read(name) {
      events.push(`read:${name}`)
      return files.get(name) ?? null
    },
    async write(name, contents) {
      events.push(`write:${name}`)
      if (name === 'library-prefs.json' && options.failPrefsWrite) throw Error('disk full')
      files.set(name, contents)
    },
  }
  const io: OfflineEnrollmentIO = {
    documents,
    async deviceId() {
      events.push('read:device')
      return 'device-1'
    },
    async readNativeMaterial() {
      events.push('read:native')
      if (options.nativeReadError) throw Error(options.nativeReadError)
      return nativeMaterial
    },
    async enrollNative(proof) {
      events.push('enroll:native')
      if (options.enrollError) throw Error(options.enrollError)
      enrolledProof = proof
      nativeMaterial = materialFrom(proof, 'device-1')
      return { slot }
    },
  }
  return {
    files,
    events,
    io,
    input: {
      session: session(),
      password,
      rows: [row()],
      nowSeconds: 150,
    },
    enrolledProof: () => enrolledProof,
    nativeMaterial: () => nativeMaterial,
  }
}

const legacyPrefs = async (legacy = 'old hidden password') => {
  const salt = '0123456789abcdef'
  return serializeLibraryPrefs({
    version: 1,
    hidden: ['account:mist'],
    hiddenPassword: { salt, hash: await hashPassword(legacy, salt) },
    dismissedUpdateVersion: '0.6.3',
  })
}

test('an authorization already lost before enrollment writes nothing', async () => {
  const f = fixture()
  let failure: unknown
  try {
    await enrollOfflineLibrary({ ...f.input, authorized: () => false }, f.io)
  } catch (error) { failure = error }
  expect(failure).toBeInstanceOf(OfflineEnrollmentError)
  expect((failure as OfflineEnrollmentError).kind).toBe('authorization-lost')
  expect(f.events).toEqual([])
  expect(f.files.size).toBe(0)
  expect(f.nativeMaterial()).toBeNull()
})

test('fresh enrollment orders envelope, native commit and preferences activation exactly', async () => {
  const before = await legacyPrefs()
  const f = fixture({ prefs: before })
  const result = await enrollOfflineLibrary({ ...f.input, legacyPassword: 'old hidden password' }, f.io)
  expect(result).toEqual({ slot, rows: 1 })
  expect(f.events).toEqual([
    'read:native',
    'read:library-prefs.json',
    'read:device',
    'write:offline-library.json',
    'read:offline-library.json',
    'enroll:native',
    'read:native',
    'read:library-prefs.json',
    'write:library-prefs.json',
    'read:library-prefs.json',
    'read:offline-library.json',
    'read:library-prefs.json',
    'read:native',
  ])

  const material = f.nativeMaterial()
  expect(material).not.toBeNull()
  expect(f.enrolledProof()?.digest).toBe(material?.digest)
  expect(f.enrolledProof()?.verifier).toBeTruthy()
  expect(material && 'verifier' in material).toBe(false)

  const prefsText = f.files.get('library-prefs.json')
  expect(prefsText).toBeTruthy()
  const prefs = JSON.parse(prefsText!) as Record<string, unknown>
  expect(prefs).toEqual({
    version: 2,
    hidden: ['account:mist'],
    dismissedUpdateVersion: '0.6.3',
    lockRequired: true,
  })
  expect('hiddenPassword' in prefs).toBe(false)

  const keys = await deriveLibraryKeys(password, material!.kdf)
  const plaintext = await decryptSnapshot(
    keys.key,
    { account: 'account-1', device: 'device-1', origin: 'https://manorama.xyz', passwordGeneration: 1, snapshotGeneration: 1 },
    f.files.get('offline-library.json')!,
    material!.digest,
  )
  expect(plaintext).toBe(snapshotPayload([row()]))
})

test('a wrong legacy password is verified before any snapshot or native write', async () => {
  const f = fixture({ prefs: await legacyPrefs() })
  const failure = await enrollOfflineLibrary({ ...f.input, legacyPassword: 'wrong password' }, f.io).catch(error => error)
  expect(failure).toBeInstanceOf(OfflineEnrollmentError)
  expect(failure.kind).toBe('incorrect-password')
  expect(f.events).toEqual(['read:native', 'read:library-prefs.json'])
  expect(f.files.has('offline-library.json')).toBe(false)
})

test('enrollment without a legacy gate does not require the old password', async () => {
  const f = fixture({ prefs: serializeLibraryPrefs({ version: 1, hidden: [] }) })
  await expect(enrollOfflineLibrary(f.input, f.io)).resolves.toEqual({ slot, rows: 1 })
})

test('expired, wrongly scoped or otherwise invalid input writes nothing', async () => {
  for (const input of [
    { ...fixture().input, nowSeconds: 700 },
    { ...fixture().input, session: session({ fingerprint: 'not-base64' }) },
    { ...fixture().input, rows: [row({ account: 'other-account' })] },
    { ...fixture().input, rows: [row({ owner: 'renamed-owner' })] },
    { ...fixture().input, rows: [row(), row()] },
  ]) {
    const f = fixture()
    const failure = await enrollOfflineLibrary(input, f.io).catch(error => error)
    expect(failure).toBeInstanceOf(OfflineEnrollmentError)
    expect(failure.kind).toBe('invalid-input')
    expect(f.events.some(event => event.startsWith('write:') || event === 'enroll:native')).toBe(false)
    expect(f.files.has('offline-library.json')).toBe(false)
  }
})

test('an existing native record or pending native transaction refuses enrollment before writes', async () => {
  const existing = fixture({ material: materialFrom({
    account: 'account-1', origin: 'https://manorama.xyz', fingerprint: b64(2), iat: 100, exp: 700,
    kdf: { alg: 'PBKDF2', dkLen: 32, hash: 'SHA-256', iterations: 600000, normalization: 'NFKC', salt: btoa(String.fromCharCode(...Array(16).fill(3))), version: 1 },
    verifier: b64(4), digest: b64(1),
  }, 'device-1') })
  const already = await enrollOfflineLibrary(existing.input, existing.io).catch(error => error)
  expect(already.kind).toBe('already-enrolled')
  expect(existing.events).toEqual(['read:native'])

  const pending = fixture({ nativeReadError: 'library-lock-pending' })
  const failure = await enrollOfflineLibrary(pending.input, pending.io).catch(error => error)
  expect(failure.kind).toBe('needs-repair')
  expect(pending.events).toEqual(['read:native'])
})

test('a native enrollment refusal never activates preferences and leaves no compensating delete', async () => {
  const f = fixture({ enrollError: 'library-lock-unavailable' })
  const failure = await enrollOfflineLibrary(f.input, f.io).catch(error => error)
  expect(failure.kind).toBe('native-unavailable')
  expect(f.files.has('offline-library.json')).toBe(true)
  expect(f.files.has('library-prefs.json')).toBe(false)
  expect(f.events.filter(event => event === 'enroll:native')).toHaveLength(1)
})

test('committed native material must exactly match the session binding before prefs activate', async () => {
  const f = fixture()
  const original = f.io.readNativeMaterial
  let reads = 0
  f.io.readNativeMaterial = async () => {
    reads += 1
    const material = await original()
    if (reads === 2 && material) return { ...material, digest: b64(9) }
    return material
  }
  const failure = await enrollOfflineLibrary(f.input, f.io).catch(error => error)
  expect(failure.kind).toBe('needs-repair')
  expect(f.files.has('offline-library.json')).toBe(true)
  expect(f.files.has('library-prefs.json')).toBe(false)
})

test('a preferences write failure after native commit is repair state and is not rolled back', async () => {
  const f = fixture({ failPrefsWrite: true })
  const failure = await enrollOfflineLibrary(f.input, f.io).catch(error => error)
  expect(failure.kind).toBe('needs-repair')
  expect(f.nativeMaterial()?.state).toBe('active')
  expect(f.files.has('offline-library.json')).toBe(true)
  expect(f.files.has('library-prefs.json')).toBe(false)
})

test('owner-verified online loader requests hidden items with the bearer session', async () => {
  const urls: string[] = []
  const fetcher = async (url: RequestInfo | URL): Promise<Response> => {
    urls.push(String(url))
    return new Response(JSON.stringify({
      manifest: { slug: 'mist', title: 'Mist', caption: '', date: '', images: [] },
      settings: {},
    }))
  }
  const loader = desktopCloudOnlineLoader('https://manorama.xyz', 'token', fetcher as typeof fetch)
  const result = await loader({ owner: 'owner', slug: 'mist', id: 'gallery-1', summary: {} as never })
  expect(result.manifest.slug).toBe('mist')
  expect(urls).toEqual(['https://manorama.xyz/api/gallery/owner/mist?includeHidden=1'])
})
