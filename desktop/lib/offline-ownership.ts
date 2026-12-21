import type { GallerySummary } from '../../app/lib/gallery-repository'
import type { NativeGalleryResponse } from '../../native/lib/api'
import {
  offlineManifestMatches,
  offlineSourceAssociation,
  offlineSourceDigest,
  type GallerySelection,
  type OfflineCopyInspection,
  type OfflineCopyInspector,
  type OfflineSourceAssociation,
} from '../../native/lib/offline-gallery'
import type { Attestation, SavedRow } from './offline-library'

/** The copy inspector is the concrete Vault probe, behind the smallest
 *  interface these pure builders need. Tests can substitute a fixture
 *  without constructing encrypted storage. */
export type CloudCopyInspector = OfflineCopyInspector

/** Loads the owner-verified online state for one cloud gallery: the same
 *  viewing contract the cache fill committed — the manifest the verified
 *  owner is served, with whatever hidden-item representation that viewing
 *  endpoint applies (desktop fills today cache the viewing manifest, hidden
 *  items filtered). Freshness means `offlineManifestMatches` against exactly
 *  that contract; how hidden items are represented inside the scoped viewer
 *  is a separate unresolved question, not something this loader must solve. */
export type CloudOnlineGalleryLoader = (request: {
  owner: string
  slug: string
  id: string
  summary: GallerySummary
}) => Promise<NativeGalleryResponse>

export type CloudOwnershipExclusionReason =
  | 'missing-stable-id'
  | 'invalid-metadata'
  | 'summary-source-missing'
  | 'duplicate-stable-id'
  | 'duplicate-slug'
  | 'copy-missing'
  | 'copy-corrupt'
  | 'copy-incomplete'
  | 'copy-association-missing'
  | 'copy-identity-mismatch'
  | 'source-association-mismatch'
  | 'online-unavailable'
  | 'online-identity-mismatch'
  | 'stale-copy'

/** One excluded summary. Only stable row locators are reported — never a
 *  source URL, bearer, Vault key, or media metadata — so the list is safe to
 *  surface in local diagnostics. */
export type CloudOwnershipExclusion = {
  reason: CloudOwnershipExclusionReason
  id?: string
  slug?: string
}

export type CloudOwnershipSnapshot = {
  rows: SavedRow[]
  exclusions: CloudOwnershipExclusion[]
}

export type BuildCloudOwnershipSnapshotInput = {
  /** Immutable server account id. It is never inferred from the current
   *  owner slug, which can be renamed. */
  account: string
  /** Current public owner slug — the locator half the Vault index uses. */
  owner: string
  summaries: readonly GallerySummary[]
  inspector: CloudCopyInspector
  loadOnline: CloudOnlineGalleryLoader
}

const invalidInput = (): never => { throw Error('Invalid ownership input') }
const invalidInspection = (): never => { throw Error('Invalid copy inspection') }
const invalidSnapshot = (): never => { throw Error('Invalid snapshot') }
const invalidOnlineGallery = (): never => { throw Error('Invalid online gallery') }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const nonempty = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0
const digestWellformed = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)

const savedRowKeys = ['account', 'hidden', 'id', 'kind', 'owner', 'slug', 'sourceDigest', 'title'] as const

/** Construct exactly the row shape the authenticated envelope accepts, in
 *  the canonical key order. The input type already describes these fields;
 *  this runtime pass is what keeps a bad cast or a mutated fixture out of a
 *  plaintext that will later be treated as evidence. */
const canonicalSavedRow = (value: unknown): SavedRow => {
  if (!isRecord(value)) invalidSnapshot()
  const row = value as Record<string, unknown>
  const keys = Object.keys(row)
  if (keys.length !== savedRowKeys.length || !keys.every(key => (savedRowKeys as readonly string[]).includes(key))) {
    invalidSnapshot()
  }
  const { account, hidden, id, kind, owner, slug, sourceDigest, title } = row
  if (kind !== 'cloud' || !nonempty(account) || !nonempty(id) || !digestWellformed(sourceDigest) ||
      typeof hidden !== 'boolean' || !nonempty(owner) || !nonempty(slug) || !nonempty(title)) {
    invalidSnapshot()
  }
  // Validated above; the never-returning guards do not narrow destructured
  // unknowns, so the casts restate what the runtime checks just proved.
  return {
    account: account as string,
    hidden: hidden as boolean,
    id: id as string,
    kind: 'cloud',
    owner: owner as string,
    slug: slug as string,
    sourceDigest: sourceDigest as string,
    title: title as string,
  }
}

