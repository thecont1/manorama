import { clockGuard, decryptSnapshot, type GrantClock, type SnapshotBinding } from './offline-unlock'
import type { OfflineGalleryLease, OfflineGalleryStore } from '../../native/lib/offline-gallery'
import { resolveOfflineCover, type OfflineCover } from './offline-covers'
import { readOfflineCardDetail, type OfflineCardDetail } from './offline-card-details'
import { UUID_PATTERN } from './catalogue'

// Source attestations must come from protected ownership metadata, not
// catalogue.json or display names. A source digest identifies the exact
// committed bytes/association, not a slug-derived Vault directory.
export type Association = {
  kind: 'cloud' | 'mirror' | 'local'
  account: string
  id: string
  sourceDigest: string
  hidden: boolean
}
export type Attestation = Association & { complete: boolean; confirmed: boolean }

export function eligible<T extends Association>(account: string, snapshot: readonly T[],
  current: readonly Attestation[], revealHidden = false): T[] {
  const match = (a: Association, b: Association) => a.kind === b.kind && a.id === b.id
  return snapshot.filter(row => {
    if (!account.trim() || row.account !== account || !row.id?.trim() ||
        !['cloud', 'mirror', 'local'].includes(row.kind) || !/^[0-9a-f]{64}$/.test(row.sourceDigest) ||
        typeof row.hidden !== 'boolean' || (row.hidden && !revealHidden)) return false
    const matches = current.filter(entry => match(row, entry))
    if (matches.length !== 1 || snapshot.filter(entry => match(row, entry)).length !== 1) return false
    const [entry] = matches
    return entry.confirmed === true && entry.complete === true && entry.account === account &&
      entry.sourceDigest === row.sourceDigest && entry.hidden === row.hidden
  })
}

/** A cloud row of the authenticated saved-gallery snapshot. `owner`/`slug`
 *  locate the vaulted copy; `title` is display-only. The scope never learns
 *  anything else about the row — no bearer, no key, no sourceUrl. */
export type SavedCloudRow = Association & { kind: 'cloud'; owner: string; slug: string; title: string }

/** Device-mirror and explicit local-folder rows deliberately carry no
 *  `rootPath`, item list, grant token or bookmark. Their stable id is the
 *  catalogue record UUID; their digest attests the scanned membership and
 *  filesystem identity. A local resolver must re-prove the live folder at
 *  open time before it can turn one of these rows into media. */
export type SavedMirrorRow = Association & { kind: 'mirror'; title: string }
export type SavedLocalRow = Association & { kind: 'local'; title: string }
export type SavedRow = SavedCloudRow | SavedMirrorRow | SavedLocalRow
// Only a display category crosses the scope boundary, never a locator,
// account identifier, filesystem path or hidden row.
export type LibraryTile = { id: string; title: string; section: 'cloud' | 'local' }

const cloudRowKeys = ['account', 'hidden', 'id', 'kind', 'owner', 'slug', 'sourceDigest', 'title'] as const
const folderRowKeys = ['account', 'hidden', 'id', 'kind', 'sourceDigest', 'title'] as const

/** Rebuild one snapshot row in its canonical key order after strict runtime
 *  validation. Builders use this before encryption and the reader uses the
 *  same shape after decryption, so a cast, extra field, wrong type or mixed
 *  row shape can never become trusted ownership evidence. */
export const canonicalSavedRow = (value: unknown): SavedRow => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid()
  const row = value as Record<string, unknown>
  const keys = Object.keys(row)
  const { account, hidden, id, kind, sourceDigest, title } = row
  if (!['cloud', 'mirror', 'local'].includes(kind as string) ||
      typeof account !== 'string' || !account.trim() ||
      typeof id !== 'string' || !id.trim() ||
      typeof sourceDigest !== 'string' || !/^[0-9a-f]{64}$/.test(sourceDigest) ||
      typeof hidden !== 'boolean' ||
      typeof title !== 'string' || !title.trim()) invalid()
  if (kind === 'cloud') {
    if (keys.length !== cloudRowKeys.length || !keys.every(key => (cloudRowKeys as readonly string[]).includes(key))) invalid()
    const { owner, slug } = row
    if (typeof owner !== 'string' || !owner.trim() || typeof slug !== 'string' || !slug.trim()) invalid()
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
  if (keys.length !== folderRowKeys.length || !keys.every(key => (folderRowKeys as readonly string[]).includes(key)) ||
      !UUID_PATTERN.test(id as string)) invalid()
  return {
    account: account as string,
    hidden: hidden as boolean,
    id: id as string,
    kind: kind as 'mirror' | 'local',
    sourceDigest: sourceDigest as string,
    title: title as string,
  }
}

