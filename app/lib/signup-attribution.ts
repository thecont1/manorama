import type { D1Database } from '@cloudflare/workers-types'
import { getUserByOwnerSlug } from './user-repository'

/**
 * Signup attribution — one row per account, written once when a pending
 * account confirmation creates it. `via` is an enum, `campaign` an
 * allow-listed slug, `referrer_owner_id` the owner whose gallery end-card
 * sent the signup. The viewer page itself records nothing: attribution
 * exists only because a visitor chose "Make your own" and completed
 * sign-in, which is what keeps the no-view-history promise intact.
 */

export const SIGNUP_VIA = ['gallery', 'landing', 'utm', 'app_store', 'direct'] as const
export type SignupVia = typeof SIGNUP_VIA[number]

export const isSignupVia = (value: unknown): value is SignupVia =>
  typeof value === 'string' && (SIGNUP_VIA as readonly string[]).includes(value)

export type SignupAttributionRow = {
  accountId: string
  via: SignupVia
  campaign: string | null
  referrerOwnerId: string | null
  at: string
}

export type SignupAttributionEnv = { DB?: D1Database }

const d1Configured = (env?: SignupAttributionEnv): env is SignupAttributionEnv & { DB: D1Database } =>
  Boolean(env?.DB)

const memoryRows = new Map<string, SignupAttributionRow>()

/** Test seam: reset the in-memory fallback. Production never calls this. */
export const resetSignupAttributionStore = () => {
  memoryRows.clear()
}

/** Drops one account's row and clears incoming references to it — the
 *  memory-mode half of deleteAccount's cascade. D1 relies on the explicit
 *  DELETE and UPDATE in the same batch. */
export const dropSignupAttribution = (accountId: string): void => {
  memoryRows.delete(accountId)
  for (const [rowAccountId, row] of memoryRows) {
    if (row.referrerOwnerId === accountId) {
      memoryRows.set(rowAccountId, { ...row, referrerOwnerId: null })
    }
  }
}

/** Campaign slugs are allow-listed by shape, not by table: lowercase
 *  alnum plus - and _, 1–40 chars. Anything else is dropped. */
export const normalizeCampaign = (value: unknown): string | null => {
  if (typeof value !== 'string') return null
  const normalized = value.trim().toLowerCase()
  return /^[a-z0-9][a-z0-9_-]{0,39}$/.test(normalized) ? normalized : null
}

/** Referrer owner slugs share the owner-slug alphabet. */
export const normalizeReferrerSlug = (value: unknown): string | null => {
  if (typeof value !== 'string') return null
  const normalized = value.trim().toLowerCase()
  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(normalized) && normalized.length <= 48 ? normalized : null
}

export type SignupAttributionInput = {
  accountId: string
  via?: string | null
  campaign?: string | null
  /** Owner slug of the referring gallery owner — resolved to an account id. */
  referrerSlug?: string | null
  at?: string
}

/**
 * Writes the account's one attribution row. INSERT OR IGNORE on the
 * account_id primary key makes repeat calls — a retried confirm, a raced
 * double-submit — harmless: the first write wins.
 */
export const recordSignupAttribution = async (
  input: SignupAttributionInput,
  env?: SignupAttributionEnv,
): Promise<SignupAttributionRow | null> => {
  try {
    if (!input?.accountId) return null
    const via: SignupVia = isSignupVia(input.via)
      ? input.via
      : input.campaign ? 'utm' : 'direct'
    const campaign = normalizeCampaign(input.campaign)
    const referrerSlug = normalizeReferrerSlug(input.referrerSlug)
    // Resolve the slug to an account id; an unknown or self referrer is
    // stored as NULL rather than dropping the row.
    let referrerOwnerId: string | null = null
    if (referrerSlug) {
      const referrer = await getUserByOwnerSlug(referrerSlug, env)
      if (referrer && referrer.accountId !== input.accountId) referrerOwnerId = referrer.accountId
    }
    const at = typeof input.at === 'string' && !Number.isNaN(Date.parse(input.at))
      ? input.at
      : new Date().toISOString()
    const row: SignupAttributionRow = { accountId: input.accountId, via, campaign, referrerOwnerId, at }
    if (d1Configured(env)) {
      // referrer_owner_id resolves through a scalar subquery at write time:
      // if the referrer account was deleted between lookup and insert the
      // column lands NULL rather than dangling. Binding NULL short-circuits
      // the lookup entirely.
      await env.DB.prepare(
        `INSERT OR IGNORE INTO signup_attribution (account_id, via, campaign, referrer_owner_id, at)
         VALUES (?, ?, ?, (SELECT account_id FROM users WHERE account_id = ?), ?)`,
      ).bind(row.accountId, row.via, row.campaign, row.referrerOwnerId, row.at).run()
      return row
    }
    if (!memoryRows.has(row.accountId)) memoryRows.set(row.accountId, row)
    return memoryRows.get(row.accountId) ?? null
  } catch {
    return null
  }
}

type AttributionDbRow = {
  account_id: string
  via: string
  campaign: string | null
  referrer_owner_id: string | null
  at: string
}

const rowToAttribution = (row: AttributionDbRow): SignupAttributionRow | null =>
  isSignupVia(row.via)
    ? {
        accountId: row.account_id,
        via: row.via,
        campaign: row.campaign,
        referrerOwnerId: row.referrer_owner_id,
        at: row.at,
      }
    : null

/** Every attribution row — the table is one-per-account, so the whole set
 *  is bounded by the account count and cheap to fold client-side... server-
 *  side, here. */
export const listSignupAttributions = async (
  env?: SignupAttributionEnv,
): Promise<SignupAttributionRow[]> => {
  if (d1Configured(env)) {
    const result = await env.DB.prepare(
      'SELECT account_id, via, campaign, referrer_owner_id, at FROM signup_attribution',
    ).all<AttributionDbRow>()
    return (result.results ?? []).flatMap((row) => {
      const attribution = rowToAttribution(row)
      return attribution ? [attribution] : []
    })
  }
  return [...memoryRows.values()]
}

/** One account's attribution, for the directory's Attribution column. */
export const signupAttributionFor = async (
  accountId: string,
  env?: SignupAttributionEnv,
): Promise<SignupAttributionRow | null> => {
  if (d1Configured(env)) {
    const row = await env.DB.prepare(
      'SELECT account_id, via, campaign, referrer_owner_id, at FROM signup_attribution WHERE account_id = ?',
    ).bind(accountId).first<AttributionDbRow>()
    return row ? rowToAttribution(row) : null
  }
  return memoryRows.get(accountId) ?? null
}
