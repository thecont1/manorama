import { describe, expect, test } from 'bun:test'
import { readLibraryRecord, writeLibraryRecord } from './library-record'
import type { GalleryImage, GalleryManifest, VideoItem } from '../../app/lib/imagesource'
import { isVideoItem } from '../../app/lib/imagesource'
import { defaultGallerySettings } from '../../app/lib/gallery-settings'
import { NativeGalleryHttpError, type NativeGalleryResponse } from './api'
import {
  EncryptedOfflineGalleryStore,
  OfflineGalleryUnavailableError,
  __private__,
  offlineGalleryId,
  offlineManifestMatches,
  offlineSourceAssociation,
  offlineSourceDigest,
  offlineSourceFor,
  openGalleryNetworkFirst,
  type OfflineCacheItemReady,
  type OfflineGalleryStore,
} from './offline-gallery'
import { cacheFillRegistry } from './cache-fill'
import { startCoverWarmup } from './library-cover-warmup'
import { thumbnailEntryId, videoEntryId } from './thumbs'
import { localComputeEntryId } from './local-compute'
import type { VaultKeyProvider, VaultStorageProvider } from './vault'
import { EncryptedVault, VAULT_INDEX_PATH, webCryptoProvider } from './vault'

class MemoryStorage implements VaultStorageProvider {
  readonly files = new Map<string, Uint8Array>()
  async read(path: string) { return this.files.get(path)?.slice() ?? null }
  async write(path: string, bytes: Uint8Array) { this.files.set(path, bytes.slice()) }
  async remove(path: string) { this.files.delete(path) }
  async list(root: string) {
    return [...this.files.entries()]
      .filter(([path]) => path === root || path.startsWith(`${root}/`))
      .map(([path, bytes]) => ({ path, bytes: bytes.length }))
  }
  async move(from: string, to: string) {
    const bytes = this.files.get(from)
    if (!bytes) throw new Error(`Missing temporary file: ${from}`)
    this.files.set(to, bytes)
    this.files.delete(from)
  }
}

class MemoryKeys implements VaultKeyProvider {
  readonly values = new Map<string, string>()
  async get(key: string) { return this.values.get(key) ?? null }
  async set(key: string, value: string) { this.values.set(key, value) }
  async remove(key: string) { this.values.delete(key) }
}

const realCreateObjectURL = URL.createObjectURL
const realRevokeObjectURL = URL.revokeObjectURL

/** The vault resolver mints through the global URL API — stubbing it is the
 *  only way a test can watch creation, bytes and revocation. */
const stubObjectUrls = () => {
  const created: { url: string; blob: Blob }[] = []
  const revoked: string[] = []
  URL.createObjectURL = ((blob: Blob) => {
    const url = `blob:offline-${created.length + 1}`
    created.push({ url, blob })
    return url
  }) as typeof URL.createObjectURL
  URL.revokeObjectURL = ((url: string) => { revoked.push(url) }) as typeof URL.revokeObjectURL
  return { created, revoked }
}
const restoreObjectUrls = () => {
  URL.createObjectURL = realCreateObjectURL
  URL.revokeObjectURL = realRevokeObjectURL
}

const selection = { owner: 'photographer', slug: 'quiet-light' }
const firstBytes = new TextEncoder().encode('provider bytes one')
const secondBytes = new TextEncoder().encode('provider bytes two')

const image = (input: Partial<GalleryImage> & Pick<GalleryImage, 'id' | 'filename' | 'src'>): GalleryImage => ({
  ...input,
  width: input.width ?? 2400,
  height: input.height ?? 1600,
  alt: input.alt ?? `${input.id} alt`,
  c2pa: input.c2pa ?? false,
  placeholder: input.placeholder ?? `data:image/svg+xml,${input.id}`,
})

const manifest: GalleryManifest = {
  slug: selection.slug,
  title: 'Quiet light',
  caption: 'A cached gallery',
  date: '2026-09-24',
  images: [
    image({
      id: 'stable-one',
      ref: 'provider-stable-one',
      filename: 'one.jpg',
      src: 'https://provider.test/original-one.jpg',
      caption: 'First caption',
      c2pa: true,
      exif: { camera: 'Camera A', lens: 'Lens A' },
      variants: [
        { width: 1024, src: 'https://provider.test/one-1024.jpg', format: 'jpeg' },
        { width: 320, src: 'https://provider.test/one-320.jpg', format: 'jpeg' },
      ],
    }),
    image({
      id: 'stable-two',
      ref: 'provider-stable-two',
      filename: 'two.png',
      src: 'https://provider.test/original-two.png',
      exif: { dateOriginal: '2026-09-23' },
    }),
  ],
}

const gallery: NativeGalleryResponse = {
  manifest,
  settings: {
    ...defaultGallerySettings(manifest),
    curtainKicker: 'From the vault',
    curtainPrompt: 'Enter quietly',
    defaultMode: 'single',
    defaultShowCaptions: true,
    imageCaptions: { 'stable-one': 'Owner caption', 'stable-two': '' },
  },
}

// Ownership association arrives through the verified selection, exactly as
// desktop callers pass it — the fetched manifest itself carries neither a
// stable id nor a sourceUrl for ordinary providers, which is precisely why
// the association lives in encrypted metadata instead.
const association = { id: 'gallery-stable', sourceUrl: 'https://source.test/album' }
const ownedSelection = { ...selection, galleryId: association.id, sourceUrl: association.sourceUrl }

const vaultState = (storage: MemoryStorage, keys: MemoryKeys) => ({
  files: [...storage.files.entries()].map(([path, bytes]) => [path, [...bytes]]),
  keys: [...keys.values.entries()],
})
const denyVaultMutations = (storage: MemoryStorage, keys: MemoryKeys): void => {
  const fail = async (): Promise<void> => { throw Error('unexpected Vault mutation') }
  storage.write = fail
  storage.remove = fail
  storage.move = fail
  keys.set = fail
  keys.remove = fail
}

const makeHarness = (
  responses = new Map<string, { bytes: Uint8Array; type: string }>([
    ['https://provider.test/original-one.jpg', { bytes: firstBytes, type: 'image/jpeg' }],
    ['https://provider.test/original-two.png', { bytes: secondBytes, type: 'image/png' }],
  ]),
  maxBytes?: number,
) => {
  const storage = new MemoryStorage()
  const keys = new MemoryKeys()
  const vault = new EncryptedVault({
    storage,
    keys,
    maxBytes,
    crypto: {
      ...webCryptoProvider,
      randomBytes(length) { return new Uint8Array(length).fill(7) },
    },
  })
  const requested: string[] = []
  const store = new EncryptedOfflineGalleryStore({
    vault,
    fetchImage: async (url) => {
      requested.push(url)
      const response = responses.get(url)
      if (!response) return new Response('missing', { status: 404 })
      return new Response(response.bytes.slice(), { headers: { 'content-type': response.type } })
    },
  })
  return { storage, keys, vault, requested, store }
}

const storageContains = (storage: MemoryStorage, needle: Uint8Array): boolean =>
  [...storage.files.values()].some((haystack) => {
    if (needle.length > haystack.length) return false
    for (let start = 0; start <= haystack.length - needle.length; start += 1) {
      if (needle.every((byte, offset) => haystack[start + offset] === byte)) return true
    }
    return false
  })

