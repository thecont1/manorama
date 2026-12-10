import type { D1Database } from '@cloudflare/workers-types'
import { detectSource } from './sources'

/**
 * Owner-side lifecycle events for the ops console. Every row is metadata:
 * an account id, a kind enum, an optional provider enum, an optional detail
 * enum and a timestamp. Source URLs, titles, captions and media names never
 * reach this table — `provider` comes from detectSource, `detail` from the
 * error-class map or a fixed vocabulary.
 *
 * recordOwnerEvent is fire-and-forget by contract: it validates, writes,
 * and swallows every failure. An event must never fail the request it rode
 * in on — the console losing a row is a nuisance, a broken sign-in is not.
 */

export const OWNER_EVENT_KINDS = [
  'gallery_created',
  'gallery_deleted',
  'link_shared',
  'source_scan_failed',
  'tier_changed',
  'cap_reached',
  'device_registered',
] as const
export type OwnerEventKind = typeof OWNER_EVENT_KINDS[number]

/** Providers an event may name — mirrors the source enum plus 'local'. */
export const OWNER_EVENT_PROVIDERS = [
  'dropbox', 'gdrive', 'icloud', 'gphotos', 'mega', 'ente', 'proton', 'local',
] as const
export type OwnerEventProvider = typeof OWNER_EVENT_PROVIDERS[number]

export type OwnerEventInput = {
  accountId: string
  kind: OwnerEventKind
  provider?: string | null
  /** Enum-ish text only — error classes, 'free->pro:webhook', device kinds. */
  detail?: string | null
  /** ISO datetime; defaults to now. Tests pass a fixed value. */
  at?: string
}

export type OwnerEventRow = {
  id: string
  accountId: string
  kind: OwnerEventKind
  provider: string | null
  detail: string | null
  at: string
}

export type OwnerEventEnv = { DB?: D1Database }

const d1Configured = (env?: OwnerEventEnv): env is OwnerEventEnv & { DB: D1Database } =>
  Boolean(env?.DB)

// In-memory fallback for runtimes without the D1 binding (vite dev, tests).
const memoryEvents: OwnerEventRow[] = []
let memoryEventSeq = 0

/** Test seam: reset the in-memory fallback. Production never calls this. */
export const resetOwnerEventStore = () => {
  memoryEvents.length = 0
  memoryEventSeq = 0
}

/** Drops one account's rows — the memory-mode half of deleteAccount's
 *  cascade. D1 relies on the explicit DELETE in the same batch. */
export const dropOwnerEvents = (accountId: string): void => {
  for (let i = memoryEvents.length - 1; i >= 0; i -= 1) {
    if (memoryEvents[i].accountId === accountId) memoryEvents.splice(i, 1)
  }
}

const EVENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,80}$/
/** detail stays a short enum token — 'free->pro:webhook', an error class, a
 *  device kind. Anything else is dropped rather than stored. */
const DETAIL_PATTERN = /^[a-z0-9][a-z0-9_:>.-]{0,59}$/i

const checkedProvider = (value: string | null | undefined): OwnerEventProvider | null => {
  if (typeof value !== 'string') return null
  const normalized = value.trim().toLowerCase()
  return (OWNER_EVENT_PROVIDERS as readonly string[]).includes(normalized)
    ? normalized as OwnerEventProvider
    : null
}

const checkedDetail = (value: string | null | undefined): string | null => {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return DETAIL_PATTERN.test(trimmed) ? trimmed : null
}

/**
 * The provider enum for a gallery source URL — 'local' for device mirrors,
 * null when the URL is absent or unrecognised. Kept here so every write
 * point maps sources the same way.
 */
export const eventProviderFor = (sourceUrl: string | null | undefined): string | null => {
  if (!sourceUrl) return null
  if (sourceUrl === 'local') return 'local'
  return detectSource(sourceUrl) ?? null
}

/**
 * Writes one owner event. Returns the stored row, or null when the input
 * was refused or the write failed — callers treat null as "not recorded"
 * and carry on regardless.
 */
