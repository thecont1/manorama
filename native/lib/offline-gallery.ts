import type { GalleryImage, GalleryManifest, GalleryMediaItem, ImageVariant, VideoItem } from '../../app/lib/imagesource'
import { isVideoItem } from '../../app/lib/imagesource'
import type { GallerySettings } from '../../app/lib/gallery-settings'
import { NativeGalleryHttpError, type NativeGalleryResponse } from './api'
import type { VaultLoadPolicy } from './vault-settings'
import { coverSourceEntryId, thumbnailEntryId, videoEntryId } from './thumbs'
import { localComputeEntryId } from './local-compute'
import type { EncryptedVault, VaultEpoch } from './vault'
import { isLibraryScope, isRollScope, productionVault, VaultEntryTooLargeError, VaultStaleWriteError } from './vault'
import { EncryptedMediaResolver, type EncryptedClientSession } from '../../app/lib/encrypted-resolver'
import { EncryptedSourceLockedError, EncryptedSourceMismatchError, persistEncryptedSourceForSelection } from './encrypted-gallery'
import { nativeGalleryKeyStore } from './gallery-key-store'
import type { CacheFillItem } from './cache-fill'
import { cacheFillRegistry } from './cache-fill'
import { isEncryptedSourceUrl, keylessSourceUrl, manifestIsEncryptedSource, type MediaReference } from '../../packages/core/encrypted-source'

const METADATA_VERSION = 1
export const METADATA_ENTRY_ID = 'offline-gallery:metadata:v1'
/** Marks a vault scope that holds Library covers but no committed gallery —
 *  its presence distinguishes a cover cache from a corrupt kept gallery. */
const COVER_ENTRY_ID = 'offline-gallery:cover:v1'
const encoder = new TextEncoder()
const decoder = new TextDecoder()

export type GallerySelection = { owner: string; slug: string; galleryId?: string; sourceUrl?: string }
export type OfflineCacheResult =
  | { status: 'complete'; images: number }
  | { status: 'skipped-encrypted'; images: 0 }
  | { status: 'over-cap'; images: number }

export type OfflineCacheProgress = { completed: number; total: number }

/** Per-item fill descriptor, emitted right after each successful vault write
 *  so Library rail cells can trade a provider preview for saved bytes as they
 *  land rather than waiting for the whole gallery to commit. */
export type OfflineCacheItemReady = CacheFillItem

export type OfflineCacheInspection =
  | { status: 'complete'; images: number }
  | { status: 'missing' | 'incomplete' | 'corrupt'; images: 0 }

/** Custody evidence for one committed Vault copy. Unlike `inspect`, this is
 *  purely descriptive: it never repairs or reorders the Vault, and a copy
 *  whose manifest carries owner-hidden items still describes that custody.
 *  `corrupt` names an unreadable or identity-mismatched commit record;
 *  `incomplete` names a readable commit whose media entries are absent. */
export type OfflineCopyInspection =
  | { status: 'missing' | 'corrupt' | 'incomplete' }
  | {
    status: 'complete'
    owner: string
    slug: string
    galleryId: string
    manifest: GalleryManifest
    settings: GallerySettings
    /** The verified association the copy was committed with — the only
     *  identity ownership evidence may key on. Absent on copies cached
     *  before the caller supplied one; those copies cannot prove custody. */
    association?: OfflineSourceAssociation
    sourceDigest?: string
  }

/** Kept separate from `OfflineGalleryStore`: that interface is implemented
 *  by several test doubles which only need the viewing/cache surface, while
 *  ownership evidence needs the concrete non-mutating custody probe. */
export interface OfflineCopyInspector {
  inspectCopy(selection: GallerySelection): Promise<OfflineCopyInspection>
}

export type OfflineGalleryLease = NativeGalleryResponse & {
  source: 'offline'
  /** The committed manifest verbatim — provider refs intact, before the
   *  lease rewrote every src to a decrypted object URL. A revalidator diffs
   *  it against the fresh network manifest to tell a real change from a
   *  same-bytes re-open. */
  committedManifest: GalleryManifest
  /** The vault-backed media resolver — media materializes inside the
   *  viewer's preload window instead of the whole gallery decrypting at
   *  open. Dispose with the lease: it revokes every minted object URL. */
  encryptedResolver?: EncryptedMediaResolver
  dispose(): void
}

/** What the settings/catalog surfaces may know about a cached gallery:
 *  identity from the vault, title and counts from decrypted metadata. */
export type OfflineGallerySummary =
  | { status: 'cached'; galleryId: string; owner: string; slug: string; title: string; images: number }
  | { status: 'corrupt'; galleryId: string }

/** A frame-level catalog entry for the global grid: honest dimensions and alt
 *  from the manifest, vault addressing from the cached-image record. No object
 *  URLs are minted here — the grid materializes them lazily per visible cell. */
export type OfflineGridFrame = {
  id: string
  entryId: string
  mimeType: string
  /** From the manifest item's `type`, never the cached mimeType — the still
   *  a video caches under is image/jpeg and would miscount as a photo. */
  video: boolean
  width: number
  height: number
  alt: string
  index: number
}

export type OfflineGridGallery = {
  galleryId: string
  owner: string
  slug: string
  title: string
  frames: OfflineGridFrame[]
}

export interface OfflineGalleryStore {
  cache(selection: GallerySelection, gallery: NativeGalleryResponse, signal?: AbortSignal, onProgress?: (progress: OfflineCacheProgress) => void, onItemReady?: (item: OfflineCacheItemReady) => void, encryptedSession?: EncryptedClientSession): Promise<OfflineCacheResult>
  inspect(selection: GallerySelection): Promise<OfflineCacheInspection>
  open(selection: GallerySelection, options?: { readOnly?: boolean; expectedSourceDigest?: string }): Promise<OfflineGalleryLease | undefined>
  invalidate(selection: GallerySelection): Promise<void>
  /** Every gallery the vault knows about, including ones whose metadata is
   *  missing or unreadable — those are listed as corrupt so they stay purgeable. */
  listGalleries(): Promise<OfflineGallerySummary[]>
  /** Frame catalog for one cached gallery; undefined when its metadata is
   *  missing, corrupt, or still in flight (cache fills write metadata last). */
  gridGallery(galleryId: string): Promise<OfflineGridGallery | undefined>
  /** Frame catalogs for every readable cached gallery; corrupt entries are
   *  skipped rather than listed because their frames cannot be addressed. */
  listGridGalleries(): Promise<OfflineGridGallery[]>
  /** Decrypted thumbnail bytes for one frame. Reads do not touch the LRU:
   *  scanning the grid visits every gallery, and counting that as use would
   *  flush the eviction signal a purge-cap decision relies on. */
  readThumbnail(galleryId: string, entryId: string, options?: { readOnly?: boolean }): Promise<Uint8Array | undefined>
  /** Vault a Library cover/preview under a `cover:` entry when one remote
   *  fetch can buy every later visit an offline render. Opportunistic:
   *  skipped silently when the entry exists, the vault has no headroom, or
   *  the remote cannot be read — the cell's remote preview carries on. */
  ensureCover(options: { galleryId: string; entryId: string; remote?: string; mimeType: string; itemId?: string; identity?: string; signal?: AbortSignal }): Promise<void>
  /** The same bargain for bytes already in hand — an encrypted rendition a
   *  cell resolved and painted. Without it, encrypted-source covers pay the
   *  network+decrypt materialize on every session. */
  ensureCoverBytes?(options: { galleryId: string; entryId: string; load: () => Promise<Uint8Array | null>; mimeType: string; itemId?: string; identity?: string; signal?: AbortSignal }): Promise<void>
  /** Purge one gallery by vault identity and release its live object URLs. */
  purgeGallery(galleryId: string): Promise<void>
  /** Cryptographic erasure of every cached gallery and every live object URL. */
  purgeAll(): Promise<void>
}

export type OfflineFetchResponse = Pick<Response, 'ok' | 'status' | 'headers' | 'arrayBuffer' | 'body'>
export type OfflineImageFetch = (input: string, init?: RequestInit) => Promise<OfflineFetchResponse>
export interface OfflineObjectUrlProvider {
  /** Implementations must snapshot bytes before returning; the store wipes them immediately. */
  create(bytes: Uint8Array, mimeType: string): string
  revoke(url: string): void
}

type OfflineVault = Pick<EncryptedVault, 'read' | 'write' | 'remove' | 'clearGallery' | 'clear' | 'epoch' | 'listGalleryIds' | 'touch' | 'cap' | 'usage'>

/** The overhead write() adds to every entry — record header, nonce and GCM
 *  tag (HEADER_BYTES + NONCE_BYTES + TAG_BYTES in vault.ts). A body that
 *  would pack over the cap is rejected before it is fully buffered. */
const VAULT_RECORD_OVERHEAD_BYTES = 40

/** The plaintext ceiling a single vault entry accepts. A null cap means the
 *  vault is unbounded and so is the body. */
const vaultEntryPlaintextLimit = (vault: OfflineVault): number | null =>
  vault.cap === null ? null : Math.max(0, vault.cap - VAULT_RECORD_OVERHEAD_BYTES)