/** Canonicalize all rows and reject the ambiguity no scoped reader may
 *  resolve: mixed accounts or duplicate stable ids across any row kind. */
export const canonicalSavedRows = (rows: unknown): SavedRow[] => {
  if (!Array.isArray(rows)) invalid()
  const canonical = (rows as unknown[]).map(canonicalSavedRow)
  if (new Set(canonical.map(row => row.account)).size > 1) invalid()
  const ids = new Set<string>()
  for (const row of canonical) {
    if (ids.has(row.id)) invalid()
    ids.add(row.id)
  }
  return canonical
}

/** Test seam for everything time- and event-dependent. Production uses the
 *  real globals; a test injects deterministic fakes. Listeners are
 *  structural — the real window/document satisfy them. */
export type SavedScopeEnvironment = {
  wall?: () => number
  elapsed?: () => number
  setTimeout?: (fn: () => void, ms: number) => unknown
  clearTimeout?: (handle: unknown) => void
  window?: {
    addEventListener(type: string, listener: () => void): void
    removeEventListener(type: string, listener: () => void): void
  }
}

const invalid = () => { throw Error('Invalid snapshot') }

const wellformedAttestation = (entry: unknown): entry is Attestation =>
  typeof entry === 'object' && entry !== null &&
  ['cloud', 'mirror', 'local'].includes((entry as Attestation).kind) &&
  typeof (entry as Attestation).account === 'string' && Boolean((entry as Attestation).account.trim()) &&
  typeof (entry as Attestation).id === 'string' && Boolean((entry as Attestation).id.trim()) &&
  typeof (entry as Attestation).sourceDigest === 'string' && /^[0-9a-f]{64}$/.test((entry as Attestation).sourceDigest) &&
  typeof (entry as Attestation).hidden === 'boolean' &&
  typeof (entry as Attestation).complete === 'boolean' &&
  typeof (entry as Attestation).confirmed === 'boolean'

/** The read-only Vault viewer boundary for one authenticated snapshot.
 *
 *  The scope owns the entire immutable snapshot at construction: it clones
 *  and freezes the primitive fields it needs, rejects invalid rows, rows of
 *  another account and duplicate ids, and from then on never accepts row
 *  data or a locator from anywhere. `open` names a gallery by its stable
 *  snapshot id only; the owner/slug locator the store needs is derived
 *  inside the scope.
 *
 *  Every invalidity the scope observes is terminal — authorization lost,
 *  the document already hidden at construction, a failed clock check,
 *  evidence missing, throwing or malformed, or new evidence that no longer
 *  carries the currently displayed gallery all end in `lock()`. A scope
 *  that merely refused new work would keep the held lease on screen and
 *  could revive when the condition passed; a locked scope can never
 *  revive, whatever reauthorization or recovery brings back. `lock` runs
 *  `onLock` exactly once even when a dispose throws, sets the terminal
 *  flag before any callback so reentrant callbacks are inert no-ops, and
 *  never throws itself. A generation guard makes the latest overlapping
 *  open the only one that can win, and a lease is kept only when current
 *  eligibility and the manifest's own id both match.
 *
 *  The scope expires with the grant and relocks immediately on pagehide —
 *  genuine navigation teardown, so the plaintext never survives the page.
 *  Visibility is deliberately not terminal: display sleep, screen lock,
 *  minimization or occlusion are everyday events in a single-user library,
 *  and the operating system's screen lock is the walk-away boundary.
 *  (Owner decision, 24 Dec 2026.) No token, no blanket vault listing, no
 *  network — the
 *  store is only ever asked to `open` one scoped, read-only, digest-pinned
 *  copy. The only production caller is the authenticated-snapshot unlock
 *  path below. */
