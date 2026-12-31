/**
 * Event clustering — the wire contract's TypeScript half, and the
 * presentation maths the Library builds out of it.
 *
 * The contract is `docs/event-clustering-bridge-contract.md`: one
 * user-declared raw dump per device, epoch **milliseconds** everywhere on
 * the wire, and a page that does nothing but present what the shell computed.
 * Nothing here clusters anything — the portable engine lives in
 * `crates/event-clustering/` and this file mirrors what the shells answer.
 *
 * Invariant 8: platform-free. No `window`, no Node built-ins, no Capacitor
 * or Tauri. Dates are the only system-observable thing it touches.
 *
 * Every parse degrades instead of throwing. The index the shells hand back
 * is a cache the shell owns — `events-index.json`, never the page's to read
 * or write — so a half-written or future-versioned reply is a fact the
 * Library has to live with, not an exception that may take the rest of the
 * page down with it.
 */

export type EventDayGroup = {
  /** `YYYY-MM-DD` in the capture calendar; unique inside an event. */
  id: string
  /** First frame of that day, epoch ms. */
  date: number
  itemIds: string[]
}

export type EventCluster = {
  /** `evt_` + 20 hex. Stable across rescans. */
  id: string
  startDate: number
  endDate: number
  isMultiDay: boolean
  coverItemId: string
  /** Every member, chronological. Burst frames included. */
  itemIds: string[]
  /** Present exactly when `isMultiDay`. */
  subDays?: EventDayGroup[] | null
}

export type RawDumpFolderStatus = {
  id: string
  label: string
  location: string
  selected: boolean
  isAvailable: boolean
  needsReselection: boolean
  itemCount: number
  /** The id namespace this folder owns — '' for the original bare one. */
  namespace?: string
  /** Where the folder resolves right now; absent while it cannot be reached. */
  path?: string
}

export type RawDumpStatus = {
  configured: boolean
  label: string | null
  /** Configured and reachable: an unmounted drive is configured, not available. */
  isAvailable: boolean
  /** Epoch ms, or null when never indexed. */
  lastIndexedAt: number | null
  eventCount: number
  authorization?: EventPhotosAuthorization
  selectedPhotoCount?: number | null
  downloadCloudOnOpen?: boolean
  folders?: RawDumpFolderStatus[]
}

export type EventPhotosAuthorization = 'notDetermined' | 'denied' | 'restricted' | 'limited' | 'authorized'
export type EventAssetState = 'ready' | 'cloudOnly' | 'downloading' | 'failed' | 'missing'
export type EventAssetImage = { id: string; url: string | null; width: number; height: number; state: EventAssetState; srcUrl?: string | null }
export type EventAssetRequest = { ids: string[]; purpose: 'thumbnail' | 'viewer'; maxPixelSize?: number; allowNetwork?: boolean }
export type EventAssetProgress = { id: string; fraction: number }
export const MAX_EVENT_ASSET_BATCH = 64

/** Opaque, not a filesystem grant. PHAsset identifiers contain slashes;
 * relative-path platforms share this seam, so traversal and controls fail closed. */
export const isEventAssetId = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 4096
  && !/[\u0000-\u001f\u007f\\\\:]/.test(value)
  && !value.split('/').some((part) => !part || part === '.' || part === '..')

export const isEventAssetRequest = (value: EventAssetRequest): boolean =>
  Array.isArray(value.ids) && value.ids.length > 0 && value.ids.length <= MAX_EVENT_ASSET_BATCH
  && value.ids.every(isEventAssetId) && new Set(value.ids).size === value.ids.length
  && (value.purpose === 'thumbnail' || value.purpose === 'viewer')
  && (value.maxPixelSize === undefined || (Number.isInteger(value.maxPixelSize) && value.maxPixelSize > 0 && value.maxPixelSize <= 8192))
  && (value.allowNetwork === undefined || typeof value.allowNetwork === 'boolean')
  && (value.allowNetwork !== true || (value.purpose === 'viewer' && value.ids.length === 1))

/** Local URLs only. In particular encoded traversal cannot turn a reply
 * into a read outside the shell-owned media directories. */
