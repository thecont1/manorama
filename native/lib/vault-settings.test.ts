import { describe, expect, test } from 'bun:test'
import type { GalleryImage, GalleryManifest } from '../../app/lib/imagesource'
import { defaultGallerySettings } from '../../app/lib/gallery-settings'
import { EncryptedOfflineGalleryStore } from './offline-gallery'
import { DEFAULT_VAULT_CAP_BYTES } from './vault'
import {
  GALLERY_STREAM_ONLY_KEY,
  galleryPolicyKey, loadGalleryStreamOnly, saveGalleryStreamOnly,
  applyVaultCap,
  createVaultSettingsController,
  loadVaultCapPreference,
  loadVaultLoadPolicy,
  resolveVaultCap,
  saveVaultCapPreference,
  saveVaultLoadPolicy,
  VAULT_CAP_PREFERENCE_KEY,
  VAULT_LOAD_POLICY_KEY,
  type VaultCapPersistence,
} from './vault-settings'
import { EncryptedVault, webCryptoProvider } from './vault'
import type { VaultKeyProvider, VaultStorageProvider } from './vault'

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

class MemoryPersistence implements VaultCapPersistence {
  readonly values = new Map<string, string>()
  async get(key: string) { return this.values.get(key) ?? null }
  async set(key: string, value: string) { this.values.set(key, value) }
}

const makeVault = () => new EncryptedVault({
  storage: new MemoryStorage(),
  keys: new MemoryKeys(),
  crypto: { ...webCryptoProvider, randomBytes: (length) => new Uint8Array(length).fill(7) },
})

const makeStore = (vault: EncryptedVault) => new EncryptedOfflineGalleryStore({
  vault,
  fetchImage: async () => new Response(new TextEncoder().encode('pixels'), { headers: { 'content-type': 'image/jpeg' } }),
})

const makeController = (options: {
  persistence?: MemoryPersistence
  vault?: EncryptedVault
} = {}) => {
  const vault = options.vault ?? makeVault()
  const store = makeStore(vault)
  const persistence = options.persistence ?? new MemoryPersistence()
  const controller = createVaultSettingsController({
    vault,
    store,
    persistence,
  })
  return { controller, vault, store, persistence }
}

const manifest: GalleryManifest = {
  slug: 'quiet-light',
  title: 'Quiet light',
  caption: 'A cached gallery',
  date: '2026-09-24',
  images: [
    {
      id: 'stable-one', filename: 'one.jpg', src: 'https://provider.test/one.jpg',
      width: 2400, height: 1600, alt: 'one', c2pa: false, placeholder: 'data:image/svg+xml,one',
    } satisfies GalleryImage,
  ],
}

describe('vault cap policy', () => {
  test('the default applies only when a device has no valid preference', () => {
    expect(resolveVaultCap(undefined)).toBe(DEFAULT_VAULT_CAP_BYTES)
    expect(resolveVaultCap(128 * 1024 * 1024)).toBe(128 * 1024 * 1024)
    expect(resolveVaultCap(1024 * 1024 * 1024)).toBe(1024 * 1024 * 1024)
    expect(resolveVaultCap(null)).toBeNull()
  })

  test('persists and validates the stored preference', async () => {
    const persistence = new MemoryPersistence()
    expect(await loadVaultCapPreference(persistence)).toBeUndefined()

    await saveVaultCapPreference(64 * 1024 * 1024, persistence)
    expect(await loadVaultCapPreference(persistence)).toBe(64 * 1024 * 1024)

    await saveVaultCapPreference(null, persistence)
    expect(persistence.values.get(VAULT_CAP_PREFERENCE_KEY)).toBe('unlimited')
    expect(await loadVaultCapPreference(persistence)).toBeNull()

    persistence.values.set(VAULT_CAP_PREFERENCE_KEY, 'not-a-number')
    expect(await loadVaultCapPreference(persistence)).toBeUndefined()
    persistence.values.set(VAULT_CAP_PREFERENCE_KEY, '-5')
    expect(await loadVaultCapPreference(persistence)).toBeUndefined()
  })

  test('defaults to stream and persists the vault policy explicitly', async () => {
    const persistence = new MemoryPersistence()
    expect(await loadVaultLoadPolicy(persistence)).toBe('stream')
    await saveVaultLoadPolicy('vault', persistence)
    expect(persistence.values.get(VAULT_LOAD_POLICY_KEY)).toBe('vault')
    expect(await loadVaultLoadPolicy(persistence)).toBe('vault')
    persistence.values.set(VAULT_LOAD_POLICY_KEY, 'unknown')
    expect(await loadVaultLoadPolicy(persistence)).toBe('stream')
  })
})