export function createSavedScope(
  input: {
    account: string
    rows: readonly SavedRow[]
    grant: GrantClock
    evidence: (rows: readonly SavedRow[]) => Promise<readonly Attestation[]>
    localHomeOrder?: () => Promise<readonly string[]>
    /** Scoped live-folder resolver. It is optional only so a cloud-only
     *  embedding can exist; without it folder rows remain evidence and are
     *  never opened through the cloud Vault locator. */
    openLocal?: (row: SavedMirrorRow | SavedLocalRow) => Promise<OfflineGalleryLease | undefined>
    authorized: () => boolean
    onLock: () => void
  },
  store: Pick<OfflineGalleryStore, 'open' | 'readThumbnail'>,
  environment: SavedScopeEnvironment = {},
) {
  if (typeof input.account !== 'string' || !input.account.trim()) invalid()
  const account = input.account
  const source = input.grant
  if (!source || ![source.iat, source.exp, source.trustedAt, source.observedAt, source.highestIat]
    .every(n => Number.isSafeInteger(n) && n >= 0)) invalid()
  const grant: GrantClock = {
    trustedAt: source.trustedAt, observedAt: source.observedAt,
    highestIat: source.highestIat, iat: source.iat, exp: source.exp,
  }
  if (!Array.isArray(input.rows)) invalid()
  if (typeof input.evidence !== 'function' || typeof input.authorized !== 'function' ||
      typeof input.onLock !== 'function' ||
      (input.openLocal !== undefined && typeof input.openLocal !== 'function')) invalid()
  const rows: readonly SavedRow[] = canonicalSavedRows(input.rows).map(row => Object.freeze(row))
  if (rows.some(row => row.account !== account)) invalid()

  const wall = environment.wall ?? (() => Date.now())
  const elapsed = environment.elapsed ?? (() => performance.now())
  const setTimer = environment.setTimeout ?? ((fn: () => void, ms: number) => setTimeout(fn, ms))
  const clearTimer = environment.clearTimeout ?? ((handle: unknown) => clearTimeout(handle as number))
  const win = environment.window ?? (typeof window !== 'undefined' ? window : undefined)

  const guard = clockGuard(wall, elapsed)
  let locked = false
  let generation = 0
  let lease: OfflineGalleryLease | undefined
  let leaseRow: SavedRow | undefined
  // Hidden rows are evidence and stay invisible until the surface reveals
  // them after a fresh password proof. The flag is screen privacy, not the
  // security boundary — the rows are already inside the authenticated
  // snapshot — but every list and open recomputes eligibility against the
  // current state, so a concealed row cannot be opened or stay listed, and
  // an open racing concealment is disposed rather than published.
  let revealed = false

  // Terminal cleanup, exactly once. The flag lands before anything else so
  // a callback reentering the scope — from onLock, evidence or a listener —
  // meets an already-dead scope, and neither a throwing dispose nor a
  // throwing hook can skip the notification or escape: lock never throws.
  const lock = () => {
    if (locked) return
    locked = true
    generation += 1
    if (timerHandle !== undefined) {
      clearTimer(timerHandle)
      timerHandle = undefined
    }
    win?.removeEventListener('pagehide', onPageHide)
    const current = lease
    lease = undefined
    leaseRow = undefined
    try { current?.dispose() } catch { /* terminal state already correct */ }
    try { input.onLock() } catch { /* terminal state already correct */ }
  }
  // Every failed check is terminal, never a soft refusal: a scope that
  // stayed open would keep displaying the held lease and could revive.
  const prove = () => {
    if (locked) return false
    let valid = false
    try {
      valid = input.authorized() === true && guard(grant)
    } catch {
      valid = false
    }
    if (!valid) lock()
    return valid && !locked
  }
  const currentEvidence = async (): Promise<readonly Attestation[] | undefined> => {
    try {
      const evidence = await input.evidence(rows)
      return Array.isArray(evidence) && evidence.every(wellformedAttestation) ? evidence : undefined
    } catch {
      return undefined
    }
  }
  // Eligibility always spans the whole snapshot — duplicate custody in the
  // evidence or ambiguity in the rows excludes a gallery, never selects it.
  const eligibleRows = (evidence: readonly Attestation[]) => eligible(account, rows, evidence, revealed)

  const onPageHide = () => lock()
  win?.addEventListener('pagehide', onPageHide)

  // Browser timers use signed 32-bit millisecond delays, shorter than the
  // thirty-day grant. Chain a capped timer and re-read the wall clock at
  // every wake instead of letting an overflowing delay become immediate.
  const MAX_TIMER_MS = 2_147_000_000
  let timerHandle: unknown
  const expiryDelay = () => Math.max(0, grant.exp * 1000 - wall())
  const scheduleExpiry = () => {
    if (!prove()) { lock(); return }
    let delay = 0
    try {
      delay = expiryDelay()
      if (!Number.isFinite(delay) || delay < 0) throw Error('Invalid offline expiry')
    } catch {
      lock()
      return
    }
    if (delay <= 0) { lock(); return }
    timerHandle = setTimer(() => {
      timerHandle = undefined
      scheduleExpiry()
    }, Math.min(delay, MAX_TIMER_MS))
  }
  scheduleExpiry()

  const emptyListing = { rows: [] as LibraryTile[], hiddenCount: 0 }
  const list = async (): Promise<{ rows: LibraryTile[]; hiddenCount: number }> => {
    if (!prove()) return emptyListing
    // Read display preferences first so the final asynchronous operation
    // before publication is always the current ownership and block check.
    const order = input.localHomeOrder && rows.filter(row => !row.hidden && row.kind !== 'cloud').length > 1
      ? await input.localHomeOrder().catch(() => [])
      : []
    if (!prove()) return emptyListing
    const evidence = await currentEvidence()
    if (!prove()) return emptyListing
    if (!evidence) {
      lock()
      return emptyListing
    }
    const eligibleNow = eligibleRows(evidence)
    if (leaseRow && !eligibleNow.includes(leaseRow)) {
      lock()
      return emptyListing
    }
    // The count is evidence-accurate regardless of reveal state: what the
    // section header promises is exactly what a reveal can show. Hidden
    // rows themselves never appear in the main listing — the flag only
    // decides whether the hidden eligibility proof can list or open them.
    const visible = eligibleNow.filter(row => !row.hidden)
    // The untrusted local catalogue may order already-authorised IDs, never
    // introduce one, rename it, or move it across the Hidden boundary.
    const local = visible.filter(row => row.kind !== 'cloud')
    if (local.length > 1 && order.length) {
      const ranks = new Map(order.map((id, index) => [id, index]))
      if (ranks.size === order.length && local.every(row => ranks.has(row.id))) {
        local.sort((a, b) => ranks.get(a.id)! - ranks.get(b.id)!)
        let next = 0
        for (const [index, row] of visible.entries()) {
          if (row.kind !== 'cloud') visible[index] = local[next++]!
        }
      }
    }
    const hiddenCount = eligible(account, rows, evidence, true).filter(row => row.hidden).length
    return {
      rows: visible.map((row): LibraryTile => ({
        id: row.id, title: row.title, section: row.kind === 'cloud' ? 'cloud' : 'local',
      })),
      hiddenCount,
    }
  }

  const listHidden = async (): Promise<{ id: string; title: string }[]> => {
    if (!revealed || !prove()) return []
    const evidence = await currentEvidence()
    if (!prove()) return []
    if (!evidence) {
      lock()
      return []
    }
    const eligibleNow = eligibleRows(evidence)
    if (leaseRow && !eligibleNow.includes(leaseRow)) {
      lock()
      return []
    }
    return eligibleNow.filter(row => row.hidden).map(row => ({ id: row.id, title: row.title }))
  }

  const open = async (id: string): Promise<OfflineGalleryLease | undefined> => {
    const gen = (generation += 1)
    if (typeof id !== 'string' || !prove()) return undefined
    const row = rows.find(entry => entry.id === id)
    if (!row) return undefined
    const evidence = await currentEvidence()
    if (!prove() || generation !== gen) return undefined
    if (!evidence) {
      lock()
      return undefined
    }
    const eligibleNow = eligibleRows(evidence)
    if (leaseRow && !eligibleNow.includes(leaseRow)) {
      lock()
      return undefined
    }
    if (!eligibleNow.includes(row)) return undefined
    let candidate: OfflineGalleryLease | undefined
    try {
      candidate = row.kind === 'cloud'
        ? await store.open(
            { owner: row.owner, slug: row.slug },
            { readOnly: true, expectedSourceDigest: row.sourceDigest },
          )
        : input.openLocal
          ? await input.openLocal(row)
          : undefined
    } catch {
      // The open itself failed, but the wait may have outlived the
      // authorization or the clock — observing that is terminal for the
      // lease already on screen, never a soft return.
      prove()
      return undefined
    }
    if (!candidate) {
      prove()
      return undefined
    }
    // Any failure from here disposes the candidate — including a check
    // that itself throws, hence the try/finally rather than early returns.
    let keep = false
    try {
      if (!prove() || generation !== gen) return undefined
      if (candidate.manifest.id !== row.id) return undefined
      const after = await currentEvidence()
      if (!prove() || generation !== gen) return undefined
      if (!after) {
        lock()
        return undefined
      }
      const eligibleAfter = eligibleRows(after)
      if (leaseRow && !eligibleAfter.includes(leaseRow)) {
        lock()
        return undefined
      }
      if (!eligibleAfter.includes(row)) return undefined
      // Detach before disposal: a dispose that reenters lock() must meet no
      // lease to release, and the candidate is only ever published after a
      // fresh proof — never onto a scope the callback just killed.
      const prior = lease
      lease = undefined
      leaseRow = undefined
      try {
        prior?.dispose()
      } catch {
        lock()
        return undefined
      }
      if (!prove() || generation !== gen) return undefined
      lease = candidate
      leaseRow = row
      keep = true
      return candidate
    } finally {
      if (!keep) {
        try { candidate.dispose() } catch { /* a failed open must still end disposed */ }
      }
    }
  }

  const releaseLease = () => {
    const current = lease
    lease = undefined
    leaseRow = undefined
    current?.dispose()
  }

  const close = () => {
    // Pending opens lose their generation and dispose whatever they were
    // about to keep; the current lease is released immediately.
    generation += 1
    releaseLease()
  }

  const reveal = () => {
    if (!locked) revealed = true
  }

  const conceal = () => {
    if (locked) return
    revealed = false
    // Only a hidden lease is released: concealing must never disrupt an
    // open visible gallery, and a hidden one can no longer prove eligible
    // under the new state. An in-flight hidden open needs no generation
    // bump — its final eligibility proof is computed after the flag move,
    // so the candidate is refused and disposed there.
    if (leaseRow?.hidden) releaseLease()
  }

  /** One small vaulted cover for a listed row — the grid's only paint
   *  source. The check is deliberately lighter than open's: list() and
   *  listHidden() already ran the full evidence proof before publishing
   *  the row, and a byte read is its own proof — a purged copy's cover
   *  read simply misses. What must still hold here is local and cheap:
   *  the scope is alive, the row belongs to the snapshot, and a hidden
   *  row's cover is content the concealed section does not disclose. */
  const cover = async (id: string): Promise<OfflineCover | undefined> => {
    if (!prove()) return undefined
    const row = rows.find(entry => entry.id === id)
    if (!row || (row.hidden && !revealed)) return undefined
    let result: OfflineCover | undefined
    try {
      result = await resolveOfflineCover(store, row)
    } catch {
      // A failed read is no cover — but the wait may have outlived the
      // authorization or the clock, and observing that stays terminal.
      prove()
      return undefined
    }
    // The recheck is the full publication condition, not only the scope's
    // health: a concealed-while-pending read returns nothing — the Hidden
    // section closing mid-wait must never complete a disclosure it would
    // no longer start.
    if (!prove() || (row.hidden && !revealed)) {
      result?.bytes.fill(0)
      return undefined
    }
    return result
  }

  /** The vaulted count-and-provenance line for one listed row — display
   *  cache under exactly the cover's bargain: the row must belong to the
   *  snapshot, a hidden row's detail stays undisclosed while concealed,
   *  and every failure is simply no detail line. Details carry no bytes
   *  worth zeroing — they are counts and labels, never media. */
  const detail = async (id: string): Promise<OfflineCardDetail | undefined> => {
    if (!prove()) return undefined
    const row = rows.find(entry => entry.id === id)
    if (!row || (row.hidden && !revealed)) return undefined
    let result: OfflineCardDetail | undefined
    try {
      result = await readOfflineCardDetail(store, row)
    } catch {
      prove()
      return undefined
    }
    if (!prove() || (row.hidden && !revealed)) return undefined
    return result
  }

  return { list, listHidden, open, close, lock, reveal, conceal, cover, detail }
}

