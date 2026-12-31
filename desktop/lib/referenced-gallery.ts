import { MAX_GALLERY_ITEMS } from '../../packages/core/imagesource'
import type { RawDumpFolderStatus, RawDumpScanResult } from '../../packages/core/event-clustering'
import type { LocalGalleryRecord } from './catalogue'
import type { LocalGalleryItem } from './local-scan'

/**
 * Referenced galleries — the "Keep linked" outcome of event creation.
 *
 * A referenced record owns no bytes and no folder: its items point at
 * members of the event scan they were created from, and opening one
 * resolves those ids against the *current* declared scan, never against
 * anything captured here. The record is therefore a frozen selection and
 * nothing more — reorder, hide, caption, pin and position ride the generic
 * record metadata unchanged, because they never were about paths.
 *
 * The degrade rule is load-bearing: a scan member that vanishes — the dump
 * re-declared elsewhere, the asset deleted from the library — stays in the
 * record with its absence showing in the viewer, exactly the way a cloud
 * gallery keeps a frame the provider can no longer serve. Records are
 * never silently edited, because a gallery that quietly drops photographs
 * is one the owner cannot trust to keep their arrangement.
 */

export const EVENT_SCAN_REFERENCE_KIND = 'event-scan' as const

export type EventScanReference = {
  kind: typeof EVENT_SCAN_REFERENCE_KIND
  roots?: Record<string, string>
}

/** True when the record is scan-referenced — the one question every
 *  path-interpreting consumer must ask before touching `rootPath` or
 *  `item.path`, because for these records neither is a filesystem path:
 *  the root is a creation-time hint at most, and the item path is the
 *  scan-member id verbatim. */
export const isReferencedRecord = (record: LocalGalleryRecord): boolean =>
  record.reference?.kind === EVENT_SCAN_REFERENCE_KIND

/** The membership of a scan — every member of every event. Screenshots
 *  are not here because they are never in events; the curation surfaces
 *  that produce selections share that exclusion, so a referenced record
 *  can never point at one. */
export const scanMemberIds = (scan: RawDumpScanResult): Set<string> => {
  const ids = new Set<string>()
  for (const cluster of scan.clusters) {
    for (const id of cluster.itemIds) ids.add(id)
  }
  return ids
}

export type ReferencedEntry = {
  /** The scan-member id — desktop: root-relative path; mobile: the asset
   *  store's identifier. Stored verbatim as both the item id and its
   *  path, and never interpreted as a filesystem location. */
  id: string
  /** The display name — the filename where the platform has one. */
  name: string
}

/**
 * Assemble the record for one ordered selection. Returns null rather than
 * a partial answer when the selection cannot honestly become a gallery:
 * empty, over the viewer's item cap, or carrying an entry with no id or
 * name. Silently dropping frames the user picked is the one failure shape
 * creation must never have — the sheet validates beforehand, and this is
 * the last line, not the first.
 *
 * Dimensions come from the scan's own dictionaries when it measured them;
 * absent dims are the viewer's heal-on-decode path, same as any local row.
 */
export const buildReferencedRecord = (options: {
  /** The catalogue row id — a UUID the caller mints. */
  id: string
  title: string
  entries: readonly ReferencedEntry[]
  scan: RawDumpScanResult
  /** The scan root at creation time — a debugging hint on desktop, empty
   *  on mobile where no filesystem root exists. NEVER read for serving:
   *  resolution joins the current declared scan root instead, so a moved
   *  or re-mounted dump keeps serving with zero migration. */
  rootPath: string
  /** ISO stamps — injected so the helper stays pure. */
  now: string
}): LocalGalleryRecord | null => {
  const seen = new Set<string>()
  const entries: ReferencedEntry[] = []
  for (const entry of options.entries) {
    if (!entry.id || !entry.name) return null
    if (seen.has(entry.id)) continue
    seen.add(entry.id)
    entries.push(entry)
  }
  if (entries.length === 0 || entries.length > MAX_GALLERY_ITEMS) return null
  const title = options.title.trim()
  if (!title) return null
  const items: LocalGalleryItem[] = entries.map((entry) => {
    const dims = options.scan.dimensions?.[entry.id]
    return {
      id: entry.id,
      name: entry.name,
      path: entry.id,
      ...(dims ? { width: dims.width, height: dims.height } : {}),
    }
  })
  return {
    id: options.id,
    title,
    rootPath: options.rootPath,
    sourceKind: 'folder',
    itemCount: items.length,
    items,
    reference: {
      kind: EVENT_SCAN_REFERENCE_KIND,
      ...(options.scan.roots && Object.keys(options.scan.roots).some((namespace) => namespace !== '')
        ? {
            roots: Object.fromEntries(Object.entries(options.scan.roots).filter(([namespace]) => namespace !== '')),
          }
        : {}),
    },
    creationSource: 'camera-roll',
    addedAt: options.now,
    lastSeenAt: options.now,
  }
}

