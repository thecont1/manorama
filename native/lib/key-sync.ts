import { encryptedSourceFromUnlockInput, isEncryptedSourceUrl, keylessSourceUrl } from '../../packages/core/encrypted-source'
import {
  cachedVaultKey, cacheVaultKey, clearCachedVaultKey, configureKeyVault, ensureVaultKey, fetchGalleryKey,
  fetchVaultRecord, openVault, putGalleryKey, unwrapSourceForVault, wrapSourceForVault,
} from '../../app/lib/key-vault'
import { bearerHeaders, normalizeApiBase } from './api'
import { nativeGalleryKeyStore, secureNativeKeyStorage, type NativeGalleryKeyStore, type NativeKeyStorage } from './gallery-key-store'

/**
 * Unlocking encrypted galleries on a device, and keeping them unlocked
 * everywhere.
 *
 * A gallery's key is its complete source link. It lives in this device's
 * secure store and nowhere else in the clear. The owner's zero-knowledge key
 * vault (app/lib/key-vault) lets every device reach those keys without the
 * server ever holding one: each link is wrapped under a per-account vault key,
 * and that key is wrapped under the owner's sync passphrase.
 *
 * On a device the passphrase is entered once. The vault key then rests in the
 * same secure store as the gallery keys themselves — no wider custody than
 * the keys it can unwrap — so from then on every synced gallery unlocks
 * here without a prompt, and every gallery unlocked or created here is
 * shared with the owner's other devices. Sign-out and account deletion erase
 * it along with the gallery keys.
 */

const VAULT_KEY_SLOT = 'manorama.vault-key.v1'
const SHARED_FLAGS = 'manorama.key-shared.v1'
const OFFER_DISMISSED = 'manorama.key-sync-offer-dismissed.v1'

/** A new sync passphrase follows the same floor as every other secret the
 *  owner chooses in the app. */
export const SYNC_PASSPHRASE_MIN_LENGTH = 6

export type KeySyncGallery = {
  id?: string
  slug: string
  sourceUrl?: string | null
  readOnly?: boolean
}

/** Custody is injectable so the sync rules can be proven without a device. */
export type KeyCustody = Pick<NativeGalleryKeyStore, 'get' | 'put'>
let custody: () => KeyCustody = nativeGalleryKeyStore
/** Point key sync at a shell's key custody; the phone keeps the default. */
export const configureKeyCustody = (store: () => KeyCustody): void => { custody = store }
type EncryptedOpener = (sourceUrl: string) => Promise<{ sourceUrl: string; dispose(): void }>

export class NoKeyVaultError extends Error {
  constructor() { super('Your account has no sync passphrase yet. Paste the gallery’s full link instead.'); this.name = 'NoKeyVaultError' }
}
export class WrongPassphraseError extends Error {
  constructor() { super('That passphrase did not unlock your galleries.'); this.name = 'WrongPassphraseError' }
}
export class UnlockLinkError extends Error {
  constructor(message: string) { super(message); this.name = 'UnlockLinkError' }
}

export const installNativeKeyVault = (apiBase: string, storage: NativeKeyStorage = secureNativeKeyStorage): void => {
  const base = normalizeApiBase(apiBase)
  configureKeyVault({
    slot: {
      read: () => storage.getItem(VAULT_KEY_SLOT),
      write: (value) => storage.setItem(VAULT_KEY_SLOT, value),
      clear: () => storage.removeItem(VAULT_KEY_SLOT),
    },
    request: async (path, init) => fetch(`${base}${path}`, {
      ...init,
      headers: { ...(init?.headers as Record<string, string> | undefined), ...(await bearerHeaders()) },
    }),
  })
}

// --- Change notice: covers and the locked set re-read custody on it. ---

