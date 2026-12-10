import type { D1Database } from '@cloudflare/workers-types'

/**
 * The console's activity history: one row per account per UTC day per
 * surface, written as INSERT OR IGNORE from the same traffic that already
 * stamps users.last_seen_at. No beacon, no extra request, no new data —
 * the surface is derived from the request's Origin and User-Agent, which
 * every call already carries.
 *
 * Retention is 400 days — a year of cohorts plus comparison. There is no
 * scheduled worker; a once-per-isolate-per-day sweep rides inside the
 * writer, which bounds the table without a cron trigger or a wrangler
 * change.
 */

export const ACTIVITY_SURFACES = ['web', 'ios', 'android', 'mac', 'windows', 'linux'] as const
export type ActivitySurface = typeof ACTIVITY_SURFACES[number]
export const ACTIVITY_RETENTION_DAYS = 400

export type ActivityDayRow = {
  accountId: string
  /** 'YYYY-MM-DD' UTC */
  day: string
  surface: ActivitySurface
}

export type AccountActivityEnv = { DB?: D1Database }

const d1Configured = (env?: AccountActivityEnv): env is AccountActivityEnv & { DB: D1Database } =>
  Boolean(env?.DB)

// In-memory fallback for runtimes without the D1 binding (vite dev, tests).
const memoryDays = new Set<string>()
const memoryKey = (accountId: string, day: string, surface: string) => `${accountId} ${day} ${surface}`

/** Test seam: reset the in-memory fallback. Production never calls this. */
export const resetAccountActivityStore = () => {
  memoryDays.clear()
  writeThrottle.clear()
  lastSweepAt = 0
}

/** Drops one account's rows — the memory-mode half of deleteAccount's
 *  cascade. D1 relies on the explicit DELETE in the same batch. */
export const dropOwnerActivityDays = (accountId: string): void => {
  for (const key of [...memoryDays]) {
    if (key.startsWith(`${accountId} `)) memoryDays.delete(key)
  }
}

const utcDay = (now = new Date()): string => now.toISOString().slice(0, 10)

/** Maps a request to the surface enum. Native shells identify themselves
 *  by Origin — the same signal the CORS layer already trusts — with the
 *  User-Agent breaking the Capacitor iOS/Android tie and the Tauri
 *  Windows/Linux tie. Anything else, including absent Origin on top-level
 *  navigations, is 'web'. */
export const activitySurfaceOf = (request: Request): ActivitySurface => {
  const origin = request.headers.get('Origin') ?? ''
  const ua = request.headers.get('User-Agent') ?? ''
  if (origin === 'capacitor://localhost') return /Android/i.test(ua) ? 'android' : 'ios'
  if (origin === 'https://localhost') return 'android'
  if (origin === 'tauri://localhost') return /Windows/i.test(ua) ? 'windows' : 'linux'
  if (origin === 'manorama://localhost') return 'mac'
  return 'web'
}

let lastSweepAt = 0
const SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000

// Repeat-write throttle: the account+day+surface triple is the row's
// primary key, so a second write of the same triple inside one isolate
// cannot add anything — skip the D1 roundtrip entirely. Cold isolates
// still write (INSERT OR IGNORE keeps them honest), and a long-lived
// isolate resets at UTC midnight because the day rolls into the key.
const writeThrottle = new Set<string>()
const THROTTLE_HARD_CAP = 5000

/** Records today for this account+surface. Idempotent by primary key; the
 *  in-memory throttle keeps repeat calls inside one isolate cheap, and the
 *  INSERT OR IGNORE keeps cold isolates honest. Never throws. */