export const isEventAssetFileUrl = (value: unknown): value is string => {
  if (typeof value !== 'string' || value.length > 8192 || !value.startsWith('file:///')) return false
  try {
    const rawPath = decodeURIComponent(value.slice(7))
    if (/[\u0000-\u001f\u007f\\\\?#]/.test(rawPath) || rawPath.split('/').some((part) => part === '.' || part === '..')) return false
    const url = new URL(value)
    return !url.host && !url.search && !url.hash
      && (/\/Caches\/event-thumbs\/[0-9a-f]{64}\.jpg$/.test(rawPath)
        || /\/cache\/event-thumbs\/[0-9a-f]{64}\.jpg$/.test(rawPath)
        || /\/event-originals\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.[a-zA-Z0-9]+$/.test(rawPath))
  } catch { return false }
}

/** Desktop originals are reachable only through opaque, native-issued leases. */
export const isEventAssetLeaseUrl = (value: unknown): value is string =>
  typeof value === 'string'
  && /^(?:manorama-event:\/\/localhost\/|http:\/\/manorama-event\.localhost\/)[0-9a-fA-F]{32}$/.test(value)

/** Android decrypt-on-read: the shell's ContentProvider serves plaintext from
 *  the encrypted cache through Capacitor's content handling. The display URL
 *  is a content:// lease under the provider authority; the file:// `url` still
 *  drives validation and release. */
export const EVENT_ASSET_CONTENT_AUTHORITY = 'in.thecontrarian.manorama.eventassets'
export const isEventAssetContentUrl = (value: unknown): value is string => {
  if (typeof value !== 'string' || value.length > 8192) return false
  if (!value.startsWith(`content://${EVENT_ASSET_CONTENT_AUTHORITY}/`)) return false
  const rawPath = value.slice(`content://${EVENT_ASSET_CONTENT_AUTHORITY}/`.length)
  if (/[\u0000-\u001f\u007f\\?#]/.test(rawPath) || rawPath.split('/').some((part) => part === '.' || part === '..' || !part)) return false
  return /^event-thumbs\/[0-9a-f]{64}\.jpg$/.test(rawPath)
    || /^event-originals\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.[a-zA-Z0-9]+$/.test(rawPath)
}

export const isEventAssetUrl = (value: unknown): value is string =>
  isEventAssetLeaseUrl(value) || isEventAssetFileUrl(value)

export const parseEventAssetImages = (value: unknown, ids: readonly string[]): EventAssetImage[] | null => {
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_EVENT_ASSET_BATCH
    || !ids.every(isEventAssetId) || new Set(ids).size !== ids.length) return null
  const body = asObject(value)
  if (!body || !Array.isArray(body.items) || body.items.length !== ids.length) return null
  const result: EventAssetImage[] = []
  for (let index = 0; index < ids.length; index++) {
    const item = asObject(body.items[index])
    if (!item || item.id !== ids[index] || !isEventAssetId(item.id)
      || !['ready', 'cloudOnly', 'downloading', 'failed', 'missing'].includes(String(item.state))
      || !Number.isInteger(item.width) || !Number.isInteger(item.height)
      || (item.width as number) < 0 || (item.height as number) < 0) return null
    if (item.state === 'ready' ? (!isEventAssetUrl(item.url) || (item.width as number) <= 0 || (item.height as number) <= 0) : item.url !== null) return null
    const srcUrl = item.srcUrl === undefined || item.srcUrl === null ? null : item.srcUrl
    if (srcUrl !== null && !isEventAssetContentUrl(srcUrl)) return null
    result.push({ id: item.id, url: item.url as string | null, width: item.width as number, height: item.height as number, state: item.state as EventAssetState, srcUrl })
  }
  return result
}

export const parseEventAssetProgress = (value: unknown): EventAssetProgress | null => {
  const body = asObject(value)
  return body && isEventAssetId(body.id) && typeof body.fraction === 'number'
    && Number.isFinite(body.fraction) && body.fraction >= 0 && body.fraction <= 1
    ? { id: body.id, fraction: body.fraction } : null
}

export type EventAssetDimensions = { width: number; height: number }

export type RawDumpScanResult = {
  clusters: EventCluster[]
  screenshotCount: number
  /** Diagnostic source information only; never a media URL or filesystem grant. */
  rootPath: string | null
  /** Active scan roots by namespace. Empty/absent on older or non-macOS shells. */
  roots?: Record<string, string>
  /** Intrinsic displayed-pixel dimensions keyed by scan member id. Empty on
   *  older shells; the viewer heals those frames when real pixels decode. */
  dimensions?: Record<string, EventAssetDimensions>
  /** Original byte sizes keyed by scan member id, when the shell knows them.
   *  Creation uses the total only as honest pre-copy disk-pressure text. */
  byteSizes?: Record<string, number>
}

/**
 * `rootPath` is a string on macOS and null on iOS, where there is no path to
 * answer — §3 says the iOS pick answers `label: "Camera Roll"` with
 * `rootPath: null`, while §2's sketch types the field as a bare string.
 * Widened here rather than silently dropped, so one command name keeps
 * meaning the same thing on both devices.
 */
export type RawDumpPick = {
  label: string
  itemCount: number
  rootPath: string | null
}

/** `evt_` + 20 hex: sha256(sourceId | startDateSeconds). The pattern is the
 *  contract's, not a preference — the id lands in `data-*` attributes and in
 *  the viewer's storage key, so a stray quote, space or separator in a
 *  hostile reply would corrupt both. */
export const EVENT_CLUSTER_ID_PATTERN = /^evt_[0-9a-f]{20}$/

/** `YYYY-MM-DD` in the capture calendar, unique inside an event. */
export const EVENT_DAY_ID_PATTERN = /^\d{4}-\d{2}-\d{2}$/

/** A dump is 50,000 frames by plan. Past these bounds a reply is a corrupt
 *  index rather than a timeline, and trying to render it would hang the
 *  Library on the attempt. */
export const MAX_EVENT_MEMBERS = 100_000
export const MAX_EVENT_DAYS = 366

/** A status that cannot be read is the same fact as no declaration at all:
 *  nothing to show. One object, so the UI branches on stages rather than on
 *  nulls. */
export const RAW_DUMP_NOT_CONFIGURED: RawDumpStatus = {
  configured: false,
  label: null,
  isAvailable: false,
  lastIndexedAt: null,
  eventCount: 0,
}

/** Item ids are paths relative to the dump root, or a PHAsset
 *  localIdentifier on iOS. They are opaque to the page but not to the native
 *  filesystem boundary: no absolute path, empty step, dot step, separator
 *  ambiguity, or control character may survive the scan contract. */
const isMemberId = (value: unknown): value is string => {
  if (typeof value !== 'string' || value.length === 0 || value.length > 4096) return false
  if (/[\u0000-\u001f\\:]/.test(value) || value.startsWith('/')) return false
  return !value.split('/').some((part) => part.length === 0 || part === '.' || part === '..')
}

/** Epoch milliseconds, exactly as the wire spells it. A fractional or
 *  negative stamp is not a capture time. */
const isEpochMs = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0

const asObject = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null

/** Display text: a folder's last path component. Newlines are refused
 *  because a label sits inline in a card. */
const asLabel = (value: unknown): string | null => {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > 120 || /[\u0000-\u001f]/.test(trimmed)) return null
  return trimmed
}

/** A path the page never displays, only hands back to the shell: bounded by
 *  the filesystem's own reach rather than a label's width. A cloud-storage
 *  camera backup sits deep — clipping it at 120 characters would break the
 *  join for the whole dump. */
const asPath = (value: unknown): string | null => {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > 4_096 || /[\u0000-\u001f]/.test(trimmed)) return null
  return trimmed
}

const asCount = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0

/** Members in the order the engine gave them. A non-string or an empty list
 *  voids the record rather than silently shortening it: an event whose
 *  membership cannot be trusted is not an event, it is a guess. A duplicate
 *  is the same signal — the engine's list is a set, so a repeat did not come
 *  from the engine. */
const asMemberIds = (value: unknown): string[] | null => {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_EVENT_MEMBERS) return null
  const ids: string[] = []
  const seen = new Set<string>()
  for (const entry of value) {
    if (!isMemberId(entry) || seen.has(entry)) return null
    seen.add(entry)
    ids.push(entry)
  }
  return ids
}