/** One record per manifest item, index-aligned with `manifest.images` —
 *  `gridGallery` zips them positionally. `entryId` always holds the still
 *  bytes (the image itself, or a video's poster); `videoEntryId` appears
 *  only on video items and holds the MP4. */
type CachedImage = { id: string; entryId: string; mimeType: string; videoEntryId?: string; videoMimeType?: string }
type OfflineMetadata = {
  version: typeof METADATA_VERSION
  owner: string
  slug: string
  manifest: GalleryManifest
  settings: GallerySettings
  images: CachedImage[]
  /** Verified ownership association, present only on copies committed by a
   *  caller that supplied the stable id and source. Security-critical
   *  encrypted metadata — ownership digests derive from it alone. */
  association?: OfflineSourceAssociation
}

type MetadataRead =
  | { status: 'ready'; value: OfflineMetadata }
  | { status: 'missing' | 'corrupt' }

const defaultFetch: OfflineImageFetch = (input, init) => fetch(input, init)

const normalizedSelection = (selection: GallerySelection): GallerySelection => ({
  owner: selection.owner.trim(),
  slug: selection.slug.trim(),
  ...(selection.galleryId ? { galleryId: selection.galleryId } : {}),
  ...(selection.sourceUrl ? { sourceUrl: selection.sourceUrl } : {}),
})

const requireSelection = (selection: GallerySelection): GallerySelection => {
  const normalized = normalizedSelection(selection)
  if (!normalized.owner || !normalized.slug) throw new Error('Offline gallery identity is incomplete')
  return normalized
}

/** The vault index sees only this digest; owner and slug remain inside encrypted metadata. */
export const offlineGalleryId = async (selection: GallerySelection): Promise<string> => {
  const { owner, slug } = requireSelection(selection)
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(`${owner}\u0000${slug}`)))
  return `offline-gallery:v1:${[...digest].map((byte) => byte.toString(16).padStart(2, '0')).join('')}`
}

/** The verified ownership association persisted inside encrypted Vault
 *  metadata: the server's immutable gallery id plus the provider source it
 *  was published from. The public manifest endpoint supplies neither for
 *  ordinary providers, so these fields come from the caller-verified
 *  selection at cache-commit time — never from the fetched manifest, which
 *  is display data a relinked or re-shared source could rewrite. */
export type OfflineSourceAssociation = { id: string; sourceUrl: string }

/** Derive the association encrypted metadata may carry. Both inputs are the
 *  verified values desktop callers already pass in `GallerySelection`
 *  (`galleryId: gallery.id`, `sourceUrl: gallery.sourceUrl`). An encrypted
 *  provider URL is persisted keyless — its fragment is the gallery key and
 *  must never enter metadata, so a canonicalization failure omits the whole
 *  association rather than risking a secret. An ordinary provider URL is
 *  the exact trimmed verified string: fragments there are legitimate share
 *  content (iCloud tokens live in them), never to be stripped. When either
 *  input is absent the copy is simply under-associated — it can cache and
 *  open, but it can never prove ownership. */
export const offlineSourceAssociation = (id: string | undefined, sourceUrl: string | undefined): OfflineSourceAssociation | undefined => {
  if (typeof id !== 'string' || typeof sourceUrl !== 'string') return undefined
  const trimmedId = id.trim()
  const trimmedUrl = sourceUrl.trim()
  if (!trimmedId || !trimmedUrl) return undefined
  if (isEncryptedSourceUrl(trimmedUrl)) {
    try {
      return { id: trimmedId, sourceUrl: keylessSourceUrl(trimmedUrl) }
    } catch {
      return undefined
    }
  }
  return { id: trimmedId, sourceUrl: trimmedUrl }
}

/** Digest of the exact committed manifest and source association a scoped
 *  lease may be pinned to. The association is explicit — the committed
 *  manifest's own id/sourceUrl fields are never consulted, because the
 *  manifest is fetched display data while the association is the verified
 *  custody fact encrypted metadata was committed with. */
export const offlineSourceDigest = async (manifest: GalleryManifest, association: OfflineSourceAssociation | undefined): Promise<string | undefined> => {
  if (!association) return undefined
  const { id, sourceUrl } = association
  if (typeof id !== 'string' || id.trim().length === 0 || typeof sourceUrl !== 'string' || sourceUrl.trim().length === 0) return undefined
  const input = encoder.encode(JSON.stringify([id, sourceUrl, manifest]))
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', input))
  return Array.from(hash, n => n.toString(16).padStart(2, '0')).join('')
}

export const openNativeEncryptedSession = async (selection: GallerySelection, compareWith?: string): Promise<EncryptedClientSession> => {
  const sourceUrl = selection.sourceUrl ?? (selection.galleryId ? await nativeGalleryKeyStore().get(selection.galleryId) : null)
  if (!sourceUrl) throw new EncryptedSourceLockedError()
  // A fragment that names a different album must never be adopted into this
  // gallery's custody — compare keyless identities before any decrypt or put.
  if (compareWith !== undefined && keylessSourceUrl(sourceUrl) !== keylessSourceUrl(compareWith)) {
    throw new EncryptedSourceMismatchError()
  }
  const { openEncryptedSource } = await import('../../app/lib/encrypted-client')
  const session = await openEncryptedSource(sourceUrl)
  // Only now adopt the key: custody requires both the fragment and the
  // published manifest agreeing on which source this gallery is.
  if (selection.sourceUrl && selection.galleryId) {
    await persistEncryptedSourceForSelection(selection.galleryId, selection.sourceUrl).catch(() => undefined)
  }
  return session
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)
const isStringRecord = (value: unknown): value is Record<string, string> =>
  isRecord(value) && Object.values(value).every((entry) => typeof entry === 'string')

const variantsValid = (value: Record<string, unknown>): boolean =>
  value.variants === undefined || (Array.isArray(value.variants) && value.variants.every((variant) =>
    isRecord(variant) && Number.isFinite(variant.width) && Number(variant.width) > 0 &&
    typeof variant.src === 'string' && typeof variant.format === 'string'))

const isStillItem = (value: unknown): value is GalleryImage => {
  if (!isRecord(value) || (value.type !== undefined && value.type !== 'image')) return false
  return variantsValid(value) && typeof value.id === 'string' && value.id.length > 0 &&
    typeof value.filename === 'string' && typeof value.src === 'string' &&
    Number.isFinite(value.width) && Number(value.width) > 0 &&
    Number.isFinite(value.height) && Number(value.height) > 0 &&
    typeof value.alt === 'string' && typeof value.c2pa === 'boolean' &&
    typeof value.placeholder === 'string'
}

const isVideoManifestItem = (value: unknown): value is VideoItem => {
  if (!isRecord(value) || value.type !== 'video') return false
  const poster = value.poster
  return variantsValid(value) && typeof value.id === 'string' && value.id.length > 0 &&
    typeof value.filename === 'string' && typeof value.src === 'string' &&
    value.mimeType === 'video/mp4' &&
    Number.isFinite(value.width) && Number(value.width) > 0 &&
    Number.isFinite(value.height) && Number(value.height) > 0 &&
    typeof value.alt === 'string' && value.c2pa === false &&
    typeof value.placeholder === 'string' &&
    isRecord(poster) && typeof poster.src === 'string' &&
    Number.isFinite(poster.width) && Number(poster.width) > 0 &&
    Number.isFinite(poster.height) && Number(poster.height) > 0
}

const isManifest = (value: unknown): value is GalleryManifest => {
  if (!isRecord(value) || typeof value.slug !== 'string' || typeof value.title !== 'string' ||
    typeof value.caption !== 'string' || typeof value.date !== 'string' || !Array.isArray(value.images) ||
    value.images.length === 0 || !value.images.every((item) => isStillItem(item) || isVideoManifestItem(item))) return false
  const ids = value.images.map((item) => item.id)
  return new Set(ids).size === ids.length
}

const isSettings = (value: unknown): value is GallerySettings => {
  if (!isRecord(value)) return false
  return typeof value.title === 'string' && typeof value.caption === 'string' &&
    typeof value.date === 'string' && typeof value.curtainKicker === 'string' &&
    typeof value.curtainPrompt === 'string' &&
    (value.defaultMode === 'strip' || value.defaultMode === 'vertical' || value.defaultMode === 'single') &&
    typeof value.defaultShowCaptions === 'boolean' && typeof value.defaultShowArrows === 'boolean' &&
    isStringRecord(value.imageCaptions) && isStringRecord(value.imageAlts)
}

/** The association is exactly two nonempty string fields or absent entirely.
 *  Anything in between — an extra key, an empty id, a missing source — is a
 *  corrupt commit record, never a quietly ignored ownership claim. */
const isAssociation = (value: unknown): value is OfflineSourceAssociation => {
  if (!isRecord(value)) return false
  const keys = Object.keys(value)
  return keys.length === 2 && keys.every((key) => key === 'id' || key === 'sourceUrl') &&
    typeof value.id === 'string' && value.id.trim().length > 0 &&
    typeof value.sourceUrl === 'string' && value.sourceUrl.trim().length > 0
}