/** Open an authenticated snapshot envelope into a scoped read-only viewer.
 *
 *  Nothing is decrypted while the caller is unauthorized or the grant
 *  clock is already invalid, and the same checks run again after the
 *  asynchronous decryption — a grant expiring mid-decrypt means no
 *  display. The plaintext must be exactly `JSON.stringify({version: 1,
 *  rows})` — canonical serialization, no other keys anywhere — and every
 *  row carries only the allowed SavedRow fields, whose values
 *  `createSavedScope` then strictly validates, including account equality
 *  with the binding. The account comes from the verified binding, never
 *  from the payload. */
export async function openSavedSnapshotPlaintext(
  input: Omit<Parameters<typeof createSavedScope>[0], 'rows' | 'account'>,
  account: string,
  plaintext: string,
  store: Pick<OfflineGalleryStore, 'open' | 'readThumbnail'>,
  environment: SavedScopeEnvironment = {},
): Promise<ReturnType<typeof createSavedScope> | undefined> {
  const wall = environment.wall ?? (() => Date.now())
  const elapsed = environment.elapsed ?? (() => performance.now())
  const boundGrant = { ...input.grant }
  const guard = clockGuard(wall, elapsed)
  const valid = () => {
    try {
      return input.authorized() === true && guard(boundGrant)
    } catch {
      return false
    }
  }
  if (!valid()) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(plaintext)
  } catch {
    throw Error('Invalid snapshot')
  }
  const payload = parsed as { version?: unknown; rows?: unknown }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw Error('Invalid snapshot')
  const payloadKeys = Object.keys(payload)
  if (payloadKeys.length !== 2 || !payloadKeys.every(k => ['rows', 'version'].includes(k)) ||
      payload.version !== 1 || !Array.isArray(payload.rows) ||
      JSON.stringify({ version: 1, rows: payload.rows }) !== plaintext) throw Error('Invalid snapshot')
  const rows = canonicalSavedRows(payload.rows)
  if (!valid()) return undefined
  return createSavedScope(
    { ...input, grant: boundGrant, account, rows },
    store,
    environment,
  )
}