export const recordAccountActivity = async (
  accountId: string,
  surface: ActivitySurface,
  env?: AccountActivityEnv,
  executionCtx?: { waitUntil?: (promise: Promise<unknown>) => void },
): Promise<void> => {
  try {
    if (!accountId || !(ACTIVITY_SURFACES as readonly string[]).includes(surface)) return
    const day = utcDay()
    const key = memoryKey(accountId, day, surface)
    if (writeThrottle.has(key)) return
    if (writeThrottle.size >= THROTTLE_HARD_CAP) writeThrottle.clear()
    writeThrottle.add(key)
    if (d1Configured(env)) {
      const write = env.DB.prepare(
        `INSERT OR IGNORE INTO account_activity_days (account_id, day, surface) VALUES (?, ?, ?)`,
      ).bind(accountId, day, surface).run().catch(() => {
        // Release the throttle key so the next request retries — a
        // transient failure must not cost this account its activity day.
        writeThrottle.delete(key)
        return undefined
      })
      // Opportunistic retention: once a day per isolate, drop rows past the
      // 400-day window. Fire-and-forget like the insert itself.
      const now = Date.now()
      if (now - lastSweepAt > SWEEP_INTERVAL_MS) {
        lastSweepAt = now
        const sweep = env.DB.prepare(
          `DELETE FROM account_activity_days WHERE day < date('now', '-${ACTIVITY_RETENTION_DAYS} days')`,
        ).run().catch(() => undefined)
        if (executionCtx?.waitUntil) executionCtx.waitUntil(sweep)
        else void sweep
      }
      if (executionCtx?.waitUntil) executionCtx.waitUntil(write)
      else await write
      return
    }
    memoryDays.add(memoryKey(accountId, day, surface))
  } catch {
    // Activity recording must never fail the request it rode in on.
  }
}

/** Fire-and-forget variant for middleware call sites. */
export const noteAccountActivity = (
  accountId: string,
  surface: ActivitySurface,
  env?: AccountActivityEnv,
  executionCtx?: { waitUntil?: (promise: Promise<unknown>) => void },
): void => {
  void recordAccountActivity(accountId, surface, env, executionCtx)
}

/** Activity rows since an ISO-ish day cutoff ('YYYY-MM-DD'), for the
 *  metrics fold. Bounded by `limit`. */
export const listActivityDaysSince = async (
  sinceDay: string,
  env?: AccountActivityEnv,
  limit = 200000,
): Promise<ActivityDayRow[]> => {
  if (d1Configured(env)) {
    // Keyset pagination on (day, account_id): a bare LIMIT keeps the oldest
    // rows and silently drops recent activity once the table outgrows it,
    // which corrupts exactly the current-period metrics the console leads
    // with. The cap is a runaway guard, never a truncation rule.
    const rows: ActivityDayRow[] = []
    const cap = Math.max(1, Math.min(500000, limit))
    let lastDay = sinceDay
    let lastAccount = ''
    while (rows.length < cap) {
      const chunk = await env.DB.prepare(
        `SELECT account_id, day, surface FROM account_activity_days
         WHERE day >= ? AND (day > ? OR (day = ? AND account_id > ?))
         ORDER BY day ASC, account_id ASC LIMIT 5000`,
      ).bind(sinceDay, lastDay, lastDay, lastAccount).all<{
        account_id: string
        day: string
        surface: string
      }>()
      const batch = chunk.results ?? []
      if (batch.length === 0) break
      for (const row of batch) {
        if ((ACTIVITY_SURFACES as readonly string[]).includes(row.surface)) {
          rows.push({ accountId: row.account_id, day: row.day, surface: row.surface as ActivitySurface })
        }
      }
      const tail = batch[batch.length - 1]
      lastDay = tail.day
      lastAccount = tail.account_id
      if (batch.length < 5000) break
    }
    return rows.slice(0, cap)
  }
  const rows: ActivityDayRow[] = []
  for (const key of memoryDays) {
    const sep = key.indexOf(' ')
    const day = key.slice(sep + 1, sep + 11)
    if (day < sinceDay) continue
    const accountId = key.slice(0, sep)
    const surface = key.slice(sep + 12) as ActivitySurface
    rows.push({ accountId, day, surface })
  }
  return rows.sort((a, b) => a.day.localeCompare(b.day))
}

/** Test/diagnostic seam: every stored day row, for assertions. */
export const listAllActivityDays = (): ActivityDayRow[] => {
  const rows: ActivityDayRow[] = []
  for (const key of memoryDays) {
    const sep = key.indexOf(' ')
    rows.push({
      accountId: key.slice(0, sep),
      day: key.slice(sep + 1, sep + 11),
      surface: key.slice(sep + 12) as ActivitySurface,
    })
  }
  return rows
}