/** Structural validation without a claimed identity: the catalog reads owner
 *  and slug out of the encrypted record rather than comparing against one. */
const isMetadataRecord = (value: unknown): value is OfflineMetadata => {
  if (!isRecord(value) || value.version !== METADATA_VERSION ||
    typeof value.owner !== 'string' || value.owner.length === 0 ||
    typeof value.slug !== 'string' || value.slug.length === 0) return false
  const manifest = value.manifest
  if (!isManifest(manifest) || !isSettings(value.settings) || !Array.isArray(value.images) ||
    value.images.length !== manifest.images.length) return false
  if (value.association !== undefined && !isAssociation(value.association)) return false
  return value.images.every((candidate, index) => {
    if (!isRecord(candidate)) return false
    const manifestImage = manifest.images[index]
    if (candidate.id !== manifestImage?.id || candidate.entryId !== thumbnailEntryId(manifestImage.id) ||
      typeof candidate.mimeType !== 'string' || candidate.mimeType.length === 0) return false
    if (isVideoItem(manifestImage)) {
      return candidate.videoEntryId === videoEntryId(manifestImage.id) &&
        typeof candidate.videoMimeType === 'string' && candidate.videoMimeType.length > 0
    }
    return candidate.videoEntryId === undefined && candidate.videoMimeType === undefined
  })
}

const isMetadata = (value: unknown, selection: GallerySelection): value is OfflineMetadata =>
  isMetadataRecord(value) && value.owner === selection.owner && value.slug === selection.slug

/** The vault stores the original bytes, never a rendition — the offline copy
 *  is the offline viewing experience, and a photography product does not
 *  promise thumbnail-quality frames. Variants exist for thumbs and rails;
 *  they are not what gets vaulted. */
export const offlineSourceFor = (image: GalleryImage): { src: string; format?: string } => ({ src: image.src })