const canonicalSavedRows = (rows: readonly SavedRow[]): SavedRow[] => {
  if (!Array.isArray(rows)) invalidSnapshot()
  const canonical = rows.map(canonicalSavedRow)
  if (new Set(canonical.map(row => row.account)).size > 1) invalidSnapshot()
  const ids = new Set<string>()
  for (const row of canonical) {
    if (ids.has(row.id)) invalidSnapshot()
    ids.add(row.id)
  }
  return canonical
}

/** Canonical plaintext for `openSavedSnapshot`: the top-level keys are
 *  `version` then `rows`, and every row is rebuilt in `savedRowKeys` order.
 *  Mixed accounts and duplicate stable ids are invalid here because no
 *  per-account scope can ever accept the resulting payload honestly. */
export const snapshotPayload = (rows: readonly SavedRow[]): string =>
  JSON.stringify({ version: 1, rows: canonicalSavedRows(rows) })

const validateSummaryShapes = (summaries: readonly GallerySummary[]): void => {
  if (!Array.isArray(summaries)) invalidInput()
  for (const candidate of summaries) {
    if (!isRecord(candidate)) invalidInput()
    if (candidate.id !== undefined && typeof candidate.id !== 'string') invalidInput()
    if (typeof candidate.slug !== 'string' || typeof candidate.title !== 'string') invalidInput()
    if (candidate.hiddenAt !== undefined && candidate.hiddenAt !== null && typeof candidate.hiddenAt !== 'string') invalidInput()
    if (candidate.sourceUrl !== undefined && typeof candidate.sourceUrl !== 'string') invalidInput()
  }
}

/** Validates the shape of the injected inspector's answer. A complete copy
 *  may legitimately predate ownership associations — that is an absent
 *  optional `association` field and becomes an omission later, not malformed
 *  evidence. Missing required custody fields, unknown statuses, non-hex
 *  digests and malformed associations are inspector failures. */
const requireCopyInspection = (value: unknown): OfflineCopyInspection => {
  if (!isRecord(value)) invalidInspection()
  const inspection = value as Record<string, unknown>
  const status = inspection.status
  if (status === 'missing' || status === 'corrupt' || status === 'incomplete') return { status }
  if (status !== 'complete') invalidInspection()
  const manifest = inspection.manifest
  if (!nonempty(inspection.owner) || !nonempty(inspection.slug) || !nonempty(inspection.galleryId) ||
      !isRecord(manifest) || !isRecord(inspection.settings) || !Array.isArray(manifest.images)) {
    invalidInspection()
  }
  if (inspection.sourceDigest !== undefined && !digestWellformed(inspection.sourceDigest)) invalidInspection()
  // The association is the evidence's identity anchor: exactly the two
  // nonempty string fields metadata validation enforces, or absent. A
  // copy without one is ordinary (pre-association cache); a malformed one
  // is broken evidence machinery.
  if (inspection.association !== undefined) {
    if (!isRecord(inspection.association)) invalidInspection()
    const association = inspection.association as Record<string, unknown>
    const keys = Object.keys(association)
    if (keys.length !== 2 || !keys.every(key => key === 'id' || key === 'sourceUrl') ||
        !nonempty(association.id) || !nonempty(association.sourceUrl)) {
      invalidInspection()
    }
  }
  return value as OfflineCopyInspection
}

const requireOnlineGallery = (value: unknown): NativeGalleryResponse => {
  if (!isRecord(value) || !isRecord(value.manifest) || !isRecord(value.settings) ||
      !Array.isArray(value.manifest.images) || typeof value.manifest.slug !== 'string') {
    invalidOnlineGallery()
  }
  return value as NativeGalleryResponse
}

type Candidate = {
  summary: GallerySummary
  /** Canonical stable id — the trimmed form the verified association
   *  carries, so rows, copies and evidence compare byte-identically. */
  id?: string
  slug: string
  title: string
  hidden: boolean
  /** The summary's own source association after the same canonicalization
   *  cache-commit applies: encrypted URLs keyless, ordinary URLs the exact
   *  trimmed string. Absent when the summary cannot vouch a source. */
  verified?: OfflineSourceAssociation
  exclusion?: CloudOwnershipExclusionReason
}

