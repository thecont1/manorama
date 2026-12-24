import { invoke } from '@tauri-apps/api/core'
import type { GallerySummary } from '../../app/lib/gallery-repository'
import { summaryMediaCount } from '../../packages/core/imagesource'
import {
  offlineSourceAssociation,
  offlineSourceDigest,
  type OfflineCopyInspector,
} from '../../native/lib/offline-gallery'
import {
  libraryLockBlockedIdHash,
  readLibraryLockMaterial,
  type LibraryLockMaterial,
} from './library-lock-ipc'
import { desktopPrivateDocuments, type PrivateDocuments } from './offline-enrollment'
import { desktopOfflineStore } from './offline-gallery'
import { blockOfflineGalleryHash } from './offline-access'
import { enqueueOfflineLibraryWork } from './offline-queue'
import { offlineSnapshotProofHash, selectOfflineSnapshot, type OfflineSnapshotIndexEntry } from './offline-snapshot'

const OFFLINE_LIBRARY_FILE = 'offline-library.json'

export type OfflineReconciliationErrorKind = 'invalid-input' | 'needs-repair' | 'native-unavailable' | 'snapshot-inconsistent'

export class OfflineReconciliationError extends Error {
  constructor(readonly kind: OfflineReconciliationErrorKind, message: string) {
    super(message)
    this.name = 'OfflineReconciliationError'
  }
}

const invalid = (): never => { throw new OfflineReconciliationError('invalid-input', 'Invalid offline reconciliation') }
const repair = (): never => { throw new OfflineReconciliationError('needs-repair', 'Offline Library access needs repair') }

/** Counts live only in the memory of the session that reconciled them.
 *  They are account-agnostic derivations of the authenticated record, never
 *  secrets — but caching them in web storage made a write failure look like
 *  Library corruption and let one account inherit another's numbers. */
export type OfflineUpdateNotice = {
  /** Complete current Keeps that are not yet inside the offline snapshot. */
  pendingKeeps: number
  /** Rows currently denied by mutation protection. A deny-all wildcard is
   *  counted as one surface-level active protection state, never expanded. */
  activeBlocks: number
  /** The wildcard is active: every offline gallery is currently denied. */
  denyAll: boolean
  /** Legacy ciphertext has no authenticated non-title index and must be refreshed. */
  updateNeeded: boolean
  /** Authenticated total plaintext rows of the current snapshot — including
   *  the mirror and local rows the cloud-only index never covers — when the
   *  writer recorded it. Legacy envelopes carry no count. */
  rowCount?: number
  reconciledAt: number
}

export type OfflineReconciliationResult =
  | { status: 'skipped' }
  | { status: 'unavailable' }
  | {
      status: 'reconciled'
      blocked: number
      notice: OfflineUpdateNotice
    }

export type OfflineReconciliationIO = {
  documents: Pick<PrivateDocuments, 'read'>
  readNativeMaterial(): Promise<LibraryLockMaterial | null>
  inspector: OfflineCopyInspector
  blockHash(idHash: string): Promise<void>
  /** Purge one gallery's vaulted copy. Present wherever the store can
   *  invalidate — the leak-direction concealment cure, because a copy
   *  that exposes newly hidden photographs must not survive, while the
   *  row itself is no more guilty than any other stale copy: the next
   *  online view re-caches from live and offline service resumes. */
  invalidateCopy?(selection: { owner: string; slug: string }): Promise<void>
}

const nonempty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0

type SummaryEvidence = {
  summary: GallerySummary
  id: string
  idHash: string
  hidden: boolean
  source: { id: string; sourceUrl: string }
}

const summaryEvidence = async (summaries: readonly GallerySummary[]): Promise<{ rows: SummaryEvidence[]; presentHashes: Set<string> } | null> => {
  if (!Array.isArray(summaries)) return null
  const rows: SummaryEvidence[] = []
  const ids = new Set<string>()
  const presentHashes = new Set<string>()
  for (const summary of summaries) {
    if (!summary || typeof summary.slug !== 'string' || typeof summary.title !== 'string') return null
    if (summary.hiddenAt !== undefined && summary.hiddenAt !== null && typeof summary.hiddenAt !== 'string') return null
    if (typeof summary.id !== 'string' || !nonempty(summary.id) || typeof summary.sourceUrl !== 'string') {
      // A gallery the list does carry — with an id but without verifiable
      // source shape — is present yet unverifiable: never deletion evidence
      // (the gallery plainly exists), never a verified row either. Presence
      // and source verification are separate facts.
      if (typeof summary?.id === 'string' && nonempty(summary.id)) {
        presentHashes.add(await libraryLockBlockedIdHash(summary.id.trim()))
      }
      continue
    }
    const id = summary.id.trim()
    const source = offlineSourceAssociation(id, summary.sourceUrl)
    if (!source || ids.has(id)) return null
    ids.add(id)
    presentHashes.add(await libraryLockBlockedIdHash(id))
    rows.push({
      summary,
      id,
      idHash: await libraryLockBlockedIdHash(id),
      hidden: Boolean(summary.hiddenAt),
      source,
    })
  }
  return { rows, presentHashes }
}