const mimeFromFormat = (format?: string): string | undefined => {
  const normalized = format?.toLowerCase().replace(/^image\//, '')
  if (normalized === 'jpg' || normalized === 'jpeg') return 'image/jpeg'
  if (normalized === 'heic' || normalized === 'heif') return `image/${normalized}`
  if (normalized && ['png', 'webp', 'avif', 'gif'].includes(normalized)) return `image/${normalized}`
  return undefined
}

const mimeFromFilename = (filename: string): string | undefined => {
  const extension = filename.split('.').pop()?.toLowerCase()
  return mimeFromFormat(extension)
}

const responseMimeType = (response: OfflineFetchResponse, image: Pick<GalleryMediaItem, 'filename'>, format?: string): string => {
  const header = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
  if (header && !header.startsWith('image/') && header !== 'application/octet-stream') {
    throw new Error(`Offline image response was not an image (${header})`)
  }
  return header?.startsWith('image/') ? header : mimeFromFormat(format) ?? mimeFromFilename(image.filename) ?? 'application/octet-stream'
}

/** The video fetch's counterpart: the manifest already declares MP4, so an
 *  honest header is confirmed and anything else falls back to it. */
const videoMimeTypeOf = (response: OfflineFetchResponse, item: VideoItem): string => {
  const header = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
  if (header && !header.startsWith('video/') && header !== 'application/octet-stream') {
    throw new Error(`Offline video response was not a video (${header})`)
  }
  return header?.startsWith('video/') ? header : item.mimeType
}

/** What a fill compares against the committed manifest before reusing
 *  vaulted bytes: `contentVersion` for encrypted refs, the byte sources
 *  otherwise — a video only counts as unchanged when both its MP4 and its
 *  poster match. */
const srcIdentityOf = (item: GalleryMediaItem | undefined): string => {
  if (!item) return ''
  if (!isVideoItem(item) && item.media?.kind === 'encrypted' && typeof item.contentVersion === 'string') return `enc:${item.contentVersion}`
  if (isVideoItem(item)) return `video:${item.src}|poster:${item.poster.src}|v:${item.contentVersion ?? ''}`
  return item.src
}

const throwIfAborted = (signal?: AbortSignal): void => {
  if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError')
}

export class EncryptedOfflineGalleryStore implements OfflineGalleryStore, OfflineCopyInspector {
  get libraryVault() { return this.vault }
  private readonly vault: OfflineVault
  private readonly fetchImage: OfflineImageFetch
  private readonly openEncrypted?: (selection: GallerySelection) => Promise<EncryptedClientSession>
  /** Live media resolvers, by gallery. A confirmed purge disposes them —
   *  revoking every minted object URL — so "erased" never leaves a readable
   *  copy held by an open lease. */
  private readonly liveResolvers = new Map<string, Set<EncryptedMediaResolver>>()
  private readonly fillOwners = new Map<string, object>()
  /** Same-gallery fills are strictly ordered. The vault serializes individual
   *  operations, but a fill is a multi-step transaction: without this queue an
   *  older fill's rollback could run in the gap before a newer fill has even
   *  resolved the gallery id and claimed ownership. */
  private readonly fillSerials = new Map<string, Promise<void>>()
  /** Cover fills join in flight and attempt once per entry per session — a
   *  dead remote or a full vault is answered by the preview, not retries. */
  private readonly coverFills = new Map<string, Promise<void>>()
  /** One attempt per session per entry-and-identity — but keyed so a NEW
   *  identity is always a new attempt, and an identity reverted after an
   *  intervening change is one too. A plain set of composite keys strands
   *  the revert: first content writes, a change overwrites it, and the
   *  reverted write — whose key the set already holds — never runs, so
   *  the entry serves the intervening content for the rest of the
   *  session. The map remembers only the latest identity attempted per
   *  entry; anything different from exactly that proceeds. */
  private readonly coverAttempts = new Map<string, string>()
  /** Bytes reserved by in-flight cover writes — priced into every later
   *  cap check so concurrent fills cannot overdraw the vault together. */
  private coverReservedBytes = 0

  constructor(options: {
    vault: OfflineVault
    fetchImage?: OfflineImageFetch
    openEncryptedSession?: (selection: GallerySelection) => Promise<EncryptedClientSession>
  }) {
    this.vault = options.vault
    this.fetchImage = options.fetchImage ?? defaultFetch
    this.openEncrypted = options.openEncryptedSession
  }

  private async openEncryptedSession(selection: GallerySelection): Promise<EncryptedClientSession> {
    if (this.openEncrypted) return this.openEncrypted(selection)
    return openNativeEncryptedSession(selection)
  }

  private trackResolver(galleryId: string, resolver: EncryptedMediaResolver): void {
    let resolvers = this.liveResolvers.get(galleryId)
    if (!resolvers) this.liveResolvers.set(galleryId, (resolvers = new Set()))
    resolvers.add(resolver)
  }

  private untrackResolver(galleryId: string, resolver: EncryptedMediaResolver): void {
    const resolvers = this.liveResolvers.get(galleryId)
    if (!resolvers) return
    resolvers.delete(resolver)
    if (resolvers.size === 0) this.liveResolvers.delete(galleryId)
  }

  private releaseResolvers(galleryId?: string): void {
    const release = (resolvers: Set<EncryptedMediaResolver>) => { for (const resolver of [...resolvers]) resolver.dispose() }
    if (galleryId === undefined) {
      for (const resolvers of this.liveResolvers.values()) release(resolvers)
      this.liveResolvers.clear()
      return
    }
    const resolvers = this.liveResolvers.get(galleryId)
    if (resolvers) {
      release(resolvers)
      this.liveResolvers.delete(galleryId)
    }
  }

  private async readMetadata(selection: GallerySelection, galleryId: string, touch = true, readOnly = false): Promise<MetadataRead> {
    const bytes = await this.vault.read(galleryId, METADATA_ENTRY_ID, readOnly ? { readOnly } : { touch })
    if (!bytes) return { status: 'missing' }
    try {
      const value: unknown = JSON.parse(decoder.decode(bytes))
      if (isMetadata(value, selection)) return { status: 'ready', value }
      if (!readOnly) await this.vault.remove(galleryId, METADATA_ENTRY_ID)
      return { status: 'corrupt' }
    } catch {
      if (!readOnly) await this.vault.remove(galleryId, METADATA_ENTRY_ID)
      return { status: 'corrupt' }
    } finally {
      bytes.fill(0)
    }
  }

  /** Catalog read: no identity claim, no LRU touch, and no cleanup side
   *  effects — a corrupt record is reported, not silently deleted. */
  private async readMetadataById(galleryId: string): Promise<MetadataRead> {
    const bytes = await this.vault.read(galleryId, METADATA_ENTRY_ID, { touch: false })
    if (!bytes) return { status: 'missing' }
    try {
      const value: unknown = JSON.parse(decoder.decode(bytes))
      return isMetadataRecord(value) ? { status: 'ready', value } : { status: 'corrupt' }
    } catch {
      return { status: 'corrupt' }
    } finally {
      bytes.fill(0)
    }
  }

  private async serialGalleryFill<T>(selection: GallerySelection, operation: () => Promise<T>): Promise<T> {
    const key = `${selection.owner}\u0000${selection.slug}`
    const previous = this.fillSerials.get(key) ?? Promise.resolve()
    const run = previous.then(operation)
    const tail = run.then(() => undefined, () => undefined)
    this.fillSerials.set(key, tail)
    try {
      return await run
    } finally {
      if (this.fillSerials.get(key) === tail) this.fillSerials.delete(key)
    }
  }

  async cache(rawSelection: GallerySelection, gallery: NativeGalleryResponse, signal?: AbortSignal, onProgress?: (progress: OfflineCacheProgress) => void, onItemReady?: (item: OfflineCacheItemReady) => void, sharedSession?: EncryptedClientSession): Promise<OfflineCacheResult> {
    const selection = requireSelection(rawSelection)
    // The epoch is captured before the fill queues: a purge landing while
    // this fill waits its turn must still be fatal to it — capturing inside
    // the serialized boundary would adopt the post-purge epoch and let the
    // fill repopulate a vault the purge already confirmed empty.
    const since = this.vault.epoch()
    return this.serialGalleryFill(selection, () => this.cacheFillTransaction(selection, gallery, since, signal, onProgress, onItemReady, sharedSession))
  }

  private async cacheFillTransaction(selection: GallerySelection, gallery: NativeGalleryResponse, since: VaultEpoch, signal?: AbortSignal, onProgress?: (progress: OfflineCacheProgress) => void, onItemReady?: (item: OfflineCacheItemReady) => void, sharedSession?: EncryptedClientSession): Promise<OfflineCacheResult> {
    throwIfAborted(signal)
    const current = this.vault.epoch()
    if (since.clear !== current.clear || since.mutation !== current.mutation) throw new VaultStaleWriteError()
    let sessionPromise: Promise<EncryptedClientSession> | undefined
    const openSession = () => {
      if (sharedSession) return Promise.resolve(sharedSession)
      sessionPromise ??= this.openEncryptedSession(selection)
      return sessionPromise
    }
    // The fill invalidates the commit record before writing a byte; it
    // hands that record out through onInvalidated so a transient failure
    // can restore it instead of leaving a healthy copy commit-less.
    const stashed: { current: { metadata: OfflineMetadata; since: VaultEpoch } | null } = { current: null }
    // Ownership: the newest fill to start owns the gallery — only its
    // failure may roll back, and only while it still owns it. The purge
    // epoch alone cannot tell an old fill's restore from a new fill's
    // in-flight state before that fill has written anything. The token
    // registers inside the fill (after its own id resolution) so the
    // synchronous epoch capture below keeps happening at call time.
    const owner: { token: object; galleryId?: string } = { token: {} }
    // Entries the fill wrote while the prior commit still advertised them.
    // The attestation pins the metadata, and the metadata names entries by
    // stable id — so restored old metadata over replacement bytes would pass
    // the digest pin while serving content the attested snapshot never
    // covered. Whether the old bytes were already absent makes no difference:
    // the new write is still not the content that commit attested. The
    // rollback therefore strips every written advertised entry before
    // restoring the record: the copy degrades to honestly incomplete —
    // open() refuses on the missing entries and inspectCopy reports the
    // custody fact — rather than mixed. The next successful refresh
    // re-downloads exactly those frames; every unreplaced entry is still
    // reused through the restored record.
    const replaced: { entries: string[] } = { entries: [] }
    try {
      const result = await this.cacheFill(selection, gallery, since, openSession, signal, onProgress, onItemReady, (metadata, since) => { stashed.current = { metadata, since } }, owner, replaced)
      stashed.current = null
      return result
    } catch (error) {
      // The replacement was never published — restore the record the fill's
      // invalidation step stashed so the kept copy stays honest at its last
      // version. The stashed epoch is stale after a purge or a newer fill,
      // so an authoritative removal can never be quietly resurrected; a
      // newer fill's uncommitted state is safe because it owns the vault.
      if (owner.galleryId && stashed.current && this.fillOwners.get(owner.galleryId) === owner.token) {
        // Absence is success in the Vault contract — removing an already
        // missing indexed entry resolves. A rejection is therefore a real
        // removal failure, and restoring the old commit would pin metadata
        // over replacement bytes that are still on disk. Try every entry so
        // the partial state is as small as possible, but publish the old
        // record only when every replacement is verifiably gone.
        let removalFailed = false
        for (const entryId of replaced.entries) {
          try { await this.vault.remove(owner.galleryId, entryId) } catch { removalFailed = true }
        }
        if (!removalFailed) {
          const priorBytes = encoder.encode(JSON.stringify(stashed.current.metadata))
          try {
            await this.vault.write(owner.galleryId, METADATA_ENTRY_ID, priorBytes, { since: stashed.current.since })
          } catch { /* a purge or newer fill owns this vault now */ }
          finally { priorBytes.fill(0) }
        }
      }
      throw error
    } finally {
      if (owner.galleryId && this.fillOwners.get(owner.galleryId) === owner.token) this.fillOwners.delete(owner.galleryId)
      if (!sharedSession && sessionPromise) (await sessionPromise).dispose()
    }
  }

  /** Reads a video body with the vault's own entry ceiling: an honest
   *  Content-Length over the limit fails before any byte is buffered, and a
   *  body without one is cut off the moment it exceeds it. */
  private async readBoundedBody(response: OfflineFetchResponse, signal?: AbortSignal): Promise<Uint8Array> {
    const limit = vaultEntryPlaintextLimit(this.vault)
    if (limit === null) return new Uint8Array(await response.arrayBuffer())
    const oversize = () => new Error('Offline video is larger than one vault entry can hold')
    const declared = Number(response.headers.get('content-length'))
    if (Number.isFinite(declared) && declared > limit) throw oversize()
    const stream = response.body
    if (!stream) {
      const bytes = new Uint8Array(await response.arrayBuffer())
      if (bytes.length > limit) throw oversize()
      return bytes
    }
    const reader = stream.getReader()
    const chunks: Uint8Array[] = []
    let received = 0
    try {
      for (;;) {
        throwIfAborted(signal)
        const { done, value } = await reader.read()
        if (done) break
        received += value?.length ?? 0
        if (received > limit) throw oversize()
        if (value) chunks.push(value)
      }
    } catch (error) {
      await reader.cancel().catch(() => {})
      throw error
    } finally {
      reader.releaseLock()
    }
    const bytes = new Uint8Array(received)
    let offset = 0
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length }
    return bytes
  }

  /** Every entry a commit is about to advertise must still be in the vault —
   *  a write's LRU pass can evict an earlier entry of the same fill. The
   *  post-commit check also probes the commit record itself: an evicted
   *  METADATA_ENTRY_ID would report a saved gallery open() cannot find. */
  private async entriesPresent(galleryId: string, images: readonly CachedImage[], committed = false): Promise<boolean> {
    if (committed) {
      const metadata = await this.vault.read(galleryId, METADATA_ENTRY_ID, { touch: false })
      if (!metadata) return false
      metadata.fill(0)
    }
    for (const image of images) {
      for (const entryId of image.videoEntryId ? [image.entryId, image.videoEntryId] : [image.entryId]) {
        const bytes = await this.vault.read(galleryId, entryId, { touch: false })
        if (!bytes) return false
        bytes.fill(0)
      }
    }
    return true
  }

  private async cacheFill(rawSelection: GallerySelection, gallery: NativeGalleryResponse, since: VaultEpoch, openSession: () => Promise<EncryptedClientSession>, signal?: AbortSignal, onProgress?: (progress: OfflineCacheProgress) => void, onItemReady?: (item: OfflineCacheItemReady) => void, onInvalidated?: (prior: OfflineMetadata, since: VaultEpoch) => void, owner?: { token: object; galleryId?: string }, replaced?: { entries: string[] }): Promise<OfflineCacheResult> {
    // The epoch arrived from the cache() call itself, captured before this
    // fill even queued: a purge bumps the vault's mutation epoch inside its
    // serialized boundary, and every write below hands back the epoch this
    // fill started under. A confirmed purge can never be followed by a stale
    // fill quietly repopulating the vault — the fill dies on its next write
    // instead, and a purge that landed while it queued already killed it at
    // the transaction boundary.
    const guard = { since }
    const selection = requireSelection(rawSelection)
    // The ownership association is a fact of the verified selection, fixed
    // for the whole fill: the unchanged-commit refresh and the full-fill
    // commit write it identically, an under-associated selection writes
    // none, and the manifest itself is never mutated to carry one.
    const association = offlineSourceAssociation(selection.galleryId, selection.sourceUrl)
    // A *legacy* encrypted manifest names an encrypted source but carries
    // only server-mediated refs — the web handles those galleries, and a
    // fill starting here would fail after the commit record was removed
    // and orphan a healthy vaulted copy. Version-2 media refs materialize
    // in the loop below through the client session. No vault state is
    // touched by this early return.
    const legacyEncrypted = manifestIsEncryptedSource(gallery.manifest) &&
      !gallery.manifest.images.some((image) => !isVideoItem(image) && image.media?.kind === 'encrypted')
    if (legacyEncrypted) return { status: 'skipped-encrypted', images: 0 }
    const galleryId = await offlineGalleryId(selection)
    // The newest fill to reach this point owns the gallery — an older
    // fill's rollback checks this registration before restoring the
    // commit record it stashed.
    if (owner) {
      owner.galleryId = galleryId
      this.fillOwners.set(galleryId, owner.token)
    }
    // Read the prior record before invalidating it: the stored manifest's
    // src is the only validator for reused bytes (a replaced photo arrives
    // with a new source URL under the same image ID), and its committed
    // MIME survives reuse instead of being re-derived from the filename.
    const prior = await this.readMetadataById(galleryId)
    const priorCachedById = new Map<string, CachedImage>()
    const priorManifestById = new Map<string, GalleryMediaItem>()
    if (prior.status === 'ready') {
      prior.value.images.forEach((priorImage, index) => {
        priorCachedById.set(priorImage.id, priorImage)
        const priorManifestImage = prior.value.manifest.images[index]
        if (priorManifestImage) priorManifestById.set(priorManifestImage.id, priorManifestImage)
      })
    }
    // Invalidate the commit record first. A failed refresh may leave encrypted
    // bytes behind, but they can never be mistaken for a complete gallery —
    // and the record itself goes out through onInvalidated so the caller can
    // restore it if this fill dies before publishing its replacement.
    if (prior.status === 'ready') onInvalidated?.(prior.value, guard.since)
    try {
      await this.vault.remove(galleryId, METADATA_ENTRY_ID, { forReplacement: true })
    } catch (error) {
      if (error instanceof VaultEntryTooLargeError) return { status: 'over-cap', images: 0 }
      throw error
    }
    const items = gallery.manifest.images
    if (items.length === 0) throw new Error('An empty gallery cannot be cached offline')
    if (new Set(items.map((image) => image.id)).size !== items.length) {
      throw new Error('Offline caching requires unique stable image IDs')
    }

    // An unchanged re-open is the common case: every image id and source
    // matches the committed record positionally, so the whole fill is one
    // index touch plus a fresh commit record — never a decrypt per entry
    // just to learn the bytes are already there. Any drift (a new, removed,
    // reordered or re-uploaded photo) falls through to the per-image pass.
    const priorImages = prior.status === 'ready' ? prior.value.images : []
    const unchanged = priorImages.length === items.length && items.every((image, index) => {
      const cached = priorImages[index]
      if (!cached || cached.id !== image.id) return false
      const priorManifestImage = prior.status === 'ready' ? prior.value.manifest.images[index] : undefined
      return srcIdentityOf(priorManifestImage) === srcIdentityOf(image)
    })
    if (unchanged) {
      const missing = await this.vault.touch(galleryId, priorImages.flatMap((image) => image.videoEntryId ? [image.entryId, image.videoEntryId] : [image.entryId]))
      if (missing.length === 0) {
        for (const [index, image] of priorImages.entries()) {
          const item: OfflineCacheItemReady = { id: image.id, entryId: image.entryId, mimeType: image.mimeType, index }
          cacheFillRegistry.publish({ galleryId, item })
          onItemReady?.(item)
        }
        // No progress emit here: nothing downloaded, so a foreground meter
        // would flash a fake "N of N" — the result itself reports complete.
        // Positional srcIdentity equality is exactly the proof that this
        // copy is byte-for-byte the committed one — so a fill selection
        // carrying only the stable id retains the committed association:
        // it still describes the copy truthfully. Any drift falls to the
        // full-fill path, where the evidence chain is re-established by a
        // source-carrying selection or the copy is honestly
        // under-associated — never a stale source claim pinned to a
        // changed manifest.
        const retained = association ?? (prior.status === 'ready' ? prior.value.association : undefined)
        const metadataBytes = encoder.encode(JSON.stringify({
          version: METADATA_VERSION,
          owner: selection.owner,
          slug: selection.slug,
          manifest: gallery.manifest,
          settings: gallery.settings,
          images: priorImages,
          ...(retained ? { association: retained } : {}),
        } satisfies OfflineMetadata))
        try {
          // The commit record still refreshes: title or settings edits land
          // even though no byte moved.
          await this.vault.write(galleryId, METADATA_ENTRY_ID, metadataBytes, guard)
        } finally {
          metadataBytes.fill(0)
        }
        // The commit write's own eviction pass could drop an entry the touch
        // check just confirmed — re-probe once more before declaring
        // complete, commit record included. touch is a presence probe, not
        // a byte read.
        const missingAfter = await this.vault.touch(galleryId, [...priorImages.flatMap((image) => image.videoEntryId ? [image.entryId, image.videoEntryId] : [image.entryId]), METADATA_ENTRY_ID])
        if (missingAfter.length > 0) {
          await this.vault.clearGallery(galleryId)
          return { status: 'over-cap', images: 0 }
        }
        return { status: 'complete', images: items.length }
      }
    }

    const cachedImages: CachedImage[] = []
    const publish = (item: OfflineCacheItemReady) => {
      // The registry feeds waiting Library cells unconditionally; the
      // per-call callback stays the optional seam for whoever started the
      // fill.
      cacheFillRegistry.publish({ galleryId, item })
      onItemReady?.(item)
    }
    onProgress?.({ completed: 0, total: items.length })
    for (const [index, image] of items.entries()) {
      throwIfAborted(signal)
      const entryId = thumbnailEntryId(image.id)
      const videoEntry = isVideoItem(image) ? videoEntryId(image.id) : undefined
      // A fill runs on every online open: bytes already in the vault are
      // reused instead of re-downloaded — but only while the provider source
      // is unchanged, and the touched read keeps them ahead of the entries
      // this same fill writes (an evicting LRU could otherwise delete them
      // mid-fill). The metadata commit still refreshes manifest/settings.
      const stillExisting = await this.vault.read(galleryId, entryId, { touch: true })
      const videoExisting = videoEntry ? await this.vault.read(galleryId, videoEntry, { touch: true }) : undefined
      if (stillExisting) stillExisting.fill(0)
      if (videoExisting) videoExisting.fill(0)
      const priorCached = priorCachedById.get(image.id)
      const reuseEntry = stillExisting !== undefined
        && (videoEntry === undefined || videoExisting !== undefined)
        && priorCached !== undefined
        && (videoEntry === undefined || priorCached.videoEntryId === videoEntry)
        && srcIdentityOf(priorManifestById.get(image.id)) === srcIdentityOf(image)
      if (reuseEntry && priorCached) {
        cachedImages.push({ id: image.id, entryId, mimeType: priorCached.mimeType, videoEntryId: videoEntry, videoMimeType: priorCached.videoMimeType })
        publish({ id: image.id, entryId, mimeType: priorCached.mimeType, index })
        onProgress?.({ completed: cachedImages.length, total: items.length })
        continue
      }
      if (isVideoItem(image)) {
        const videoEntry = videoEntryId(image.id)
        // The poster lands first so Library cells light up while the MP4 is
        // still downloading. The still keeps the thumb:* addressing every
        // cell, rail and grid already uses.
        const posterResponse = await this.fetchImage(image.poster.src, { signal })
        if (!posterResponse.ok) throw new Error(`Offline image request failed (${posterResponse.status})`)
        const posterMime = responseMimeType(posterResponse, image, 'jpeg')
        const posterBytes = new Uint8Array(await posterResponse.arrayBuffer())
        // The MP4's bound is enforced by the bounded read — fetch it before
        // writing the poster so an over-cap clip discards staged bytes
        // instead of leaving a poster write and its evictions behind.
        const videoResponse = await this.fetchImage(image.src, { signal })
        if (!videoResponse.ok) throw new Error(`Offline video request failed (${videoResponse.status})`)
        const videoMime = videoMimeTypeOf(videoResponse, image)
        const videoBytes = await this.readBoundedBody(videoResponse, signal)
        try {
          throwIfAborted(signal)
          if (posterBytes.length === 0) throw new Error('Offline image response was empty')
          if (priorCachedById.has(image.id)) replaced?.entries.push(entryId)
          await this.vault.write(galleryId, entryId, posterBytes, guard)
          await this.vault.remove(galleryId, localComputeEntryId(image.id))
        } finally {
          posterBytes.fill(0)
        }
        // The poster is committed — publish it now so Library cells light
        // up while the MP4 write still runs.
        publish({ id: image.id, entryId, mimeType: posterMime, index })
        try {
          throwIfAborted(signal)
          if (videoBytes.length === 0) throw new Error('Offline video response was empty')
          if (priorCachedById.has(image.id)) replaced?.entries.push(videoEntry)
          await this.vault.write(galleryId, videoEntry, videoBytes, guard)
        } finally {
          videoBytes.fill(0)
        }
        cachedImages.push({ id: image.id, entryId, mimeType: posterMime, videoEntryId: videoEntry, videoMimeType: videoMime })
        publish({ id: image.id, entryId: videoEntry, mimeType: videoMime, index })
        onProgress?.({ completed: cachedImages.length, total: items.length })
        continue
      }
      let bytes: Uint8Array
      let mimeType: string
      if (image.media?.kind === 'encrypted') {
        const materialized = await (await openSession()).materialize(image.media, false, signal)
        bytes = materialized.bytes
        mimeType = materialized.mimeType
      } else {
        const selected = offlineSourceFor(image)
        const response = await this.fetchImage(selected.src, { signal })
        if (!response.ok) throw new Error(`Offline image request failed (${response.status})`)
        mimeType = responseMimeType(response, image, selected.format)
        bytes = new Uint8Array(await response.arrayBuffer())
      }
      try {
        throwIfAborted(signal)
        if (bytes.length === 0) throw new Error('Offline image response was empty')
        // Any write under an id the prior commit advertises is one a
        // rollback cannot undo: record it so the restore strips the entry
        // rather than let old pinned metadata serve new bytes.
        if (priorCachedById.has(image.id)) replaced?.entries.push(entryId)
        await this.vault.write(galleryId, entryId, bytes, guard)
        // A stable thumbnail entry can now contain different bytes. Do not
        // let a version/image-ID-only feature record survive that replacement.
        await this.vault.remove(galleryId, localComputeEntryId(image.id))
        cachedImages.push({ id: image.id, entryId, mimeType })
        publish({ id: image.id, entryId, mimeType, index })
        onProgress?.({ completed: cachedImages.length, total: items.length })
      } finally {
        bytes.fill(0)
      }
    }

    throwIfAborted(signal)
    // Every write above runs the vault's LRU eviction when the cap is exceeded,
    // and the newest entries are written last — so a fill larger than the cap
    // evicts its own earlier entries. Verify every entry survived before the
    // metadata commit below advertises a complete gallery.
    if (!(await this.entriesPresent(galleryId, cachedImages))) {
      // Purge the partial fill: orphaned ciphertext still counts against the
      // cap and would be unreachable without a commit record anyway.
      await this.vault.clearGallery(galleryId)
      return { status: 'over-cap', images: 0 }
    }
    const metadata: OfflineMetadata = {
      version: METADATA_VERSION,
      owner: selection.owner,
      slug: selection.slug,
      manifest: gallery.manifest,
      settings: gallery.settings,
      images: cachedImages,
      ...(association ? { association } : {}),
    }
    const metadataBytes = encoder.encode(JSON.stringify(metadata))
    try {
      // Metadata is the commit record: an interrupted fill never advertises a partial cache.
      await this.vault.write(galleryId, METADATA_ENTRY_ID, metadataBytes, guard)
    } finally {
      metadataBytes.fill(0)
    }
    // The commit write itself runs the same LRU — it may have evicted an
    // entry just verified, or evicted an older record to make room for its
    // replacement. Check once more before declaring the fill done.
    if (!(await this.entriesPresent(galleryId, cachedImages, true))) {
      await this.vault.clearGallery(galleryId)
      return { status: 'over-cap', images: 0 }
    }
    return { status: 'complete', images: cachedImages.length }
  }

  async inspect(rawSelection: GallerySelection): Promise<OfflineCacheInspection> {
    const selection = requireSelection(rawSelection)
    const galleryId = await offlineGalleryId(selection)
    // Inspection is a probe, not a viewing: it must not move LRU order.
    const metadata = await this.readMetadata(selection, galleryId, false)
    if (metadata.status !== 'ready') return { status: metadata.status, images: 0 }
    for (const image of metadata.value.images) {
      const entryIds = image.videoEntryId ? [image.entryId, image.videoEntryId] : [image.entryId]
      for (const entryId of entryIds) {
        const bytes = await this.vault.read(galleryId, entryId, { touch: false })
        if (!bytes) {
          await this.vault.remove(galleryId, METADATA_ENTRY_ID)
          return { status: 'incomplete', images: 0 }
        }
        bytes.fill(0)
      }
    }
    return { status: 'complete', images: metadata.value.images.length }
  }

  /** Ownership-evidence probe. Every Vault operation is read-only: corrupt
   *  metadata is reported rather than repaired, presence is established with
   *  the read-only touch path, no byte is fetched or adopted, and the LRU is
   *  never rewritten. Hidden manifest items are custody facts here, not a
   *  reason to disown the copy — the scoped viewer remains responsible for
   *  refusing them. */
  async inspectCopy(rawSelection: GallerySelection): Promise<OfflineCopyInspection> {
    const selection = requireSelection(rawSelection)
    const galleryId = await offlineGalleryId(selection)
    const metadata = await this.readMetadata(selection, galleryId, false, true)
    if (metadata.status !== 'ready') return { status: metadata.status }
    const entryIds = metadata.value.images.flatMap((image) => image.videoEntryId ? [image.entryId, image.videoEntryId] : [image.entryId])
    const missing = await this.vault.touch(galleryId, entryIds, { readOnly: true })
    if (missing.length > 0) return { status: 'incomplete' }
    const sourceDigest = await offlineSourceDigest(metadata.value.manifest, metadata.value.association)
    return {
      status: 'complete',
      owner: metadata.value.owner,
      slug: metadata.value.slug,
      galleryId,
      manifest: metadata.value.manifest,
      settings: metadata.value.settings,
      ...(metadata.value.association === undefined ? {} : { association: metadata.value.association }),
      ...(sourceDigest === undefined ? {} : { sourceDigest }),
    }
  }

  async invalidate(rawSelection: GallerySelection): Promise<void> {
    const selection = requireSelection(rawSelection)
    const galleryId = await offlineGalleryId(selection)
    await this.vault.clearGallery(galleryId)
    this.releaseResolvers(galleryId)
  }

  async open(rawSelection: GallerySelection, { readOnly = false, expectedSourceDigest }: { readOnly?: boolean; expectedSourceDigest?: string } = {}): Promise<OfflineGalleryLease | undefined> {
    const selection = requireSelection(rawSelection)
    const galleryId = await offlineGalleryId(selection)
    const metadata = await this.readMetadata(selection, galleryId, !readOnly, readOnly)
    if (metadata.status !== 'ready') return undefined
    if (expectedSourceDigest !== undefined) {
      if (!readOnly) return undefined
      // Fails closed when the commit carries no association: a copy that
      // cannot prove its verified source is never a digest-pinned lease,
      // whatever id/sourceUrl fields the fetched manifest itself claims.
      const sourceDigest = await offlineSourceDigest(metadata.value.manifest, metadata.value.association)
      if (!sourceDigest || sourceDigest !== expectedSourceDigest) return undefined
    }
    if (readOnly && metadata.value.manifest.images.some(item => item.hidden !== undefined && item.hidden !== false)) return undefined

    // Completeness without a decrypt: `touch` probes index membership and,
    // when the storage provider can list, the files themselves — one walk
    // answers every entry. The plaintext itself only materializes later,
    // inside the viewer's preload window.
    const entryIds = metadata.value.images.flatMap((image) => image.videoEntryId ? [image.entryId, image.videoEntryId] : [image.entryId])
    const missing = readOnly ? await this.vault.touch(galleryId, entryIds, { readOnly }) : await this.vault.touch(galleryId, entryIds)
    if (missing.length > 0) {
      if (!readOnly) await this.vault.remove(galleryId, METADATA_ENTRY_ID)
      return undefined
    }

    // Media resolves on demand through the same bounded, ref-counted
    // resolver online encrypted galleries use — the stage holds only its
    // preload window of decrypted bytes rather than the whole gallery's
    // plaintext at once, the ~1.7x-of-vault heap spike the eager
    // readMany+mint path produced (#265). A frame away from the window
    // keeps its placeholder geometry until it is approached; opening a
    // gallery now costs only its metadata read.
    const resolver = new EncryptedMediaResolver({
      materialize: async (reference, _preview, signal) => {
        if (reference.kind !== 'encrypted' || reference.provider !== 'vault') throw new Error('Unsupported media reference')
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
        if (readOnly && mimeByEntry.get(reference.entryId) !== reference.mimeType) throw new Error('Unlisted Vault entry')
        const bytes = readOnly ? await this.vault.read(galleryId, reference.entryId, { readOnly }) : await this.vault.read(galleryId, reference.entryId)
        if (!bytes) throw new Error('Vault entry is missing')
        if (signal?.aborted) {
          bytes.fill(0)
          throw new DOMException('Aborted', 'AbortError')
        }
        return { bytes, mimeType: reference.mimeType }
      },
      dispose: () => this.untrackResolver(galleryId, resolver),
    })
    this.trackResolver(galleryId, resolver)

    const mimeByEntry = new Map<string, string>()
    for (const image of metadata.value.images) {
      mimeByEntry.set(image.entryId, image.mimeType)
      if (image.videoEntryId) mimeByEntry.set(image.videoEntryId, image.videoMimeType ?? 'video/mp4')
    }
    const vaultRef = (entryId: string): MediaReference => {
      const mimeType = mimeByEntry.get(entryId)
      if (!mimeType) throw new Error('Offline gallery cache is incomplete')
      return { kind: 'encrypted', provider: 'vault', entryId, mimeType }
    }

    try {
      const manifest: GalleryManifest = {
        ...metadata.value.manifest,
        // Server manifests deliberately omit the database id. The verified
        // commit association is the authenticated identity, so project it
        // into the lease after digest validation; never trust an id the
        // fetched display manifest claimed for itself.
        ...(metadata.value.association ? { id: metadata.value.association.id } : {}),
        ...(readOnly ? { sourceUrl: undefined } : {}),
        images: metadata.value.manifest.images.map((image, index) => {
          const cached = metadata.value.images[index]
          if (!cached || cached.id !== image.id) throw new Error('Offline gallery cache is incomplete')
          const stillRef = vaultRef(cached.entryId)
          // Provider media refs must not survive into the lease: the vault
          // resolver rejects them, and any resolver that honoured one would
          // materialize it over the network — which a saved copy promised
          // not to need. Image-bound srcs take the item's own placeholder
          // so an unresolved frame shows its stand-in, never a dead URL.
          const { media: _media, ...rest } = image as GalleryMediaItem & { media?: unknown }
          // A provider-controlled placeholder or auxiliary track is still
          // a network source even when the main media is backed by Vault.
          const placeholder = readOnly
            ? 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=='
            : image.placeholder
          const variants = image.variants?.map((variant) => {
            const { media: _variantMedia, ...vrest } = variant
            // A still's variants all resolve to the original — the vault
            // stores no rendition — while a video's variants keep no media:
            // its poster is the only still, resolved through poster.media.
            return { ...vrest, src: placeholder, ...(isVideoItem(image) ? {} : { media: stillRef }) }
          })
          if (isVideoItem(image)) {
            if (!cached.videoEntryId) throw new Error('Offline gallery cache is incomplete')
            const { media: _posterMedia, ...posterRest } = image.poster
            return {
              ...rest,
              ...(readOnly ? { sources: undefined, captions: undefined, placeholder } : {}),
              // The <video> element only mounts inside the stage's mount
              // radius; an empty src errors instantly and recovers the
              // moment the resolver hands the MP4 over.
              src: '',
              media: vaultRef(cached.videoEntryId),
              poster: { ...posterRest, src: placeholder, media: stillRef },
              variants,
            }
          }
          return { ...rest, placeholder, src: placeholder, media: stillRef, variants }
        }),
      }
      let disposed = false
      return {
        source: 'offline',
        manifest,
        committedManifest: readOnly ? manifest : metadata.value.manifest,
        settings: metadata.value.settings,
        encryptedResolver: resolver,
        dispose: () => {
          if (disposed) return
          disposed = true
          resolver.dispose()
        },
      }
    } catch {
      resolver.dispose()
      return undefined
    }
  }

  async listGalleries(): Promise<OfflineGallerySummary[]> {
    const summaries: OfflineGallerySummary[] = []
    for (const galleryId of await this.vault.listGalleryIds()) {
      if (isLibraryScope(galleryId) || isRollScope(galleryId)) continue
      const metadata = await this.readMetadataById(galleryId)
      if (metadata.status !== 'ready') {
        // A scope of covers is a cache, not a damaged gallery — skip it
        // silently; anything else without metadata is genuinely corrupt.
        if ((await this.vault.touch(galleryId, [COVER_ENTRY_ID])).length > 0) {
          summaries.push({ status: 'corrupt', galleryId })
        }
        continue
      }
      summaries.push({
        status: 'cached',
        galleryId,
        owner: metadata.value.owner,
        slug: metadata.value.slug,
        title: metadata.value.manifest.title,
        images: metadata.value.images.length,
      })
    }
    return summaries
  }

  async gridGallery(galleryId: string): Promise<OfflineGridGallery | undefined> {
    const metadata = await this.readMetadataById(galleryId)
    if (metadata.status !== 'ready') return undefined
    return {
      galleryId,
      owner: metadata.value.owner,
      slug: metadata.value.slug,
      title: metadata.value.manifest.title,
      frames: metadata.value.manifest.images.map((image, index) => ({
        id: image.id,
        entryId: metadata.value.images[index].entryId,
        mimeType: metadata.value.images[index].mimeType,
        video: isVideoItem(image),
        width: image.width,
        height: image.height,
        alt: image.alt,
        index,
      })),
    }
  }

  async listGridGalleries(): Promise<OfflineGridGallery[]> {
    const grids: OfflineGridGallery[] = []
    for (const galleryId of await this.vault.listGalleryIds()) {
      if (isLibraryScope(galleryId) || isRollScope(galleryId)) continue
      const grid = await this.gridGallery(galleryId)
      if (grid) grids.push(grid)
    }
    return grids
  }

  async readThumbnail(galleryId: string, entryId: string, { readOnly = false } = {}): Promise<Uint8Array | undefined> {
    return this.vault.read(galleryId, entryId, readOnly ? { readOnly } : { touch: false })
  }

  async ensureCover(options: { galleryId: string; entryId: string; remote?: string; mimeType: string; itemId?: string; identity?: string; signal?: AbortSignal }): Promise<void> {
    const { galleryId, entryId, remote, identity, signal } = options
    if (!galleryId || !entryId || !remote || remote.startsWith('data:')) return
    return this.runCoverFill(`${galleryId} ${entryId} ${identity ?? ''}`, options, async () => {
      const response = await this.fetchImage(remote, { signal })
      if (!response.ok) return null
      // A proxy can return a vector placeholder or an HTML page with
      // status 200. Replaying either as a photo blob with the manifest's
      // JPEG mime type would displace a working remote paint with an error.
      const type = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
      if (type === 'image/svg+xml' || type === 'text/html') {
        await response.body?.cancel()
        return null
      }
      return this.readBoundedBody(response, signal)
    })
  }

  async ensureCoverBytes(options: { galleryId: string; entryId: string; load: () => Promise<Uint8Array | null>; mimeType: string; itemId?: string; identity?: string; signal?: AbortSignal }): Promise<void> {
    const { galleryId, entryId, identity } = options
    if (!galleryId || !entryId) return
    return this.runCoverFill(`${galleryId} ${entryId} ${identity ?? ''}`, options, options.load)
  }

  /** One fill in flight and one attempt per session per entry id — shared by
   *  remote-fetched and already-decrypted cover writes. */
  private runCoverFill(key: string, options: { galleryId: string; entryId: string; mimeType: string; itemId?: string; identity?: string; signal?: AbortSignal }, load: () => Promise<Uint8Array | null>): Promise<void> {
    const prior = this.coverFills.get(key)
    if (prior) return prior
    const attemptKey = `${options.galleryId} ${options.entryId}`
    if (this.coverAttempts.get(attemptKey) === (options.identity ?? '')) return Promise.resolve()
    this.coverAttempts.set(attemptKey, options.identity ?? '')
    const task = this.ensureCoverInner(options, load).catch(() => {})
    this.coverFills.set(key, task)
    return task.finally(() => { this.coverFills.delete(key) })
  }

  /** One fetch buys every later Library visit an offline render. The write
   *  is gated on headroom: a capped vault close to full must not let a cover
   *  LRU-evict a kept gallery's entries — covers degrade to their remote
   *  preview until space frees. */
  private async ensureCoverInner(options: { galleryId: string; entryId: string; mimeType: string; itemId?: string; identity?: string; signal?: AbortSignal }, load: () => Promise<Uint8Array | null>): Promise<void> {
    const { galleryId, entryId, mimeType, itemId, identity, signal } = options
    // A purge or fill starting mid-work must not let this commit behind it.
    const guard = { since: this.vault.epoch() }
    // An existing entry — a cover from an earlier session — skips the load
    // entirely; the attempt set only dedupes inside one session. When the
    // caller names the current source identity, the stored stamp must match
    // it — a replaced source under the same image id refills rather than
    // leaving last session's bytes painting.
    if ((await this.vault.touch(galleryId, [entryId])).length === 0) {
      if (!identity) return
      const stamp = await this.vault.read(galleryId, coverSourceEntryId(entryId), { touch: false }).catch(() => undefined)
      const stored = stamp ? decoder.decode(stamp) : undefined
      stamp?.fill(0)
      if (stored === identity) return
    }
    const bytes = await load()
    if (!bytes) return
    const marker = encoder.encode(JSON.stringify({ v: 1, entryId }))
    try {
      throwIfAborted(signal)
      if (bytes.length === 0) return
      // Capacity for the marker and the cover is reserved the moment the
      // usage check passes — before either write starts — so two fills for
      // different entry IDs can never race past the cap together: each
      // later check prices in every outstanding reservation.
      const needed = marker.length + bytes.length + VAULT_RECORD_OVERHEAD_BYTES * 2
      if (this.vault.cap !== null) {
        const usage = await this.vault.usage().catch(() => undefined)
        if (!usage || usage.indexedBytes + this.coverReservedBytes + needed > this.vault.cap) return
        this.coverReservedBytes += needed
      }
      try {
        // The marker lands first: a scope that ever holds covers can never be
        // mistaken for a corrupt kept gallery while the bytes are in flight.
        await this.vault.write(galleryId, COVER_ENTRY_ID, marker, guard)
        await this.vault.write(galleryId, entryId, bytes, guard)
        // The stamp lands after the bytes — an identity must never claim a
        // source whose bytes never committed.
        if (identity) await this.vault.write(galleryId, coverSourceEntryId(entryId), encoder.encode(identity), guard)
      } finally {
        if (this.vault.cap !== null) this.coverReservedBytes -= needed
        marker.fill(0)
      }
      cacheFillRegistry.publish({ galleryId, item: { id: itemId ?? entryId, entryId, mimeType, index: 0 } })
    } finally {
      bytes.fill(0)
    }
  }

  async purgeGallery(galleryId: string): Promise<void> {
    // The vault's deletion checks run first: live resolvers are released only
    // after the purge is confirmed, so a failed erase never blanks a healthy view.
    await this.vault.clearGallery(galleryId)
    this.releaseResolvers(galleryId)
  }

  async purgeAll(): Promise<void> {
    await this.vault.clear()
    this.releaseResolvers()
  }
}