export async function openSavedSnapshot(
  input: Omit<Parameters<typeof createSavedScope>[0], 'rows' | 'account'>,
  binding: SnapshotBinding,
  key: CryptoKey,
  envelope: string,
  expectedDigest: string,
  store: Pick<OfflineGalleryStore, 'open' | 'readThumbnail'>,
  environment: SavedScopeEnvironment = {},
): Promise<ReturnType<typeof createSavedScope> | undefined> {
  // Both inputs are copied before the first await: the caller's objects may
  // be reused or mutated while decryption is in flight, and the grant the
  // scope proves must be the one this open was asked under.
  const boundInput = { ...input, grant: { ...input.grant } }
  const boundBinding = { ...binding }
  // The documented pre-decryption gate: nothing is decrypted while the
  // caller is unauthorized or the grant clock is already invalid. The same
  // wall/elapsed pair openSavedSnapshotPlaintext rechecks with after the
  // decrypt — a grant can still expire mid-decryption, so the post-check
  // there stays.
  const wall = environment.wall ?? (() => Date.now())
  const elapsed = environment.elapsed ?? (() => performance.now())
  const guard = clockGuard(wall, elapsed)
  try {
    if (boundInput.authorized() !== true || !guard(boundInput.grant)) return undefined
  } catch {
    return undefined
  }
  const plaintext = await decryptSnapshot(key, boundBinding, envelope, expectedDigest)
  return openSavedSnapshotPlaintext(boundInput, boundBinding.account, plaintext, store, environment)
}
