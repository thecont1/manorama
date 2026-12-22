import { expect, test } from 'bun:test'
import {
  combineOwnershipSnapshots,
  desktopCloudOnlineLoader,
  enrollOfflineLibrary,
  OfflineEnrollmentError,
  type OfflineEnrollmentIO,
  type OfflineSessionProof,
  type PrivateDocuments,
} from './offline-enrollment'
import { hashPassword, serializeLibraryPrefs } from './library-prefs'
import type { LibraryLockEnrollmentProof, LibraryLockMaterial } from './library-lock-ipc'
import { deriveLibraryKeys } from './offline-unlock'
import { decryptOfflineSnapshot } from './offline-snapshot'
import { snapshotPayload } from './offline-ownership'
import type { SavedRow } from './offline-library'
import type { GallerySummary } from '../../app/lib/gallery-repository'
import type { GalleryImage, GalleryManifest } from '../../packages/core/imagesource'
import { defaultGallerySettings } from '../../packages/core/gallery-settings'
import { offlineSourceDigest, type OfflineCopyInspection, type OfflineSourceAssociation } from '../../native/lib/offline-gallery'
import type { LocalCatalogue, LocalGalleryRecord } from './catalogue'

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
  exp: Math.min(150 + 2_592_000, 9_007_199_254_740_991),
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
  expect(f.enrolledProof()?.exp).toBe(700)
  expect(material?.exp).toBe(2_592_150)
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
  const plaintext = (await decryptOfflineSnapshot(
    keys.key,
    { account: 'account-1', device: 'device-1', origin: 'https://manorama.xyz', passwordGeneration: 1, snapshotGeneration: 1 },
    f.files.get('offline-library.json')!,
    material!.digest,
  )).plaintext
  expect(plaintext).toBe(snapshotPayload([row()]))
})

test('fresh enrollment accepts mirror and confirmed-local rows without cloud locators', async () => {
  const folderRows: SavedRow[] = [
    { account: 'account-1', hidden: false, id: '0b9f3188-e636-4ab4-b2fb-f73f933ce810', kind: 'mirror', sourceDigest: 'b'.repeat(64), title: 'Mirror' },
    { account: 'account-1', hidden: true, id: '76b92c66-48a4-4f4c-9a9d-1dc1e2981f29', kind: 'local', sourceDigest: 'c'.repeat(64), title: 'Confirmed local' },
  ]
  const f = fixture()
  const result = await enrollOfflineLibrary({ ...f.input, rows: [row(), ...folderRows] }, f.io)
  expect(result).toEqual({ slot, rows: 3 })
  expect(f.enrolledProof()?.digest).toBeTruthy()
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


test('combined ownership keeps verified cloud rows first and forwards explicit folder confirmation', async () => {
  const image = (id: string): GalleryImage => ({
    id,
    filename: `${id}.jpg`,
    src: `https://provider.invalid/${id}`,
    width: 1200,
    height: 800,
    alt: `${id} alt`,
    c2pa: false,
    placeholder: 'data:image/gif;base64,R0lGODlhAQABAAAAACw=',
  })
  const cloudManifest: GalleryManifest = {
    slug: 'alpha',
    title: 'Alpha',
    caption: '',
    date: '2026-01-01',
    images: [image('alpha-one')],
  }
  const cloudSettings = defaultGallerySettings(cloudManifest)
  const association: OfflineSourceAssociation = { id: 'id-alpha', sourceUrl: 'https://dropbox.invalid/shared/alpha' }
  const digest = await offlineSourceDigest(cloudManifest, association)
  if (!digest) throw Error('fixture digest')
  const copy: Extract<OfflineCopyInspection, { status: 'complete' }> = {
    status: 'complete',
    owner: 'owner',
    slug: 'alpha',
    galleryId: 'offline-gallery:v1:test',
    manifest: cloudManifest,
    settings: cloudSettings,
    association,
    sourceDigest: digest,
  }
  const cloudSummary: GallerySummary = {
    id: 'id-alpha',
    manifestVersion: 1,
    slug: 'alpha',
    title: 'Alpha',
    caption: '',
    date: '2026-01-01',
    imageCount: 1,
    mediaCount: { stills: 1, videos: 0, hidden: 0 },
    sourceUrl: association.sourceUrl,
    createdAt: '2026-01-01T00:00:00.000Z',
    readOnly: false,
    pinnedAt: null,
    hiddenAt: null,
    keyRetiredAt: null,
    lastSourceCheckAt: null,
    position: null,
    images: [],
  }

  const device = 'fd4152db-7d7f-462d-80d6-033e82e60049'
  const recordId = '1c470ee2-4f31-4e1d-94c7-37f8d7cf70cc'
  const root = '/photos/trip'
  const localRecord: LocalGalleryRecord = {
    id: recordId,
    rootPath: root,
    title: 'Trip',
    sourceKind: 'folder',
    itemCount: 2,
    items: [
      { id: 'zeta.jpg', name: 'zeta.jpg', path: `${root}/zeta.jpg` },
      { id: 'alpha.png', name: 'alpha.png', path: `${root}/alpha.png` },
    ],
    hidden: [],
    addedAt: '2026-12-20T00:00:00.000Z',
    lastSeenAt: '2026-12-20T00:00:00.000Z',
  }
  const catalogue: LocalCatalogue = {
    version: 1,
    deviceId: device,
    deviceLabel: 'Studio Mac',
    galleries: [localRecord],
  }
  const probe = async (path: string, ids: readonly string[]) => {
    expect(path).toBe(root)
    expect([...ids]).toEqual(['zeta.jpg', 'alpha.png'])
    return {
      root: { device: '17', inode: '1000' },
      items: ids.map((id, index) => ({ id, device: '17', inode: String(2000 + index) })),
    }
  }
  const input = {
    account: 'account-1',
    owner: 'owner',
    summaries: [cloudSummary],
    mirrors: [],
    catalogue,
    nativeDeviceId: device,
    probe,
    inspector: {
      inspectCopy: async () => copy,
    },
    loadOnline: async () => ({ manifest: cloudManifest, settings: cloudSettings }),
  } as const

  const first = await combineOwnershipSnapshots(input)
  expect(first.rows.map((row) => row.id)).toEqual(['id-alpha'])
  expect(first.confirmations).toEqual([{
    id: recordId,
    title: 'Trip',
    sourceKind: 'folder',
    itemCount: 2,
    hidden: false,
    reason: 'mirror-absent',
  }])

  const second = await combineOwnershipSnapshots({
    ...input,
    confirmation: { confirmedIds: [recordId], complete: true },
  })
  expect(second.confirmations).toEqual([])
  expect(second.exclusions).toEqual([])
  expect(second.rows.map((row) => row.id)).toEqual(['id-alpha', recordId])
  expect(second.rows[0].kind).toBe('cloud')
  expect(second.rows[1].kind).toBe('local')
})