describe('EncryptedOfflineGalleryStore', () => {
  test('a cached manifest carrying a hidden image never opens read-only', async () => {
    // The scoped lease is the visible presentation by definition — a
    // committed copy whose manifest conceals anything has nothing to lease.
    const hidden: GalleryImage = {
      ...manifest.images[0] as GalleryImage,
      hidden: true,
    }
    const concealed: NativeGalleryResponse = {
      manifest: { ...manifest, images: [hidden, ...manifest.images.slice(1)] },
      settings: gallery.settings,
    }
    const { store } = makeHarness()
    await store.cache(selection, concealed)
    expect(await store.open(selection, { readOnly: true })).toBeUndefined()
  })

  test('a read-only video lease strips sources and captions outright', async () => {
    const video: VideoItem = {
      type: 'video',
      id: 'video-one',
      filename: 'video.mp4',
      src: 'https://provider.test/video.mp4',
      mimeType: 'video/mp4',
      width: 1920,
      height: 1080,
      poster: { src: 'https://provider.test/poster.jpg', width: 640, height: 360 },
      alt: 'A video',
      c2pa: false,
      placeholder: 'data:image/svg+xml,video',
      variants: [{ width: 640, src: 'https://provider.test/poster.jpg', format: 'jpeg' }],
      sources: [{ src: 'https://provider.test/video.webm', mimeType: 'video/webm' }],
      captions: [{ src: 'https://provider.test/captions.vtt', label: 'English', srclang: 'en' }],
    }
    const mixed: NativeGalleryResponse = {
      manifest: { ...manifest, images: [...manifest.images, video] },
      settings: defaultGallerySettings({ ...manifest, images: [...manifest.images, video] }),
    }
    const { store } = makeHarness(new Map([
      ['https://provider.test/original-one.jpg', { bytes: firstBytes, type: 'image/jpeg' }],
      ['https://provider.test/original-two.png', { bytes: secondBytes, type: 'image/png' }],
      ['https://provider.test/poster.jpg', { bytes: new TextEncoder().encode('poster'), type: 'image/jpeg' }],
      ['https://provider.test/video.mp4', { bytes: new TextEncoder().encode('mp4'), type: 'video/mp4' }],
    ]))
    await store.cache(selection, mixed)
    const opened = await store.open(selection, { readOnly: true })
    const videoOut = opened?.manifest.images[2]
    expect(videoOut && isVideoItem(videoOut)).toBe(true)
    if (videoOut && isVideoItem(videoOut)) {
      // Alternate renditions and caption tracks are remote references the
      // scoped lease cannot honour — they are absent, never dangling.
      expect(videoOut.sources).toBeUndefined()
      expect(videoOut.captions).toBeUndefined()
    }
    opened?.dispose()
  })

  test('read-only metadata, presence, lazy bytes and thumbnails never write or fetch', async () => {
    const { store, storage, keys, requested, vault } = makeHarness()
    await store.cache(selection, gallery)
    const id = await offlineGalleryId(selection)
    const frame = thumbnailEntryId('stable-one')
    const options = { readOnly: true }
    requested.length = 0
    const urls = stubObjectUrls()
    const fail = async (): Promise<never> => { throw Error('unexpected write') }
    const remove = vault.remove.bind(vault)
    await remove(id, thumbnailEntryId('stable-two'))
    const before = storage.files.get(VAULT_INDEX_PATH)
    expect(await store.open(selection, options)).toBeUndefined()
    expect(storage.files.get(VAULT_INDEX_PATH)).toBe(before)
    await vault.write(id, thumbnailEntryId('stable-two'), firstBytes)
    storage.write = storage.remove = storage.move = keys.set = keys.remove = fail
    try {
      const opened = await store.open(selection, options)
      const item = opened!.manifest.images[0] as GalleryImage
      await opened!.encryptedResolver!.acquire(item.media!, false)
      expect(await store.readThumbnail(id, frame, options)).toEqual(firstBytes)
      opened!.dispose()
      expect(urls.revoked).toHaveLength(1)
      expect(requested).toEqual([])
    } finally { restoreObjectUrls() }
  })
  test('strict copy refuses slug-only history and strips external placeholders', async () => {
    const { store } = makeHarness()
    await store.cache(selection, gallery)
    expect(await store.open(selection, { readOnly: true, expectedSourceDigest: '0'.repeat(64) })).toBeUndefined()
    const opened = await store.open(selection, { readOnly: true })
    expect(opened?.manifest.images[0].placeholder).toMatch(/^data:image\/gif;/)
    expect(opened?.committedManifest).toBe(opened?.manifest)
    expect(opened?.manifest.sourceUrl).toBeUndefined()
    opened?.dispose()
  })

  test('offlineSourceDigest pins association plus manifest, never manifest-carried fields', async () => {
    // No id, no sourceUrl — the shape the public manifest endpoint actually
    // returns for an ordinary provider gallery.
    const vector: GalleryManifest = {
      slug: 'trip',
      title: 'Trip',
      caption: '',
      date: '2026-01-02',
      images: [{
        id: 'image-one',
        filename: 'one.jpg',
        src: 'https://media.test/one.jpg',
        width: 2,
        height: 1,
        alt: 'One',
        c2pa: false,
        placeholder: 'data:image/gif;base64,x',
      }],
    }
    const vectorAssociation = { id: 'gallery-id', sourceUrl: 'https://source.test/album' }
    const expected = '9e3ba24313a38e1063ff186285c4035c7dc5d01675804f5065661a0f2beea782'
    expect(await offlineSourceDigest(vector, vectorAssociation)).toBe(expected)
    expect(await offlineSourceDigest(vector, vectorAssociation)).toBe(expected)
    expect(await offlineSourceDigest(vector, undefined)).toBeUndefined()
    expect(await offlineSourceDigest(vector, { id: '', sourceUrl: 'x' })).toBeUndefined()
    expect(await offlineSourceDigest(vector, { id: ' ', sourceUrl: 'x' })).toBeUndefined()
    expect(await offlineSourceDigest(vector, { id: 'gallery-id', sourceUrl: '' })).toBeUndefined()
    // The regression guard: a manifest carrying legacy id/sourceUrl fields
    // still yields nothing without an explicit association — those fields
    // are display data, never an ownership fallback.
    const claiming = { ...vector, id: 'gallery-id', sourceUrl: 'https://source.test/album' }
    expect(await offlineSourceDigest(claiming, undefined)).toBeUndefined()
  })

  test('offlineSourceAssociation canonicalizes encrypted urls keylessly and trims ordinary ones', async () => {
    expect(offlineSourceAssociation('gallery-stable', 'https://source.test/album'))
      .toEqual({ id: 'gallery-stable', sourceUrl: 'https://source.test/album' })
    expect(offlineSourceAssociation('gallery-stable', '  https://source.test/album  '))
      .toEqual({ id: 'gallery-stable', sourceUrl: 'https://source.test/album' })
    // The keyed fragment is the gallery key — only the keyless identity is
    // fit for metadata, and canonicalization is idempotent for the keyless
    // form the server stores.
    expect(offlineSourceAssociation('enc-gallery', 'https://mega.nz/folder/AbCdEfGh#the-secret-key'))
      .toEqual({ id: 'enc-gallery', sourceUrl: 'https://mega.nz/folder/AbCdEfGh' })
    expect(offlineSourceAssociation('enc-gallery', 'https://mega.nz/folder/AbCdEfGh'))
      .toEqual({ id: 'enc-gallery', sourceUrl: 'https://mega.nz/folder/AbCdEfGh' })
    expect(offlineSourceAssociation('enc-gallery', 'https://drive.proton.me/urls/tokenXYZ#password'))
      .toEqual({ id: 'enc-gallery', sourceUrl: 'https://drive.proton.me/urls/tokenXYZ' })
    expect(offlineSourceAssociation(undefined, 'https://source.test/album')).toBeUndefined()
    expect(offlineSourceAssociation('gallery-stable', undefined)).toBeUndefined()
    expect(offlineSourceAssociation('', 'https://source.test/album')).toBeUndefined()
    expect(offlineSourceAssociation('gallery-stable', '  ')).toBeUndefined()
  })

  test('a cache commit carries the selection-derived association though the manifest has neither field', async () => {
    const { store } = makeHarness()
    await store.cache(ownedSelection, gallery)
    const inspected = await store.inspectCopy(selection)
    expect(inspected.status).toBe('complete')
    if (inspected.status !== 'complete') throw Error('unreachable')
    expect(inspected.manifest.id).toBeUndefined()
    expect(inspected.manifest.sourceUrl).toBeUndefined()
    expect(inspected.association).toEqual(association)
    expect(inspected.sourceDigest).toBe(await offlineSourceDigest(inspected.manifest, association))
    // The digest an ordinary provider gallery could never produce before:
    // a digest-pinned read-only open now succeeds.
    const opened = await store.open(selection, { readOnly: true, expectedSourceDigest: inspected.sourceDigest })
    expect(opened).toBeDefined()
    // Server manifests omit the immutable id, but a scoped offline lease
    // must still identify the authenticated association it was pinned to.
    expect(opened?.manifest.id).toBe(association.id)
    opened?.dispose()
    expect(await store.open(selection, { readOnly: true, expectedSourceDigest: '0'.repeat(64) })).toBeUndefined()
  })

  test('an encrypted keyed source persists only its keyless identity in metadata', async () => {
    const keyed = { ...selection, galleryId: 'enc-gallery', sourceUrl: 'https://mega.nz/folder/AbCdEfGh#the-secret-key' }
    const { store } = makeHarness()
    await store.cache(keyed, gallery)
    const inspected = await store.inspectCopy(selection)
    expect(inspected.status).toBe('complete')
    if (inspected.status !== 'complete') throw Error('unreachable')
    expect(inspected.association).toEqual({ id: 'enc-gallery', sourceUrl: 'https://mega.nz/folder/AbCdEfGh' })
    expect(JSON.stringify(inspected.association)).not.toContain('the-secret-key')
  })

  test('a copy without a metadata association fails digest-pinned opening even when the manifest claims fields', async () => {
    // The legacy-fallback trap: the committed manifest itself carries
    // id/sourceUrl, but the bare selection committed no association — so
    // no digest exists and every pinned open fails closed.
    const claiming: GalleryManifest = { ...manifest, id: association.id, sourceUrl: association.sourceUrl }
    const { store } = makeHarness()
    await store.cache(selection, { ...gallery, manifest: claiming })
    const wouldBe = await offlineSourceDigest(claiming, association)
    expect(wouldBe).toBeDefined()
    expect(await store.open(selection, { readOnly: true, expectedSourceDigest: wouldBe })).toBeUndefined()
    const inspected = await store.inspectCopy(selection)
    expect(inspected.status).toBe('complete')
    if (inspected.status !== 'complete') throw Error('unreachable')
    expect(inspected.manifest.id).toBe(association.id)
    expect(inspected.association).toBeUndefined()
    expect(inspected.sourceDigest).toBeUndefined()
  })

  test('an unchanged re-cache writes the association into the refreshed commit record', async () => {
    const { store } = makeHarness()
    await store.cache(selection, gallery)
    const before = await store.inspectCopy(selection)
    expect(before.status).toBe('complete')
    if (before.status !== 'complete') throw Error('unreachable')
    expect(before.association).toBeUndefined()
    // Same bytes, same manifest — the unchanged path writes no media, only
    // the refreshed commit record, which now carries the association.
    await store.cache(ownedSelection, gallery)
    const after = await store.inspectCopy(selection)
    expect(after.status).toBe('complete')
    if (after.status !== 'complete') throw Error('unreachable')
    expect(after.association).toEqual(association)
    expect(after.sourceDigest).toBe(await offlineSourceDigest(after.manifest, association))
  })

  test('a malformed association in metadata is corrupt, never silently ignored', async () => {
    const galleryId = await offlineGalleryId(selection)
    const record = (over: Record<string, unknown>) => JSON.stringify({
      version: 1,
      owner: selection.owner,
      slug: selection.slug,
      manifest,
      settings: gallery.settings,
      images: manifest.images.map((item) => ({ id: item.id, entryId: thumbnailEntryId(item.id), mimeType: 'image/jpeg' })),
      ...over,
    })
    for (const associationValue of [
      { id: '', sourceUrl: 'https://source.test/album' },
      { id: 'gallery-stable' },
      { id: 'gallery-stable', sourceUrl: 'https://source.test/album', extra: true },
      'https://source.test/album',
      { id: 'gallery-stable', sourceUrl: '  ' },
    ]) {
      const { store, storage, keys, vault } = makeHarness()
      await vault.write(galleryId, __private__.METADATA_ENTRY_ID, new TextEncoder().encode(record({ association: associationValue })))
      const before = vaultState(storage, keys)
      denyVaultMutations(storage, keys)
      expect(await store.inspectCopy(selection)).toEqual({ status: 'corrupt' })
      expect(vaultState(storage, keys)).toEqual(before)
    }
    // Control: the same record with a well-formed association reads clean.
    const control = makeHarness()
    await control.vault.write(galleryId, __private__.METADATA_ENTRY_ID, new TextEncoder().encode(record({ association })))
    const inspected = await control.store.inspectCopy(selection)
    expect(inspected.status).toBe('incomplete') // media entries were never written — metadata itself is valid
  })

  test('inspectCopy describes complete custody, including hidden items, without writes or fetches', async () => {
    const hiddenManifest: GalleryManifest = {
      ...manifest,
      images: [{ ...manifest.images[0]!, hidden: true }, manifest.images[1]!],
    }
    const { store, storage, keys, requested } = makeHarness()
    await store.cache(ownedSelection, { ...gallery, manifest: hiddenManifest })
    const galleryId = await offlineGalleryId(selection)
    const before = vaultState(storage, keys)
    denyVaultMutations(storage, keys)
    requested.length = 0

    const inspected = await store.inspectCopy(selection)

    expect(inspected.status).toBe('complete')
    if (inspected.status !== 'complete') throw Error('unreachable')
    expect(inspected.owner).toBe(selection.owner)
    expect(inspected.slug).toBe(selection.slug)
    expect(inspected.galleryId).toBe(galleryId)
    expect(inspected.manifest).toEqual(hiddenManifest)
    expect(inspected.settings).toEqual(gallery.settings)
    expect(inspected.manifest.images[0]!.hidden).toBe(true)
    expect(inspected.association).toEqual(association)
    expect(inspected.sourceDigest).toBe(await offlineSourceDigest(inspected.manifest, association))
    expect(requested).toEqual([])
    expect(vaultState(storage, keys)).toEqual(before)
  })

  test('inspectCopy reports missing, incomplete and corrupt copies without repairing them', async () => {
    const missing = makeHarness()
    expect(await missing.store.inspectCopy(selection)).toEqual({ status: 'missing' })

    const incomplete = makeHarness()
    await incomplete.store.cache(ownedSelection, gallery)
    const galleryId = await offlineGalleryId(selection)
    await incomplete.vault.remove(galleryId, thumbnailEntryId('stable-two'))
    const incompleteBefore = vaultState(incomplete.storage, incomplete.keys)
    denyVaultMutations(incomplete.storage, incomplete.keys)
    incomplete.requested.length = 0
    expect(await incomplete.store.inspectCopy(selection)).toEqual({ status: 'incomplete' })
    expect(incomplete.requested).toEqual([])
    expect(vaultState(incomplete.storage, incomplete.keys)).toEqual(incompleteBefore)

    const corrupt = makeHarness()
    await corrupt.vault.write(galleryId, __private__.METADATA_ENTRY_ID, new TextEncoder().encode('{bad json'))
    const corruptBefore = vaultState(corrupt.storage, corrupt.keys)
    denyVaultMutations(corrupt.storage, corrupt.keys)
    expect(await corrupt.store.inspectCopy(selection)).toEqual({ status: 'corrupt' })
    expect(vaultState(corrupt.storage, corrupt.keys)).toEqual(corruptBefore)
  })

  test('round-trips metadata and settings only through encrypted vault entries', async () => {
    const { store } = makeHarness()
    await store.cache(selection, gallery)

    const opened = await store.open(selection)
    expect(opened?.settings).toEqual(gallery.settings)
    expect(opened?.manifest).toEqual({
      ...gallery.manifest,
      images: gallery.manifest.images.map((item) => {
        const mimeType = item.id === 'stable-one' ? 'image/jpeg' : 'image/png'
        const media = { kind: 'encrypted', provider: 'vault', entryId: thumbnailEntryId(item.id), mimeType }
        return {
          ...item,
          src: item.placeholder,
          media,
          variants: item.variants?.map((variant) => ({ ...variant, src: item.placeholder, media })),
        }
      }),
    })
  })

  test('stores the original bytes even when smaller provider renditions exist', async () => {
    expect(offlineSourceFor(manifest.images[0] as GalleryImage)).toEqual({
      src: 'https://provider.test/original-one.jpg',
    })
    expect(offlineSourceFor(manifest.images[1] as GalleryImage)).toEqual({
      src: 'https://provider.test/original-two.png',
    })

    const { store, requested } = makeHarness()
    await store.cache(selection, gallery)
    expect(requested).toEqual([
      'https://provider.test/original-one.jpg',
      'https://provider.test/original-two.png',
    ])
  })

  test('stores provider pixels encrypted and uses one stable image-ID entry per still', async () => {
    const { store, vault, storage } = makeHarness()
    await store.cache(selection, gallery)

    const galleryId = await offlineGalleryId(selection)
    expect(await vault.read(galleryId, thumbnailEntryId('stable-one'))).toEqual(firstBytes)
    expect(await vault.read(galleryId, thumbnailEntryId('stable-two'))).toEqual(secondBytes)
    expect(storage.files.has(VAULT_INDEX_PATH)).toBe(true)
    expect(storageContains(storage, firstBytes)).toBe(false)
    expect(storageContains(storage, secondBytes)).toBe(false)
    expect(storageContains(storage, new TextEncoder().encode(JSON.stringify(gallery.manifest)))).toBe(false)
    const index = JSON.parse(new TextDecoder().decode((await storage.read(VAULT_INDEX_PATH))!)) as { entries: Record<string, unknown> }
    expect(Object.keys(index.entries).sort()).toEqual([
      `${galleryId}\u0000${__private__.METADATA_ENTRY_ID}`,
      `${galleryId}\u0000${thumbnailEntryId('stable-one')}`,
      `${galleryId}\u0000${thumbnailEntryId('stable-two')}`,
    ].sort())
  })

  test('invalidates a stale local feature when offline caching replaces its thumbnail', async () => {
    const refreshed = new Map([
      ['https://provider.test/original-one.jpg', { bytes: new TextEncoder().encode('refreshed bytes one'), type: 'image/jpeg' }],
      ['https://provider.test/original-two.png', { bytes: secondBytes, type: 'image/png' }],
    ])
    const { store, vault } = makeHarness(refreshed)
    const galleryId = await offlineGalleryId(selection)
    await vault.write(galleryId, localComputeEntryId('stable-one'), new TextEncoder().encode('{ stale feature }'))

    await store.cache(selection, gallery)

    expect(await vault.read(galleryId, thumbnailEntryId('stable-one'))).toEqual(new TextEncoder().encode('refreshed bytes one'))
    expect(await vault.read(galleryId, localComputeEntryId('stable-one'))).toBeUndefined()
    expect(await vault.read(galleryId, localComputeEntryId('stable-two'))).toBeUndefined()
  })

  test('a smaller device cap refuses a refresh without invalidating the kept copy', async () => {
    const { store, vault, requested } = makeHarness()
    await store.cache(selection, gallery)
    const id = await offlineGalleryId(selection)
    const commit = await vault.read(id, __private__.METADATA_ENTRY_ID)
    expect(commit).toBeDefined()
    requested.length = 0
    vault.setCap(1)
    expect(await store.cache(selection, gallery)).toEqual({ status: 'over-cap', images: 0 })
    expect(requested).toHaveLength(0)
    expect(await vault.read(id, __private__.METADATA_ENTRY_ID)).toEqual(commit)
    const kept = await store.open(selection, { readOnly: true })
    expect(kept).toBeDefined()
    kept?.dispose()
    vault.setCap(null)
    expect((await store.cache(selection, gallery)).status).toBe('complete')
  })

  test('reports over-cap and leaves no commit record when a fill evicts its own entries', async () => {
    // ~60 bytes covers exactly one encrypted record (~19 bytes plaintext +
    // ~40 bytes envelope). The second image's write evicts the first.
    const { store, vault } = makeHarness(undefined, 60)
    const galleryId = await offlineGalleryId(selection)

    const result = await store.cache(selection, gallery)

    expect(result).toEqual({ status: 'over-cap', images: 0 })
    expect(await vault.read(galleryId, __private__.METADATA_ENTRY_ID)).toBeUndefined()
    expect(await vault.read(galleryId, thumbnailEntryId('stable-one'))).toBeUndefined()
    expect(await vault.read(galleryId, thumbnailEntryId('stable-two'))).toBeUndefined()
    expect(await store.inspect(selection)).toEqual({ status: 'missing', images: 0 })
  })

  test('a repeat fill reuses vaulted bytes instead of re-downloading every image', async () => {
    const { requested, store } = makeHarness()
    const first = await store.cache(selection, gallery)
    expect(first).toMatchObject({ status: 'complete' })
    expect(requested).toEqual([
      'https://provider.test/original-one.jpg',
      'https://provider.test/original-two.png',
    ])
    requested.length = 0
    const ready: string[] = []
    const second = await store.cache(selection, gallery, undefined, undefined, (item) => ready.push(item.id))
    expect(second).toMatchObject({ status: 'complete' })
    // Every still was already in the vault — the fill publishes each item
    // from cache and the network is never touched.
    expect(requested).toEqual([])
    expect(ready).toEqual(['stable-one', 'stable-two'])
  })

  test('a repeat fill refetches only an image whose provider source changed', async () => {
    const { requested, store } = makeHarness(new Map([
      ['https://provider.test/original-one.jpg', { bytes: firstBytes, type: 'image/jpeg' }],
      ['https://provider.test/original-two.png', { bytes: secondBytes, type: 'image/png' }],
      ['https://provider.test/original-two-v2.png', { bytes: secondBytes, type: 'image/png' }],
    ]))
    await store.cache(selection, gallery)
    requested.length = 0

    // The provider replaced the photo: same stable ID, new source URL.
    const replaced: NativeGalleryResponse = {
      ...gallery,
      manifest: {
        ...manifest,
        images: [
          manifest.images[0],
          image({ ...(manifest.images[1] as GalleryImage), src: 'https://provider.test/original-two-v2.png' }),
        ],
      },
    }
    expect(await store.cache(selection, replaced)).toMatchObject({ status: 'complete' })
    expect(requested).toEqual(['https://provider.test/original-two-v2.png'])
  })

  test('a reused entry keeps its committed MIME instead of the filename guess', async () => {
    const { requested, store } = makeHarness()
    await store.cache(selection, gallery)
    requested.length = 0

    // The fill can be renamed so the filename derives nothing — the reused
    // bytes still report the MIME the earlier commit recorded.
    const renamed: NativeGalleryResponse = {
      ...gallery,
      manifest: {
        ...manifest,
        images: [
          manifest.images[0],
          image({ ...(manifest.images[1] as GalleryImage), filename: 'two.dat' }),
        ],
      },
    }
    const ready: OfflineCacheItemReady[] = []
    await store.cache(selection, renamed, undefined, undefined, (item) => ready.push(item))
    expect(requested).toEqual([])
    expect(ready.find((item) => item.id === 'stable-two')?.mimeType).toBe('image/png')
  })

  test('open decrypts no image entries — media materializes through the resolver', async () => {
    const { store, vault } = makeHarness()
    await store.cache(selection, gallery)

    const originalRead = vault.read.bind(vault)
    const entryReads: string[] = []
    vault.read = ((id: string, entryId: string, options?: { touch?: boolean }) => {
      if (entryId !== __private__.METADATA_ENTRY_ID) entryReads.push(entryId)
      return originalRead(id, entryId, options)
    }) as typeof vault.read

    const urls = stubObjectUrls()
    try {
      const opened = await store.open(selection)
      expect(opened).toBeDefined()
      // The completeness probe is index-level and the manifest carries
      // media references — nothing is decrypted or minted at open.
      expect(entryReads).toEqual([])
      expect(urls.created).toEqual([])

      const still = opened!.manifest.images[0] as GalleryImage
      const url = await opened!.encryptedResolver!.acquire(still.media!, false)
      expect(url).toBe('blob:offline-1')
      expect(entryReads).toEqual([thumbnailEntryId('stable-one')])
      expect(urls.created[0]?.blob.type).toBe('image/jpeg')
      expect(new Uint8Array(await urls.created[0]!.blob.arrayBuffer())).toEqual(firstBytes)
      opened!.dispose()
    } finally {
      restoreObjectUrls()
      vault.read = originalRead
    }
  })

  test('an unchanged repeat fill never reads an image entry', async () => {
    const { requested, store, vault } = makeHarness()
    await store.cache(selection, gallery)
    requested.length = 0

    const galleryId = await offlineGalleryId(selection)
    const originalRead = vault.read.bind(vault)
    const entryReads: string[] = []
    vault.read = ((id: string, entryId: string, options?: { touch?: boolean }) => {
      if (entryId !== __private__.METADATA_ENTRY_ID) entryReads.push(entryId)
      return originalRead(id, entryId, options)
    }) as typeof vault.read

    const ready: string[] = []
    const second = await store.cache(selection, gallery, undefined, undefined, (item) => ready.push(item.id))
    expect(second).toMatchObject({ status: 'complete' })
    // The whole-fill fast path: nothing is fetched and no entry is decrypted
    // to existence-check — the touch is index-level.
    expect(requested).toEqual([])
    expect(entryReads).toEqual([])
    expect(ready).toEqual(['stable-one', 'stable-two'])
    vault.read = originalRead
  })

  test('a reordered manifest re-commits the new order', async () => {
    const { requested, store } = makeHarness()
    await store.cache(selection, gallery)
    requested.length = 0

    const reordered: NativeGalleryResponse = {
      ...gallery,
      manifest: { ...manifest, images: [manifest.images[1], manifest.images[0]] },
    }
    expect(await store.cache(selection, reordered)).toMatchObject({ status: 'complete' })
    // Byte reuse still dedupes the downloads; the record carries the new order.
    expect(requested).toEqual([])
    const opened = await store.open(selection)
    expect(opened?.manifest.images.map((item) => item.id)).toEqual(['stable-two', 'stable-one'])
  })

  test('an incomplete cache re-fills only the missing image', async () => {
    const { requested, store, vault } = makeHarness()
    await store.cache(selection, gallery)
    requested.length = 0

    await vault.remove(await offlineGalleryId(selection), thumbnailEntryId('stable-two'))
    expect(await store.cache(selection, gallery)).toMatchObject({ status: 'complete' })
    expect(requested).toEqual(['https://provider.test/original-two.png'])
  })

  test('detects complete caches and refuses a missing image entry', async () => {
    const { store, vault } = makeHarness()
    expect(await store.inspect(selection)).toEqual({ status: 'missing', images: 0 })
    await store.cache(selection, gallery)
    expect(await store.inspect(selection)).toEqual({ status: 'complete', images: 2 })

    await vault.remove(await offlineGalleryId(selection), thumbnailEntryId('stable-two'))
    expect(await store.inspect(selection)).toEqual({ status: 'incomplete', images: 0 })
    expect(await store.open(selection)).toBeUndefined()
  })

  test('invalidates every encrypted entry for a gallery', async () => {
    const { store, vault } = makeHarness()
    const galleryId = await offlineGalleryId(selection)
    await store.cache(selection, gallery)

    await store.invalidate(selection)

    expect(await store.inspect(selection)).toEqual({ status: 'missing', images: 0 })
    expect(await vault.read(galleryId, __private__.METADATA_ENTRY_ID)).toBeUndefined()
    expect(await vault.read(galleryId, thumbnailEntryId('stable-one'))).toBeUndefined()
    expect(await vault.read(galleryId, thumbnailEntryId('stable-two'))).toBeUndefined()
  })

  test('reconstructs stills as vault media refs while retaining all manifest fields', async () => {
    const { store } = makeHarness()
    await store.cache(selection, gallery)
    const urls = stubObjectUrls()
    try {
      const opened = await store.open(selection)
      expect(opened?.source).toBe('offline')
      expect(opened?.manifest.slug).toBe(selection.slug)
      const media = { kind: 'encrypted', provider: 'vault', entryId: thumbnailEntryId('stable-one'), mimeType: 'image/jpeg' }
      expect(opened?.manifest.images[0]).toMatchObject({
        id: 'stable-one',
        ref: 'provider-stable-one',
        filename: 'one.jpg',
        src: 'data:image/svg+xml,stable-one',
        width: 2400,
        height: 1600,
        alt: 'stable-one alt',
        caption: 'First caption',
        exif: { camera: 'Camera A', lens: 'Lens A' },
        c2pa: true,
        placeholder: 'data:image/svg+xml,stable-one',
        media,
        variants: [
          { width: 1024, src: 'data:image/svg+xml,stable-one', format: 'jpeg', media },
          { width: 320, src: 'data:image/svg+xml,stable-one', format: 'jpeg', media },
        ],
      })
      // Nothing is minted at open — materialization happens per acquire.
      expect(urls.created).toEqual([])
      const item = opened!.manifest.images[0] as GalleryImage
      const url = await opened!.encryptedResolver!.acquire(item.media!, false)
      expect(urls.created[0]?.url).toBe(url)
      expect(urls.created[0]?.blob.type).toBe('image/jpeg')
      expect(new Uint8Array(await urls.created[0]!.blob.arrayBuffer())).toEqual(firstBytes)
      opened!.dispose()
      expect(urls.revoked).toEqual([url])
    } finally {
      restoreObjectUrls()
    }
  })

  test('recovers from corrupt metadata without claiming offline success', async () => {
    const { store, vault } = makeHarness()
    const galleryId = await offlineGalleryId(selection)
    await vault.write(galleryId, __private__.METADATA_ENTRY_ID, new TextEncoder().encode('{bad json'))

    expect(await store.inspect(selection)).toEqual({ status: 'corrupt', images: 0 })
    expect(await store.open(selection)).toBeUndefined()
    expect(await vault.read(galleryId, __private__.METADATA_ENTRY_ID)).toBeUndefined()
  })

  test('an incomplete cache mints nothing; dispose revokes live URLs and wipes buffers', async () => {
    const urls = stubObjectUrls()
    try {
      const { store, vault } = makeHarness()
      await store.cache(selection, gallery)
      await vault.remove(await offlineGalleryId(selection), thumbnailEntryId('stable-two'))

      expect(await store.open(selection)).toBeUndefined()
      // The completeness probe is index-level — an incomplete cache never
      // decrypts an entry or mints a partial URL to revoke.
      expect(urls.created).toEqual([])

      const complete = makeHarness()
      await complete.store.cache(selection, gallery)
      const originalRead = complete.vault.read.bind(complete.vault)
      const decrypted: Uint8Array[] = []
      complete.vault.read = (async (id: string, entryId: string, options?: { touch?: boolean }) => {
        const bytes = await originalRead(id, entryId, options)
        if (bytes && entryId !== __private__.METADATA_ENTRY_ID) decrypted.push(bytes)
        return bytes
      }) as typeof complete.vault.read

      const opened = await complete.store.open(selection)
      const first = opened!.manifest.images[0] as GalleryImage
      const second = opened!.manifest.images[1] as GalleryImage
      const firstUrl = await opened!.encryptedResolver!.acquire(first.media!, false)
      const secondUrl = await opened!.encryptedResolver!.acquire(second.media!, false)
      opened?.dispose()
      opened?.dispose()
      expect(urls.revoked.sort()).toEqual([firstUrl, secondUrl].sort())
      // The resolver snapshots into a Blob and wipes the vault's plaintext.
      expect(decrypted).toHaveLength(2)
      expect(decrypted.every((bytes) => bytes.every((byte) => byte === 0))).toBe(true)
    } finally {
      restoreObjectUrls()
    }
  })

  test('caches a mixed gallery — the poster and the MP4 both land in the vault', async () => {
    const video: VideoItem = {
      type: 'video',
      id: 'video-one',
      filename: 'video.mp4',
      src: 'https://provider.test/video.mp4',
      mimeType: 'video/mp4',
      width: 1920,
      height: 1080,
      poster: { src: 'https://provider.test/poster.jpg', width: 640, height: 360 },
      alt: 'A video',
      c2pa: false,
      placeholder: 'data:image/svg+xml,video',
      variants: [{ width: 640, src: 'https://provider.test/poster.jpg', format: 'jpeg' }],
    }
    const mixed: NativeGalleryResponse = {
      manifest: { ...manifest, images: [...manifest.images, video] },
      settings: defaultGallerySettings({ ...manifest, images: [...manifest.images, video] }),
    }
    const posterBytes = new TextEncoder().encode('poster bytes')
    const mp4Bytes = new TextEncoder().encode('mp4 bytes')
    const { store, vault, storage, requested } = makeHarness(new Map([
      ['https://provider.test/original-one.jpg', { bytes: firstBytes, type: 'image/jpeg' }],
      ['https://provider.test/original-two.png', { bytes: secondBytes, type: 'image/png' }],
      ['https://provider.test/poster.jpg', { bytes: posterBytes, type: 'image/jpeg' }],
      ['https://provider.test/video.mp4', { bytes: mp4Bytes, type: 'video/mp4' }],
    ]))

    // Three media items: two photos, then the video's poster + MP4 entries.
    expect(await store.cache(selection, mixed)).toEqual({ status: 'complete', images: 3 })
    expect(requested).toContain('https://provider.test/poster.jpg')
    expect(requested).toContain('https://provider.test/video.mp4')
    expect(await store.inspect(selection)).toEqual({ status: 'complete', images: 3 })

    // The video pair lands under its own entry ids, encrypted at rest —
    // the same no-plaintext-bytes contract the stills test pins.
    const galleryId = await offlineGalleryId(selection)
    expect(await vault.read(galleryId, thumbnailEntryId('video-one'))).toEqual(posterBytes)
    expect(await vault.read(galleryId, videoEntryId('video-one'))).toEqual(mp4Bytes)
    expect(storageContains(storage, posterBytes)).toBe(false)
    expect(storageContains(storage, mp4Bytes)).toBe(false)
    const index = JSON.parse(new TextDecoder().decode((await storage.read(VAULT_INDEX_PATH))!)) as { entries: Record<string, unknown> }
    expect(Object.keys(index.entries)).toContain(`${galleryId}\u0000${videoEntryId('video-one')}`)

    const opened = await store.open(selection)
    expect(opened?.manifest.images.length).toBe(3)
    const videoOut = opened?.manifest.images[2]
    expect(videoOut && isVideoItem(videoOut)).toBe(true)
    if (videoOut && isVideoItem(videoOut)) {
      // The MP4 and its poster are vault media refs — nothing remote
      // survives into the lease, and nothing is minted until acquired.
      expect(videoOut.src).toBe('')
      expect(videoOut.media).toEqual({ kind: 'encrypted', provider: 'vault', entryId: videoEntryId('video-one'), mimeType: 'video/mp4' })
      expect(videoOut.poster.src).toBe(videoOut.placeholder)
      expect(videoOut.poster.media).toEqual({ kind: 'encrypted', provider: 'vault', entryId: thumbnailEntryId('video-one'), mimeType: 'image/jpeg' })
      expect(videoOut.variants?.every((variant) => variant.src === videoOut.placeholder && !('media' in variant))).toBe(true)

      const urls = stubObjectUrls()
      try {
        const mp4Url = await opened!.encryptedResolver!.acquire(videoOut.media!, false)
        const posterUrl = await opened!.encryptedResolver!.acquire(videoOut.poster.media!, true)
        const mp4Blob = urls.created.find((entry) => entry.url === mp4Url)?.blob
        const posterBlob = urls.created.find((entry) => entry.url === posterUrl)?.blob
        expect(mp4Blob?.type).toBe('video/mp4')
        expect(new Uint8Array(await mp4Blob!.arrayBuffer())).toEqual(mp4Bytes)
        expect(new Uint8Array(await posterBlob!.arrayBuffer())).toEqual(posterBytes)
      } finally {
        restoreObjectUrls()
      }
    }
    opened?.dispose()
  })

  test('a refresh failing after replacing an entry never lets the old pin serve the new bytes', async () => {
    const replacedBytes = new TextEncoder().encode('provider bytes one REPLACED')
    const responses = new Map<string, { bytes: Uint8Array; type: string }>([
      ['https://provider.test/original-one.jpg', { bytes: firstBytes, type: 'image/jpeg' }],
      ['https://provider.test/original-two.png', { bytes: secondBytes, type: 'image/png' }],
    ])
    const { store } = makeHarness(responses)
    await store.cache(ownedSelection, gallery)
    const committed = await store.inspectCopy(selection)
    if (committed.status !== 'complete') throw Error('unreachable')
    const pinnedDigest = committed.sourceDigest!
    expect(await store.open(selection, { readOnly: true, expectedSourceDigest: pinnedDigest })).toBeDefined()

    // Both photographs are re-uploaded under the same image ids: the fill
    // replaces the first entry's bytes, then the second fetch fails.
    const drifted: NativeGalleryResponse = {
      manifest: {
        ...gallery.manifest,
        images: gallery.manifest.images.map((item, index) => ({
          ...item,
          src: index === 0 ? 'https://provider.test/reuploaded-one.jpg' : 'https://provider.test/reuploaded-two.png',
        })),
      },
      settings: gallery.settings,
    }
    responses.set('https://provider.test/reuploaded-one.jpg', { bytes: replacedBytes, type: 'image/jpeg' })
    await expect(store.cache(ownedSelection, drifted)).rejects.toThrow('Offline image request failed')

    // The rollback restored the pinned metadata, but the entry it replaced
    // is stripped rather than left serving bytes the attestation never
    // covered: the copy is honestly incomplete — the pinned open refuses,
    // and custody inspection says exactly that.
    expect(await store.open(selection, { readOnly: true, expectedSourceDigest: pinnedDigest })).toBeUndefined()
    expect(await store.inspectCopy(selection)).toMatchObject({ status: 'incomplete' })
    const id = await offlineGalleryId(ownedSelection)
    expect((await store.readThumbnail(id, thumbnailEntryId('stable-one'), { readOnly: true }))).toBeUndefined()
    // The unreplaced frame survives the rollback — a refresh reuses it and
    // re-downloads only what was stripped.
    expect((await store.readThumbnail(id, thumbnailEntryId('stable-two'), { readOnly: true }))).toEqual(secondBytes)

    // A second failed refresh over the already-rolled-back copy reproduces
    // the same honest incompleteness — the pin still refuses, and nothing
    // of either attempt leaks into the committed state.
    await expect(store.cache(ownedSelection, drifted)).rejects.toThrow('Offline image request failed')
    expect(await store.open(selection, { readOnly: true, expectedSourceDigest: pinnedDigest })).toBeUndefined()

    // Recovery: the next successful refresh commits the new bytes wholesale
    // under a new pin — nothing of the mixed state survives into it.
    responses.set('https://provider.test/reuploaded-two.png', { bytes: new TextEncoder().encode('provider bytes two REPLACED'), type: 'image/png' })
    expect(await store.cache(ownedSelection, drifted)).toEqual({ status: 'complete', images: 2 })
    const recommitted = await store.inspectCopy(selection)
    if (recommitted.status !== 'complete') throw Error('unreachable')
    expect(recommitted.sourceDigest).not.toBe(pinnedDigest)
    expect(await store.open(selection, { readOnly: true, expectedSourceDigest: pinnedDigest })).toBeUndefined()
    const opened = await store.open(selection, { readOnly: true, expectedSourceDigest: recommitted.sourceDigest! })
    expect(opened).toBeDefined()
    opened?.dispose()
  })

  test('a genuine rollback removal failure leaves the old commit unrestored', async () => {
    const responses = new Map<string, { bytes: Uint8Array; type: string }>([
      ['https://provider.test/original-one.jpg', { bytes: firstBytes, type: 'image/jpeg' }],
      ['https://provider.test/original-two.png', { bytes: secondBytes, type: 'image/png' }],
    ])
    let failRollbackRemoval = false
    const originalGet = responses.get.bind(responses)
    responses.get = ((key: string) => {
      if (key === 'https://provider.test/reuploaded-two.png') failRollbackRemoval = true
      return originalGet(key)
    }) as typeof responses.get
    const { store, storage } = makeHarness(responses)
    await store.cache(ownedSelection, gallery)
    const committed = await store.inspectCopy(selection)
    if (committed.status !== 'complete') throw Error('unreachable')
    const pinnedDigest = committed.sourceDigest!
    const originalRemove = storage.remove.bind(storage)
    storage.remove = async (path: string) => {
      if (failRollbackRemoval && path !== VAULT_INDEX_PATH && !path.endsWith('.tmp')) throw Error('removal refused')
      return originalRemove(path)
    }

    const drifted: NativeGalleryResponse = {
      manifest: {
        ...gallery.manifest,
        images: gallery.manifest.images.map((item, index) => ({
          ...item,
          src: index === 0 ? 'https://provider.test/reuploaded-one.jpg' : 'https://provider.test/reuploaded-two.png',
        })),
      },
      settings: gallery.settings,
    }
    responses.set('https://provider.test/reuploaded-one.jpg', { bytes: new TextEncoder().encode('provider bytes one REPLACED'), type: 'image/jpeg' })
    await expect(store.cache(ownedSelection, drifted)).rejects.toThrow('Offline image request failed')

    // The original fill error is still the caller's failure, but the old
    // commit must not be published again: its replacement entry could not be
    // verifiably removed, so there is no honest metadata state to restore.
    expect(failRollbackRemoval).toBe(true)
    expect(await store.inspectCopy(selection)).toMatchObject({ status: 'missing' })
    expect(await store.open(selection, { readOnly: true, expectedSourceDigest: pinnedDigest })).toBeUndefined()
  })

  test('same-gallery fills are serialized before rollback or byte writes can interleave', async () => {
    const { vault } = makeHarness()
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve })
    const events: string[] = []
    const store = new EncryptedOfflineGalleryStore({
      vault,
      fetchImage: async (url) => {
        events.push(url)
        if (url.endsWith('/a-one.jpg')) await firstGate
        const type = url.endsWith('.png') ? 'image/png' : 'image/jpeg'
        return new Response(new TextEncoder().encode(`bytes for ${url}`), { headers: { 'content-type': type } })
      },
    })
    await store.cache(ownedSelection, gallery)
    events.length = 0

    const drifted = (prefix: string): NativeGalleryResponse => ({
      manifest: {
        ...gallery.manifest,
        images: gallery.manifest.images.map((item, index) => ({
          ...item,
          src: `https://provider.test/${prefix}-${index === 0 ? 'one.jpg' : 'two.png'}`,
        })),
      },
      settings: gallery.settings,
    })
    const pump = async (rounds = 8) => {
      for (let round = 0; round < rounds; round++) await new Promise((resolve) => setTimeout(resolve, 0))
    }

    const first = store.cache(ownedSelection, drifted('a'))
    for (let round = 0; round < 20 && !events.includes('https://provider.test/a-one.jpg'); round++) {
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
    expect(events).toEqual(['https://provider.test/a-one.jpg'])

    // The second caller has started, but its fill must not even reach the
    // id-resolution/invalidation phase while the first fill is parked in
    // its first download. Before serialization this gap let the older
    // rollback believe it still owned the gallery.
    const second = store.cache(ownedSelection, drifted('b'))
    await pump()
    expect(events).toEqual(['https://provider.test/a-one.jpg'])

    releaseFirst()
    expect(await first).toEqual({ status: 'complete', images: 2 })
    expect(await second).toEqual({ status: 'complete', images: 2 })
    expect(events).toEqual([
      'https://provider.test/a-one.jpg',
      'https://provider.test/a-two.png',
      'https://provider.test/b-one.jpg',
      'https://provider.test/b-two.png',
    ])
    expect(await store.inspectCopy(selection)).toMatchObject({ status: 'complete' })
  })

  test('a legacy encrypted manifest never starts a fill and never orphans a stored copy', async () => {
    const { store, requested } = makeHarness()
    await store.cache(selection, gallery)
    expect(await store.inspect(selection)).toEqual({ status: 'complete', images: 2 })

    // Same gallery under a retired server-decrypt manifest: encrypted
    // source, but only dead server-mediated refs and no media keys. A fill
    // would fail mid-way after the commit record was already invalidated.
    const legacy: NativeGalleryResponse = {
      manifest: {
        ...gallery.manifest,
        sourceUrl: 'https://mega.nz/folder/AbCdEf12',
        images: gallery.manifest.images.map((item) => ({ ...item, src: '/api/mega/file?k=dead' })),
      },
      settings: gallery.settings,
    }
    expect(await store.cache(selection, legacy)).toEqual({ status: 'skipped-encrypted', images: 0 })
    expect(requested).toHaveLength(2) // only the first fill's requests
    expect(await store.inspect(selection)).toEqual({ status: 'complete', images: 2 })
    expect((await store.open(selection))?.manifest.images[0]?.src).toBe('data:image/svg+xml,stable-one')
  })
})