/**
 * One sub-day. A day that does not parse is dropped by the caller rather
 * than voiding the event around it: a trip whose third day reads badly still
 * shows its first two tabs.
 */
export const parseEventDayGroup = (value: unknown): EventDayGroup | null => {
  const body = asObject(value)
  if (!body) return null
  if (typeof body.id !== 'string' || !EVENT_DAY_ID_PATTERN.test(body.id)) return null
  if (!isEpochMs(body.date)) return null
  const itemIds = asMemberIds(body.itemIds)
  if (!itemIds) return null
  return { id: body.id, date: body.date, itemIds }
}

/**
 * One event, or null when its identity or timeline cannot be trusted.
 *
 * The two rules the contract says the UI may rely on are enforced on the way
 * in rather than assumed: `coverItemId` is a member, and `subDays` is
 * non-empty exactly when `isMultiDay`. Breaking either degrades the record
 * instead of dropping it — a stand-in cover, or an event without tabs —
 * because the event's photographs are real whatever the index got wrong.
 */
export const parseEventCluster = (value: unknown): EventCluster | null => {
  const body = asObject(value)
  if (!body) return null
  if (typeof body.id !== 'string' || !EVENT_CLUSTER_ID_PATTERN.test(body.id)) return null
  if (!isEpochMs(body.startDate) || !isEpochMs(body.endDate)) return null
  if (body.endDate < body.startDate) return null
  // The badge is the engine's claim, not a derived one; a missing flag means
  // this reply did not come from the contract.
  if (body.isMultiDay !== true && body.isMultiDay !== false) return null
  const itemIds = asMemberIds(body.itemIds)
  if (!itemIds) return null

  const cluster: EventCluster = {
    id: body.id,
    startDate: body.startDate,
    endDate: body.endDate,
    isMultiDay: body.isMultiDay,
    itemIds,
    // A cover the members do not contain would paint a dead tile, and the
    // first frame is the same stand-in the pre-index grid used before the
    // engine had a preference to voice.
    coverItemId: typeof body.coverItemId === 'string' && itemIds.includes(body.coverItemId)
      ? body.coverItemId
      : itemIds[0],
  }

  if (body.isMultiDay && Array.isArray(body.subDays)) {
    const days = body.subDays
      .slice(0, MAX_EVENT_DAYS)
      .map(parseEventDayGroup)
      .filter((day): day is EventDayGroup => day !== null)
    const members = new Set(itemIds)
    // Tabs only mean something when there is more than one of them and every
    // frame they name is actually in the event.
    if (days.length > 1 && days.every((day) => day.itemIds.every((id) => members.has(id)))) {
      cluster.subDays = days
    }
  }
  return cluster
}

/** Events oldest first, which is both the contract's order and the Library's.
 *  Unreadable records are dropped. Never throws. */
export const parseEventClusters = (value: unknown): EventCluster[] => {
  if (!Array.isArray(value)) return []
  const clusters: EventCluster[] = []
  for (const entry of value) {
    const cluster = parseEventCluster(entry)
    if (cluster) clusters.push(cluster)
  }
  return clusters.sort((a, b) => a.startDate - b.startDate)
}

/**
 * The folder rows in the cheap command's answer. One malformed row discards
 * the list rather than guessing at half of it: the page must not present a
 * partial set of folders as the whole Camera Roll declaration.
 */
/** A folder's display name can run long — a drive is christened whatever
 *  its owner typed — so over-length is clipped to the label limit rather
 *  than discarding every row the shell sent. */
const asFolderLabel = (value: unknown): string | null => {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || /[\u0000-\u001f]/.test(trimmed)) return null
  return trimmed.slice(0, 120)
}

const asFolderStatuses = (value: unknown): RawDumpFolderStatus[] | undefined => {
  if (!Array.isArray(value)) return undefined
  const folders: RawDumpFolderStatus[] = []
  for (const entry of value) {
    const body = asObject(entry)
    if (!body || typeof body.id !== 'string' || !body.id || body.id.length > 64) return undefined
    const label = asFolderLabel(body.label)
    const location = asPath(body.location)
    if (!label || !location) return undefined
    const namespace = typeof body.namespace === 'string' && body.namespace.length <= 64 ? body.namespace : undefined
    const path = typeof body.path === 'string' && body.path ? asPath(body.path) ?? undefined : undefined
    folders.push({
      id: body.id,
      label,
      location,
      selected: body.selected === true,
      isAvailable: body.isAvailable === true,
      needsReselection: body.needsReselection === true,
      itemCount: asCount(body.itemCount),
      ...(namespace !== undefined ? { namespace } : {}),
      ...(path !== undefined ? { path } : {}),
    })
  }
  return folders
}