export type NetworkFirstGallery = NativeGalleryResponse & {
  source: 'online' | 'offline'
  dispose?: () => void
  cacheFill?: Promise<OfflineCacheResult>
  encryptedResolver?: EncryptedMediaResolver
  /** Present only on a vault-first open: the committed manifest verbatim.
   *  Compare against `revalidate`'s fresh manifest to detect real drift. */
  committedManifest?: GalleryManifest
  /** Present only on a vault-first open: the network revalidation that was
   *  still in flight when the vault copy won. Resolves to the fresh online
   *  gallery, or null when the network could not answer — the vault copy
   *  already won, so a failed revalidation changes nothing. */
  revalidate?: Promise<NetworkFirstGallery | null>
}

export class OfflineGalleryUnavailableError extends Error {
  constructor(readonly networkError: unknown) {
    super('This gallery is not available offline yet. Connect to try again.')
    this.name = 'OfflineGalleryUnavailableError'
  }
}

const CACHE_INVALIDATING_HTTP_STATUSES = new Set([401, 403, 404, 410])

type OpenOptions = {
  selection: GallerySelection
  fetchOnline(signal?: AbortSignal): Promise<NativeGalleryResponse>
  store: OfflineGalleryStore
  /** Defaults to the secure on-device vault. Stream mode never starts a new
   * cache fill, but existing complete vault copies remain available offline. */
  cachePolicy?: VaultLoadPolicy
  /** A kept copy opens from the device: instant and offline-proof. The
   *  network still revalidates behind it — the returned `revalidate`
   *  promise carries the fresh online gallery (or null when the network
   *  could not answer), and the caller swaps it in only when the manifest
   *  actually drifted. Only honoured under a 'vault' policy. */
  preferVault?: boolean
  onProgress?: (progress: OfflineCacheProgress) => void
  onItemReady?: (item: OfflineCacheItemReady) => void
  signal?: AbortSignal
  /** Device shells inject their own key custody — the default reads the
   *  native SecureStorage store. */
  openEncryptedSession?: (selection: GallerySelection, compareWith?: string) => Promise<EncryptedClientSession>
}