describe('openGalleryNetworkFirst', () => {
  test('falls back to a complete encrypted cache on network failure', async () => {
    const { store } = makeHarness()
    await store.cache(selection, gallery)

    const opened = await openGalleryNetworkFirst({
      selection,
      store,
      fetchOnline: async () => { throw new TypeError('offline') },
    })
    expect(opened.source).toBe('offline')
    expect(opened.manifest.images[0]?.src).toBe('data:image/svg+xml,stable-one')
    expect((opened.manifest.images[0] as GalleryImage).media).toMatchObject({ provider: 'vault' })
  })

  test('rethrows HTTP errors and invalidates a cache for deleted galleries', async () => {
    const { store } = makeHarness()
    await store.cache(selection, gallery)
    const error = new NativeGalleryHttpError(404, 'Gallery not found')

    await expect(openGalleryNetworkFirst({
      selection,
      store,
      fetchOnline: async () => { throw error },
    })).rejects.toBe(error)
    expect(await store.inspect(selection)).toEqual({ status: 'missing', images: 0 })
  })

  test('rethrows other HTTP errors without using a stale cache', async () => {
    const { store } = makeHarness()
    await store.cache(selection, gallery)
    const error = new NativeGalleryHttpError(500, 'Server error')

    await expect(openGalleryNetworkFirst({
      selection,
      store,
      fetchOnline: async () => { throw error },
    })).rejects.toBe(error)
    expect(await store.inspect(selection)).toEqual({ status: 'complete', images: 2 })
  })

  test('preserves a calm network error when no complete cache exists', async () => {
    const { store } = makeHarness()
    const opening = openGalleryNetworkFirst({
      selection,
      store,
      fetchOnline: async () => { throw new TypeError('offline') },
    })
    await expect(opening).rejects.toBeInstanceOf(OfflineGalleryUnavailableError)
    await expect(opening).rejects.toThrow('not available offline yet')
  })

  test('returns online first paint before a non-blocking cache fill settles', async () => {
    let releaseCache!: () => void
    const cacheGate = new Promise<void>((resolve) => { releaseCache = resolve })
    let cacheStarted = false
    let cacheFinished = false
    const store: OfflineGalleryStore = {
      async cache() {
        cacheStarted = true
        await cacheGate
        cacheFinished = true
        return { status: 'complete', images: 2 }
      },
      async inspect() { return { status: 'missing', images: 0 } },
      async open() { return undefined },
      async invalidate() {},
      async listGalleries() { return [] },
      async gridGallery() { return undefined },
      async listGridGalleries() { return [] },
      async readThumbnail() { return undefined },
      async ensureCover() {},
      async purgeGallery() {},
      async purgeAll() {},
    }

    const opened = await openGalleryNetworkFirst({
      selection,
      store,
      fetchOnline: async () => gallery,
    })
    expect(opened.source).toBe('online')
    expect(opened.manifest).toBe(gallery.manifest)
    expect(cacheStarted).toBe(true)
    expect(cacheFinished).toBe(false)
    expect(opened.cacheFill).toBeDefined()
    releaseCache()
    await opened.cacheFill
    expect(cacheFinished).toBe(true)
  })

  test('stream policy does not start a new vault cache fill', async () => {
    let cacheCalls = 0
    const { store } = makeHarness()
    const originalCache = store.cache.bind(store)
    store.cache = async (...args) => {
      cacheCalls += 1
      return originalCache(...args)
    }

    const opened = await openGalleryNetworkFirst({
      selection,
      store,
      cachePolicy: 'stream',
      fetchOnline: async () => gallery,
    })
    expect(opened.source).toBe('online')
    expect(opened.cacheFill).toBeUndefined()
    expect(cacheCalls).toBe(0)
  })

  test('preferVault opens a complete copy from the device and revalidates behind it', async () => {
    const { store } = makeHarness()
    await store.cache(selection, gallery)

    // The fetch stays in flight until the vault lease is in hand — if the
    // open awaited the network first, this test would hang here.
    let releaseFetch!: () => void
    const gate = new Promise<void>((resolve) => { releaseFetch = resolve })
    const opened = await openGalleryNetworkFirst({
      selection,
      store,
      cachePolicy: 'vault',
      preferVault: true,
      fetchOnline: async () => { await gate; return gallery },
    })
    expect(opened.source).toBe('offline')
    expect(opened.committedManifest?.images.map((item) => item.id)).toEqual(['stable-one', 'stable-two'])
    // Every image carries a vault media ref — no remote address survives
    // the lease, and nothing is minted until the viewer acquires it.
    expect(opened.manifest.images.every((item) => { const media = (item as GalleryImage).media; return media?.kind === 'encrypted' && media.provider === 'vault' })).toBe(true)

    releaseFetch()
    const fresh = await opened.revalidate
    expect(fresh?.source).toBe('online')
    expect(fresh?.cacheFill).toBeDefined()
    await fresh?.cacheFill
  })

  test('preferVault falls through to network-first when no copy exists', async () => {
    const { store } = makeHarness()
    const opened = await openGalleryNetworkFirst({
      selection,
      store,
      cachePolicy: 'vault',
      preferVault: true,
      fetchOnline: async () => gallery,
    })
    expect(opened.source).toBe('online')
    expect(opened.revalidate).toBeUndefined()
    await opened.cacheFill
  })

  test('preferVault is ignored under a stream policy', async () => {
    const { store } = makeHarness()
    await store.cache(selection, gallery)

    const opened = await openGalleryNetworkFirst({
      selection,
      store,
      cachePolicy: 'stream',
      preferVault: true,
      fetchOnline: async () => gallery,
    })
    expect(opened.source).toBe('online')
    expect(opened.revalidate).toBeUndefined()
  })

  test('preferVault resolves the vault copy even when the network dies behind it', async () => {
    const { store } = makeHarness()
    await store.cache(selection, gallery)

    const opened = await openGalleryNetworkFirst({
      selection,
      store,
      cachePolicy: 'vault',
      preferVault: true,
      fetchOnline: async () => { throw new TypeError('offline') },
    })
    expect(opened.source).toBe('offline')
    expect(await opened.revalidate).toBeNull()
  })

  test('offlineManifestMatches detects byte-identity drift', () => {
    expect(offlineManifestMatches(manifest, manifest)).toBe(true)
    // A reorder is drift even with the same set of images.
    const reordered: GalleryManifest = { ...manifest, images: [manifest.images[1]!, manifest.images[0]!] }
    expect(offlineManifestMatches(manifest, reordered)).toBe(false)
    // A replaced byte under the same id is drift.
    const swapped: GalleryManifest = {
      ...manifest,
      images: [
        { ...manifest.images[0]!, src: 'https://provider.test/original-one-v2.jpg' },
        manifest.images[1]!,
      ],
    }
    expect(offlineManifestMatches(manifest, swapped)).toBe(false)
    // A shorter manifest is drift.
    const trimmed: GalleryManifest = { ...manifest, images: [manifest.images[0]!] }
    expect(offlineManifestMatches(manifest, trimmed)).toBe(false)
  })

  test('offlineManifestMatches detects presentation drift under identical bytes', () => {
    const firstStill = manifest.images[0] as GalleryImage
    const edit = (patch: Partial<GalleryImage>): GalleryManifest => ({
      ...manifest,
      images: [{ ...firstStill, ...patch }, manifest.images[1]!],
    })
    // Item-level text fields count as drift — a kept copy must not present
    // a stale caption or EXIF until the next byte change.
    expect(offlineManifestMatches(manifest, edit({ caption: 'edited caption' }))).toBe(false)
    expect(offlineManifestMatches(manifest, edit({ exif: { camera: 'Ricoh GR' } }))).toBe(false)
    expect(offlineManifestMatches(manifest, edit({ hidden: true }))).toBe(false)
    // Identical presentation keys pass.
    expect(offlineManifestMatches(manifest, edit({}))).toBe(true)

    // Settings carried by only one side are drift — an older committed
    // copy cannot vouch for presentation it never stored.
    const settings = defaultGallerySettings(manifest)
    expect(offlineManifestMatches(manifest, manifest, settings, settings)).toBe(true)
    expect(offlineManifestMatches(manifest, manifest, settings, undefined)).toBe(false)
    expect(offlineManifestMatches(manifest, manifest, undefined, settings)).toBe(false)
  })
})