/**
 * The cheap command's answer, safe to read on every mount. Unknown keys are
 * ignored rather than rejected — unlike a request the server accepts, this is
 * a reply from a shell that may gain a field before this bundle is rebuilt,
 * and blanking the Library over a field the page does not read is the wrong
 * direction to fail in.
 *
 * Null means the shell did not answer the command at all — no object, a
 * rejection, or a build from before the feature. That is a different fact
 * from "configured: false", which is an answer: only the second one is a
 * user who has folders to declare, so only the second may show a control.
 * Invariant 7's rule, applied to the desktop's own older shells.
 */
export const parseRawDumpStatus = (value: unknown): RawDumpStatus | null => {
  const body = asObject(value)
  if (!body) return null
  const photos = ['notDetermined', 'denied', 'restricted', 'limited', 'authorized'].includes(String(body.authorization))
    ? {
        authorization: body.authorization as EventPhotosAuthorization,
        selectedPhotoCount: typeof body.selectedPhotoCount === 'number' && Number.isInteger(body.selectedPhotoCount) && body.selectedPhotoCount >= 0 ? body.selectedPhotoCount : null,
        downloadCloudOnOpen: body.downloadCloudOnOpen === true,
      } : {}
  const folders = asFolderStatuses(body.folders)
  if (body.configured !== true) return Object.keys(photos).length || folders ? { ...RAW_DUMP_NOT_CONFIGURED, ...photos, ...(folders ? { folders } : {}) } : RAW_DUMP_NOT_CONFIGURED
  return {
    ...photos,
    ...(folders ? { folders } : {}),
    configured: true,
    label: asLabel(body.label),
    // Availability is only ever claimed for something configured. A reply
    // that says both ways keeps the honest half: nothing to read.
    isAvailable: body.isAvailable === true,
    lastIndexedAt: isEpochMs(body.lastIndexedAt) ? body.lastIndexedAt : null,
    eventCount: asCount(body.eventCount),
  }
}

const asDimensions = (value: unknown): Record<string, EventAssetDimensions> => {
  const body = asObject(value)
  if (!body) return {}
  const dimensions: Record<string, EventAssetDimensions> = {}
  for (const [id, entry] of Object.entries(body)) {
    const item = asObject(entry)
    if (!isMemberId(id) || !item) continue
    if (!Number.isInteger(item.width) || !Number.isInteger(item.height)) continue
    const width = item.width as number
    const height = item.height as number
    if (width > 0 && height > 0 && width <= 65535 && height <= 65535) dimensions[id] = { width, height }
  }
  return dimensions
}

const asByteSizes = (value: unknown): Record<string, number> => {
  const body = asObject(value)
  if (!body) return {}
  const sizes: Record<string, number> = {}
  for (const [id, entry] of Object.entries(body)) {
    if (!isMemberId(id) || typeof entry !== 'number' || !Number.isFinite(entry) || entry <= 0) continue
    sizes[id] = Math.floor(entry)
  }
  return sizes
}

export const parseRawDumpScanResult = (value: unknown): RawDumpScanResult => {
  const body = asObject(value)
  if (!body) return { clusters: [], screenshotCount: 0, rootPath: null, dimensions: {}, byteSizes: {} }
  return {
    clusters: parseEventClusters(body.clusters),
    screenshotCount: asCount(body.screenshotCount),
    rootPath: asPath(body.rootPath),
    ...(() => {
      const raw = asObject(body.roots)
      if (!raw) return {}
      const roots: Record<string, string> = {}
      for (const [namespace, path] of Object.entries(raw)) {
        const clean = asPath(path)
        if (namespace.length <= 64 && !/[\u0000-\u001f\\:]/.test(namespace) && clean) roots[namespace] = clean
      }
      return Object.keys(roots).length ? { roots } : {}
    })(),
    dimensions: asDimensions(body.dimensions),
    byteSizes: asByteSizes(body.byteSizes),
  }
}

/** A cancelled picker answers null. Anything that is not a labelled answer
 *  is read as a cancel — from the page's side the two are the same event:
 *  the user did not choose a folder. */
export const parseRawDumpPick = (value: unknown): RawDumpPick | null => {
  const body = asObject(value)
  if (!body) return null
  const label = asLabel(body.label)
  if (!label) return null
  return {
    label,
    itemCount: asCount(body.itemCount),
    rootPath: asPath(body.rootPath),
  }
}

/* ── Presentation ────────────────────────────────────────────────────────
 * The engine never names a date; these do. Locale, calendar and time zone are
 * explicit so a card, its accessible name and a test can read the same instant
 * identically. The shells pass the device's resolved preferences; the stable
 * English/Gregorian default keeps server-side rendering deterministic.
 * ───────────────────────────────────────────────────────────────────── */

type EventPluralCategory = 'zero' | 'one' | 'two' | 'few' | 'many' | 'other'

export type EventPresentationMessages = {
  photographCount: Partial<Record<EventPluralCategory, string>>
  selectedPhotoCount: Partial<Record<EventPluralCategory, string>>
  selectedPhotosOnly: string
  multiDay: string
  neverIndexed: string
  indexedJustNow: string
  indexedMinutesAgo: string
  indexedHoursAgo: string
  indexedOn: string
  daysIn: string
  eventDay: string
  cloudOnly: string
  missing: string
  failed: string
  readingPreview: string
}

export type EventPresentationOptions = {
  locale?: string
  calendar?: string
  timeZone?: string
  messages?: Partial<EventPresentationMessages>
}