export const recordOwnerEvent = async (
  input: OwnerEventInput,
  env?: OwnerEventEnv,
  executionCtx?: { waitUntil?: (promise: Promise<unknown>) => void },
): Promise<OwnerEventRow | null> => {
  try {
    if (!input || typeof input.accountId !== 'string' || !input.accountId) return null
    if (!(OWNER_EVENT_KINDS as readonly string[]).includes(input.kind)) return null
    const provider = checkedProvider(input.provider)
    const detail = checkedDetail(input.detail)
    const at = typeof input.at === 'string' && !Number.isNaN(Date.parse(input.at))
      ? input.at
      : new Date().toISOString()
    const row: OwnerEventRow = {
      id: `evt_${crypto.randomUUID()}`,
      accountId: input.accountId,
      kind: input.kind,
      provider,
      detail,
      at,
    }
    if (d1Configured(env)) {
      const write = env.DB.prepare(
        `INSERT INTO owner_events (id, account_id, kind, provider, detail, at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).bind(row.id, row.accountId, row.kind, row.provider, row.detail, row.at).run()
        .then(async () => {
          // The first event ever written is the earliest moment
          // instrumentation is provably active — migration time is not,
          // because code deploys after migrations run. Recording the
          // boundary here keeps accounts created in the
          // migration-to-deployment gap outside never-shared eligibility.
          // Best-effort: a missing ops_meta table must not cost the event.
          await env.DB.prepare(
            "INSERT OR IGNORE INTO ops_meta (key, value) VALUES ('events_collection_start', ?)",
          ).bind(row.at).run().catch(() => undefined)
          return row
        })
        .catch(() => null)
      if (executionCtx?.waitUntil) {
        executionCtx.waitUntil(write)
        return row
      }
      return await write
    }
    memoryEvents.push(row)
    return row
  } catch {
    return null
  }
}

/** Convenience for the common fire-and-forget call sites. */
export const noteOwnerEvent = (
  input: OwnerEventInput,
  env?: OwnerEventEnv,
  executionCtx?: { waitUntil?: (promise: Promise<unknown>) => void },
): void => {
  void recordOwnerEvent(input, env, executionCtx)
}

type OwnerEventDbRow = {
  id: string
  account_id: string
  kind: string
  provider: string | null
  detail: string | null
  at: string
}

const rowToEvent = (row: OwnerEventDbRow): OwnerEventRow | null => {
  if (!(OWNER_EVENT_KINDS as readonly string[]).includes(row.kind)) return null
  return {
    id: row.id,
    accountId: row.account_id,
    kind: row.kind as OwnerEventKind,
    provider: row.provider,
    detail: row.detail,
    at: row.at,
  }
}

/** Events for one account, newest first — the drawer timeline and the
 *  never-shared queue check. Bounded by `limit`. */
export const listOwnerEventsForAccount = async (
  accountId: string,
  env?: OwnerEventEnv,
  limit = 100,
): Promise<OwnerEventRow[]> => {
  if (d1Configured(env)) {
    const result = await env.DB.prepare(
      'SELECT id, account_id, kind, provider, detail, at FROM owner_events WHERE account_id = ? ORDER BY at DESC LIMIT ?',
    ).bind(accountId, Math.max(1, Math.min(500, limit))).all<OwnerEventDbRow>()
    return (result.results ?? []).flatMap((row) => {
      const event = rowToEvent(row)
      return event ? [event] : []
    })
  }
  return memoryEvents
    .filter((event) => event.accountId === accountId)
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, limit)
}

/** Recent events across all accounts for the metrics fold — bounded by the
 *  `since` ISO cutoff the caller computes. */
/** Every account with at least one link_shared event since the horizon,
 *  answered by one aggregate scan rather than the capped event history.
 *  The metrics fold treats this as authoritative sharing evidence: the
 *  paged event read can truncate rows, but a truncated read must never make
 *  a sharing owner look like they never shared. */
export const listSharingAccountIdsSince = async (
  sinceIso: string,
  env?: OwnerEventEnv,
): Promise<ReadonlySet<string>> => {
  if (d1Configured(env)) {
    try {
      const rows = await env.DB.prepare(
        "SELECT DISTINCT account_id FROM owner_events WHERE kind = 'link_shared' AND at >= ?",
      ).bind(sinceIso).all<{ account_id: string }>()
      return new Set((rows.results ?? []).map((row) => row.account_id))
    } catch {
      return new Set()
    }
  }
  return new Set(memoryEvents
    .filter((event) => event.kind === 'link_shared' && event.at >= sinceIso)
    .map((event) => event.accountId))
}

export const listOwnerEventsSince = async (
  sinceIso: string,
  env?: OwnerEventEnv,
  limit = 20000,
): Promise<OwnerEventRow[]> => {
  if (d1Configured(env)) {
    // Keyset pagination on (at, id) walking newest-first: when the cap is
    // hit the rows dropped are the oldest at the horizon edge — never the
    // newest link_shared / scan-failure signals the console acts on. The
    // rows are reversed before returning so callers still fold in
    // chronological order.
    const rows: OwnerEventRow[] = []
    const cap = Math.max(1, Math.min(100000, limit))
    let lastAt = '9999-12-31T23:59:59.999Z'
    let lastId = '\uffff'
    while (rows.length < cap) {
      const chunk = await env.DB.prepare(
        `SELECT id, account_id, kind, provider, detail, at FROM owner_events
         WHERE at >= ? AND (at < ? OR (at = ? AND id < ?))
         ORDER BY at DESC, id DESC LIMIT 5000`,
      ).bind(sinceIso, lastAt, lastAt, lastId).all<OwnerEventDbRow>()
      const batch = chunk.results ?? []
      if (batch.length === 0) break
      for (const row of batch) {
        const event = rowToEvent(row)
        if (event) rows.push(event)
      }
      const tail = batch[batch.length - 1]
      lastAt = tail.at
      lastId = tail.id
      if (batch.length < 5000) break
    }
    return rows.slice(0, cap).reverse()
  }
  return memoryEvents
    .filter((event) => event.at >= sinceIso)
    .sort((a, b) => a.at.localeCompare(b.at))
}

/** The moment owner-event collection began in this deployment, recorded in
 *  the database by the migration that created the table — the true
 *  application time, not the migration's commit time. Null when the meta
 *  row is absent (memory mode, or a database that predates the meta
 *  migration); the caller decides the conservative fallback. */
export const ownerEventsCollectionStartMs = async (env?: OwnerEventEnv): Promise<number | null> => {
  if (!d1Configured(env)) return null
  try {
    const row = await env.DB.prepare(
      "SELECT value FROM ops_meta WHERE key = 'events_collection_start'",
    ).first<{ value: string }>()
    const ms = row ? Date.parse(row.value) : NaN
    return Number.isFinite(ms) ? ms : null
  } catch {
    return null
  }
}

/** Test/diagnostic seam: every stored event, oldest first. */
export const listAllOwnerEvents = (): readonly OwnerEventRow[] => memoryEvents