describe('EncryptedOfflineGalleryStore catalog and purge', () => {
  test('lists cached galleries with decrypted identity and count', async () => {
    const { store } = makeHarness()
    await store.cache(selection, gallery)
    const other = { owner: 'photographer', slug: 'second-album' }
    await store.cache(other, {
      ...gallery,
      manifest: { ...manifest, slug: other.slug, title: 'Second album' },
      settings: { ...gallery.settings, title: 'Second album' },
    })

    const summaries = await store.listGalleries()
    expect(summaries).toHaveLength(2)
    const quiet = summaries.find((entry) => entry.status === 'cached' && entry.slug === 'quiet-light')
    expect(quiet).toMatchObject({ status: 'cached', owner: 'photographer', title: 'Quiet light', images: 2 })
    const second = summaries.find((entry) => entry.status === 'cached' && entry.slug === 'second-album')
    expect(second).toMatchObject({ status: 'cached', title: 'Second album', images: 2 })
  })

  test('lists a gallery with missing or unreadable metadata as corrupt', async () => {
    const { store, vault } = makeHarness()
    await store.cache(selection, gallery)
    const galleryId = await offlineGalleryId(selection)
    await vault.write(galleryId, __private__.METADATA_ENTRY_ID, new TextEncoder().encode('{bad json'))

    const summaries = await store.listGalleries()
    expect(summaries).toEqual([{ status: 'corrupt', galleryId }])
    // Listing is a display path: the corrupt record is reported, not deleted.
    expect(await vault.read(galleryId, __private__.METADATA_ENTRY_ID, { touch: false })).toBeDefined()
  })

  test('purgeGallery removes the vault entries and releases live object URLs', async () => {
    const urls = stubObjectUrls()
    try {
      const { store, vault } = makeHarness()
      await store.cache(selection, gallery)
      const opened = await store.open(selection)
      expect(opened).toBeDefined()
      const first = opened!.manifest.images[0] as GalleryImage
      const second = opened!.manifest.images[1] as GalleryImage
      const firstUrl = await opened!.encryptedResolver!.acquire(first.media!, false)
      const secondUrl = await opened!.encryptedResolver!.acquire(second.media!, false)
      const galleryId = await offlineGalleryId(selection)

      await store.purgeGallery(galleryId)

      // Cryptographic erasure must not leave readable object URLs behind.
      expect(urls.revoked.sort()).toEqual([firstUrl, secondUrl].sort())
      expect(await vault.listGalleryIds()).toEqual([])
      expect(await store.listGalleries()).toEqual([])
      expect(await store.inspect(selection)).toEqual({ status: 'missing', images: 0 })
    } finally {
      restoreObjectUrls()
    }
  })

  test('purgeAll removes every gallery and every live object URL', async () => {
    const urls = stubObjectUrls()
    try {
      const { store, vault } = makeHarness()
      await store.cache(selection, gallery)
      const other = { owner: 'photographer', slug: 'second-album' }
      await store.cache(other, {
        ...gallery,
        manifest: { ...manifest, slug: other.slug },
        settings: { ...gallery.settings },
      })
      const first = await store.open(selection)
      const second = await store.open(other)
      const firstUrl = await first!.encryptedResolver!.acquire((first!.manifest.images[0] as GalleryImage).media!, false)
      const secondUrl = await second!.encryptedResolver!.acquire((second!.manifest.images[0] as GalleryImage).media!, false)

      await store.purgeAll()

      expect(urls.revoked.sort()).toEqual([firstUrl, secondUrl].sort())
      expect(await vault.listGalleryIds()).toEqual([])
    } finally {
      restoreObjectUrls()
    }
  })

  test('a purge during a cache fill stops the fill from repopulating the vault', async () => {
    const { store, vault } = makeHarness()
    let releaseFetch!: () => void
    const gate = new Promise<void>((resolve) => { releaseFetch = resolve })
    let calls = 0
    const gated = new EncryptedOfflineGalleryStore({
      vault,
      fetchImage: async () => {
        calls += 1
        if (calls === 1) await gate
        return new Response(firstBytes.slice(), { headers: { 'content-type': 'image/jpeg' } })
      },
    })
    const galleryId = await offlineGalleryId(selection)

    const fill = gated.cache(selection, gallery)
    // Queued behind the first fill before the purge: its epoch was captured
    // at call time, so the purge that lands while it waits is fatal to it
    // the moment its transaction opens.
    const queued = gated.cache(selection, gallery)
    // Observe both before the purge: either fill may reject inside the
    // trigger itself, and a handler attached only afterwards is too late in
    // bun's test runtime.
    const fillOutcome = fill.then(() => null, (error: unknown) => error)
    const queuedOutcome = queued.then(() => null, (error: unknown) => error)
    await Promise.resolve()
    await gated.purgeGallery(galleryId)
    releaseFetch()

    const fillError = await fillOutcome
    const queuedError = await queuedOutcome
    expect(fillError).toBeInstanceOf(Error)
    expect(queuedError).toBeInstanceOf(Error)
    expect((fillError as Error).message).toContain('cleared while this write was in flight')
    expect((queuedError as Error).message).toContain('cleared while this write was in flight')
    expect(await vault.listGalleryIds()).toEqual([])
    expect(await gated.inspect(selection)).toEqual({ status: 'missing', images: 0 })
  })
})