const DEFAULT_MESSAGES: EventPresentationMessages = {
  photographCount: { one: '{count} photograph', other: '{count} photographs' },
  selectedPhotoCount: { one: 'Showing {count} selected photo', other: 'Showing {count} selected photos' },
  selectedPhotosOnly: 'Selected photos only',
  multiDay: 'Multi-day',
  neverIndexed: 'Never indexed',
  indexedJustNow: 'Indexed just now',
  indexedMinutesAgo: 'Indexed {relative}',
  indexedHoursAgo: 'Indexed {relative}',
  indexedOn: 'Indexed {date}',
  daysIn: 'Days in {date}',
  eventDay: '{event}, {day}',
  cloudOnly: 'Not downloaded',
  missing: 'Photo unavailable',
  failed: 'Preview unavailable',
  readingPreview: 'Reading preview…',
}

const dateFormatters = new Map<string, Intl.DateTimeFormat>()
const numberFormatters = new Map<string, Intl.NumberFormat>()
const pluralRules = new Map<string, Intl.PluralRules>()
const relativeFormatters = new Map<string, Intl.RelativeTimeFormat>()
const listFormatters = new Map<string, Intl.ListFormat>()

const formatterKey = (options: EventPresentationOptions): string =>
  `${options.locale ?? 'en-GB'}|${options.calendar ?? 'gregory'}|${options.timeZone ?? ''}`

const dateFormatter = (options: EventPresentationOptions, includeYear: boolean): Intl.DateTimeFormat => {
  const key = `${formatterKey(options)}|${includeYear}`
  const cached = dateFormatters.get(key)
  if (cached) return cached
  const formatter = new Intl.DateTimeFormat(options.locale ?? 'en-GB', {
    calendar: options.calendar ?? 'gregory',
    ...(options.timeZone === undefined ? {} : { timeZone: options.timeZone }),
    day: 'numeric',
    month: 'short',
    ...(includeYear ? { year: 'numeric' } : {}),
  })
  if (dateFormatters.size >= 8) dateFormatters.clear()
  dateFormatters.set(key, formatter)
  return formatter
}

const numberFormatter = (options: EventPresentationOptions): Intl.NumberFormat => {
  const locale = options.locale ?? 'en-GB'
  let formatter = numberFormatters.get(locale)
  if (!formatter) {
    formatter = new Intl.NumberFormat(locale)
    if (numberFormatters.size >= 8) numberFormatters.clear()
    numberFormatters.set(locale, formatter)
  }
  return formatter
}

const pluralRule = (options: EventPresentationOptions): Intl.PluralRules => {
  const locale = options.locale ?? 'en-GB'
  let rules = pluralRules.get(locale)
  if (!rules) {
    rules = new Intl.PluralRules(locale)
    if (pluralRules.size >= 8) pluralRules.clear()
    pluralRules.set(locale, rules)
  }
  return rules
}

const relativeFormatter = (options: EventPresentationOptions): Intl.RelativeTimeFormat => {
  const locale = options.locale ?? 'en-GB'
  let formatter = relativeFormatters.get(locale)
  if (!formatter) {
    formatter = new Intl.RelativeTimeFormat(locale, { numeric: 'always' })
    if (relativeFormatters.size >= 8) relativeFormatters.clear()
    relativeFormatters.set(locale, formatter)
  }
  return formatter
}

const listFormatter = (options: EventPresentationOptions): Intl.ListFormat => {
  const locale = options.locale ?? 'en-GB'
  let formatter = listFormatters.get(locale)
  if (!formatter) {
    formatter = new Intl.ListFormat(locale, { style: 'long', type: 'conjunction' })
    if (listFormatters.size >= 8) listFormatters.clear()
    listFormatters.set(locale, formatter)
  }
  return formatter
}

const messagesFor = (options: EventPresentationOptions): EventPresentationMessages => {
  if (!options.messages) return DEFAULT_MESSAGES
  return {
    ...DEFAULT_MESSAGES,
    ...options.messages,
    photographCount: { ...DEFAULT_MESSAGES.photographCount, ...options.messages.photographCount },
    selectedPhotoCount: { ...DEFAULT_MESSAGES.selectedPhotoCount, ...options.messages.selectedPhotoCount },
  }
}

const formatMessage = (template: string, values: Record<string, string | number>): string =>
  template.replace(/\{(\w+)\}/g, (match, key: string) => String(values[key] ?? match))

const pluralTemplate = (
  templates: Partial<Record<EventPluralCategory, string>>,
  count: number,
  rules: Intl.PluralRules,
): string => templates[rules.select(count)] ?? templates.other ?? ''

export const deviceEventPresentation = (): EventPresentationOptions => {
  const resolved = new Intl.DateTimeFormat().resolvedOptions()
  return { locale: resolved.locale, calendar: resolved.calendar, timeZone: resolved.timeZone }
}

type CalendarDay = { day: number; month: number; year: number; era: string }

const calendarDay = (epochMs: number, options: EventPresentationOptions): CalendarDay => {
  const parts = dateFormatter(options, true).formatToParts(epochMs)
  const value = (type: Intl.DateTimeFormatPartTypes): string => parts.find((part) => part.type === type)?.value ?? ''
  return { day: Number(value('day')), month: Number(value('month')), year: Number(value('year')), era: value('era') }
}

const sameDay = (a: CalendarDay, b: CalendarDay): boolean =>
  a.day === b.day && a.month === b.month && a.year === b.year && a.era === b.era

const isFormattableDate = (value: unknown): value is number =>
  isEpochMs(value) && !Number.isNaN(new Date(value).getTime())

/** A locale- and calendar-aware span. `Intl.DateTimeFormat` owns range
 * punctuation and field elision; unreadable stamps answer the empty string. */