/** The fresh online answer: bytes resolve through the provider (or the
 *  encrypted session) and the vault refills behind the open unless the
 *  policy says stream. */
const prepareOnline = async (options: OpenOptions, gallery: NativeGalleryResponse): Promise<NetworkFirstGallery> => {
  const openSession = options.openEncryptedSession ?? openNativeEncryptedSession
  const encryptedSession = gallery.manifest.images.some((image) => !isVideoItem(image) && image.media?.kind === 'encrypted')
    ? await openSession(options.selection, gallery.manifest.sourceUrl).catch((reason: unknown) => {
      // A gallery this device cannot open says which gallery it is, so the
      // app can ask for its key in place — whoever's gallery it is.
      const { id, sourceUrl, title } = gallery.manifest
      const identity = id && sourceUrl ? { id, sourceUrl, title } : undefined
      if (reason instanceof EncryptedSourceLockedError) throw new EncryptedSourceLockedError(identity)
      if (reason instanceof EncryptedSourceMismatchError) throw new EncryptedSourceMismatchError(identity)
      throw reason
    })
    : undefined
  const encryptedResolver = encryptedSession ? new EncryptedMediaResolver(encryptedSession) : undefined
  // A fill that actually downloaded owes the caller's meter an idle event
  // once it settles — success or failure — so "Saving N of M" never hangs
  // after the write path ends. `total: 0` is the contract's idle state.
  let sawProgress = false
  const onProgress = options.onProgress
    ? (progress: OfflineCacheProgress) => { sawProgress = true; options.onProgress?.(progress) }
    : undefined
  const cacheFill = options.cachePolicy === 'stream'
    ? undefined
    : options.store.cache(options.selection, gallery, options.signal, onProgress, options.onItemReady, encryptedSession)
      .finally(() => { if (sawProgress) options.onProgress?.({ completed: 0, total: 0 }) })
  return { ...gallery, source: 'online', cacheFill, encryptedResolver, dispose: () => encryptedResolver?.dispose() }
}