describe('EncryptedOfflineGalleryStore grid catalog', () => {
  test('gridGallery returns manifest-aligned frames without minting URLs', async () => {
    const { store } = makeHarness()
    await store.cache(selection, gallery)
    const galleryId = await offlineGalleryId(selection)

    const grid = await store.gridGallery(galleryId)
    expect(grid).toBeDefined()
    expect(grid).toMatchObject({ owner: 'photographer', slug: 'quiet-light', title: 'Quiet light' })
    expect(grid!.frames).toHaveLength(2)
    expect(grid!.frames[0]).toMatchObject({
      id: 'stable-one',
      entryId: thumbnailEntryId('stable-one'),
      mimeType: 'image/jpeg',
      width: 2400,
      height: 1600,
      index: 0,
    })
    expect(grid!.frames[1]).toMatchObject({ id: 'stable-two', index: 1 })
  })

  test('gridGallery is undefined for missing or corrupt metadata', async () => {
    const { store, vault } = makeHarness()
    await store.cache(selection, gallery)
    const galleryId = await offlineGalleryId(selection)

    expect(await store.gridGallery('offline-gallery:v1:unknown')).toBeUndefined()
    await vault.write(galleryId, __private__.METADATA_ENTRY_ID, new TextEncoder().encode('{bad json'))
    expect(await store.gridGallery(galleryId)).toBeUndefined()
  })

  test('listGridGalleries spans cached galleries and skips corrupt ones', async () => {
    const { store, vault } = makeHarness()
    await store.cache(selection, gallery)
    const other = { owner: 'photographer', slug: 'second-album' }
    await store.cache(other, {
      ...gallery,
      manifest: { ...manifest, slug: other.slug, title: 'Second album' },
      settings: { ...gallery.settings },
    })
    const otherId = await offlineGalleryId(other)
    await vault.write(otherId, __private__.METADATA_ENTRY_ID, new TextEncoder().encode('{bad json'))

    const grids = await store.listGridGalleries()
    expect(grids).toHaveLength(1)
    expect(grids[0].slug).toBe('quiet-light')
  })

  test('readThumbnail returns decrypted bytes without touching the LRU', async () => {
    const { store, vault } = makeHarness()
    await store.cache(selection, gallery)
    const galleryId = await offlineGalleryId(selection)
    const entryId = thumbnailEntryId('stable-two')

    const reads: { touch?: boolean }[] = []
    const originalRead = vault.read.bind(vault)
    vault.read = ((g: string, e: string, opts?: { touch?: boolean }) => {
      reads.push(opts ?? {})
      return originalRead(g, e, opts)
    }) as typeof vault.read

    const bytes = await store.readThumbnail(galleryId, entryId)
    expect(bytes).toEqual(secondBytes)
    // Grid reads carry touch:false — scanning every gallery must not shuffle
    // the eviction order a cap decision relies on.
    expect(reads).toEqual([{ touch: false }])
    expect(await store.readThumbnail(galleryId, 'no-such-entry')).toBeUndefined()
  })
})