/** Build the cloud rows of a protected ownership snapshot.
 *
 *  Inclusion is deliberately conjunctive: the server summary must carry a
 *  usable immutable id and a verifiable source, the Vault commit must be
 *  complete and carry the matching verified association — same stable id,
 *  same canonicalized provider source — the digest recomputed from that
 *  association and the committed manifest must be internally consistent,
 *  and the owner-verified online state must still satisfy
 *  `offlineManifestMatches` against both the committed manifest and
 *  settings. Any missing, incomplete, stale or ambiguous step excludes only
 *  that row; it never guesses a substitute locator, association or digest.
 *
 *  An ordinary absent copy is therefore an exclusion, not an exception. By
 *  contrast, structurally invalid input or a malformed inspector answer
 *  throws: continuing would turn broken evidence machinery into a silent
 *  loss of ownership proof. An online loader failure is per-row
 *  `online-unavailable`, because no current verification existed for that
 *  gallery. */
export const buildCloudOwnershipSnapshot = async (
  input: BuildCloudOwnershipSnapshotInput,
): Promise<CloudOwnershipSnapshot> => {
  if (!input || typeof input !== 'object') invalidInput()
  const { account, owner, summaries, inspector, loadOnline } = input
  if (!nonempty(account) || !nonempty(owner)) invalidInput()
  if (!inspector || typeof inspector.inspectCopy !== 'function' || typeof loadOnline !== 'function') invalidInput()
  validateSummaryShapes(summaries)

  const candidates: Candidate[] = summaries.map((summary) => {
    const id = summary.id
    const slug = summary.slug
    const title = summary.title
    // Canonicalize the summary's verified source exactly as cache-commit
    // canonicalizes the selection's: a keyed encrypted fragment and the
    // keyless form the server stores reduce to one identity, while an
    // ordinary provider URL stays the exact trimmed string.
    const verified = typeof id === 'string' ? offlineSourceAssociation(id, summary.sourceUrl) : undefined
    let exclusion: CloudOwnershipExclusionReason | undefined
    if (!nonempty(slug) || !nonempty(title)) exclusion = 'invalid-metadata'
    else if (!nonempty(id)) exclusion = 'missing-stable-id'
    else if (!verified) exclusion = 'summary-source-missing'
    return {
      summary,
      // The canonical id is tracked whenever the summary carries one —
      // exclusions report it for diagnostics even when the source side of
      // the association cannot be verified at all.
      ...(typeof id === 'string' && nonempty(id) ? { id: id.trim() } : {}),
      ...(verified ? { verified } : {}),
      slug,
      title,
      hidden: Boolean(summary.hiddenAt),
      ...(exclusion ? { exclusion } : {}),
    }
  })

  const idCounts = new Map<string, number>()
  const slugCounts = new Map<string, number>()
  for (const candidate of candidates) {
    if (candidate.id) idCounts.set(candidate.id, (idCounts.get(candidate.id) ?? 0) + 1)
    if (nonempty(candidate.slug)) slugCounts.set(candidate.slug, (slugCounts.get(candidate.slug) ?? 0) + 1)
  }
  for (const candidate of candidates) {
    if (candidate.exclusion) continue
    if (candidate.id && (idCounts.get(candidate.id) ?? 0) !== 1) candidate.exclusion = 'duplicate-stable-id'
    else if ((slugCounts.get(candidate.slug) ?? 0) !== 1) candidate.exclusion = 'duplicate-slug'
  }

  const rows: SavedRow[] = []
  const exclusions: CloudOwnershipExclusion[] = []
  const exclude = (candidate: Candidate, reason: CloudOwnershipExclusionReason): void => {
    exclusions.push({
      reason,
      ...(candidate.id ? { id: candidate.id } : {}),
      ...(nonempty(candidate.slug) ? { slug: candidate.slug } : {}),
    })
  }
  for (const candidate of candidates) {
    if (candidate.exclusion) {
      exclude(candidate, candidate.exclusion)
      continue
    }
    if (!candidate.id || !candidate.verified) continue
    const { id, slug, verified } = candidate
    const selection: GallerySelection = { owner, slug }
    const copy = requireCopyInspection(await inspector.inspectCopy(selection))
    if (copy.status !== 'complete') {
      candidate.exclusion = copy.status === 'missing' ? 'copy-missing' : copy.status === 'corrupt' ? 'copy-corrupt' : 'copy-incomplete'
      exclude(candidate, candidate.exclusion)
      continue
    }

    // A result describing another locator cannot disambiguate custody. The
    // concrete inspector cannot produce it for this selection; an injected
    // one that does is evidence of ambiguity, not a row to repair.
    if (copy.owner !== owner || copy.slug !== slug || copy.manifest.slug !== slug) {
      candidate.exclusion = 'copy-identity-mismatch'
      exclude(candidate, candidate.exclusion)
      continue
    }

    // Ownership keys on the committed association alone. A copy without one
    // — cached before the caller supplied verified fields — can never prove
    // custody, whatever id/sourceUrl the fetched manifest itself claims.
    if (!copy.association) {
      candidate.exclusion = 'copy-association-missing'
      exclude(candidate, candidate.exclusion)
      continue
    }
    // A different stable id means this copy belongs to a different gallery —
    // the slug was reused after deletion and re-creation. A matching id with
    // a different provider source means the gallery was relinked: the copy
    // is the old source's bytes and proves nothing about the current one.
    if (copy.association.id !== verified.id) {
      candidate.exclusion = 'copy-identity-mismatch'
      exclude(candidate, candidate.exclusion)
      continue
    }
    if (copy.association.sourceUrl !== verified.sourceUrl) {
      candidate.exclusion = 'source-association-mismatch'
      exclude(candidate, candidate.exclusion)
      continue
    }

    // Recompute rather than merely trusting the inspector's claim: a digest
    // that does not describe the manifest it arrived with is malformed
    // evidence machinery and must fail the whole build, not select nothing.
    const recomputed = await offlineSourceDigest(copy.manifest, copy.association)
    if (!recomputed || recomputed !== copy.sourceDigest) invalidInspection()

    let loadedOnline: unknown
    try {
      loadedOnline = await loadOnline({ owner, slug, id, summary: candidate.summary })
    } catch {
      candidate.exclusion = 'online-unavailable'
      exclude(candidate, candidate.exclusion)
      continue
    }
    const online = requireOnlineGallery(loadedOnline)
    // The public/owner manifest endpoint carries no stable id — the verified
    // summary is the sole identity source. Slug is still checked: an answer
    // for a different gallery is no verification at all.
    if (online.manifest.slug !== slug) {
      candidate.exclusion = 'online-identity-mismatch'
      exclude(candidate, candidate.exclusion)
      continue
    }
    if (!offlineManifestMatches(copy.manifest, online.manifest, copy.settings, online.settings)) {
      candidate.exclusion = 'stale-copy'
      exclude(candidate, candidate.exclusion)
      continue
    }

    rows.push({
      account,
      hidden: candidate.hidden,
      id,
      kind: 'cloud',
      owner,
      slug,
      // Validated above; the never-returning guard cannot narrow for TS.
      sourceDigest: recomputed as string,
      title: candidate.title,
    })
  }

  return { rows, exclusions }
}

