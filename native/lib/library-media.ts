import { cacheFillRegistry, type CacheFillRegistry } from './cache-fill'
import type { OfflineObjectUrlProvider } from './offline-gallery'
import { coverSourceEntryId, isCoverEntryId } from './thumbs'
import type { MediaReference } from '../../packages/core/encrypted-source'

const textDecoder = new TextDecoder()

export const LIBRARY_MEDIA_MAX_LIVE_URLS = 24
export const LIBRARY_MEDIA_MAX_BLOB_BYTES = 64 * 1024 * 1024
export const LIBRARY_MEDIA_MAX_CONCURRENT = 4

/** What a visible rail cell needs to resolve its media. `galleryId`+`entryId`
 *  address the vault copy when one exists; `remote` is the provider
 *  preview/poster the cell falls back to while saved bytes are absent. */
export type LibraryMediaCell = {
  galleryId: string
  entryId: string
  mimeType: string
  remote?: string
  /** A second vault address probed after `entryId` misses — the `cover:`
   *  entry a lazy cover fill may have written. Kept originals are probed
   *  first so a saved copy can never be shadowed by its cover. */
  coverId?: string
  /** The source the cover bytes must have been fetched for (contentVersion
   *  or ref coordinates for encrypted refs, the fetched rendition URL
   *  otherwise). A `cover:` hit is used only when its stored stamp
   *  matches — a replaced source under the same image id refills rather
   *  than paints last session's bytes. */
  identity?: string
  libraryIdentity?: string
  libraryOnly?: boolean
}

export type LibraryMediaLease = {
  /** Undefined when neither saved bytes nor a remote preview exists — the
   *  cell keeps its aspect placeholder. */
  src: string | undefined
  kind: 'vault' | 'remote' | 'none'
  /** Releases this cell's pin on the URL. Safe to call twice. */
  release(): void
}

/** What the shared job settled before each acquirer pins its own lease. */
type CellOutcome =
  | { kind: 'vault' }
  | { kind: 'remote' | 'none'; src: string | undefined }

type LiveEntry = {
  galleryId: string
  url: string
  bytes: number
  pins: number
  oversized: boolean
  /** Populated from the cell's coverId after its entryId missed — a cover
   *  stands in until the kept thumbnail lands, then must be invalidated so
   *  the next read promotes the real entry. */
  coverBacked: boolean
}

/** The still every non-playing rail surface shows: the provider's own first
 *  variant — a poster for video, where `src` would be the film itself. This is
 *  the same rule the Library cover and the web dashboard row already use. */
export const previewSrcFor = (item: {
  src: string
  variants?: readonly { src: string }[]
  poster?: { src: string }
}): string => item.variants?.[0]?.src ?? item.poster?.src ?? item.src

/** Rewrites one proxy's rendition parameter without depending on the URL
 *  being relative — account summaries reach the native shell already
 *  absolutized against the API origin. `add` is for Dropbox, whose legacy
 *  manifests often carry no size parameter at all; the other providers keep
 *  the scanner's URL when the parameter was never present. */
const rewriteProxyRendition = (src: string, path: string, parameter: string, value: string, add = false): string | undefined => {
  let pathname: string
  try { pathname = new URL(src, 'https://manorama.invalid').pathname } catch { return undefined }
  if (pathname !== path) return undefined
  const hashAt = src.indexOf('#')
  const beforeHash = hashAt >= 0 ? src.slice(0, hashAt) : src
  const hash = hashAt >= 0 ? src.slice(hashAt) : ''
  const queryAt = beforeHash.indexOf('?')
  const base = queryAt >= 0 ? beforeHash.slice(0, queryAt) : beforeHash
  const query = queryAt >= 0 ? beforeHash.slice(queryAt + 1) : ''
  const pattern = new RegExp(`(^|&)${parameter}=([^&]*)`)
  if (pattern.test(query)) return `${base}?${query.replace(pattern, `$1${parameter}=${value}`)}${hash}`
  if (!add) return undefined
  return `${base}?${query ? `${query}&` : ''}${parameter}=${value}${hash}`
}

/** The rail's rendition upgrade: providers whose proxy carries a size
 *  parameter are asked for the bigger preview the taller rail needs —
 *  the same URL-rewrite trick the OG card already runs on Drive and
 *  Dropbox. Dropbox's legacy manifests predate the size parameter and would
 *  otherwise fall back to w256 on the proxy. Checksum-bound (iCloud) and
 *  vault-held (MEGA/Ente/Proton) renditions keep what the scan recorded. */