test('cache progress counts only photos written into the encrypted vault', async () => {
  const { store } = makeHarness()
  const progress: { completed: number; total: number }[] = []
  await store.cache(selection, gallery, undefined, (next) => progress.push(next))
  expect(progress).toEqual([{ completed: 0, total: 2 }, { completed: 1, total: 2 }, { completed: 2, total: 2 }])
  expect((await store.inspect(selection)).status).toBe('complete')
})

describe('per-item fill descriptors', () => {
  test('onItemReady fires after each vault write in manifest order', async () => {
    const { store } = makeHarness()
    const ready: OfflineCacheItemReady[] = []
    await store.cache(selection, gallery, undefined, undefined, (item) => ready.push(item))
    expect(ready).toEqual([
      { id: 'stable-one', entryId: thumbnailEntryId('stable-one'), mimeType: 'image/jpeg', index: 0 },
      { id: 'stable-two', entryId: thumbnailEntryId('stable-two'), mimeType: 'image/png', index: 1 },
    ])
  })

  test('the shared registry publishes each landed entry under its gallery id', async () => {
    const { store } = makeHarness()
    const galleryId = await offlineGalleryId(selection)
    const seen: string[] = []
    const off = cacheFillRegistry.subscribe(galleryId, (item) => seen.push(item.entryId))
    try {
      await store.cache(selection, gallery)
      expect(seen).toEqual([thumbnailEntryId('stable-one'), thumbnailEntryId('stable-two')])
    } finally {
      off()
      cacheFillRegistry.reset()
    }
  })

  test('openGalleryNetworkFirst forwards the per-item seam into the fill', async () => {
    const { store } = makeHarness()
    const ready: OfflineCacheItemReady[] = []
    const result = await openGalleryNetworkFirst({
      selection,
      fetchOnline: async () => gallery,
      store,
      onItemReady: (item) => ready.push(item),
    })
    await result.cacheFill
    expect(ready).toHaveLength(2)
    expect(ready[0].index).toBe(0)
    expect(ready[1].index).toBe(1)
  })
})