const copyDigestFor = async (
  inspector: OfflineCopyInspector,
  owner: string,
  evidence: SummaryEvidence,
): Promise<{ digest: string } | { block: true } | { stale: true } | { unavailable: true }> => {
  let copy
  try {
    copy = await inspector.inspectCopy({ owner, slug: evidence.summary.slug })
  } catch {
    return { unavailable: true }
  }
  if (!copy || typeof copy !== 'object' || !('status' in copy)) return { unavailable: true }
  if (copy.status !== 'complete') return { block: true }
  if (copy.owner !== owner || copy.slug !== evidence.summary.slug || !copy.association) return { block: true }
  if (copy.association.id !== evidence.source.id || copy.association.sourceUrl !== evidence.source.sourceUrl) {
    return { block: true }
  }
  try {
    const digest = await offlineSourceDigest(copy.manifest, copy.association)
    if (!digest || digest !== copy.sourceDigest) return { unavailable: true }
    // The digest proves the copy is internally consistent — it says nothing
    // about concealment since the copy was made. A photograph hidden on any
    // device after the copy was cached would otherwise keep painting
    // offline: the copy's own manifest still carries it as visible. The
    // live summary's hidden count is the only concealment evidence sync
    // already holds. The asymmetry is deliberate and matches the visible/
    // hidden split everywhere else in reconciliation: a copy hiding FEWER
    // items than the live gallery leaks concealment and fails closed — a
    // block — while a copy hiding MORE is merely conservative and stays
    // exactly as it is.
    const liveHidden = summaryMediaCount(evidence.summary).hidden
    const copyHidden = Array.isArray(copy.manifest.images)
      ? copy.manifest.images.filter((image) => image && typeof image === 'object' && (image as { hidden?: unknown }).hidden === true).length
      : 0
    if (copyHidden < liveHidden) return { stale: true }
    return { digest }
  } catch {
    return { unavailable: true }
  }
}

/** Reconcile a freshly verified complete account summary list with the
 *  authenticated non-title snapshot index. No title, path, source URL or
 *  plaintext row is needed: the index proof is recomputed from the stable id,
 *  current account hidden flag and the digest of the copy's own verified
 *  association.
 *
 *  Evidence independence is explicit: a row absent from a complete verified
 *  list is deletion evidence that owes nothing to the copy inspector, so an
 *  unrelated inspection failure never drops it. Where inspection coverage is
 *  uncertain the conservative protection applies only to rows the account
 *  currently hides — visible rows are never speculatively condemned, and a
 *  malformed or incomplete summary list signals no deletion at all.
 *  Revoked records reconcile on the same terms as active ones: turning
 *  offline viewing back on must never resurrect stale cloud visibility. */
