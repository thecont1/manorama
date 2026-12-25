import { Preferences } from '@capacitor/preferences'
import type { OfflineGallerySummary, OfflineGalleryStore } from './offline-gallery'
import { DEFAULT_VAULT_CAP_BYTES, type EncryptedVault, type VaultUsage } from './vault'

export const VAULT_CAP_PREFERENCE_KEY = 'manorama.vault.cap'
export const VAULT_LOAD_POLICY_KEY = 'manorama.vault.load-policy'
/** Whether newly opened online galleries are downloaded into the encrypted
 * vault or left as cloud URLs that the viewer loads on demand. */
export type VaultLoadPolicy = 'vault' | 'stream'
/** Stream is the honest default: bytes only enter the vault when the owner
 *  expressly asks — the policy toggle here, or a gallery's Keep-a-copy
 *  switch. */
export const DEFAULT_VAULT_LOAD_POLICY: VaultLoadPolicy = 'stream'
const UNLIMITED_VALUE = 'unlimited'

/** The user's stored choice: a positive byte cap, or `null` for unlimited. */
export type VaultCapPreference = number | null

/** On-device preferences seam. The cap is not a secret — it lives in ordinary
 *  app preferences, never in the vault and never on the server. */
export interface VaultCapPersistence {
  get(key: string): Promise<string | null>
  set(key: string, value: string): Promise<void>
}

export const preferencesPersistence: VaultCapPersistence = {
  async get(key) {
    return (await Preferences.get({ key })).value
  },
  async set(key, value) {
    await Preferences.set({ key, value })
  },
}

/** `undefined` means "no valid stored choice" — corrupt values fall back to the
 *  default rather than being trusted or crashing settings. */
const parseCapPreference = (raw: string | null): VaultCapPreference | undefined => {
  if (raw === null) return undefined
  if (raw === UNLIMITED_VALUE) return null
  const value = Number(raw)
  return Number.isSafeInteger(value) && value > 0 ? value : undefined
}

export const loadVaultCapPreference = async (
  persistence: VaultCapPersistence = preferencesPersistence,
): Promise<VaultCapPreference | undefined> => parseCapPreference(await persistence.get(VAULT_CAP_PREFERENCE_KEY))

export const saveVaultCapPreference = async (
  preference: VaultCapPreference,
  persistence: VaultCapPersistence = preferencesPersistence,
): Promise<void> =>
  persistence.set(VAULT_CAP_PREFERENCE_KEY, preference === null ? UNLIMITED_VALUE : String(preference))

export const loadVaultLoadPolicy = async (
  persistence: VaultCapPersistence = preferencesPersistence,
): Promise<VaultLoadPolicy> => {
  const raw = await persistence.get(VAULT_LOAD_POLICY_KEY)
  return raw === 'stream' || raw === 'vault' ? raw : DEFAULT_VAULT_LOAD_POLICY
}

export const saveVaultLoadPolicy = async (
  policy: VaultLoadPolicy,
  persistence: VaultCapPersistence = preferencesPersistence,
): Promise<void> => persistence.set(VAULT_LOAD_POLICY_KEY, policy)

/** A device preference, never a subscription entitlement. Only a missing
 *  preference uses the default; null deliberately means unlimited. */
export const resolveVaultCap = (preference: VaultCapPreference | undefined): number | null =>
  preference === undefined ? DEFAULT_VAULT_CAP_BYTES : preference

export type VaultSettingsSnapshot = {
  /** The cap currently applied to the vault. */
  cap: number | null
  /** The user's stored choice (undefined = default). */
  preference: VaultCapPreference | undefined
  usage: VaultUsage
  galleries: OfflineGallerySummary[]
}

export interface VaultSettingsController {
  snapshot(): Promise<VaultSettingsSnapshot>
  /** Persist the choice and apply it. Lowering the cap evicts immediately —
    the control explains that offline copies may be removed. */
  selectCap(preference: VaultCapPreference): Promise<{ evictedBytes: number }>
  purgeGallery(galleryId: string): Promise<void>
  /** Cryptographic erasure of every cached gallery. Preferences and all
   *  non-vault credentials are deliberately left alone. */
  forgetEverything(): Promise<void>
}

export const createVaultSettingsController = (options: {
  vault: Pick<EncryptedVault, 'usage' | 'setCap' | 'evictToCap' | 'cap'>
  store: Pick<OfflineGalleryStore, 'listGalleries' | 'purgeGallery' | 'purgeAll'>
  persistence?: VaultCapPersistence
}): VaultSettingsController => {
  const persistence = options.persistence ?? preferencesPersistence
  return {
    async snapshot() {
      const preference = await loadVaultCapPreference(persistence)
      applyVaultCap(options.vault, preference)
      const [usage, galleries] = await Promise.all([options.vault.usage(), options.store.listGalleries()])
      return { cap: options.vault.cap, preference, usage, galleries }
    },
    async selectCap(preference) {
      if (preference !== null && (!Number.isSafeInteger(preference) || preference <= 0)) throw new Error('Invalid vault size cap')
      await saveVaultCapPreference(preference, persistence)
      options.vault.setCap(resolveVaultCap(preference))
      const { removedBytes } = await options.vault.evictToCap()
      return { evictedBytes: removedBytes }
    },
    async purgeGallery(galleryId) {
      await options.store.purgeGallery(galleryId)
    },
    async forgetEverything() {
      await options.store.purgeAll()
    },
  }
}

/** Startup applies the local preference without evicting any content. */
export const applyVaultCap = (
  vault: Pick<EncryptedVault, 'setCap'>,
  preference: VaultCapPreference | undefined,
): number | null => {
  const cap = resolveVaultCap(preference)
  vault.setCap(cap)
  return cap
}

/** A load override belongs to this gallery on this device, not to the
 *  account: 'stream' cancels a default that would save, 'vault' saves where
 *  the default would stream. Either way it never deletes a copy already in
 *  the vault. */
export type GalleryLoadOverride = VaultLoadPolicy
export const GALLERY_STREAM_ONLY_KEY = 'manorama.vault.stream-only-galleries'
export const galleryPolicyKey = (owner: string, slug: string) => JSON.stringify([owner, slug])
export const loadGalleryStreamOnly = async (persistence: VaultCapPersistence = preferencesPersistence): Promise<Record<string, GalleryLoadOverride>> => {
  try {
    const parsed: unknown = JSON.parse(await persistence.get(GALLERY_STREAM_ONLY_KEY) ?? '{}')
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    // The map used to store bare stream-only flags: `true` migrates to the
    // 'stream' override it always meant; `false` was "not opted out", which
    // is the same as an absent key under overrides and drops out.
    return Object.fromEntries(Object.entries(parsed).flatMap(([key, value]) =>
      value === 'vault' || value === 'stream' ? [[key, value]]
        : value === true ? [[key, 'stream' as const]]
        : []))
  } catch { return {} }
}
export const saveGalleryStreamOnly = async (policies: Record<string, GalleryLoadOverride>, persistence: VaultCapPersistence = preferencesPersistence) =>
  persistence.set(GALLERY_STREAM_ONLY_KEY, JSON.stringify(policies))