/** Every per-item field the viewer renders — text edits here are
 *  presentation drift even when the media bytes are untouched. */
const presentationKey = (item: GalleryMediaItem): string =>
  JSON.stringify([
    item.id, item.ref, item.filename, item.width, item.height,
    item.alt, item.caption, 'exif' in item ? item.exif : undefined,
    item.placeholder, item.c2pa, item.fidelity, item.thumbnailFidelity,
    item.hidden, 'media' in item ? item.media : undefined, item.variants,
    isVideoItem(item)
      ? [item.poster.src, item.durationSeconds, item.sources, item.captions, item.transcript, item.credit]
      : undefined,
  ])

/** True when the fresh answer is the committed one — presentation first
 *  (title, caption, date, settings, and every per-item field in
 *  presentationKey), then media byte identity (same order and
 *  src/contentVersion). A text-only edit counts as drift for the
 *  *install* decision so the Viewer picks it up, while the cache fill
 *  still keys its download decisions on byte identity alone. Settings
 *  carried by only one side — an older committed copy — are drift too. */
export const offlineManifestMatches = (
  committed: GalleryManifest,
  fresh: GalleryManifest,
  committedSettings?: GallerySettings,
  freshSettings?: GallerySettings,
): boolean => {
  const versionOf = (item: GalleryMediaItem) =>
    'contentVersion' in item && typeof item.contentVersion === 'string' ? item.contentVersion : item.src
  return committed.title === fresh.title &&
    committed.caption === fresh.caption &&
    committed.date === fresh.date &&
    (committedSettings === undefined || freshSettings === undefined
      ? committedSettings === freshSettings
      : JSON.stringify(committedSettings) === JSON.stringify(freshSettings)) &&
    committed.images.length === fresh.images.length &&
    committed.images.every((image, index) => {
      const next = fresh.images[index]
      return next !== undefined &&
        presentationKey(image) === presentationKey(next) &&
        versionOf(image) === versionOf(next)
    })
}