/**
 * The serving view of a referenced record's items: `path` joined onto the
 * dump root so the ordinary local-media channel — `assetUrl`, the scheme
 * handler's granted-root containment check, `readFileRange` — answers
 * exactly as it does for a folder the gallery owns. The dump is a root
 * the user granted through the picker, so this is not a capability
 * widening: the bytes served are the ones the lease window already
 * authorizes, through the channel a local gallery already uses, and the
 * member that vanishes fails to load precisely the way a deleted file in
 * a folder gallery does — the equivalence is the point.
 *
 * The id is never rewritten: membership validation keeps answering
 * against the scan, and only the serving path is joined. A record with
 * no rootPath — mobile-created, where no filesystem root exists — joins
 * to nothing and the lease-backed viewer remains its serving path.
 */
const namespaceRoot = (roots: Record<string, string>, namespace: string): string | undefined =>
  Object.prototype.hasOwnProperty.call(roots, namespace) && typeof roots[namespace] === 'string'
    ? roots[namespace]
    : undefined

const referencedItemPath = (record: LocalGalleryRecord, id: string, fallback: string): string => {
  const roots = record.reference?.roots ?? {}
  const slash = id.indexOf('/')
  if (slash > 0) {
    const namespace = id.slice(0, slash)
    const root = namespaceRoot(roots, namespace)?.replace(/\/+$/, '')
    if (root) return `${root}/${id.slice(slash + 1)}`
  }
  const root = record.rootPath.replace(/\/+$/, '')
  return root ? `${root}/${id}` : fallback
}

export const referencedServingItems = (record: LocalGalleryRecord): LocalGalleryItem[] =>
  record.items.map((item) => ({ ...item, path: referencedItemPath(record, item.id, item.path) }))

/**
 * Re-point a referenced record at where its folders resolve NOW. The roots
 * a record carries are a snapshot of the scan it was created from; a drive
 * that remounts elsewhere or a folder the owner moved and re-pinned would
 * otherwise keep serving from a path that no longer exists. Rows without a
 * current resolution — the drive is offline — update nothing: the last
 * known root is exactly as useful as any other guess while nothing can be
 * read anyway, and wiping it would only lose the hint. Returns null when
 * nothing moved, so callers can skip the write in the common case.
 */
export const refreshedReferencedRecord = (
  record: LocalGalleryRecord,
  rows: readonly RawDumpFolderStatus[],
): LocalGalleryRecord | null => {
  if (!isReferencedRecord(record)) return null
  let rootPath = record.rootPath
  let roots = record.reference?.roots ?? {}
  let changed = false
  for (const row of rows) {
    if (row.namespace === undefined || !row.path) continue
    if (row.namespace === '') {
      if (rootPath !== row.path) {
        rootPath = row.path
        changed = true
      }
    } else if (roots[row.namespace] !== row.path) {
      roots = { ...roots, [row.namespace]: row.path }
      changed = true
    }
  }
  if (!changed) return null
  return { ...record, rootPath, reference: { ...record.reference, kind: EVENT_SCAN_REFERENCE_KIND, roots } }
}

/** The one-item form of the serving join — card covers, strip frames and
 *  preview slots that hold a single item rather than the list. */
export const referencedServingPath = (record: LocalGalleryRecord, item: LocalGalleryItem): string =>
  referencedItemPath(record, item.id, item.path)


export const scanReferenceAvailable = (status: { configured: boolean; isAvailable: boolean; folders?: { isAvailable: boolean }[] } | null): boolean =>
  status?.folders ? status.folders.some((folder) => folder.isAvailable) : Boolean(status?.configured && status.isAvailable)

export type ReferencedValidation = {
  /** Ids the current scan still knows, in record order. */
  present: string[]
  /** Ids the scan no longer knows — re-declared away, deleted at the
   *  source. They stay in the record; this list is how the viewer knows
   *  which frames wear the unavailable treatment. */
  missing: string[]
  /** True when nothing is missing — the common case, cheap to test. */
  complete: boolean
}

/**
 * Validate a referenced record against scan membership. Purely a read:
 * the record is never mutated here, because membership answers change as
 * the user re-declares scans and a destructive write would make a
 * temporary state permanent.
 */
export const validateReferencedRecord = (
  record: LocalGalleryRecord,
  memberIds: ReadonlySet<string>,
): ReferencedValidation => {
  const present: string[] = []
  const missing: string[] = []
  for (const item of record.items) {
    if (memberIds.has(item.id)) present.push(item.id)
    else missing.push(item.id)
  }
  return { present, missing, complete: missing.length === 0 }
}