describe('encrypted-source offline materialization', () => {
  const encryptedSelection = { ...selection, galleryId: '0123456789abcdef', sourceUrl: 'https://mega.nz/folder/AbCdEf12#secret' }
  const encryptedImage = (version: string): GalleryImage => image({
    id: 'mega-node1', ref: 'node1', filename: 'one.jpg', src: '',
    media: { kind: 'encrypted', provider: 'mega', sourceKind: 'folder', sourceId: 'AbCdEf12', nodeId: 'node1' },
    contentVersion: version, fidelity: 'original',
  })
  const encryptedGallery = (version: string): NativeGalleryResponse => {
    const manifest: GalleryManifest = { slug: selection.slug, title: 'Encrypted', caption: '', date: '', images: [encryptedImage(version)] }
    return { manifest, settings: defaultGallerySettings(manifest) }
  }
  const sessionFor = (images: GalleryImage[], bytes: Uint8Array, disposed: { value: boolean }, materialize: { count: number }) => ({
    provider: 'mega' as const, sourceUrl: 'https://mega.nz/folder/AbCdEf12',
    listing: Promise.resolve({ title: 'Encrypted', images }),
    materialize: async () => {
      materialize.count += 1
      return { bytes: bytes.slice(), mimeType: 'image/jpeg' }
    },
    dispose: () => { disposed.value = true },
  })

  test('vaults original decrypted bytes, never plaintext storage, and disposes the session', async () => {
    const harness = makeHarness()
    const disposed = { value: false }
    const materialize = { count: 0 }
    const store = new EncryptedOfflineGalleryStore({
      vault: harness.vault,
      fetchImage: async () => { throw new Error('encrypted media must not use the HTTP fetcher') },
      openEncryptedSession: async () => sessionFor([encryptedImage('a'.repeat(64))], firstBytes, disposed, materialize),
    })
    expect(await store.cache(encryptedSelection, encryptedGallery('a'.repeat(64)))).toEqual({ status: 'complete', images: 1 })
    expect(materialize.count).toBe(1)
    expect(disposed.value).toBe(true)
    expect(storageContains(harness.storage, firstBytes)).toBe(false)
    const lease = await store.open(encryptedSelection)
    const item = lease?.manifest.images[0] as GalleryImage
    expect(item.src).toBe(item.placeholder)
    expect(item.media).toEqual({ kind: 'encrypted', provider: 'vault', entryId: thumbnailEntryId('mega-node1'), mimeType: 'image/jpeg' })
    const urls = stubObjectUrls()
    try {
      const url = await lease!.encryptedResolver!.acquire(item.media!, false)
      expect(new Uint8Array(await urls.created.find((entry) => entry.url === url)!.blob.arrayBuffer())).toEqual(firstBytes)
      expect(urls.created[0]?.blob.type).toBe('image/jpeg')
    } finally {
      restoreObjectUrls()
    }
    lease?.dispose()
  })

  test('a vault lease strips provider media refs — nothing in it can resolve over the network', async () => {
    const harness = makeHarness()
    const disposed = { value: false }
    const materialize = { count: 0 }
    const store = new EncryptedOfflineGalleryStore({
      vault: harness.vault,
      openEncryptedSession: async () => sessionFor([encryptedImage('a'.repeat(64))], firstBytes, disposed, materialize),
    })
    const gallery = encryptedGallery('a'.repeat(64))
    // The variant's ref is what rail cells resolve — it must go too.
    gallery.manifest.images[0]!.variants = [{
      width: 800, src: '', format: 'jpeg',
      media: { kind: 'encrypted', provider: 'mega', sourceKind: 'folder', sourceId: 'AbCdEf12', nodeId: 'node1', previewId: 'pv1' },
    }]
    await store.cache(encryptedSelection, gallery)
    const lease = await store.open(encryptedSelection)
    const item = lease?.manifest.images[0] as GalleryImage
    // Nothing provider-resolvable survives — every media surface carries a
    // vault ref the offline resolver can materialize without the network.
    expect(item.src).toBe(item.placeholder)
    expect(item.media).toMatchObject({ provider: 'vault', entryId: thumbnailEntryId('mega-node1') })
    expect(item.variants?.every((variant) => variant.src === item.placeholder && variant.media?.kind === 'encrypted' && variant.media.provider === 'vault')).toBe(true)
    // The stored manifest keeps its refs — the next fill compares against it.
    const committed = (gallery.manifest.images[0] as GalleryImage).media
    expect(committed?.kind).toBe('encrypted')
    expect(committed?.kind === 'encrypted' && committed.provider === 'mega').toBe(true)
    lease?.dispose()
  })

  test('contentVersion gates byte reuse under a stable encrypted handle', async () => {
    const harness = makeHarness()
    const firstDispose = { value: false }
    const firstCalls = { count: 0 }
    const firstStore = new EncryptedOfflineGalleryStore({ vault: harness.vault, openEncryptedSession: async () => sessionFor([encryptedImage('a'.repeat(64))], firstBytes, firstDispose, firstCalls) })
    await firstStore.cache(encryptedSelection, encryptedGallery('a'.repeat(64)))

    const reuseDispose = { value: false }
    const reuseCalls = { count: 0 }
    const reuseStore = new EncryptedOfflineGalleryStore({ vault: harness.vault, openEncryptedSession: async () => sessionFor([encryptedImage('a'.repeat(64))], secondBytes, reuseDispose, reuseCalls) })
    await reuseStore.cache(encryptedSelection, encryptedGallery('a'.repeat(64)))
    expect(reuseCalls.count).toBe(0)

    const replacementDispose = { value: false }
    const replacementCalls = { count: 0 }
    const replacementStore = new EncryptedOfflineGalleryStore({ vault: harness.vault, openEncryptedSession: async () => sessionFor([encryptedImage('b'.repeat(64))], secondBytes, replacementDispose, replacementCalls) })
    await replacementStore.cache(encryptedSelection, encryptedGallery('b'.repeat(64)))
    expect(replacementCalls.count).toBe(1)
    expect(replacementDispose.value).toBe(true)
    const galleryId = await offlineGalleryId(encryptedSelection)
    const bytes = await harness.vault.read(galleryId, thumbnailEntryId('mega-node1'))
    expect(bytes).toEqual(secondBytes)
    bytes?.fill(0)
  })
})

describe('vault gallery covers', () => {
  const coverRemote = 'https://provider.test/original-one.jpg'

  test('fetches a remote cover once, stores it, and publishes a fill', async () => {
    const { store, vault, requested } = makeHarness()
    const galleryId = await offlineGalleryId(selection)
    const events: string[] = []
    const unsubscribe = cacheFillRegistry.subscribe(galleryId, (item) => { events.push(item.entryId) })
    try {
      await store.ensureCover({ galleryId, entryId: 'cover:stable-one', remote: coverRemote, mimeType: 'image/jpeg', itemId: 'stable-one' })
      const stored = await store.readThumbnail(galleryId, 'cover:stable-one')
      expect(stored).toBeDefined()
      expect(stored).toEqual(firstBytes)
      stored?.fill(0)
      expect(requested).toEqual([coverRemote])
      expect(events).toEqual(['cover:stable-one'])
      // The marker means this scope is a cover cache, not a damaged gallery.
      expect((await vault.touch(galleryId, ['offline-gallery:cover:v1'])).length).toBe(0)
    } finally {
      unsubscribe()
    }
  })

  test('dedupes the fill within a session and never refetches a stored cover', async () => {
    const { store, vault, requested } = makeHarness()
    const galleryId = await offlineGalleryId(selection)
    await Promise.all([
      store.ensureCover({ galleryId, entryId: 'cover:stable-one', remote: coverRemote, mimeType: 'image/jpeg' }),
      store.ensureCover({ galleryId, entryId: 'cover:stable-one', remote: coverRemote, mimeType: 'image/jpeg' }),
    ])
    expect(requested).toEqual([coverRemote])

    // A fresh store (empty attempt set) still skips the fetch — the vault
    // entry itself is the durable record.
    const secondStore = new EncryptedOfflineGalleryStore({ vault, fetchImage: async () => new Response('unused', { status: 500 }) })
    await secondStore.ensureCover({ galleryId, entryId: 'cover:stable-one', remote: coverRemote, mimeType: 'image/jpeg' })
    expect(requested).toEqual([coverRemote])
  })

  test('a capped vault refuses the write instead of evicting a kept gallery', async () => {
    // Cap just under the cover bytes + record overhead so the headroom gate trips.
    const { store, requested } = makeHarness(new Map([[coverRemote, { bytes: firstBytes, type: 'image/jpeg' }]]), firstBytes.length + 39)
    const galleryId = await offlineGalleryId(selection)
    await store.ensureCover({ galleryId, entryId: 'cover:stable-one', remote: coverRemote, mimeType: 'image/jpeg' })
    expect(await store.readThumbnail(galleryId, 'cover:stable-one')).toBeUndefined()
    // The fetch ran — only the write was refused.
    expect(requested).toEqual([coverRemote])
  })

  test('a cover-only scope lists as neither cached nor corrupt', async () => {
    const { store } = makeHarness()
    const galleryId = await offlineGalleryId(selection)
    await store.ensureCover({ galleryId, entryId: 'cover:stable-one', remote: coverRemote, mimeType: 'image/jpeg' })
    expect(await store.listGalleries()).toEqual([])
  })

  test('purging the scope removes its covers too', async () => {
    const { store } = makeHarness()
    const galleryId = await offlineGalleryId(selection)
    await store.ensureCover({ galleryId, entryId: 'cover:stable-one', remote: coverRemote, mimeType: 'image/jpeg' })
    await store.purgeGallery(galleryId)
    expect(await store.readThumbnail(galleryId, 'cover:stable-one')).toBeUndefined()
  })

  test('concurrent covers for different entries cannot overdraw the cap together', async () => {
    // Cap exactly one marker+record pair: either fill fits alone, never both.
    const markerBytes = new TextEncoder().encode(JSON.stringify({ v: 1, entryId: 'cover:stable-one' })).length
    const cap = markerBytes + firstBytes.length + 80
    const { store } = makeHarness(new Map([
      [coverRemote, { bytes: firstBytes, type: 'image/jpeg' }],
      ['https://provider.test/original-two.png', { bytes: secondBytes, type: 'image/png' }],
    ]), cap)
    const galleryId = await offlineGalleryId(selection)
    await Promise.all([
      store.ensureCover({ galleryId, entryId: 'cover:stable-one', remote: coverRemote, mimeType: 'image/jpeg' }),
      store.ensureCover({ galleryId, entryId: 'cover:stable-two', remote: 'https://provider.test/original-two.png', mimeType: 'image/png' }),
    ])
    const first = await store.readThumbnail(galleryId, 'cover:stable-one')
    const second = await store.readThumbnail(galleryId, 'cover:stable-two')
    // Exactly one landed — the second check priced in the first fill's
    // outstanding reservation even though its writes had not settled.
    expect([first, second].filter(Boolean)).toHaveLength(1)
    first?.fill(0)
    second?.fill(0)
  })

  test('ensureCoverBytes stores already-decrypted bytes and never fetches', async () => {
    const { store, vault, requested } = makeHarness()
    const galleryId = await offlineGalleryId(selection)
    const events: string[] = []
    const unsubscribe = cacheFillRegistry.subscribe(galleryId, (item) => { events.push(item.entryId) })
    try {
      await store.ensureCoverBytes({
        galleryId,
        entryId: 'cover:decrypted-one',
        mimeType: 'image/jpeg',
        itemId: 'decrypted-one',
        load: async () => secondBytes.slice(),
      })
      const stored = await store.readThumbnail(galleryId, 'cover:decrypted-one')
      expect(stored).toEqual(secondBytes)
      stored?.fill(0)
      // The bytes were already in hand — no remote ever ran.
      expect(requested).toEqual([])
      expect(events).toEqual(['cover:decrypted-one'])
      expect((await vault.touch(galleryId, ['offline-gallery:cover:v1'])).length).toBe(0)
    } finally {
      unsubscribe()
    }
  })

  test('an identity reverted after an intervening change rewrites the entry (alpha → omega → alpha)', async () => {
    // The session attempt memory must not strand the revert: alpha writes,
    // omega overwrites, and alpha's return — already attempted once this
    // session — still lands, because what the entry holds is omega.
    const { store } = makeHarness()
    const galleryId = await offlineGalleryId(selection)
    const alpha = new Uint8Array([1, 1, 1])
    const omega = new Uint8Array([9, 9, 9])
    const write = (bytes: Uint8Array, identity: string) => store.ensureCoverBytes({
      galleryId,
      entryId: 'cover:sequence',
      mimeType: 'image/jpeg',
      identity,
      load: async () => bytes.slice(),
    })
    await write(alpha, 'item:alpha.jpg')
    await write(omega, 'item:omega.jpg')
    await write(alpha, 'item:alpha.jpg')
    const stored = await store.readThumbnail(galleryId, 'cover:sequence')
    expect(stored).toEqual(alpha)
    stored?.fill(0)
  })

  test('a detail payload reverting 24 → 25 → 24 rewrites the entry', async () => {
    // The card-detail sequence the attempt-key fix exists for: counts move
    // forward and back, and the entry must end at the reverted payload —
    // not the intervening one the session memory once wrote.
    const { store } = makeHarness()
    const galleryId = await offlineGalleryId(selection)
    const payload = (stills: number) => new TextEncoder().encode(JSON.stringify({
      coverItemId: null, device: null, hidden: 0, source: 'Dropbox', stills, videos: 0,
    }))
    const write = (stills: number) => store.ensureCoverBytes({
      galleryId,
      entryId: 'detail:card',
      mimeType: 'application/json',
      identity: JSON.stringify({ stills }),
      load: async () => payload(stills).slice(),
    })
    await write(24)
    await write(25)
    await write(24)
    const stored = await store.readThumbnail(galleryId, 'detail:card')
    expect(stored).toEqual(payload(24))
    stored?.fill(0)
  })

  test('a cover vaulted from resolved bytes answers the next session without a fetch', async () => {
    // The encrypted cover's slow step is the materialize — the rendition the
    // cell already decrypted is kept so a later visit paints from the vault.
    const { store, vault } = makeHarness()
    const galleryId = await offlineGalleryId(selection)
    await store.ensureCoverBytes({
      galleryId,
      entryId: 'cover:stable-one',
      mimeType: 'image/jpeg',
      load: async () => firstBytes.slice(),
    })
    const secondStore = new EncryptedOfflineGalleryStore({ vault, fetchImage: async () => new Response('never', { status: 500 }) })
    await secondStore.ensureCover({ galleryId, entryId: 'cover:stable-one', remote: coverRemote, mimeType: 'image/jpeg' })
    const stored = await secondStore.readThumbnail(galleryId, 'cover:stable-one')
    expect(stored).toEqual(firstBytes)
    stored?.fill(0)
  })

  test('a matching source stamp still skips the refill across sessions', async () => {
    const { store, vault, requested } = makeHarness()
    const galleryId = await offlineGalleryId(selection)
    await store.ensureCover({ galleryId, entryId: 'cover:stable-one', remote: coverRemote, mimeType: 'image/jpeg', identity: 'src:https://provider.test/original-one.jpg' })
    expect(requested).toEqual([coverRemote])

    const secondStore = new EncryptedOfflineGalleryStore({ vault, fetchImage: async () => new Response('never', { status: 500 }) })
    await secondStore.ensureCover({ galleryId, entryId: 'cover:stable-one', remote: coverRemote, mimeType: 'image/jpeg', identity: 'src:https://provider.test/original-one.jpg' })
    const stored = await secondStore.readThumbnail(galleryId, 'cover:stable-one')
    expect(stored).toEqual(firstBytes)
    stored?.fill(0)
  })

  test('a mismatched source stamp refills the cover with the new source', async () => {
    const { store, vault, requested } = makeHarness()
    const galleryId = await offlineGalleryId(selection)
    await store.ensureCover({ galleryId, entryId: 'cover:stable-one', remote: coverRemote, mimeType: 'image/jpeg', identity: 'src:old-source' })
    expect(requested).toEqual([coverRemote])

    // The provider swapped the bytes under the same id: the stored stamp
    // names the old source, so the entry is refilled rather than skipped.
    const secondStore = new EncryptedOfflineGalleryStore({
      vault,
      fetchImage: async () => new Response(secondBytes.slice(), { status: 200 }),
    })
    await secondStore.ensureCover({ galleryId, entryId: 'cover:stable-one', remote: 'https://provider.test/replaced.png', mimeType: 'image/png', identity: 'src:new-source' })
    const stored = await store.readThumbnail(galleryId, 'cover:stable-one')
    expect(stored).toEqual(secondBytes)
    stored?.fill(0)
    // And the new stamp landed — a third session on the new source skips.
    const thirdStore = new EncryptedOfflineGalleryStore({ vault, fetchImage: async () => new Response('never', { status: 500 }) })
    await thirdStore.ensureCover({ galleryId, entryId: 'cover:stable-one', remote: 'https://provider.test/replaced.png', mimeType: 'image/png', identity: 'src:new-source' })
    const again = await thirdStore.readThumbnail(galleryId, 'cover:stable-one')
    expect(again).toEqual(secondBytes)
    again?.fill(0)
  })
})