const listeners = new Set<() => void>()
let epoch = 0
export const galleryKeyEpoch = (): number => epoch
export const subscribeGalleryKeys = (listener: () => void): (() => void) => {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
/** Test seam: drop subscribers a torn-down mount left behind. Production
 *  never calls this. */
export const resetGalleryKeySubscribers = (): void => { listeners.clear() }
export const galleryKeysChanged = (): void => {
  epoch += 1
  for (const listener of [...listeners]) listener()
}

// --- Flags that are not key material: which ids this device already shared,
// and whether the owner declined the sync offer. ---

const readFlags = (): Set<string> => {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(SHARED_FLAGS) ?? '[]')
    return new Set(Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [])
  } catch { return new Set() }
}
const writeFlags = (flags: Set<string>) => {
  try { localStorage.setItem(SHARED_FLAGS, JSON.stringify([...flags])) } catch { /* storage unavailable */ }
}
export const keySyncOfferDismissed = (): boolean => {
  try { return localStorage.getItem(OFFER_DISMISSED) === '1' } catch { return false }
}
export const dismissKeySyncOffer = (): void => {
  try { localStorage.setItem(OFFER_DISMISSED, '1') } catch { /* storage unavailable */ }
}

const encryptedGalleries = (galleries: readonly KeySyncGallery[]) =>
  galleries.filter((gallery): gallery is KeySyncGallery & { id: string; sourceUrl: string } =>
    Boolean(gallery.id && gallery.sourceUrl && isEncryptedSourceUrl(gallery.sourceUrl)))

const sameAlbum = (keyed: string, expected: string): boolean => {
  try { return keylessSourceUrl(keyed) === keylessSourceUrl(expected) } catch { return false }
}

/** The encrypted galleries this device cannot open yet. */
export const lockedGalleryIds = async (galleries: readonly KeySyncGallery[], store: KeyCustody = custody()): Promise<Set<string>> => {
  const locked = new Set<string>()
  for (const gallery of encryptedGalleries(galleries)) {
    // A store that cannot be read is not a missing key: the tile keeps
    // opening, and the open itself reports what custody says then.
    try { if (!(await store.get(gallery.id))) locked.add(gallery.id) } catch { /* unreadable, not locked */ }
  }
  return locked
}

export type KeySyncResult = { unlocked: number; shared: number }

/** Bring this device and the vault into agreement, both ways: a key the
 *  vault holds and this device lacks is unwrapped into the secure store; a
 *  key this device holds and the vault lacks is wrapped and shared. One
 *  gallery failing never stops the rest. */
export const syncGalleryKeys = async (galleries: readonly KeySyncGallery[], vaultKey: CryptoKey, store: KeyCustody = custody()): Promise<KeySyncResult> => {
  const shared = readFlags()
  const result: KeySyncResult = { unlocked: 0, shared: 0 }
  for (const gallery of encryptedGalleries(galleries)) {
    try {
      const held = await store.get(gallery.id)
      if (!held) {
        const escrowed = await fetchGalleryKey(gallery.slug)
        if (!escrowed) continue
        const source = await unwrapSourceForVault(vaultKey, escrowed.wrapped, gallery.id)
        // A record copied onto another gallery's row can still unwrap; only
        // the album identity tells it from the real one. Custody follows
        // that check, never precedes it.
        if (!sameAlbum(source, gallery.sourceUrl)) continue
        await store.put(gallery.id, source)
        shared.add(gallery.id)
        result.unlocked += 1
      } else if (!shared.has(gallery.id) && !gallery.readOnly) {
        const escrowed = await fetchGalleryKey(gallery.slug)
        if (!escrowed) {
          const outcome = await putGalleryKey(gallery.slug, await wrapSourceForVault(vaultKey, held, gallery.id), null)
          if (outcome === 'stored') result.shared += 1
        }
        // Stored now, or a sibling device got there first: either way the
        // vault holds this gallery and there is nothing more to ask.
        shared.add(gallery.id)
      }
    } catch {
      // Left for the next pass.
    }
  }
  writeFlags(shared)
  if (result.unlocked) galleryKeysChanged()
  return result
}

/** The quiet pass: only a device that already holds the vault key syncs. */
export const syncGalleryKeysIfEnrolled = async (galleries: readonly KeySyncGallery[], store: KeyCustody = custody()): Promise<KeySyncResult | null> => {
  if (!encryptedGalleries(galleries).length) return null
  const vaultKey = await cachedVaultKey()
  return vaultKey ? syncGalleryKeys(galleries, vaultKey, store) : null
}

export const isKeySyncEnrolled = async (): Promise<boolean> => Boolean(await cachedVaultKey())

export type UnlockHints = { vaultExists: boolean; synced: ReadonlySet<string> }
export const NO_UNLOCK_HINTS: UnlockHints = { vaultExists: false, synced: new Set() }

