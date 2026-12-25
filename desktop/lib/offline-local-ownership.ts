import { DEVICE_GALLERY_ID_PATTERN, MAX_GALLERY_TITLE_LENGTH, type DeviceGallery } from '../../packages/core/device-gallery'
import { MAX_GALLERY_ITEMS } from '../../packages/core/imagesource'
import { UUID_PATTERN, type LocalCatalogue, type LocalGalleryRecord } from './catalogue'
import { normalizeRootPath } from './folder-drop'
import { isDesktopImageName, joinPath } from './local-scan'
import { canonicalSavedRows, type Attestation, type SavedLocalRow, type SavedMirrorRow, type SavedRow } from './offline-library'

/** The narrow native evidence reply for one committed folder scan. Device
 *  and inode numbers are unsigned decimal strings because JS numbers cannot
 *  represent every platform inode exactly. The resolver grants no path
 *  access here — it only proves identity, so this interface deliberately
 *  has no file bytes, URLs, bookmarks or handles. */
export type LocalProbeReply = {
  root: { device: string; inode: string }
  items: Array<{ id: string; device: string; inode: string }>
}

/** Probe exactly the committed item ids, in committed order, beneath one
 *  normalized root. Implementations must answer only identity metadata and
 *  must fail rather than guess when the grant, root or any member cannot
 *  be proved. */
export type LocalOwnershipProbe = (
  rootPath: string,
  itemIds: readonly string[],
) => Promise<LocalProbeReply>

export type LocalOwnershipExclusionReason =
  | 'all-concealed'
  | 'foreign-device-catalogue'
  | 'scan-referenced'
  | 'scanner-inconsistent'
  | 'probe-unavailable'
  | 'owner-unconfirmed'

export type LocalOwnershipExclusion = {
  recordId: string
  reason: LocalOwnershipExclusionReason
}

export type UnprovenLocalConfirmationReason =
  | 'mirror-absent'
  | 'mirror-mismatch'
  | 'mirror-duplicate'
  | 'mirror-foreign-device'

/** The privacy-safe confirmation row shown to the signed-in owner. It is
 *  a projection of the already-local catalogue and server mirror metadata;
 *  it never carries the root path or item names. */
export type UnprovenLocalConfirmation = {
  id: string
  title: string
  sourceKind: 'folder' | 'card'
  itemCount: number
  hidden: boolean
  reason: UnprovenLocalConfirmationReason
}

export type FolderOwnershipSnapshot = {
  rows: Array<SavedMirrorRow | SavedLocalRow>
  exclusions: LocalOwnershipExclusion[]
  confirmations: UnprovenLocalConfirmation[]
}

export type LocalOwnershipConfirmation = {
  /** Stable catalogue UUIDs the owner explicitly approved in the
   *  confirmation step. Preselection alone is not consent. */
  confirmedIds: readonly string[]
  /** True only after the owner completed the confirmation step. */
  complete: boolean
}

export type BuildLocalOwnershipSnapshotInput = {
  /** Immutable server account id. Slugs and device labels never join. */
  account: string
  catalogue: LocalCatalogue
  /** The shell's stable device id — the same identity written into every
   *  mirror this catalogue owns. */
  nativeDeviceId: string
  /** Owner-authenticated device-gallery rows. These are metadata mirrors,
   *  never proof by themselves. */
  mirrors: readonly DeviceGallery[]
  probe: LocalOwnershipProbe
  confirmation?: LocalOwnershipConfirmation
}

const invalidInput = (): never => { throw Error('Invalid local ownership input') }
class LocalProbeShapeError extends Error {
  constructor() {
    super('Invalid local probe')
    this.name = 'LocalProbeShapeError'
  }
}
const invalidProbe = (): never => { throw new LocalProbeShapeError() }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const nonempty = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0
const hasOnlyKeys = (value: Record<string, unknown>, allowed: readonly string[]): boolean =>
  Object.keys(value).every((key) => allowed.includes(key))