export const formatDateSpan = (
  startDate: number,
  endDate: number,
  options: EventPresentationOptions = {},
): string => {
  if (!isFormattableDate(startDate) || !isFormattableDate(endDate)) return ''
  const end = Math.max(startDate, endDate)
  const formatter = dateFormatter(options, true)
  if (sameDay(calendarDay(startDate, options), calendarDay(end, options))) return formatter.format(startDate)
  return formatter.formatRange(startDate, end)
}

export const formatEventDateSpan = (cluster: EventCluster, options: EventPresentationOptions = {}): string =>
  formatDateSpan(cluster.startDate, cluster.endDate, options)

/** The frame count in the Library's own voice. Bursts count as the separate
 *  frames the engine kept — the collapse chooses a cover, it does not delete
 *  a photograph, and the card must not imply otherwise. */
export const formatFrameCount = (count: number, options: EventPresentationOptions = {}): string => {
  const value = Number.isFinite(count) && count >= 0 ? Math.floor(count) : 0
  const messages = messagesFor(options)
  const template = pluralTemplate(messages.photographCount, value, pluralRule(options))
  return formatMessage(template, { count: numberFormatter(options).format(value) })
}

export const formatEventFrameCount = (cluster: EventCluster, options: EventPresentationOptions = {}): string =>
  formatFrameCount(cluster.itemIds.length, options)

export const formatSelectedPhotoCount = (count: number | null | undefined, options: EventPresentationOptions = {}): string => {
  const messages = messagesFor(options)
  if (count === null || count === undefined) return messages.selectedPhotosOnly
  const value = Number.isFinite(count) && count >= 0 ? Math.floor(count) : 0
  const template = pluralTemplate(messages.selectedPhotoCount, value, pluralRule(options))
  return formatMessage(template, { count: numberFormatter(options).format(value) })
}

export const formatMultiDayLabel = (options: EventPresentationOptions = {}): string =>
  messagesFor(options).multiDay

export const formatEventPreviewState = (
  state: EventAssetState | undefined,
  options: EventPresentationOptions = {},
): string => {
  const messages = messagesFor(options)
  if (state === 'cloudOnly') return messages.cloudOnly
  if (state === 'missing') return messages.missing
  if (state === 'failed') return messages.failed
  return messages.readingPreview
}

export const formatDaysLabel = (span: string, options: EventPresentationOptions = {}): string =>
  formatMessage(messagesFor(options).daysIn, { date: span })

export const formatEventDayLabel = (
  day: EventDayGroup,
  cluster: EventCluster,
  span: string,
  options: EventPresentationOptions = {},
): string => formatMessage(messagesFor(options).eventDay, {
  event: span,
  day: formatSubDayLabel(day, cluster, options),
})

export const formatEventCardLabel = (
  cluster: EventCluster,
  state: EventAssetState | undefined,
  options: EventPresentationOptions = {},
): string => {
  const parts = [formatEventDateSpan(cluster, options), formatEventFrameCount(cluster, options)]
  if (state && state !== 'ready') parts.push(formatEventPreviewState(state, options))
  return listFormatter(options).format(parts)
}

/** Sub-days in the order the trip happened. The engine answers them in
 *  calendar order already; sorting here means a re-sorted index cannot make
 *  the tabs lie about which day came first. Fewer than two days answers no
 *  tabs at all — one tab is not a choice. */
export const orderedSubDays = (cluster: EventCluster): EventDayGroup[] => {
  const days = cluster.subDays
  if (!days || days.length < 2) return []
  return [...days].sort((a, b) => a.date - b.date || (a.id < b.id ? -1 : 1))
}

/**
 * A tab name for one day: `12 Mar`, or `12 Mar 2026` when the event crosses a
 *  year boundary — inside a trip that spans New Year the bare day is
 *  ambiguous and the year is the only thing that resolves it.
 */
export const formatSubDayLabel = (
  day: EventDayGroup,
  cluster?: EventCluster,
  options: EventPresentationOptions = {},
): string => {
  if (!isFormattableDate(day.date)) return ''
  const start = cluster !== undefined && isFormattableDate(cluster.startDate) ? calendarDay(cluster.startDate, options) : undefined
  const end = cluster !== undefined && isFormattableDate(cluster.endDate) ? calendarDay(cluster.endDate, options) : undefined
  const crossesYear = start !== undefined && end !== undefined && (start.year !== end.year || start.era !== end.era)
  return dateFormatter(options, crossesYear).format(day.date)
}

/**
 * Where a sub-day begins inside the event's own frame order — the index the
 * viewer opens at when a tab is chosen. Falls back to the event's first frame
 * when the day names nothing the event contains, so a stale tab cannot land
 * the viewer outside the gallery it was opened from.
 */
export const subDayStartIndex = (cluster: EventCluster, dayId: string): number => {
  const day = cluster.subDays?.find((entry) => entry.id === dayId)
  if (!day || day.itemIds.length === 0) return 0
  const index = cluster.itemIds.indexOf(day.itemIds[0])
  return index < 0 ? 0 : index
}

/**
 * How long ago the dump was indexed, in the fewest words that stay true.
 * `now` is a parameter rather than `Date.now()` inside the call so the
 * boundaries read the same in a test as on a Mac at 23:59.
 */
export const formatIndexedAgo = (
  lastIndexedAt: number | null,
  now: number,
  options: EventPresentationOptions = {},
): string => {
  const messages = messagesFor(options)
  if (!isFormattableDate(lastIndexedAt)) return messages.neverIndexed
  const since = now - lastIndexedAt
  if (since < 60_000) return messages.indexedJustNow
  if (since < 3_600_000) {
    const minutes = Math.floor(since / 60_000)
    return formatMessage(messages.indexedMinutesAgo, { relative: relativeFormatter(options).format(-minutes, 'minute') })
  }
  if (since < 86_400_000) {
    const hours = Math.floor(since / 3_600_000)
    return formatMessage(messages.indexedHoursAgo, { relative: relativeFormatter(options).format(-hours, 'hour') })
  }
  // Past a day the absolute date is the useful fact; "3 days ago" would age
  // out of meaning the moment the Mac sleeps over a weekend.
  return formatMessage(messages.indexedOn, { date: formatDateSpan(lastIndexedAt, lastIndexedAt, options) })
}