/** Online bytes win. A successful response returns before its cache fill
 *  settles — unless `preferVault` finds a complete copy, which opens from
 *  the device first and lets the network answer trail behind. */
export const openGalleryNetworkFirst = async (options: OpenOptions): Promise<NetworkFirstGallery> => {
  if (options.preferVault && options.cachePolicy === 'vault') {
    const cached = await options.store.open(options.selection).catch(() => undefined)
    if (cached) {
      const revalidate = options.fetchOnline(options.signal)
        .then((gallery) => prepareOnline(options, gallery))
        .catch(async (error: unknown) => {
          // An authoritative miss is a deletion, not a hiccup: the kept copy
          // is stale, not a fallback — drop it and surface the failure so
          // the viewer stops presenting a gallery that no longer exists.
          // Transient failures keep offline access and report no drift.
          if (error instanceof NativeGalleryHttpError && CACHE_INVALIDATING_HTTP_STATUSES.has(error.status)) {
            await options.store.invalidate(options.selection).catch(() => undefined)
            throw error
          }
          return null
        })
      return { ...cached, revalidate }
    }
  }
  try {
    const gallery = await options.fetchOnline(options.signal)
    return await prepareOnline(options, gallery)
  } catch (networkError) {
    throwIfAborted(options.signal)
    // A locked encrypted gallery keeps its type through the fallback so the
    // caller can delegate to the web's unlock flow. A vaulted copy still
    // wins — it was decrypted when it was written.
    if (networkError instanceof EncryptedSourceLockedError || networkError instanceof EncryptedSourceMismatchError) {
      const cached = await options.store.open(options.selection)
      if (cached) return cached
      throw networkError
    }
    if (networkError instanceof NativeGalleryHttpError) {
      if (CACHE_INVALIDATING_HTTP_STATUSES.has(networkError.status)) {
        await options.store.invalidate(options.selection).catch(() => undefined)
      }
      throw networkError
    }
    const cached = await options.store.open(options.selection)
    if (!cached) throw new OfflineGalleryUnavailableError(networkError)
    return cached
  }
}

export const productionOfflineGalleryStore: OfflineGalleryStore & OfflineCopyInspector = new EncryptedOfflineGalleryStore({
  vault: productionVault,
})

export const __private__ = { METADATA_ENTRY_ID, isMetadata, mimeFromFormat }