describe('protected Library records', () => {
  test('separate keys, atomic stamps, cap independence and verified erasure', async () => {
    const { store, vault, storage } = makeHarness(undefined, 100)
    await vault.write('a', 'thumb:1', firstBytes)
    await writeLibraryRecord(vault, 'a', 'version one', secondBytes, vault.epoch())
    expect(storageContains(storage, secondBytes)).toBe(false)
    expect(await vault.read('a', 'thumb:1')).toEqual(firstBytes)
    expect(await readLibraryRecord(vault, 'a', 'version two')).toBeUndefined()
    const stale = vault.epoch()
    await store.purgeGallery('a')
    await expect(writeLibraryRecord(vault, 'a', 'version two', firstBytes, stale)).rejects.toThrow()
    expect(await store.listGalleries()).toEqual([])
    vault.setCap(1)
    await vault.evictToCap()
    expect(await readLibraryRecord(vault, 'a', 'version one')).toEqual(secondBytes)
    await writeLibraryRecord(vault, 'a', 'version two', firstBytes, vault.epoch())
    expect(await readLibraryRecord(vault, 'a', 'version one')).toBeUndefined()
    expect(await readLibraryRecord(vault, 'a', 'version two')).toEqual(firstBytes)
    expect((await vault.usage()).indexedBytes).toBe(0)
    await store.purgeAll()
    expect(await readLibraryRecord(vault, 'a', 'version two')).toBeUndefined()
  })
})

describe('cover warm-up through the vault store', () => {
  test('a successful placeholder response never replaces a remote paint with a mislabelled photograph', async () => {
    for (const type of ['image/svg+xml; charset=utf-8', 'text/html']) {
      const remote = 'https://provider.test/preview.jpg'
      const { store } = makeHarness(new Map([[remote, { bytes: firstBytes, type }]]))
      await store.ensureCover({ galleryId: 'album', entryId: 'cover:grid:first', remote, mimeType: 'image/jpeg' })
      expect(await store.readThumbnail('album', 'cover:grid:first')).toBeUndefined()
    }
  })
  const warmupRun = (store: OfflineGalleryStore, cells: { galleryId: string; entryId: string; remote: string; mimeType: string; identity?: string }[]) =>
    startCoverWarmup(cells, {
      ensureCover: (cell) => store.ensureCover(cell),
      yieldControl: () => Promise.resolve(),
    }).finished

  test('the queue vaults every cover in feed order', async () => {
    const { store, requested } = makeHarness(new Map([
      ['https://provider.test/original-one.jpg', { bytes: firstBytes, type: 'image/jpeg' }],
      ['https://provider.test/original-two.png', { bytes: secondBytes, type: 'image/png' }],
    ]))
    const galleryId = await offlineGalleryId(selection)
    const outcome = await warmupRun(store, [
      { galleryId, entryId: 'cover:grid:stable-one', remote: 'https://provider.test/original-one.jpg', mimeType: 'image/jpeg' },
      { galleryId, entryId: 'cover:grid:stable-two', remote: 'https://provider.test/original-two.png', mimeType: 'image/png' },
    ])
    expect(outcome).toBe('finished')
    expect(requested).toEqual(['https://provider.test/original-one.jpg', 'https://provider.test/original-two.png'])
    const first = await store.readThumbnail(galleryId, 'cover:grid:stable-one')
    const second = await store.readThumbnail(galleryId, 'cover:grid:stable-two')
    expect(first).toEqual(firstBytes)
    expect(second).toEqual(secondBytes)
    first?.fill(0)
    second?.fill(0)
  })

  test('a capped vault refuses overflow covers without stopping the run', async () => {
    // Cap exactly one marker+record pair: the first cover fits, the second
    // prices in the first and is refused — warm-up finishes either way,
    // because headroom refusal is the store's contract, not a queue failure.
    const markerBytes = new TextEncoder().encode(JSON.stringify({ v: 1, entryId: 'cover:grid:stable-one' })).length
    const cap = markerBytes + firstBytes.length + 80
    const { store, requested } = makeHarness(new Map([
      ['https://provider.test/original-one.jpg', { bytes: firstBytes, type: 'image/jpeg' }],
      ['https://provider.test/original-two.png', { bytes: secondBytes, type: 'image/png' }],
    ]), cap)
    const galleryId = await offlineGalleryId(selection)
    const outcome = await warmupRun(store, [
      { galleryId, entryId: 'cover:grid:stable-one', remote: 'https://provider.test/original-one.jpg', mimeType: 'image/jpeg' },
      { galleryId, entryId: 'cover:grid:stable-two', remote: 'https://provider.test/original-two.png', mimeType: 'image/png' },
    ])
    expect(outcome).toBe('finished')
    expect(requested).toEqual(['https://provider.test/original-one.jpg', 'https://provider.test/original-two.png'])
    // Exactly one landed — the loser's check priced in the winner's
    // reservation no matter how the two small fetches interleaved.
    const first = await store.readThumbnail(galleryId, 'cover:grid:stable-one')
    const second = await store.readThumbnail(galleryId, 'cover:grid:stable-two')
    expect([first, second].filter(Boolean)).toHaveLength(1)
    first?.fill(0)
    second?.fill(0)
  })

  test('a second warm-up run costs no fetches once the covers are vaulted', async () => {
    const { store, vault, requested } = makeHarness(new Map([
      ['https://provider.test/original-one.jpg', { bytes: firstBytes, type: 'image/jpeg' }],
    ]))
    const galleryId = await offlineGalleryId(selection)
    const identity = 'src:https://provider.test/original-one.jpg\nrendition:https://provider.test/original-one.jpg'
    const cells = [{ galleryId, entryId: 'cover:grid:stable-one', remote: 'https://provider.test/original-one.jpg', mimeType: 'image/jpeg', identity }]
    expect(await warmupRun(store, cells)).toBe('finished')
    expect(requested).toEqual(['https://provider.test/original-one.jpg'])

    // The next launch is a fresh store — the attempt memory is empty — but
    // the vault entry and its stamp survive, so the rerun is all probes.
    // Count its fetches directly: a 500-responding fetch can only fail the
    // fill, and the vaulted bytes passing either way would hide a regression
    // that re-fetches — zero is the honest assertion.
    let secondFetches = 0
    const secondStore = new EncryptedOfflineGalleryStore({
      vault,
      fetchImage: async () => {
        secondFetches += 1
        return new Response('never', { status: 500 })
      },
    })
    expect(await warmupRun(secondStore, cells)).toBe('finished')
    expect(requested).toEqual(['https://provider.test/original-one.jpg'])
    expect(secondFetches).toBe(0)
    const stored = await secondStore.readThumbnail(galleryId, 'cover:grid:stable-one')
    expect(stored).toEqual(firstBytes)
    stored?.fill(0)
  })

  test('a source replacement under the same id refills instead of painting the stale cover', async () => {
    const { store, vault } = makeHarness(new Map([
      ['https://provider.test/original-one.jpg', { bytes: firstBytes, type: 'image/jpeg' }],
    ]))
    const galleryId = await offlineGalleryId(selection)
    const cells = (identity: string) => [{ galleryId, entryId: 'cover:grid:stable-one', remote: 'https://provider.test/original-one.jpg', mimeType: 'image/jpeg', identity }]
    expect(await warmupRun(store, cells('src:old-rendition'))).toBe('finished')

    const secondStore = new EncryptedOfflineGalleryStore({
      vault,
      fetchImage: async () => new Response(secondBytes.slice(), { status: 200, headers: { 'content-type': 'image/png' } }),
    })
    expect(await warmupRun(secondStore, cells('src:new-rendition'))).toBe('finished')
    const stored = await secondStore.readThumbnail(galleryId, 'cover:grid:stable-one')
    expect(stored).toEqual(secondBytes)
    stored?.fill(0)
  })
})