const uint64String = (value: unknown): value is string => {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]{0,19})$/.test(value)) return false
  try {
    return BigInt(value) <= 18446744073709551615n
  } catch {
    return false
  }
}

const requireMirror = (value: unknown): DeviceGallery => {
  if (!isRecord(value)) invalidInput()
  const body = value as Record<string, unknown>
  const allowed = ['id', 'title', 'sourceKind', 'itemCount', 'deviceId', 'publicGallerySlug', 'hidden', 'updatedAt', 'createdAt', 'readOnly']
  if (!hasOnlyKeys(body, allowed)) invalidInput()
  if (typeof body.id !== 'string' || !DEVICE_GALLERY_ID_PATTERN.test(body.id)) invalidInput()
  if (typeof body.title !== 'string' || !body.title.trim() || body.title.trim().length > MAX_GALLERY_TITLE_LENGTH) invalidInput()
  if (body.sourceKind !== 'folder' && body.sourceKind !== 'card') invalidInput()
  if (typeof body.itemCount !== 'number' || !Number.isInteger(body.itemCount) ||
      body.itemCount < 0 || body.itemCount > MAX_GALLERY_ITEMS) invalidInput()
  if (typeof body.deviceId !== 'string' || !DEVICE_GALLERY_ID_PATTERN.test(body.deviceId)) invalidInput()
  if (body.publicGallerySlug !== undefined && typeof body.publicGallerySlug !== 'string') invalidInput()
  if (body.hidden !== undefined && typeof body.hidden !== 'boolean') invalidInput()
  if (typeof body.updatedAt !== 'string') invalidInput()
  if (body.createdAt !== undefined && typeof body.createdAt !== 'string') invalidInput()
  if (body.readOnly !== undefined && typeof body.readOnly !== 'boolean') invalidInput()
  return value as DeviceGallery
}

const requireCatalogue = (value: unknown): LocalCatalogue => {
  if (!isRecord(value)) invalidInput()
  const body = value as Record<string, unknown>
  if (body.version !== 1 ||
      typeof body.deviceId !== 'string' || !UUID_PATTERN.test(body.deviceId) ||
      !nonempty(body.deviceLabel) || !Array.isArray(body.galleries)) invalidInput()
  if (body.syncGeneration !== undefined &&
      (typeof body.syncGeneration !== 'number' || !Number.isSafeInteger(body.syncGeneration) || body.syncGeneration < 0)) invalidInput()
  for (const entry of body.galleries as unknown[]) {
    if (!isRecord(entry)) invalidInput()
    const candidate = entry as Record<string, unknown>
    if (typeof candidate.id !== 'string' || !UUID_PATTERN.test(candidate.id) ||
        typeof candidate.rootPath !== 'string' ||
        typeof candidate.title !== 'string' ||
        (candidate.sourceKind !== 'folder' && candidate.sourceKind !== 'card') ||
        typeof candidate.itemCount !== 'number' || !Number.isSafeInteger(candidate.itemCount) || candidate.itemCount < 0 ||
        !Array.isArray(candidate.items) ||
        (candidate.hidden !== undefined && (!Array.isArray(candidate.hidden) || (candidate.hidden as unknown[]).some((id) => typeof id !== 'string'))) ||
        (candidate.reference !== undefined && (!isRecord(candidate.reference) || (candidate.reference as Record<string, unknown>).kind !== 'event-scan'))) {
      invalidInput()
    }
  }
  return value as LocalCatalogue
}

const controlCharacters = /[\u0000-\u001f\u007f]/
const textEncoder = new TextEncoder()
const utf8Length = (value: string): number => textEncoder.encode(value).length
const absolutePath = (path: string): boolean =>
  path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path) || /^[\\/]{2}/.test(path)

const wellformedMemberName = (id: string): boolean =>
  id.length > 0 && utf8Length(id) <= 1024 && !controlCharacters.test(id) &&
  !id.includes('/') && !id.includes('\\') && isDesktopImageName(id)