/** What the unlock sheet should ask for, read ahead of the tap so the sheet
 *  opens already knowing: whether the account has a sync passphrase, and
 *  which locked galleries it can unlock. A failed read answers "none" —
 *  the pasted link works without the vault. */
export const unlockHints = async (locked: readonly KeySyncGallery[]): Promise<UnlockHints> => {
  try {
    if (!(await fetchVaultRecord())) return NO_UNLOCK_HINTS
    const synced = new Set<string>()
    await Promise.all(encryptedGalleries(locked).map(async (gallery) => {
      if (await fetchGalleryKey(gallery.slug).catch(() => null)) synced.add(gallery.id)
    }))
    return { vaultExists: true, synced }
  } catch {
    return NO_UNLOCK_HINTS
  }
}

/** Whether the account has a sync passphrase, read now. `null` is a failed
 *  read: never taken for "none", which would invite creating a second vault. */
export const keyVaultExists = async (): Promise<boolean | null> => {
  try { return Boolean(await fetchVaultRecord()) } catch { return null }
}

/** One passphrase entry: opens the account's vault, keeps its key on this
 *  device and unlocks every synced gallery at once. */
export const unlockWithPassphrase = async (passphrase: string, galleries: readonly KeySyncGallery[], store: KeyCustody = custody()): Promise<KeySyncResult> => {
  const record = await fetchVaultRecord()
  if (!record) throw new NoKeyVaultError()
  let vaultKey: CryptoKey
  try {
    vaultKey = await openVault(passphrase, record.record)
  } catch {
    throw new WrongPassphraseError()
  }
  await cacheVaultKey(vaultKey)
  return syncGalleryKeys(galleries, vaultKey, store)
}

/** Turn sync on from a device that holds keys: opens the vault, or creates
 *  it when the account has none, then shares what this device holds. */
export const turnOnKeySync = async (passphrase: string, galleries: readonly KeySyncGallery[], store: KeyCustody = custody()): Promise<KeySyncResult> => {
  const existing = await fetchVaultRecord()
  if (!existing && passphrase.length < SYNC_PASSPHRASE_MIN_LENGTH) {
    throw new UnlockLinkError(`Use at least ${SYNC_PASSPHRASE_MIN_LENGTH} characters.`)
  }
  let vaultKey: CryptoKey
  try {
    vaultKey = await ensureVaultKey(passphrase)
  } catch (error) {
    if (existing) throw new WrongPassphraseError()
    throw error
  }
  return syncGalleryKeys(galleries, vaultKey, store)
}

/** Unlock one gallery from its pasted link. The link must name this
 *  gallery's album and must actually open it before it enters custody. */
export const unlockWithLink = async (
  gallery: KeySyncGallery,
  input: string,
  store: KeyCustody = custody(),
  open?: EncryptedOpener,
): Promise<void> => {
  if (!gallery.id || !gallery.sourceUrl) throw new UnlockLinkError('This gallery cannot be unlocked on this device.')
  const source = encryptedSourceFromUnlockInput(input)
  if (!source) throw new UnlockLinkError('That is not the full link. It needs the key that follows the # mark.')
  if (!sameAlbum(source, gallery.sourceUrl)) throw new UnlockLinkError('That link opens a different album than this gallery.')
  const opener: EncryptedOpener = open ?? (await import('../../app/lib/encrypted-client')).openEncryptedSource
  let session: Awaited<ReturnType<EncryptedOpener>>
  try {
    session = await opener(source)
  } catch {
    throw new UnlockLinkError(navigator.onLine === false
      ? 'Connect to the internet to unlock this gallery.'
      : 'That link did not open the album. Check that it is complete.')
  }
  try {
    if (!sameAlbum(source, session.sourceUrl)) throw new UnlockLinkError('That link opens a different album than this gallery.')
  } finally {
    session.dispose()
  }
  await store.put(gallery.id, source)
  galleryKeysChanged()
}

/** Sign-out and account deletion: the vault key and this device's sync
 *  notes go with the gallery keys. */
export const clearKeySync = async (): Promise<void> => {
  await clearCachedVaultKey()
  try {
    localStorage.removeItem(SHARED_FLAGS)
    localStorage.removeItem(OFFER_DISMISSED)
  } catch { /* storage unavailable */ }
  galleryKeysChanged()
}