export const railPreviewSrcFor = (item: Parameters<typeof previewSrcFor>[0]): string => {
  const src = previewSrcFor(item)
  return rewriteProxyRendition(src, '/api/gphotos/image', 'r', 'h768')
    ?? rewriteProxyRendition(src, '/api/drive/thumbnail', 'size', 'w2048')
    ?? rewriteProxyRendition(src, '/api/local/file', 'w', '768')
    ?? rewriteProxyRendition(src, '/api/dropbox/thumbnail', 'size', 'w2048h1536', true)
    ?? src
}

/** The compact cover grid's rendition. A phone tile needs only a few hundred
 *  physical pixels across even at DPR 3.5, and tall portraits remain inside
 *  a 1024px box; asking every home card for the rail's 2048px preview would
 *  multiply decode memory for pixels the tile can never paint honestly.
 *  Checksum-bound (iCloud) and vault-held encrypted renditions keep what the
 *  scan recorded, exactly as the rail does. */
export const gridPreviewSrcFor = (item: Parameters<typeof previewSrcFor>[0]): string => {
  const src = previewSrcFor(item)
  return rewriteProxyRendition(src, '/api/gphotos/image', 'r', 'h1024')
    // The Drive proxy only accepts w2048. An unrecognised w1024 request
    // succeeds with a 256px image, so HTTP status alone hides the downgrade.
    ?? rewriteProxyRendition(src, '/api/drive/thumbnail', 'size', 'w2048', true)
    ?? rewriteProxyRendition(src, '/api/local/file', 'w', '768')
    ?? rewriteProxyRendition(src, '/api/dropbox/thumbnail', 'size', 'w1024h768', true)
    ?? src
}

/** The provider word moved to packages/core (the gallery route labels the
 *  owner panel with it too); re-exported so existing imports hold. */
export { sourceLabelFor } from '../../packages/core/source-label'

/** The source a `cover:` entry was vaulted for — `contentVersion` for an
 *  encrypted reference when the manifest carries one, otherwise the ref's
 *  own coordinates; `src` for plain references. Cells stamp it into the
 *  probe and the fill stamps it into the vault, so a same-id source
 *  replacement never paints last session's bytes. An encrypted item's
 *  `src` is a dead rendition URL normalized to the app origin — it can
 *  never name a source, so it must not stand in as one. */
export const coverSourceIdentity = (item: { src?: string; contentVersion?: string; media?: MediaReference }): string | undefined => {
  const media = item.media
  if (media?.kind !== 'encrypted') return item.src ? `src:${item.src}` : undefined
  if (typeof item.contentVersion === 'string') return `enc:${item.contentVersion}`
  if ('nodeId' in media) return `enc:${media.provider}:${media.sourceId}:${media.nodeId}:${media.previewId ?? ''}`
  if ('entryId' in media) return `enc:vault:${media.entryId}`
  return undefined
}

/** A lazy cover is bytes for one rendition as much as for one source. The
 *  rendition rides in the stamp so upgrading a provider preview — a legacy
 *  Dropbox w256 becoming w2048, for example — refills the cover instead of
 *  letting the softer cache hit win forever. */
export const railCoverIdentityFor = (item: {
  src: string
  variants?: readonly { src: string }[]
  poster?: { src: string }
  contentVersion?: string
  media?: MediaReference
}, rendition = railPreviewSrcFor(item)): string | undefined => {
  const source = coverSourceIdentity(item)
  if (!source) return undefined
  return rendition ? `${source}\nrendition:${rendition}` : source
}