describe('vault settings controller', () => {
  test('snapshot applies the resolved cap and reports the vault cap in force', async () => {
    const { controller, vault, store, persistence } = makeController()
    await saveVaultCapPreference(512 * 1024 * 1024, persistence)
    await store.cache({ owner: 'photographer', slug: 'quiet-light' }, {
      manifest,
      settings: defaultGallerySettings(manifest),
    })

    const snapshot = await controller.snapshot()
    expect(snapshot.cap).toBe(512 * 1024 * 1024)
    expect(snapshot.preference).toBe(512 * 1024 * 1024)
    expect(snapshot.galleries).toHaveLength(1)
    expect(snapshot.usage.measuredBytes).toBeGreaterThan(0)
    // The stored device cap is applied on read: writes after this point evict
    // under 512 MiB, not the stale default.
    expect(vault.cap).toBe(512 * 1024 * 1024)
  })

  test('reopening Settings never clamps a large stored preference', async () => {
    const { controller, vault, persistence } = makeController()
    await saveVaultCapPreference(512 * 1024 * 1024, persistence)
    await controller.snapshot()
    expect((await controller.snapshot()).cap).toBe(512 * 1024 * 1024)
    expect(vault.cap).toBe(512 * 1024 * 1024)
  })

  test('selectCap persists the choice, applies it and evicts immediately', async () => {
    const { controller, vault, persistence } = makeController()
    const big = new TextEncoder().encode('x'.repeat(64))
    await vault.write('gallery-a', 'one', big)
    await vault.write('gallery-a', 'two', big)

    const before = (await vault.usage()).indexedBytes
    const result = await controller.selectCap(before - 1)

    expect(result.evictedBytes).toBeGreaterThan(0)
    expect((await vault.usage()).indexedBytes).toBeLessThanOrEqual(before - 1)
    expect(await loadVaultCapPreference(persistence)).toBe(before - 1)
    expect(vault.cap).toBe(before - 1)
  })

  test('unlimited persists without billing and invalid values cannot overwrite it', async () => {
    const { controller, vault, persistence } = makeController()
    await controller.selectCap(null)
    expect(vault.cap).toBeNull()
    await expect(controller.selectCap(-1)).rejects.toThrow()
    expect(await loadVaultCapPreference(persistence)).toBeNull()
  })

  test('purgeGallery and forgetEverything delegate to the store boundary', async () => {
    const { controller, store } = makeController()
    const selection = { owner: 'photographer', slug: 'quiet-light' }
    await store.cache(selection, { manifest, settings: defaultGallerySettings(manifest) })
    const [summary] = await store.listGalleries()
    expect(summary?.status).toBe('cached')

    await controller.purgeGallery(summary!.galleryId)
    expect(await store.listGalleries()).toEqual([])

    await store.cache(selection, { manifest, settings: defaultGallerySettings(manifest) })
    await controller.forgetEverything()
    expect(await store.listGalleries()).toEqual([])
  })

  test('applyVaultCap restores a large device choice without evicting', async () => {
    const vault = makeVault()
    const big = new TextEncoder().encode('x'.repeat(64))
    await vault.write('gallery-a', 'one', big)
    const before = (await vault.usage()).indexedBytes

    const applied = applyVaultCap(vault, 1024 * 1024 * 1024)
    expect(applied).toBe(1024 * 1024 * 1024)
    expect((await vault.usage()).indexedBytes).toBe(before)
  })
})


test('gallery load override defaults off, migrates legacy flags, and stays isolated by owner and gallery', async () => {
  const persistence = new MemoryPersistence()
  expect(await loadGalleryStreamOnly(persistence)).toEqual({})
  const key = galleryPolicyKey('one', 'album')
  await saveGalleryStreamOnly({ [key]: 'vault' }, persistence)
  const policies = await loadGalleryStreamOnly(persistence)
  expect(policies[key]).toBe('vault')
  expect(policies[galleryPolicyKey('two', 'album')]).toBeUndefined()
  expect(policies[galleryPolicyKey('one', 'other')]).toBeUndefined()
  // The map used to store bare stream-only flags: `true` migrates to the
  // 'stream' override it always meant; `false` was "not opted out" and drops.
  const optedOut = galleryPolicyKey('one', 'skip')
  await persistence.set(GALLERY_STREAM_ONLY_KEY, JSON.stringify({ [key]: true, [optedOut]: false }))
  const migrated = await loadGalleryStreamOnly(persistence)
  expect(migrated[key]).toBe('stream')
  expect(migrated[optedOut]).toBeUndefined()
})