/* ── State mapping ─────────────────────────────────────────────────────
 * The one place the feature's shape is decided from what the shell answered,
 * so the Library section and the Settings control cannot disagree about
 * whether a dump is declared, reachable, awaiting its first index, or empty.
 * ───────────────────────────────────────────────────────────────────── */

export type RawDumpStage =
  /** Nothing declared: the Library shows no section and no teaser. */
  | 'not-configured'
  /** The shell does not answer the command at all — an older build, or a
   *  plain web runtime. No control is honest when nothing can persist. */
  | 'unsupported'
  /** Declared, drive not mounted or folder gone — say so, offer no scan. */
  | 'unavailable'
  /** Declared and reachable, awaiting the scan's answer. */
  | 'indexing'
  /** Indexed, with events worth showing. */
  | 'ready'
  /** Indexed and there is nothing in the dump to group. */
  | 'empty'
  /** The scan itself refused, or the index could not be read at all. */
  | 'failed'

export const rawDumpStage = (
  status: RawDumpStatus | null,
  scan: RawDumpScanResult | null,
  failed: boolean,
): RawDumpStage => {
  if (status === null) return 'unsupported'
  if (!status.configured) return 'not-configured'
  if (!status.isAvailable) return 'unavailable'
  if (failed) return 'failed'
  if (!scan) return 'indexing'
  return scan.clusters.length > 0 ? 'ready' : 'empty'
}


// MARK: - Session merge algebra
//
// Clubbing events is a display convenience, never an index mutation. The
// whole state is a union-find over stable cluster ids; it dies with the app
// session exactly as the curation frame specifies.

export type EventMergeMap = Record<string, string>

export const findEventMergeRoot = (merges: Readonly<EventMergeMap>, id: string): string => {
  const seen = new Set<string>()
  let current = id
  while (merges[current] && merges[current] !== current && !seen.has(current)) {
    seen.add(current)
    current = merges[current]
  }
  return current
}

/** Union two cluster ids. The lexicographically earlier root is kept so the
 *  result is deterministic independent of drag direction. Cycles are impossible
 *  because roots, not arbitrary members, become parents. */
export const mergeEventClusterIds = (merges: Readonly<EventMergeMap>, first: string, second: string): EventMergeMap => {
  const a = findEventMergeRoot(merges, first)
  const b = findEventMergeRoot(merges, second)
  if (a === b) return { ...merges }
  const parent = a < b ? a : b
  const child = a < b ? b : a
  return { ...merges, [child]: parent }
}

/** Remove one whole clubbed component. Every edge touching a constituent is
 *  dropped; edges between outside events are preserved. Because the component
 *  is closed under the union-find, no outside event can point through it. */
export const unmergeEventClusterIds = (merges: Readonly<EventMergeMap>, clusterIds: readonly string[]): EventMergeMap => {
  const members = new Set(clusterIds)
  return Object.fromEntries(Object.entries(merges).filter(([child, parent]) => !members.has(child) && !members.has(parent)))
}

export type EventClusterGroup = EventCluster & {
  /** Constituent scan-cluster ids in chronological order. Length one means
   *  the event stands alone; longer means a session-only club. */
  clusterIds: string[]
}

/** Project scan clusters plus the session union-find into viewing groups.
 *  Constituent event order is chronological; because scan events do not
 *  overlap in time, concatenating their chronological member lists preserves
 *  capture order across the club. */
/** Distinct local calendar days spanned by the members' own spans. */
const spansCalendarDays = (members: readonly EventCluster[]): boolean => {
  const days = new Set<number>()
  for (const member of members) {
    for (const instant of [member.startDate, member.endDate]) {
      const date = new Date(instant)
      days.add(date.getFullYear() * 10000 + (date.getMonth() + 1) * 100 + date.getDate())
    }
  }
  return days.size > 1
}

export const eventClusterGroups = (clusters: readonly EventCluster[], merges: Readonly<EventMergeMap> = {}): EventClusterGroup[] => {
  const byRoot = new Map<string, EventCluster[]>()
  for (const cluster of clusters) {
    const root = findEventMergeRoot(merges, cluster.id)
    const list = byRoot.get(root) ?? []
    list.push(cluster)
    byRoot.set(root, list)
  }
  return [...byRoot.values()].map((members) => {
    members.sort((a, b) => a.startDate - b.startDate)
    const first = members[0]
    const last = members[members.length - 1]
    const itemIds = members.flatMap((cluster) => cluster.itemIds)
    return {
      id: first.id,
      startDate: first.startDate,
      endDate: last.endDate,
      // A merged group is multi-day when its members fall on different
      // calendar days — the raw timestamp comparison this replaces was true
      // of every real merge, since distinct events never share an instant.
      // The calendar is the runtime's local one: the scan clusters in the
      // device's own days, and this projection answers for the same owner.
      isMultiDay: members.some((cluster) => cluster.isMultiDay) || spansCalendarDays(members),
      coverItemId: first.coverItemId,
      itemIds,
      subDays: null,
      clusterIds: members.map((cluster) => cluster.id),
    }
  }).sort((a, b) => a.startDate - b.startDate)
}

/** The title seed for extraction: the event contributing the most picks,
 *  ties broken by the earlier event. It is a default only — the owner names
 *  the gallery in the creation sheet. */