export const mimeTypeForItem = (item: {
  filename: string
  variants?: readonly { format?: string }[]
}): string => {
  const format = item.variants?.[0]?.format?.toLowerCase().replace(/^image\//, '') ?? item.filename.split('.').pop()?.toLowerCase()
  if (format === 'jpg' || format === 'jpeg') return 'image/jpeg'
  if (format === 'png' || format === 'webp' || format === 'avif' || format === 'gif') return `image/${format}`
  if (format === 'heic' || format === 'heif') return `image/${format}`
  return 'application/octet-stream'
}

/**
 * Bounded media resolution for Library rails. Only cells that acquire start
 * work, so offscreen rails never touch the network or the vault. One shared
 * queue admits at most `maxConcurrent` reads at a time; live object URLs are
 * capped at `maxLiveUrls` and decrypted blob bytes at `maxBlobBytes`, evicting
 * unpinned entries LRU-first. Held leases pin their URL — when a new read
 * cannot fit because everything displayed is pinned, the job parks until a
 * release frees headroom rather than revoking a thumb on screen. A single
 * source larger than the whole budget is shown alone and revoked the moment
 * its cell lets go.
 *
 * Saved bytes always win over a remote preview; a read miss falls back to the
 * remote URL without consuming a URL or byte slot — the <img> owns that fetch.
 */
export class LibraryMediaLoader {
  private readonly readLibrary?: (id: string, identity: string) => Promise<Uint8Array | undefined>
  private readonly read: (galleryId: string, entryId: string) => Promise<Uint8Array | undefined>
  private readonly objectUrls: OfflineObjectUrlProvider
  private readonly onRemoteFallback?: (cell: LibraryMediaCell) => void
  private readonly fillRegistry: CacheFillRegistry
  private readonly maxLiveUrls: number
  private readonly maxBlobBytes: number
  private readonly maxConcurrent: number
  private readonly live = new Map<string, LiveEntry>()
  private readonly inflight = new Map<string, Promise<CellOutcome | undefined>>()
  /** Per-gallery fill subscriptions, opened lazily the first time a cell
   *  resolves through its coverId so a thumbnail fill can displace it. */
  private readonly fillListeners = new Map<string, () => void>()
  /** Thumbnail fills observed while a cover read was in flight — the late
   *  read loops and re-reads rather than pooling bytes it knows are stale. */
  private readonly thumbnailFills = new Set<string>()
  private readonly waiting: Array<() => void> = []
  private readonly idleWaiters: Array<() => void> = []
  private readonly budgetWaiters: Array<() => void> = []
  private readonly generations = new Map<string, number>()
  private readonly coverRevisions = new Map<string, number>()
  private liveBytes = 0
  private active = 0
  private released = false

  constructor(options: {
    readLibrary?: (id: string, identity: string) => Promise<Uint8Array | undefined>
    read: (galleryId: string, entryId: string) => Promise<Uint8Array | undefined>
    objectUrls: OfflineObjectUrlProvider
    /** Fires when a cell falls back to its remote preview — the seam a cover
     *  cache uses to vault what the vault was missing. */
    onRemoteFallback?: (cell: LibraryMediaCell) => void
    /** Fill events a cover-backed entry listens for — injectable so a test
     *  can drive arrivals without touching the shared singleton. */
    fillRegistry?: CacheFillRegistry
    maxLiveUrls?: number
    maxBlobBytes?: number
    maxConcurrent?: number
  }) {
    this.read = options.read
    this.readLibrary = options.readLibrary
    this.objectUrls = options.objectUrls
    this.onRemoteFallback = options.onRemoteFallback
    this.fillRegistry = options.fillRegistry ?? cacheFillRegistry
    this.maxLiveUrls = options.maxLiveUrls ?? LIBRARY_MEDIA_MAX_LIVE_URLS
    this.maxBlobBytes = options.maxBlobBytes ?? LIBRARY_MEDIA_MAX_BLOB_BYTES
    this.maxConcurrent = options.maxConcurrent ?? LIBRARY_MEDIA_MAX_CONCURRENT
  }

  /** Resolve media for one visible cell. Concurrent acquires of the same cell
   *  share one job and each receive their own lease. */
  acquire(cell: LibraryMediaCell): Promise<LibraryMediaLease | undefined> {
    if (this.released) return Promise.resolve(undefined)
    const key = keyOf(cell) + (cell.libraryIdentity ? CELL_KEY_SEPARATOR + (this.coverRevisions.get(cell.galleryId) ?? 0) : '')
    const hit = this.live.get(key)
    if (hit) {
      hit.pins += 1
      this.live.delete(key)
      this.live.set(key, hit)
      return Promise.resolve(this.leaseFor(key, hit))
    }
    let task = this.inflight.get(key)
    if (!task) {
      const generation = this.generations.get(cell.galleryId) ?? 0
      task = this.enqueue(() => this.resolve(cell, key, generation))
      this.inflight.set(key, task)
      // finally() would carry a rejection into an unhandled promise —
      // a two-armed then forgets the key either way and settles clean.
      const forget = () => this.inflight.delete(key)
      task.then(forget, forget)
    }
    return task.then((outcome) => {
      if (!outcome || this.released) return undefined
      // Each acquirer pins for itself — dedupe shares the read, not the lease.
      if (outcome.kind !== 'vault') return { src: outcome.src, kind: outcome.kind, release: noopRelease }
      const entry = this.live.get(key)
      // A miss here means the fresh entry was evicted in the gap before the
      // claim landed; the vault still holds the bytes, so the next acquire
      // simply reads again.
      if (!entry) return undefined
      entry.pins += 1
      return this.leaseFor(key, entry)
    })
  }

  // A replacement should not revoke an on-screen lease, nor disturb a
  // neighbouring strip. The old revision ages out under the same LRU.
  refreshCover(galleryId: string): void {
    this.coverRevisions.set(galleryId, (this.coverRevisions.get(galleryId) ?? 0) + 1)
  }

  /** Resolves once no resolve job is running or queued — the priority hint
   *  background cover warm-up waits on before asking the network for a cover
   *  no cell can see. This is a heuristic, not a lock: a job can start the
   *  microtask after the check, and that is fine, because the warm-up fill
   *  it admits is small, bounded, and yields again before the next one. */
  whenIdle(): Promise<void> {
    if (this.released || (this.active === 0 && this.waiting.length === 0)) return Promise.resolve()
    return new Promise((resolve) => this.idleWaiters.push(resolve))
  }

  /** Every live URL for the gallery is revoked and in-flight or parked work
   *  for it dies at its next checkpoint — purge, gallery revision, and
   *  refresh all invalidate this way. */
  invalidate(galleryId: string): void {
    this.generations.set(galleryId, (this.generations.get(galleryId) ?? 0) + 1)
    for (const [key, entry] of [...this.live.entries()]) {
      if (entry.galleryId !== galleryId) continue
      this.evict(key, entry)
    }
    this.wakeBudgetWaiters()
  }

  /** Teardown for unmount, sign-out and account change: queued work stops,
   *  late reads are revoked on arrival, parked jobs settle as misses. */
  release(): void {
    this.released = true
    for (const unsubscribe of this.fillListeners.values()) unsubscribe()
    this.fillListeners.clear()
    this.thumbnailFills.clear()
    for (const [key, entry] of [...this.live.entries()]) this.evict(key, entry)
    this.wakeBudgetWaiters()
    // Parked warm-up admissions must not outlive the loader they wait on.
    for (const wake of this.idleWaiters.splice(0)) wake()
  }

  private async resolve(cell: LibraryMediaCell, key: string, generation: number): Promise<CellOutcome | undefined> {
    if (this.released || this.stale(cell, generation)) return undefined
    const url = await this.vaultUrl(cell, key, generation)
    if (url === undefined) {
      if (this.released || this.stale(cell, generation)) return undefined
      if (cell.remote !== undefined) {
        // The hook is informational: a listener that throws must never
        // turn a recoverable remote preview into a failed resolve.
        try { this.onRemoteFallback?.(cell) } catch {}
        return { kind: 'remote', src: cell.remote }
      }
      return { kind: 'none', src: undefined }
    }
    return { kind: 'vault' }
  }

  private async vaultUrl(cell: LibraryMediaCell, key: string, generation: number): Promise<string | undefined> {
    for (;;) {
      // A vault read error is a miss, not a failure — the cell falls back to
      // its remote preview rather than stranding every acquirer on the job.
      // A lazy `cover:` entry outlives the session that wrote it — the
      // stamp says which source it holds, so a same-id replacement reads
      // as a miss and the next entry in line stands in rather than the
      // cell painting the old source's bytes.
      const readFresh = async (entryId: string): Promise<Uint8Array | undefined> => {
        const bytes = await this.read(cell.galleryId, entryId).catch(() => undefined)
        if (!bytes || !cell.identity || !isCoverEntryId(entryId)) return bytes
        const stamp = await this.read(cell.galleryId, coverSourceEntryId(entryId)).catch(() => undefined)
        const stored = stamp ? textDecoder.decode(stamp) : undefined
        stamp?.fill(0)
        if (stored === cell.identity) return bytes
        bytes.fill(0)
        return undefined
      }
      const current = cell.libraryIdentity && cell.galleryId && this.readLibrary
        ? await this.readLibrary(cell.galleryId, cell.libraryIdentity).catch(() => undefined) : undefined
      if (!current && cell.libraryOnly) return undefined
      const kept = current ?? await readFresh(cell.entryId)
      const bytes = kept ?? (cell.coverId !== undefined ? await readFresh(cell.coverId) : undefined)
      if (this.released || this.stale(cell, generation)) { bytes?.fill(0); return undefined }
      if (!bytes) return undefined
      // A thumbnail fill can land while the cover read is in flight — the
      // bytes in hand are already outranked, so loop and re-read rather
      // than pool a cover the vault has since outgrown.
      if (this.thumbnailFills.delete(key)) { bytes.fill(0); continue }
      const coverBacked = kept === undefined
      if (coverBacked) this.ensureFillListener(cell.galleryId)
      // A frame bigger than the entire budget is still shown — alone. It is
      // marked so release revokes it instead of pooling it for later.
      const oversized = bytes.length > this.maxBlobBytes
      if (oversized) this.evictAllUnpinned()
      if (oversized || this.evictUntilFits(bytes.length)) {
        try {
          const url = this.objectUrls.create(bytes, cell.mimeType)
          const entry: LiveEntry = { galleryId: cell.galleryId, url, bytes: bytes.length, pins: 0, oversized, coverBacked }
          this.liveBytes += entry.bytes
          this.live.set(key, entry)
          return url
        } catch {
          // URL construction is a vault miss too: fall back to the provider
          // preview, and never retain the decrypted source buffer.
          return undefined
        } finally {
          bytes.fill(0)
        }
      }
      bytes.fill(0)
      // Everything live is pinned on screen; park until a release makes an
      // entry evictable rather than revoking a thumb a visitor can see.
      await new Promise<void>((resolve) => this.budgetWaiters.push(resolve))
      if (this.released || this.stale(cell, generation)) return undefined
    }
  }

  private evictAllUnpinned(): void {
    for (const [key, entry] of [...this.live.entries()]) {
      if (entry.pins === 0) this.evict(key, entry)
    }
  }

  private evictUntilFits(incomingBytes: number): boolean {
    while (this.live.size >= this.maxLiveUrls || this.liveBytes + incomingBytes > this.maxBlobBytes) {
      const evictable = [...this.live.entries()].find(([, entry]) => entry.pins === 0)
      if (!evictable) return false
      this.evict(evictable[0], evictable[1])
    }
    return true
  }

  private evict(key: string, entry: LiveEntry): void {
    if (!this.live.delete(key)) return
    this.liveBytes -= entry.bytes
    this.objectUrls.revoke(entry.url)
  }

  private leaseFor(key: string, entry: LiveEntry): LibraryMediaLease {
    let released = false
    return {
      src: entry.url,
      kind: 'vault',
      release: () => {
        if (released) return
        released = true
        const current = this.live.get(key)
        if (current !== entry) return
        current.pins = Math.max(0, current.pins - 1)
        // An oversized source cannot pool — leave and it is gone, per the
        // budget contract. Ordinary entries stay live as an LRU warm pool.
        if (current.pins === 0 && current.oversized) this.evict(key, current)
        this.wakeBudgetWaiters()
      },
    }
  }

  /** A thumbnail landing under an entryId outranks any cover pooled beneath
   *  it: the cover-backed entry is invalidated so the next acquire re-reads
   *  the kept bytes, while an entry filled by ordinary reads keeps its
   *  cache hit. A fill arriving mid-read is recorded for the loop. */
  private ensureFillListener(galleryId: string): void {
    if (this.fillListeners.has(galleryId) || this.released) return
    const prefix = `${galleryId}${CELL_KEY_SEPARATOR}`
    this.fillListeners.set(galleryId, this.fillRegistry.subscribe(galleryId, (item) => {
      if (isCoverEntryId(item.entryId)) return
      const base = `${prefix}${item.entryId}`
      const matches = (key: string) => key === base || key.startsWith(`${base}${CELL_KEY_SEPARATOR}`)
      for (const [key, entry] of [...this.live.entries()]) {
        if (!matches(key) || !entry.coverBacked) continue
        this.evict(key, entry)
        this.wakeBudgetWaiters()
      }
      for (const key of this.inflight.keys()) {
        if (matches(key)) this.thumbnailFills.add(key)
      }
    }))
  }

  private stale(cell: LibraryMediaCell, generation: number): boolean {
    return (this.generations.get(cell.galleryId) ?? 0) !== generation
  }

  private wakeBudgetWaiters(): void {
    const waiters = this.budgetWaiters.splice(0)
    for (const wake of waiters) wake()
  }

  private async enqueue<T>(job: () => Promise<T>): Promise<T> {
    if (this.active >= this.maxConcurrent) {
      await new Promise<void>((resolve) => this.waiting.push(resolve))
    }
    this.active++
    try {
      return await job()
    } finally {
      this.active--
      // A woken queued job has not incremented `active` yet, but it is work
      // all the same — idleness is only honest once the queue itself is empty.
      const next = this.waiting.shift()
      if (next) next()
      else if (this.active === 0) {
        for (const wake of this.idleWaiters.splice(0)) wake()
      }
    }
  }
}

// NUL cannot appear in vault or provider ids, so it separates the pair
// without ambiguity — ("a","bc") and ("ab","c") must not share a cell.
const CELL_KEY_SEPARATOR = '\u0000'
const keyOf = (cell: LibraryMediaCell): string =>
  [cell.galleryId, cell.entryId, cell.coverId, cell.identity, cell.libraryIdentity, cell.libraryOnly ? 'only' : ''].join(CELL_KEY_SEPARATOR)
const noopRelease = (): void => {}