export const reconcileOfflineLibrary = async (
  input: {
    owner: string
    /** The verified session account. Records enrolled for any other
     *  immutable account are none of this sync's business. */
    account: string
    summaries: readonly GallerySummary[]
    nowSeconds?: number
  },
  io: OfflineReconciliationIO,
): Promise<OfflineReconciliationResult> => {
  if (!input || !nonempty(input.owner) || !nonempty(input.account) || !io ||
      typeof io.readNativeMaterial !== 'function' ||
      !io.documents || typeof io.inspector?.inspectCopy !== 'function' || typeof io.blockHash !== 'function') invalid()
  const material = await io.readNativeMaterial().catch(() => {
    throw new OfflineReconciliationError('native-unavailable', 'Secure storage is unavailable')
  })
  if (!material || material.account !== input.account) return { status: 'skipped' }
  const evidenceSet = await summaryEvidence(input.summaries)
  if (!evidenceSet) return { status: 'unavailable' }
  const summaries = evidenceSet.rows

  let stored: string | null = null
  try {
    stored = await io.documents.read(OFFLINE_LIBRARY_FILE)
  } catch { repair() }
  // A confirmed missing or unselected snapshot is a precise recoverable
  // inconsistency, not native-record corruption: the authenticated reset
  // path can rebuild it from current online custody, and the online Library
  // must not be torn down merely because reconciliation noticed first.
  if (typeof stored !== 'string' || !stored) {
    throw new OfflineReconciliationError('snapshot-inconsistent', 'Offline Library snapshot is missing')
  }
  const selection = await selectOfflineSnapshot(stored as string, material.digest).catch(() => {
    throw new OfflineReconciliationError('snapshot-inconsistent', 'Offline Library snapshot does not match its protection')
  })

  const byHash = new Map(summaries.map((entry) => [entry.idHash, entry]))
  const blocked = new Set<string>()
  let updateNeeded = false
  let pendingKeeps = 0

  if (!selection.index) {
    // A pre-index ciphertext cannot prove which rows it contains without
    // unlocking it. Until refresh, the conservative online protection is
    // exactly the currently hidden stable ids — visible galleries are not
    // continually reblocked on every sync.
    updateNeeded = true
    for (const evidence of summaries) {
      if (evidence.hidden) blocked.add(evidence.idHash)
    }
  } else {
    const indexed = new Map<string, OfflineSnapshotIndexEntry>()
    for (const entry of selection.index) {
      if (indexed.has(entry.idHash)) repair()
      indexed.set(entry.idHash, entry)
    }

    for (const entry of selection.index) {
      const evidence = byHash.get(entry.idHash)
      if (!evidence) {
        // A previously indexed stable id absent from a complete fresh account
        // list was deleted or replaced — but only when the list proves the
        // absence. A summary carrying the id without a verifiable source
        // shape is present-yet-incomplete evidence: never a deletion, never
        // a verified row either.
        if (evidenceSet.presentHashes.has(entry.idHash)) continue
        blocked.add(entry.idHash)
        continue
      }
      const copy = await copyDigestFor(io.inspector, input.owner, evidence)
      if ('unavailable' in copy) {
        // Coverage is uncertain for this row alone. Hidden rows are the
        // sensitive ones and fail closed; visible rows are left exactly as
        // they are rather than speculatively blocked.
        if (evidence.hidden) blocked.add(entry.idHash)
        continue
      }
      if ('stale' in copy) {
        // The copy exposes concealment the owner has since tightened. The
        // native block list is additive-only — a reversible owner action
        // must never land there — so the cure is the copy itself: purged
        // now, re-cached from live the next time the gallery opens online.
        // Until then the row simply has no copy to open offline.
        updateNeeded = true
        if (io.invalidateCopy) await io.invalidateCopy({ owner: input.owner, slug: evidence.summary.slug }).catch(() => undefined)
        continue
      }
      if ('block' in copy) {
        blocked.add(entry.idHash)
        continue
      }
      const currentProof = await offlineSnapshotProofHash({
        kind: 'cloud',
        id: evidence.id,
        hidden: evidence.hidden,
        sourceDigest: copy.digest,
      })
      if (currentProof !== entry.proofHash) blocked.add(entry.idHash)
    }

    for (const evidence of summaries) {
      if (indexed.has(evidence.idHash)) continue
      const copy = await copyDigestFor(io.inspector, input.owner, evidence)
      if ('stale' in copy) {
        updateNeeded = true
        if (io.invalidateCopy) await io.invalidateCopy({ owner: input.owner, slug: evidence.summary.slug }).catch(() => undefined)
        continue
      }
      if ('digest' in copy) pendingKeeps += 1
    }
  }

  // Prove the same record is still current before entering the already-
  // serialized additive native block transition. Both active and revoked
  // states reconcile; the transition itself never touches grant state.
  const current = await io.readNativeMaterial().catch(() => {
    throw new OfflineReconciliationError('native-unavailable', 'Secure storage is unavailable')
  })
  if (!current || current.state !== material.state || current.slot !== material.slot ||
      current.digest !== material.digest || current.account !== material.account) {
    throw new OfflineReconciliationError('needs-repair', 'Offline Library state changed during reconciliation')
  }
  // Rows already denied need no transition at all: the native block is
  // additive-only and a repeat is a deliberate no-op, so reissuing it for
  // every sync would serialize pointless native round trips ahead of real
  // offline work. Coverage in the notice comes from the read-back below.
  const alreadyBlocked = new Set(current.blocked ?? [])
  for (const idHash of [...blocked].sort()) {
    if (alreadyBlocked.has(idHash)) continue
    await io.blockHash(idHash)
  }

  const after = await io.readNativeMaterial().catch(() => {
    throw new OfflineReconciliationError('native-unavailable', 'Secure storage is unavailable')
  })
  const denyAll = after?.blocked?.includes('*') === true
  const activeBlocks = !after?.blocked ? 0 : denyAll ? 1 : after.blocked.length
  const notice: OfflineUpdateNotice = {
    pendingKeeps,
    activeBlocks,
    denyAll,
    updateNeeded,
    ...(selection.rowCount === undefined ? {} : { rowCount: selection.rowCount }),
    reconciledAt: input.nowSeconds ?? Math.floor(Date.now() / 1000),
  }
  return {
    status: 'reconciled',
    blocked: blocked.size,
    notice,
  }
}

const nativeInvoke = async <T>(command: string, args?: Record<string, unknown>): Promise<T> =>
  invoke<T>(command, args)

export const reconcileDesktopOfflineLibrary = (
  input: { owner: string; account: string; summaries: readonly GallerySummary[]; nowSeconds?: number },
): Promise<OfflineReconciliationResult> =>
  enqueueOfflineLibraryWork(() => reconcileOfflineLibrary(input, {
    documents: desktopPrivateDocuments,
    readNativeMaterial: () => readLibraryLockMaterial(nativeInvoke),
    inspector: desktopOfflineStore,
    invalidateCopy: (selection) => desktopOfflineStore.invalidate(selection),
    blockHash: (idHash) => blockOfflineGalleryHash(idHash, {
      readNativeMaterial: () => readLibraryLockMaterial(nativeInvoke),
      blockNative: (expectedSlot, hash) => nativeInvoke('library_lock_block', { expectedSlot, idHash: hash }),
    }),
  }))