export const dominantEventForSelection = (clusters: readonly EventCluster[], selected: ReadonlySet<string>): EventCluster | null => {
  let best: { cluster: EventCluster; count: number } | null = null
  for (const cluster of clusters) {
    const count = cluster.itemIds.reduce((total, id) => total + (selected.has(id) ? 1 : 0), 0)
    if (!count) continue
    if (!best || count > best.count || (count === best.count && cluster.startDate < best.cluster.startDate)) best = { cluster, count }
  }
  return best?.cluster ?? null
}

/** A user title as a plain folder name. The title itself may contain any
 *  display punctuation; only the filesystem spelling is constrained. */
export const galleryFolderNameForTitle = (title: string): string => {
  const cleaned = title.replace(/[\\/<>"|?*\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim()
    .replace(/^\.+/, '').replace(/[.\s]+$/, '')
  const capped = cleaned.slice(0, 120)
  // …and never longer than 255 UTF-8 bytes — the filesystem component
  // limit — with the cut made at a character boundary, never inside one.
  let out = ''
  let bytes = 0
  for (const char of capped) {
    const cost = new TextEncoder().encode(char).length
    if (bytes + cost > 255) break
    out += char
    bytes += cost
  }
  return out || 'Camera Roll selection'
}

/** Sum the sizes the scan knows. Missing rows contribute zero rather than
 *  blocking creation; the sheet says the total is an estimate in that case. */
export const selectedByteTotal = (selected: ReadonlySet<string>, byteSizes: Readonly<Record<string, number>>): { bytes: number; complete: boolean } => {
  let bytes = 0
  let complete = true
  for (const id of selected) {
    const size = byteSizes[id]
    if (typeof size === 'number' && Number.isFinite(size) && size > 0) bytes += size
    else complete = false
  }
  return { bytes, complete }
}

// MARK: - Copy-to-gallery contract
//
// The curation workflow's extraction step: the picker has chosen needles
// from the haystack and the native side copies the originals byte-exact
// into a folder that registers as a Local gallery. The command validates
// every id against the scan index — the same boundary reveal_event_asset
// uses — so a renderer-constructed id can never reach a file outside the
// declared dump members.

/** Arguments for `copy_event_assets`. `parentPath` names the user-picked
 *  destination parent (the pick itself grants the security scope); the
 *  gallery folder is created inside it under `folderName`. */
export type CopyEventAssetsRequest = {
  ids: string[]
  parentPath: string
  folderName: string
}

/** What the copy answers. `renamed` maps every copied asset id to the
 *  filename it actually landed under — its own leaf name for a clean copy,
 *  the deterministic collision suffix when the name was taken, so the same
 *  dump copied twice produces the same layout. `failed` names the ids that
 *  could not be copied; a partial result is reported, never hidden. */
export type CopyEventAssetsResult = {
  rootPath: string
  copied: number
  failed: string[]
  renamed: Record<string, string>
}

/** A filename a copy landed under: one path component, carrying the same
 *  character discipline as an asset id (no separators, no `:` — a colon in
 *  a member id is refused end to end — no control characters, no
 *  traversal), bounded like the ids it answers to. */
export const isCopyLandingName = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 1024
  && !/[\u0000-\u001f\u007f/\\:]/.test(value)
  && value !== '.' && value !== '..'

export const parseCopyEventAssetsResult = (value: unknown): CopyEventAssetsResult | null => {
  const body = asObject(value)
  if (!body || typeof body.rootPath !== 'string' || body.rootPath.length === 0 || body.rootPath.length > 4096
    || !Number.isInteger(body.copied) || (body.copied as number) < 0
    || !Array.isArray(body.failed) || !body.failed.every(isEventAssetId)) return null
  const renamed = asObject(body.renamed)
  if (!renamed) return null
  const clean: Record<string, string> = {}
  for (const [id, name] of Object.entries(renamed)) {
    if (!isEventAssetId(id) || !isCopyLandingName(name)) return null
    clean[id] = name
  }
  return { rootPath: body.rootPath, copied: body.copied as number, failed: body.failed as string[], renamed: clean }
}

/** Deterministic collision naming for copies: `photo.jpg` → `photo-2.jpg`,
 *  `photo-3.jpg`, … — the suffix inserted before the final extension, never
 *  touching the name's own text. `taken` holds the lowercase names already
 *  claimed in the destination, including earlier copies in the same run. */
export const collisionSafeCopyName = (name: string, taken: ReadonlySet<string>): string => {
  const dot = name.lastIndexOf('.')
  const stem = dot > 0 ? name.slice(0, dot) : name
  const ext = dot > 0 ? name.slice(dot) : ''
  if (!taken.has(name.toLowerCase())) return name
  for (let suffix = 2; ; suffix++) {
    const candidate = `${stem}-${suffix}${ext}`
    if (!taken.has(candidate.toLowerCase())) return candidate
  }
}

// MARK: - Selection
//
// The picker's whole state is one set of asset ids. These three verbs are
// the entire algebra — the same on every platform, so they live here once.

export const toggleSelection = (selected: ReadonlySet<string>, id: string): Set<string> => {
  const next = new Set(selected)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  return next
}

/** The selection in dump order rather than insertion order — creation
 *  copies land in the scan's own recency-first sequence, not in the order
 *  the user happened to tap in. `dumpOrder` is the flattened item id
 *  sequence across all clusters; ids absent from it keep their insertion
 *  order at the end. */
export const orderedSelection = (selected: ReadonlySet<string>, dumpOrder: readonly string[]): string[] => {
  const ordered = new Set(dumpOrder)
  const inOrder = dumpOrder.filter((id) => selected.has(id))
  const remainder = [...selected].filter((id) => !ordered.has(id))
  return [...inOrder, ...remainder]
}