/** Semantic scan consistency. This cannot prove the folder is unchanged —
 *  only the native probe can — but it rejects catalogue rows whose shape no
 *  current scanner or editor could have committed. */
const scanConsistent = (record: LocalGalleryRecord, normalizedRoot: string): boolean => {
  if (!normalizedRoot || controlCharacters.test(normalizedRoot) || !absolutePath(normalizedRoot)) return false
  if (!record.title.trim() || record.title.trim().length > MAX_GALLERY_TITLE_LENGTH) return false
  if (record.hiddenAt !== undefined && record.hiddenAt !== null &&
      (typeof record.hiddenAt !== 'string' || !record.hiddenAt.trim())) return false
  if (record.items.length > MAX_GALLERY_ITEMS) return false
  const countMatches = record.itemCount === record.items.length ||
    (record.itemCount > MAX_GALLERY_ITEMS && record.items.length === MAX_GALLERY_ITEMS)
  if (!countMatches) return false
  const ids = new Set<string>()
  for (const item of record.items) {
    if (!item || typeof item !== 'object') return false
    if (typeof item.id !== 'string' || item.id !== item.name || !wellformedMemberName(item.id)) return false
    if (ids.has(item.id)) return false
    ids.add(item.id)
    if (item.path !== joinPath(normalizedRoot, item.id) || controlCharacters.test(item.path)) return false
    if ((item.width !== undefined && (typeof item.width !== 'number' || !Number.isFinite(item.width) || item.width <= 0)) ||
        (item.height !== undefined && (typeof item.height !== 'number' || !Number.isFinite(item.height) || item.height <= 0))) return false
  }
  const hiddenIds = new Set<string>()
  for (const hidden of record.hidden ?? []) {
    if (!ids.has(hidden) || hiddenIds.has(hidden)) return false
    hiddenIds.add(hidden)
  }
  return true
}

const requireProbeReply = (value: unknown, itemIds: readonly string[]): LocalProbeReply => {
  if (!isRecord(value)) invalidProbe()
  const body = value as Record<string, unknown>
  if (!hasOnlyKeys(body, ['root', 'items']) || !isRecord(body.root)) invalidProbe()
  const root = body.root as Record<string, unknown>
  if (!hasOnlyKeys(root, ['device', 'inode']) ||
      !uint64String(root.device) || !uint64String(root.inode)) invalidProbe()
  if (!Array.isArray(body.items) || body.items.length !== itemIds.length) invalidProbe()
  const items = (body.items as unknown[]).map((entry, index) => {
    if (!isRecord(entry)) invalidProbe()
    const member = entry as Record<string, unknown>
    if (!hasOnlyKeys(member, ['id', 'device', 'inode']) ||
        member.id !== itemIds[index] || !uint64String(member.device) || !uint64String(member.inode)) invalidProbe()
    return { id: member.id as string, device: member.device as string, inode: member.inode as string }
  })
  return {
    root: { device: root.device as string, inode: root.inode as string },
    items,
  }
}