/** Current custody evidence for the rows already inside an authenticated
 *  snapshot. Every row is re-inspected; nothing is inherited from the
 *  snapshot except the association fields. The emitted fields are copied
 *  from the row rather than from the copy because digest equality is the
 *  proof that they describe the same committed manifest. Missing,
 *  incomplete, corrupt, undigested or simply different copies are absent
 *  evidence. A throwing or malformed inspector makes evidence unavailable
 *  as a whole, which is what lets the scoped viewer fail closed. */
export const evidenceForSavedRows = async (
  rows: readonly SavedRow[],
  inspector: CloudCopyInspector,
): Promise<Attestation[]> => {
  const canonical = canonicalSavedRows(rows)
  if (!inspector || typeof inspector.inspectCopy !== 'function') invalidInspection()
  const evidence: Attestation[] = []
  for (const row of canonical) {
    const copy = requireCopyInspection(await inspector.inspectCopy({ owner: row.owner, slug: row.slug }))
    if (copy.status !== 'complete') continue
    if (copy.owner !== row.owner || copy.slug !== row.slug) invalidInspection()
    const recomputed = await offlineSourceDigest(copy.manifest, copy.association)
    if (recomputed !== copy.sourceDigest) invalidInspection()
    // Identity is the committed association's stable id — never a field the
    // fetched manifest claims — and the digest pins the exact bytes plus
    // source the row vouches for. An under-associated copy simply cannot
    // match: undefined never equals a wellformed row digest.
    if (!copy.association || copy.association.id !== row.id || copy.sourceDigest !== row.sourceDigest) continue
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
