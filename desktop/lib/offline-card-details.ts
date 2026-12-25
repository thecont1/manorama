import { offlineGalleryId, type OfflineGalleryStore } from '../../native/lib/offline-gallery'
import { localCoverGalleryId } from './local-covers'

/**
 * Card details for the offline Library grid — the count and provenance
 * line the online Library carries under every title.
 *
 * The snapshot rows are a deliberately minimal cryptographic ownership
 * document: they attest WHAT the owner may open, and not one field more.
 * Display facts — how many photographs, from which provider, on which
 * device — are not evidence and never become it. They live here instead,
 * vaulted as display cache beside the covers, written by the online
 * Library as it paints the very cards whose facts they carry, read by the
 * offline grid through the same read-only, per-row-scoped bargain as the
 * cover bytes. A miss is not a hole: the card simply carries no detail
 * line until the next online visit warms one, exactly as an unwarmed
 * cover leaves the tile honestly unpainted.
 *
 * What the line says is the detail as of the copy the device actually
 * holds — not the live cloud state — because the offline gallery that
 * opens IS that copy. Both are warmed by the same visits.
 */

export type OfflineCardDetail = {
  stills: number
  videos: number
  hidden: number
  /** Cloud rows: the provider label the online card names — "Dropbox",
   *  "Google Drive". Folder rows never carry one. */
  source?: string
  /** Folder rows: the device pill as the online legend renders it — the
   *  short name and the palette slot, captured together so the pill
   *  offline is the pill online, colour included. */
  device?: { label: string; colour: number | null }
  /** Folder rows: the record's current first VISIBLE item — the cover
   *  item the online grid derives from. This is the offline resolver's
   *  only honest knowledge of what the cover should be: a cover whose
   *  stamp names another item is stale — reordered away, or worse,
   *  concealing the photograph the cover shows — and the tile stays
   *  unpainted rather than leaking it. */
  coverItemId?: string
}

export const CARD_DETAIL_ENTRY_ID = 'detail:card'

type DetailStore = Pick<OfflineGalleryStore, 'readThumbnail' | 'ensureCoverBytes'>

/** The narrow locator the vault scope derivation actually needs. The
 *  offline reader hands in whole snapshot rows; the online writer only
 *  knows what the card it just painted knows — it never sees the
 *  ownership document, and the detail is not part of it. */
export type OfflineCardDetailRowRef =
  | { kind: 'cloud'; owner: string; slug: string }
  | { kind: 'mirror' | 'local'; id: string }

/** The detail vaults in the row's own cover scope — cloud rows in the
 *  gallery scope their covers already use, folder rows under the record
 *  scope lane-1 derivation writes to. */
const detailScope = async (row: OfflineCardDetailRowRef): Promise<string> =>
  row.kind === 'cloud'
    ? offlineGalleryId({ owner: row.owner, slug: row.slug })
    : localCoverGalleryId(row.id)

const encodeDetail = (detail: OfflineCardDetail): string => JSON.stringify({
  coverItemId: detail.coverItemId ?? null,
  device: detail.device ?? null,
  hidden: detail.hidden,
  source: detail.source ?? null,
  stills: detail.stills,
  videos: detail.videos,
})

const decodeDetail = (bytes: Uint8Array): OfflineCardDetail | undefined => {
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    return undefined
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  const record = parsed as Record<string, unknown>
  const keys = Object.keys(record)
  if (keys.length !== 6 || !keys.every((key) => ['coverItemId', 'device', 'hidden', 'source', 'stills', 'videos'].includes(key))) return undefined
  const { coverItemId, device, hidden, source, stills, videos } = record
  if (typeof stills !== 'number' || stills < 0 || typeof videos !== 'number' || videos < 0 ||
      typeof hidden !== 'number' || hidden < 0) return undefined
  if (source !== null && typeof source !== 'string') return undefined
  if (coverItemId !== null && typeof coverItemId !== 'string') return undefined
  if (device !== null) {
    if (!device || typeof device !== 'object' || Array.isArray(device)) return undefined
    const pill = device as Record<string, unknown>
    if (typeof pill.label !== 'string' || !pill.label.trim()) return undefined
    if (pill.colour !== null && (typeof pill.colour !== 'number' || pill.colour < 0)) return undefined
  }
  return {
    stills,
    videos,
    hidden,
    ...(typeof source === 'string' && source ? { source } : {}),
    ...(device && typeof device === 'object'
      ? { device: { label: (device as { label: string }).label, colour: (device as { colour: number | null }).colour } }
      : {}),
    ...(typeof coverItemId === 'string' && coverItemId ? { coverItemId } : {}),
  }
}

// A provisional badge and the registered device can land in either order
// during cold boot. Serialize only writes to the same folder, and never
// let a pending registration postpone an updated cover identity.
const folderWrites = new WeakMap<DetailStore, Map<string, Promise<void>>>()

/** Vault the card detail one row of the online Library just painted. The
 *  payload's own canonical string is the staleness identity: a count that
 *  changes rewrites the entry, an unchanged one never pays the write. All
 *  dedupe and headroom discipline is the store's cover machinery — a
 *  detail is a few hundred bytes of the same eviction-fodder class. */
export const vaultOfflineCardDetail = async (options: {
  store: DetailStore
  row: OfflineCardDetailRowRef
  detail: OfflineCardDetail
  pendingDevice?: boolean
  signal?: AbortSignal
}): Promise<void> => {
  const { store, row, detail, signal } = options
  if (!store.ensureCoverBytes || signal?.aborted) return
  const write = async () => {
    if (signal?.aborted) return
    const prior = options.pendingDevice && row.kind === 'local'
      ? await readOfflineCardDetail(store, row).catch(() => undefined)
      : undefined
    // Never reuse a previous cover item or count to rescue a badge.
    const device = prior?.device
    const canonical = encodeDetail(device && device.colour !== null ? { ...detail, device } : detail)
    const galleryId = await detailScope(row)
    if (signal?.aborted) return
    await store.ensureCoverBytes?.({
      galleryId,
      entryId: CARD_DETAIL_ENTRY_ID,
      itemId: row.kind === 'cloud' ? row.slug : row.id,
      identity: canonical,
      mimeType: 'application/json',
      load: async () => new TextEncoder().encode(canonical),
      signal,
    })
  }
  if (row.kind === 'cloud') return write().catch(() => undefined)
  let writes = folderWrites.get(store)
  if (!writes) {
    writes = new Map()
    folderWrites.set(store, writes)
  }
  const previous = writes.get(row.id)
  const task = (previous ? previous.then(write) : write()).catch(() => undefined)
  writes.set(row.id, task)
  await task
  if (writes.get(row.id) === task) writes.delete(row.id)
}

/** Read the vaulted detail for one listed row — undefined when nothing is
 *  warmed yet, the entry was evicted, or the bytes fail validation. A
 *  detail is recognition, not evidence: every failure degrades to no
 *  detail line, never to an error surface. */
export const readOfflineCardDetail = async (
  store: DetailStore,
  row: OfflineCardDetailRowRef,
): Promise<OfflineCardDetail | undefined> => {
  const bytes = await store.readThumbnail(await detailScope(row), CARD_DETAIL_ENTRY_ID, { readOnly: true }).catch(() => undefined)
  if (!bytes) return undefined
  try {
    return decodeDetail(bytes)
  } finally {
    bytes.fill(0)
  }
}