const sha256Hex = async (text: string): Promise<string> => {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

/** Digest the exact ownership facts being attested. Item order is part of
 *  the committed scan because the gallery's persisted order is meaningful;
 *  hidden membership is an unordered set and is therefore sorted. Paths,
 *  filenames and item ids never appear in the snapshot row itself — only in
 *  this opaque digest. */
const digestLocalSource = async (
  nativeDeviceId: string,
  record: LocalGalleryRecord,
  normalizedRoot: string,
  proof: LocalProbeReply,
): Promise<string> => {
  const hidden = [...new Set(record.hidden ?? [])].sort()
  const concealed = new Set(hidden)
  return sha256Hex(JSON.stringify([
    'manorama.local-source.v1',
    nativeDeviceId,
    record.id,
    normalizedRoot,
    [proof.root.device, proof.root.inode],
    record.items.map((item, index) => {
      const member = proof.items[index]
      return [item.id, member.device, member.inode, concealed.has(item.id)]
    }),
    hidden,
  ]))
}

export type LocalOwnershipProof =
  | { status: 'ready'; normalizedRoot: string; digest: string }
  | { status: 'scan-referenced' | 'scanner-inconsistent' | 'probe-unavailable' }

/** Prove one catalogue record against the live filesystem without deciding
 *  whether its server mirror is exact. The helper is shared by enrollment —
 *  where an unproven but otherwise eligible record may be explicitly
 *  confirmed — and by offline reopening, where only an exact digest match
 *  against an authenticated row is evidence. A native shape violation still
 *  invalidates the evidence machinery; an ordinary missing or moved folder
 *  is only `probe-unavailable`. */
export const proveLocalRecordOwnership = async (input: {
  record: LocalGalleryRecord
  nativeDeviceId: string
  probe: LocalOwnershipProbe
}): Promise<LocalOwnershipProof> => {
  if (!input || typeof input !== 'object' || !isRecord(input.record) ||
      typeof input.nativeDeviceId !== 'string' || !UUID_PATTERN.test(input.nativeDeviceId) ||
      typeof input.probe !== 'function') invalidInput()
  const record = input.record
  if (record.reference) return { status: 'scan-referenced' }
  const normalizedRoot = normalizeRootPath(record.rootPath)
  if (!scanConsistent(record, normalizedRoot)) return { status: 'scanner-inconsistent' }

  const itemIds = record.items.map((item) => item.id)
  let proof: LocalProbeReply
  try {
    proof = requireProbeReply(await input.probe(normalizedRoot, itemIds), itemIds)
  } catch (error) {
    if (error instanceof LocalProbeShapeError) throw error
    return { status: 'probe-unavailable' }
  }
  return {
    status: 'ready',
    normalizedRoot,
    digest: await digestLocalSource(input.nativeDeviceId, record, normalizedRoot, proof),
  }
}

export type LocalOwnershipVerificationInput = {
  /** Untrusted current catalogue state. Malformed or foreign-device state
   *  proves nothing; it is never repaired or substituted offline. */
  catalogue: unknown
  nativeDeviceId: string
  probe: LocalOwnershipProbe
}

export type VerifiedLocalSavedRow = {
  record: LocalGalleryRecord
  normalizedRoot: string
  digest: string
}

/** Re-prove one authenticated folder row against current catalogued state.
 *  The row itself supplies the account, stable id, hidden state and digest;
 *  the catalogue supplies only the path and scan facts being tested. Any
 *  ambiguity or drift is absence of evidence, never a repair. */
export const verifyLocalSavedRow = async (
  row: SavedMirrorRow | SavedLocalRow,
  input: LocalOwnershipVerificationInput,
): Promise<VerifiedLocalSavedRow | null> => {
  if (!isRecord(row) || (row.kind !== 'mirror' && row.kind !== 'local') ||
      typeof row.account !== 'string' || !row.account.trim() ||
      typeof row.id !== 'string' || !UUID_PATTERN.test(row.id) ||
      typeof row.sourceDigest !== 'string' || !/^[0-9a-f]{64}$/.test(row.sourceDigest) ||
      typeof row.hidden !== 'boolean' || typeof row.title !== 'string' || !row.title.trim()) invalidInput()
  if (!input || typeof input !== 'object' ||
      typeof input.nativeDeviceId !== 'string' || !UUID_PATTERN.test(input.nativeDeviceId) ||
      typeof input.probe !== 'function') invalidInput()

  let catalogue: LocalCatalogue
  try {
    catalogue = requireCatalogue(input.catalogue)
  } catch {
    return null
  }
  if (catalogue.deviceId !== input.nativeDeviceId) return null
  const matches = catalogue.galleries.filter((record) => record.id === row.id)
  if (matches.length !== 1) return null
  const record = matches[0]
  if (Boolean(record.hiddenAt) !== row.hidden) return null

  const proof = await proveLocalRecordOwnership({
    record,
    nativeDeviceId: input.nativeDeviceId,
    probe: input.probe,
  })
  if (proof.status !== 'ready' || proof.digest !== row.sourceDigest) return null
  return { record, normalizedRoot: proof.normalizedRoot, digest: proof.digest }
}

/** Current live-folder evidence for the folder rows inside an authenticated
 *  snapshot. Cloud rows are ignored here; the Vault copy inspector is their
 *  separate custody boundary. Missing, malformed, duplicate, foreign-device,
 *  scan-referenced, changed or unavailable folders simply produce no
 *  attestation. A malformed probe reply remains exceptional because it means
 *  the evidence machinery itself cannot be trusted. */
export const evidenceForLocalSavedRows = async (
  rows: readonly SavedRow[],
  input: LocalOwnershipVerificationInput,
): Promise<Attestation[]> => {
  const canonical = canonicalSavedRows(rows)
  if (!input || typeof input !== 'object' ||
      typeof input.nativeDeviceId !== 'string' || !UUID_PATTERN.test(input.nativeDeviceId) ||
      typeof input.probe !== 'function') invalidInput()
  const evidence: Attestation[] = []
  for (const row of canonical) {
    if (row.kind === 'cloud') continue
    const verified = await verifyLocalSavedRow(row, input)
    if (!verified) continue
    evidence.push({
      kind: row.kind,
      account: row.account,
      id: row.id,
      sourceDigest: row.sourceDigest,
      hidden: row.hidden,
      complete: true,
      confirmed: true,
    })
  }
  return evidence
}

const mirrorProjectionMatches = (
  record: LocalGalleryRecord,
  deviceId: string,
  mirror: DeviceGallery,
): boolean =>
  mirror.title === record.title.trim() &&
  mirror.sourceKind === record.sourceKind &&
  mirror.itemCount === Math.min(record.itemCount, MAX_GALLERY_ITEMS) &&
  mirror.deviceId === deviceId &&
  Boolean(mirror.hidden) === Boolean(record.hiddenAt)

const requireConfirmation = (value: unknown): Required<LocalOwnershipConfirmation> => {
  if (value === undefined) return { confirmedIds: [], complete: false }
  if (!isRecord(value)) invalidInput()
  const body = value as Record<string, unknown>
  if (!hasOnlyKeys(body, ['confirmedIds', 'complete']) ||
      !Array.isArray(body.confirmedIds) || typeof body.complete !== 'boolean' ||
      (body.confirmedIds as unknown[]).some((id) => typeof id !== 'string' || !UUID_PATTERN.test(id as string))) invalidInput()
  return { confirmedIds: body.confirmedIds as string[], complete: body.complete as boolean }
}

/** Build local-folder ownership rows without ever putting a path in the
 *  authenticated snapshot.
 *
 *  An exactly matching server mirror earns `kind: 'mirror'` with no owner
 *  interaction because the account already syncs that record's privacy-safe
 *  projection. A missing or mismatched mirror never rebinds silently: the
 *  builder returns a privacy-safe confirmation request first, and only a
 *  completed explicit confirmation can create `kind: 'local'`.
 *
 *  The filesystem side is fail-closed. Scan-referenced records never own
 *  bytes, catalogues belonging to another device are excluded before any
 *  probe, scanner-inconsistent rows are omitted, and a probe error means
 *  the folder is missing, moved or indeterminate — never assumed present.
 *  Malformed mirror metadata or probe replies invalidate the build as a
 *  whole rather than letting broken evidence machinery masquerade as a
 *  merely empty library. */
export const buildLocalOwnershipSnapshot = async (
  input: BuildLocalOwnershipSnapshotInput,
): Promise<FolderOwnershipSnapshot> => {
  if (!isRecord(input)) invalidInput()
  const account = input.account
  if (!nonempty(account) || typeof input.nativeDeviceId !== 'string' || !UUID_PATTERN.test(input.nativeDeviceId)) invalidInput()
  if (!Array.isArray(input.mirrors) || typeof input.probe !== 'function') invalidInput()
  const catalogue = requireCatalogue(input.catalogue)
  const mirrors = input.mirrors.map(requireMirror)
  const confirmation = requireConfirmation(input.confirmation)

  const rows: Array<SavedMirrorRow | SavedLocalRow> = []
  const exclusions: LocalOwnershipExclusion[] = []
  const confirmations: UnprovenLocalConfirmation[] = []
  const unproven = new Map<string, {
    record: LocalGalleryRecord
    digest: string
    title: string
    hidden: boolean
    reason: UnprovenLocalConfirmationReason
  }>()
  // Ids admitted as exact mirror rows this pass. A confirmation carried
  // over from an earlier pass — when the mirror was still absent or
  // mismatched — stays valid once the account's sync catches up and the
  // row binds on its own; only ids the owner could never have confirmed
  // are rejected.
  const mirroredExactly = new Set<string>()

  if (catalogue.deviceId !== input.nativeDeviceId) {
    return {
      rows,
      exclusions: catalogue.galleries.map((record) => ({ recordId: record.id, reason: 'foreign-device-catalogue' })),
      confirmations,
    }
  }

  const catalogueIdCounts = new Map<string, number>()
  for (const record of catalogue.galleries) {
    catalogueIdCounts.set(record.id, (catalogueIdCounts.get(record.id) ?? 0) + 1)
  }
  const mirrorsById = new Map<string, DeviceGallery[]>()
  for (const mirror of mirrors) {
    const existing = mirrorsById.get(mirror.id) ?? []
    existing.push(mirror)
    mirrorsById.set(mirror.id, existing)
  }

  for (const record of catalogue.galleries) {
    if ((catalogueIdCounts.get(record.id) ?? 0) !== 1) {
      exclusions.push({ recordId: record.id, reason: 'scanner-inconsistent' })
      continue
    }
    const hiddenIds = new Set(record.hidden ?? [])
    if (record.items.length > 0 && record.items.every((item) => hiddenIds.has(item.id))) {
      exclusions.push({ recordId: record.id, reason: 'all-concealed' })
      continue
    }
    const proof = await proveLocalRecordOwnership({
      record,
      nativeDeviceId: input.nativeDeviceId,
      probe: input.probe,
    })
    if (proof.status !== 'ready') {
      exclusions.push({ recordId: record.id, reason: proof.status })
      continue
    }
    const digest = proof.digest
    const title = record.title.trim()
    const hidden = Boolean(record.hiddenAt)
    const candidates = mirrorsById.get(record.id) ?? []
    const exact = candidates.length === 1 && candidates[0].deviceId === catalogue.deviceId &&
      mirrorProjectionMatches(record, catalogue.deviceId, candidates[0])
    if (exact) {
      mirroredExactly.add(record.id)
      rows.push({ account, hidden, id: record.id, kind: 'mirror', sourceDigest: digest, title })
      continue
    }

    const reason: UnprovenLocalConfirmationReason =
      candidates.length === 0 ? 'mirror-absent' :
      candidates.length !== 1 ? 'mirror-duplicate' :
      candidates[0].deviceId !== catalogue.deviceId ? 'mirror-foreign-device' :
      'mirror-mismatch'
    unproven.set(record.id, { record, digest, title, hidden, reason })
  }

  const confirmed = new Set(confirmation.confirmedIds)
  for (const id of confirmed) {
    if (!unproven.has(id) && !mirroredExactly.has(id)) invalidInput()
  }

  for (const [id, candidate] of unproven) {
    if (!confirmation.complete) {
      confirmations.push({
        id,
        title: candidate.title,
        sourceKind: candidate.record.sourceKind,
        itemCount: candidate.record.itemCount,
        hidden: candidate.hidden,
        reason: candidate.reason,
      })
    } else if (confirmed.has(id)) {
      rows.push({
        account,
        hidden: candidate.hidden,
        id,
        kind: 'local',
        sourceDigest: candidate.digest,
        title: candidate.title,
      })
    } else {
      exclusions.push({ recordId: id, reason: 'owner-unconfirmed' })
    }
  }

  return { rows, exclusions, confirmations }
}
