import type { D1Database } from '@cloudflare/workers-types'
import { loadServiceSamples, type ServiceSample } from './service-samples'
import { detectSource } from './sources'
import { summarizeAccountActivity, emptyAccountActivity, type AccountActivity } from './admin-account-stats'
import { listActivityDaysSince, type ActivityDayRow } from './account-activity'
import { listOwnerEventsSince, listOwnerEventsForAccount, listSharingAccountIdsSince, ownerEventsCollectionStartMs, type OwnerEventRow } from './owner-events'
import { listSignupAttributions, type SignupAttributionRow } from './signup-attribution'
import type { MasterAccountEnv } from './master-accounts'
import { isDeviceExpired, isDeviceKind, DEVICE_KINDS, type DeviceKind } from '../../packages/core/devices'

/**
 * The ops console's metric layer. Everything the console shows is computed
 * here, server-side, from three small inputs: enriched account rows,
 * activity days and owner events. `computeOpsMetrics` is pure — the unit
 * tests feed it fixtures; `loadOpsMetrics` gathers the rows from D1 or the
 * in-memory fallbacks and hands them over.
 *
 * Privacy holds by construction: inputs are ids, enums, counts and dates.
 * No source URL, title, caption or media name is ever selected for these
 * folds — provider names come from detectSource inside the fold, exactly
 * like admin-account-stats.
 */

export type OpsEnv = { DB?: D1Database; SERVICE_SAMPLES?: string } & MasterAccountEnv

const d1Configured = (env?: OpsEnv): env is OpsEnv & { DB: D1Database } => Boolean(env?.DB)

const DAY_MS = 24 * 60 * 60 * 1000

/* ------------------------------------------------------------------ */
/* Row shapes                                                          */
/* ------------------------------------------------------------------ */

export type OpsAccount = {
  accountId: string
  ownerSlug: string
  displayName: string
  email?: string
  tier: 'free' | 'pro'
  isMaster: boolean
  disabledAt?: string
  createdAt?: string
  lastSeenAt?: string
  lastSeenCountry?: string
  primaryProvider?: string
  cameraRollTrialRevokedAt?: string
  identityCount: number
  galleryCount: number
  localGalleryCount: number
  mediaCount: number
  manifestBytes?: number
  hiddenGalleryCount: number
  readOnlyGalleryCount: number
  sources: { provider: string; count: number }[]
  devices: { kind: DeviceKind; count: number }[]
  firstGalleryAt?: string
  attribution?: { via: string; campaign: string | null; referrerSlug: string | null }
}

export type OpsBundle = {
  serviceSamples?: ServiceSample[] | null
  accounts: OpsAccount[]
  activityDays: ActivityDayRow[]
  events: OwnerEventRow[]
  attributions: SignupAttributionRow[]
  /** Aggregate sharing evidence, immune to the event read's row cap. When
   *  absent the fold derives sharing from the events it has — correct for
   *  complete histories, which is what the pure-function tests supply. */
  sharedAccountIds?: ReadonlySet<string>
}

/* ------------------------------------------------------------------ */
/* Time helpers                                                        */
/* ------------------------------------------------------------------ */

/** 'YYYY-MM-DD HH:MM:SS' (sqlite) or ISO — both parse to ms. */
export const opsTimeMs = (value?: string | null): number => {
  if (!value) return NaN
  const normalized = value.includes('T') ? value : `${value.replace(' ', 'T')}Z`
  return Date.parse(normalized)
}

export const opsDayString = (ms: number): string => new Date(ms).toISOString().slice(0, 10)

const dayMs = (day: string): number => Date.parse(`${day}T00:00:00Z`)

/** Monday-UTC week start for a day string — cohort buckets. */
export const opsWeekStart = (day: string): string => {
  const ms = dayMs(day)
  const dow = new Date(ms).getUTCDay() // 0=Sun
  const offset = (dow + 6) % 7 // days since Monday
  return opsDayString(ms - offset * DAY_MS)
}

const addDays = (day: string, n: number): string => opsDayString(dayMs(day) + n * DAY_MS)

/* ------------------------------------------------------------------ */
/* Per-account derived state                                           */
/* ------------------------------------------------------------------ */

export type OwnerComputation = {
  account: OpsAccount
  days: Set<string>
  galleryTotal: number
  createdMs: number
  cohortWeek: string | null
  active7d: boolean
  active28d: boolean
  paid: boolean
  onNative: boolean
  activated7d: boolean
  shared7d: boolean
  returnedW2: boolean
  retainedW4: boolean
  lapsing: boolean
  stalled: boolean
  neverShared: boolean
  sourceTrouble: { provider: string; errorClass: string; at: string } | null
  newPaid: boolean
}


export const computeOwnerFlags = (
  account: OpsAccount,
  days: Set<string>,
  accountEvents: OwnerEventRow[],
  now: number,
  eventFloorMs: number,
  sharedEver = false,
): OwnerComputation => {
  const today = opsDayString(now)
  const createdMs = opsTimeMs(account.createdAt)
  const galleryTotal = account.galleryCount + account.localGalleryCount

  const hasDayIn = (fromDay: string, toDay: string) => {
    for (const d of days) if (d >= fromDay && d <= toDay) return true
    return false
  }
  const active7d = hasDayIn(addDays(today, -6), today)
  const active28d = hasDayIn(addDays(today, -27), today)
  // Lapsing: active inside the prior 28-day band but silent for 14 days.
  const lapsing = hasDayIn(addDays(today, -27), addDays(today, -14)) && !hasDayIn(addDays(today, -13), today)

  const paid = account.tier === 'pro'

  // Activation is a completed historical fact: prefer the immutable
  // gallery_created event over the earliest surviving gallery, which a
  // delete-and-recreate would otherwise move later. The surviving-gallery
  // value stays as the fallback for accounts older than the event table.
  let firstGalleryMs = opsTimeMs(account.firstGalleryAt)
  for (const e of accountEvents) {
    if (e.kind !== 'gallery_created') continue
    const at = opsTimeMs(e.at)
    if (Number.isFinite(at) && (!Number.isFinite(firstGalleryMs) || at < firstGalleryMs)) firstGalleryMs = at
  }
  const activated7d = Number.isFinite(createdMs) && Number.isFinite(firstGalleryMs)
    && firstGalleryMs - createdMs <= 7 * DAY_MS && firstGalleryMs >= createdMs

  const createdDay = Number.isFinite(createdMs) ? opsDayString(createdMs) : null
  const shared7d = createdDay !== null && accountEvents.some((e) =>
    e.kind === 'link_shared' && e.at >= new Date(createdMs).toISOString()
      && opsTimeMs(e.at) - createdMs <= 7 * DAY_MS)
  const returnedW2 = createdDay !== null && hasDayIn(addDays(createdDay, 7), addDays(createdDay, 13))
  const retainedW4 = createdDay !== null && hasDayIn(addDays(createdDay, 21), addDays(createdDay, 27))

  // "Never shared" is only knowable for accounts created after event
  // collection began — an older account may have shared before the table
  // existed, and flagging it would be a lie the queue cannot afford.
  const neverShared = galleryTotal > 0
    && Number.isFinite(createdMs) && createdMs >= eventFloorMs
    && !sharedEver && !accountEvents.some((e) => e.kind === 'link_shared')
    && now - createdMs >= 3 * DAY_MS

  const stalled = galleryTotal === 0
    && Number.isFinite(createdMs) && now - createdMs >= 48 * 60 * 60 * 1000

  // Newest scan failure inside 72h, carrying its provider and error class.
  let sourceTrouble: OwnerComputation['sourceTrouble'] = null
  const troubleCutoff = now - 72 * 60 * 60 * 1000
  for (const e of accountEvents) {
    if (e.kind !== 'source_scan_failed') continue
    const at = opsTimeMs(e.at)
    if (!Number.isFinite(at) || at < troubleCutoff) continue
    if (!sourceTrouble || at > opsTimeMs(sourceTrouble.at)) {
      sourceTrouble = { provider: e.provider ?? 'other', errorClass: e.detail ?? 'other', at: e.at }
    }
  }

  const newPaid = accountEvents.some((e) =>
    e.kind === 'tier_changed' && e.detail?.startsWith('free->pro')
      && opsTimeMs(e.at) >= now - 7 * DAY_MS)

  return {
    account,
    days,
    galleryTotal,
    createdMs,
    cohortWeek: createdDay ? opsWeekStart(createdDay) : null,
    active7d, active28d, paid,
    onNative: account.devices.length > 0,
    activated7d, shared7d, returnedW2, retainedW4,
    lapsing, stalled, neverShared, sourceTrouble, newPaid,
  }
}

/* ------------------------------------------------------------------ */
/* Shared context                                                      */
/* ------------------------------------------------------------------ */

export type OpsContext = {
  now: number
  today: string
  rangeDays: number
  rangeStartMs: number
  /** Oldest event timestamp in the bundle — accounts older than this have
   *  incomplete event history, which gates the event-derived queues. */
  eventFloorMs: number
  /** Owners the metrics speak about: masters only when included, disabled never. */
  owners: OwnerComputation[]
  dayOwners: Map<string, Set<string>>
  /** Bundle events and attributions restricted to the visible owner set —
   *  every fold reads these, so masters and disabled accounts cannot leak
   *  into plans, source health, acquisition or the pulse. */
  events: OwnerEventRow[]
  attributions: SignupAttributionRow[]
}

const buildContext = (bundle: OpsBundle, opts: { now?: number; rangeDays: number; includeOperators: boolean; eventsCollectionStartMs?: number }): OpsContext => {
  const now = opts.now ?? Date.now()
  const today = opsDayString(now)
  const accounts = bundle.accounts.filter((a) => !a.disabledAt && (opts.includeOperators || !a.isMaster))
  const visibleIds = new Set(accounts.map((a) => a.accountId))
  // day → set of active account ids, for every recorded day.
  const dayOwners = new Map<string, Set<string>>()
  const daysByAccount = new Map<string, Set<string>>()
  for (const row of bundle.activityDays) {
    if (!visibleIds.has(row.accountId)) continue
    let owners = dayOwners.get(row.day)
    if (!owners) { owners = new Set(); dayOwners.set(row.day, owners) }
    owners.add(row.accountId)
    let set = daysByAccount.get(row.accountId)
    if (!set) { set = new Set(); daysByAccount.set(row.accountId, set) }
    set.add(row.day)
  }
  const events = bundle.events.filter((e) => visibleIds.has(e.accountId))
  const attributions = bundle.attributions.filter((a) => visibleIds.has(a.accountId))
  const eventsByAccount = new Map<string, OwnerEventRow[]>()
  for (const e of events) {
    const list = eventsByAccount.get(e.accountId) ?? []
    list.push(e)
    eventsByAccount.set(e.accountId, list)
  }
  // The collection floor is the later of instrumentation start and the
  // readable-history boundary. The read horizon alone is not evidence
  // collection existed throughout it; neither is the oldest visible event.
  const eventFloorMs = Math.max(
    opts.eventsCollectionStartMs ?? OPS_EVENTS_COLLECTION_START_MS,
    now - opsEventHistoryDays(opts.rangeDays) * DAY_MS,
  )
  const owners = accounts.map((account) =>
    computeOwnerFlags(account, daysByAccount.get(account.accountId) ?? new Set(),
      eventsByAccount.get(account.accountId) ?? [], now, eventFloorMs,
      bundle.sharedAccountIds?.has(account.accountId) ?? false))
  return {
    now, today, rangeDays: opts.rangeDays,
    rangeStartMs: now - opts.rangeDays * DAY_MS,
    eventFloorMs,
    owners, dayOwners, events, attributions,
  }
}

const ownersActiveIn = (ctx: OpsContext, fromDay: string, toDay: string): Set<string> => {
  const out = new Set<string>()
  for (const [day, owners] of ctx.dayOwners) {
    if (day < fromDay || day > toDay) continue
    for (const id of owners) out.add(id)
  }
  return out
}

/* ------------------------------------------------------------------ */
/* North star                                                           */
/* ------------------------------------------------------------------ */

export type MetricValue = {
  key: string
  /** Headline figure — count or ratio depending on `unit`. */
  value: number
  /** Same measure over the previous equal window; null when not derivable. */
  prior: number | null
  /** 0..1 ratio deltas are expressed in points; counts as signed change. */
  unit: 'count' | 'ratio'
  sparkline: number[]
  /** Denominator for the n<30 honesty rule. */
  n: number
  /** Accounts behind the number, for drill-through filtering. */
  accountIds?: string[]
}

const sparklineWeekly = (ctx: OpsContext, measure: (days: Set<string>, weekEnd: string) => boolean): number[] => {
  const out: number[] = []
  for (let w = 0; w < 12; w += 1) {
    const weekEnd = addDays(ctx.today, -w * 7)
    const from = addDays(weekEnd, -6)
    let count = 0
    for (const o of ctx.owners) {
      if (measure(o.days, weekEnd) && [...o.days].some((d) => d >= from && d <= weekEnd)) count += 1
    }
    out.unshift(count)
  }
  return out
}

/** Weekly rate of a per-owner boolean flag, bucketed by signup cohort week —
 *  the honest sparkline for cohort-relative measures (activation, W4). */
const cohortSparkline = (ctx: OpsContext, eligible: (o: OwnerComputation) => boolean, hit: (o: OwnerComputation) => boolean): number[] => {
  const buckets = Array.from({ length: 12 }, () => ({ e: 0, h: 0 }))
  const thisWeek = dayMs(opsWeekStart(ctx.today))
  for (const o of ctx.owners) {
    if (!o.cohortWeek || !eligible(o)) continue
    const idx = Math.floor((thisWeek - dayMs(o.cohortWeek)) / (7 * DAY_MS))
    if (idx < 0 || idx > 11) continue
    buckets[idx].e += 1
    if (hit(o)) buckets[idx].h += 1
  }
  // idx 0 is the current week; the sparkline reads oldest-first, left to
  // right, like the WAO series it sits beside.
  return buckets.map((b) => (b.e ? b.h / b.e : 0)).reverse()
}

export const computeNorthStar = (ctx: OpsContext) => {
  // WAO: owners with an activity day in the trailing 7 days.
  const waoIds = ctx.owners.filter((o) => o.active7d).map((o) => o.account.accountId)
  const priorWao = ownersActiveIn(ctx, addDays(ctx.today, -13), addDays(ctx.today, -7)).size
  const waoSpark = sparklineWeekly(ctx, () => true)

  // Activation (7d): owners whose seven-day activation window closed inside
  // the range, measured against the prior range's closers — the same
  // population model in both periods, so the delta compares like with like.
  const activationClosed = (o: OwnerComputation, fromMs: number, toMs: number) =>
    Number.isFinite(o.createdMs) && o.createdMs + 7 * DAY_MS > fromMs && o.createdMs + 7 * DAY_MS <= toMs
  const activationEligible = ctx.owners.filter((o) =>
    activationClosed(o, ctx.now - ctx.rangeDays * DAY_MS, ctx.now))
  const activatedIds = activationEligible.filter((o) => o.activated7d).map((o) => o.account.accountId)
  const activationValue = activationEligible.length ? activatedIds.length / activationEligible.length : null
  const priorEligible = ctx.owners.filter((o) =>
    activationClosed(o, ctx.now - 2 * ctx.rangeDays * DAY_MS, ctx.now - ctx.rangeDays * DAY_MS))
  const priorActivated = priorEligible.filter((o) => o.activated7d).length
  const priorActivation = priorEligible.length ? priorActivated / priorEligible.length : null
  const activationSpark = cohortSparkline(ctx,
    (o) => ctx.now - o.createdMs >= 7 * DAY_MS,
    (o) => o.activated7d)

  // Week-4 retention: owners whose day-28 window closed inside the range,
  // prior range for the comparison. Owners whose return window predates
  // the readable activity horizon are excluded rather than counted as
  // non-retained — their history is unavailable, not negative.
  const activityHorizonMs = ctx.now - OPS_ACTIVITY_HORIZON_DAYS * DAY_MS
  const w4Observable = (o: OwnerComputation) =>
    Number.isFinite(o.createdMs) && o.createdMs + 21 * DAY_MS >= activityHorizonMs
  const w4Closed = (o: OwnerComputation, fromMs: number, toMs: number) =>
    w4Observable(o) && o.createdMs + 28 * DAY_MS > fromMs && o.createdMs + 28 * DAY_MS <= toMs
  const w4Eligible = ctx.owners.filter((o) =>
    w4Closed(o, ctx.now - ctx.rangeDays * DAY_MS, ctx.now))
  const w4Ids = w4Eligible.filter((o) => o.retainedW4).map((o) => o.account.accountId)
  const w4Value = w4Eligible.length ? w4Ids.length / w4Eligible.length : null
  const priorW4Eligible = ctx.owners.filter((o) =>
    w4Closed(o, ctx.now - 2 * ctx.rangeDays * DAY_MS, ctx.now - ctx.rangeDays * DAY_MS))
  const priorW4 = priorW4Eligible.length
    ? priorW4Eligible.filter((o) => o.retainedW4).length / priorW4Eligible.length
    : null
  const w4Spark = cohortSparkline(ctx,
    (o) => ctx.now - o.createdMs >= 28 * DAY_MS,
    (o) => o.retainedW4)

  // Paid owners: tier=pro count now; the sparkline is new promotions per
  // week from tier_changed events — the only paid-history the table holds.
  const paidIds = ctx.owners.filter((o) => o.paid).map((o) => o.account.accountId)
  const promotionWeeks = Array(12).fill(0) as number[]
  const thisWeekMs = dayMs(opsWeekStart(ctx.today))
  for (const e of ctxEvents(ctx)) {
    if (e.kind !== 'tier_changed' || !e.detail?.startsWith('free->pro')) continue
    const at = opsTimeMs(e.at)
    if (!Number.isFinite(at)) continue
    const idx = Math.floor((thisWeekMs - dayMs(opsWeekStart(opsDayString(at)))) / (7 * DAY_MS))
    if (idx < 0 || idx > 11) continue
    promotionWeeks[idx] += 1
  }
  promotionWeeks.reverse()

  return {
    weeklyActiveOwners: {
      key: 'wao', value: waoIds.length, prior: priorWao, unit: 'count' as const,
      sparkline: waoSpark, n: ctx.owners.length, accountIds: waoIds,
    },
    activationRate7d: {
      key: 'activation', value: activationValue ?? 0, prior: priorActivation, unit: 'ratio' as const,
      sparkline: activationSpark, n: activationEligible.length, accountIds: activatedIds,
    },
    week4Retention: {
      key: 'w4retention', value: w4Value ?? 0, prior: priorW4, unit: 'ratio' as const,
      sparkline: w4Spark, n: w4Eligible.length, accountIds: w4Ids,
    },
    paidOwners: {
      key: 'paid', value: paidIds.length, prior: null, unit: 'count' as const,
      sparkline: promotionWeeks, n: ctx.owners.length, accountIds: paidIds,
    },
  }
}

const ctxEvents = (ctx: OpsContext): OwnerEventRow[] => ctx.events

/* ------------------------------------------------------------------ */
/* Funnel + retention cohorts                                           */
/* ------------------------------------------------------------------ */

export const computeFunnel = (ctx: OpsContext, cohortCount = 8) => {
  const cohorts: {
    week: string; signedUp: number
    firstGallery7d: number; shared7d: number; returnedW2: number; onNative: number
    /** Splits the plan asks for: first sign-in provider and signup via. */
    byProvider: Record<string, number>
    byVia: Record<string, number>
  }[] = []
  const thisWeek = opsWeekStart(ctx.today)
  for (let i = cohortCount - 1; i >= 0; i -= 1) {
    const week = addDays(thisWeek, -i * 7)
    const members = ctx.owners.filter((o) => o.cohortWeek === week)
    const byProvider: Record<string, number> = {}
    const byVia: Record<string, number> = {}
    for (const o of members) {
      const provider = o.account.primaryProvider ?? 'unknown'
      byProvider[provider] = (byProvider[provider] ?? 0) + 1
      const via = o.account.attribution?.via ?? 'direct'
      byVia[via] = (byVia[via] ?? 0) + 1
    }
    cohorts.push({
      week,
      signedUp: members.length,
      firstGallery7d: members.filter((o) => o.activated7d).length,
      shared7d: members.filter((o) => o.shared7d).length,
      returnedW2: members.filter((o) => o.returnedW2).length,
      onNative: members.filter((o) => o.onNative).length,
      byProvider,
      byVia,
    })
  }
  return cohorts
}

export const computeRetentionCohorts = (ctx: OpsContext, cohortCount = 12, weeks = 12) => {
  const thisWeek = opsWeekStart(ctx.today)
  const rows: { week: string; size: number; cells: (number | null)[] }[] = []
  for (let i = cohortCount - 1; i >= 0; i -= 1) {
    const week = addDays(thisWeek, -i * 7)
    const members = ctx.owners.filter((o) => o.cohortWeek === week)
    const cells: (number | null)[] = []
    for (let w = 1; w <= weeks; w += 1) {
      const from = addDays(week, (w - 1) * 7)
      const to = addDays(week, w * 7 - 1)
      // Only completed weeks carry a rate — a partial week would lie.
      if (to > ctx.today) { cells.push(null); continue }
      if (!members.length) { cells.push(null); continue }
      const retained = members.filter((o) => [...o.days].some((d) => d >= from && d <= to)).length
      cells.push(retained / members.length)
    }
    rows.push({ week, size: members.length, cells })
  }
  return rows
}

/* ------------------------------------------------------------------ */
/* Plans & revenue                                                      */
/* ------------------------------------------------------------------ */

export const computePlans = (ctx: OpsContext) => {
  const inRange = (iso: string) => {
    const ms = opsTimeMs(iso)
    return Number.isFinite(ms) && ms >= ctx.rangeStartMs && ms <= ctx.now
  }
  const tierEvents = ctxEvents(ctx).filter((e) => e.kind === 'tier_changed' && inRange(e.at))
  const promotions = tierEvents.filter((e) => e.detail?.startsWith('free->pro'))
  const demotions = tierEvents.filter((e) => e.detail?.startsWith('pro->free'))
  const downgradeBySource = { webhook: 0, admin: 0, other: 0 }
  for (const e of demotions) {
    const source = e.detail?.split(':')[1]
    if (source === 'webhook') downgradeBySource.webhook += 1
    else if (source === 'admin') downgradeBySource.admin += 1
    else downgradeBySource.other += 1
  }
  // Free owners at period start ≈ current free + promotions - demotions,
  // minus owners who signed up inside the range — they existed at neither
  // end of the equation, and counting them invents a free base that was
  // never there (a minutes-old account must not produce a 50% rate).
  const freeNow = ctx.owners.filter((o) => !o.paid).length
  const createdInRange = ctx.owners.filter((o) =>
    Number.isFinite(o.createdMs) && o.createdMs >= ctx.rangeStartMs && o.createdMs <= ctx.now).length
  const freeAtStart = Math.max(0, freeNow + promotions.length - demotions.length - createdInRange)
  let readOnlyGalleries = 0
  let readOnlyOwners = 0
  for (const o of ctx.owners) {
    if (o.paid) continue
    if (o.account.readOnlyGalleryCount > 0) {
      readOnlyGalleries += o.account.readOnlyGalleryCount
      readOnlyOwners += 1
    }
  }
  const cameraRollRevocations = ctx.owners.filter((o) => {
    const ms = opsTimeMs(o.account.cameraRollTrialRevokedAt)
    return Number.isFinite(ms) && ms >= ctx.rangeStartMs
  }).length
  return {
    tierSplit: {
      free: ctx.owners.filter((o) => !o.paid).length,
      pro: ctx.owners.filter((o) => o.paid).length,
    },
    conversions: {
      promotions: promotions.length,
      demotions: demotions.length,
      rate: freeAtStart > 0 ? promotions.length / freeAtStart : null,
      downgradeBySource,
    },
    readOnly: { galleries: readOnlyGalleries, owners: readOnlyOwners },
    cameraRollRevocations,
  }
}

/* ------------------------------------------------------------------ */
/* Source health                                                        */
/* ------------------------------------------------------------------ */

export const SOURCE_PROVIDERS = ['dropbox', 'gdrive', 'icloud', 'gphotos', 'mega', 'ente', 'proton', 'local'] as const

export const computeSourceHealth = (ctx: OpsContext) => {
  const failures = ctxEvents(ctx).filter((e) => e.kind === 'source_scan_failed')
  const byProvider = new Map<string, OwnerEventRow[]>()
  for (const e of failures) {
    const p = e.provider ?? 'other'
    const list = byProvider.get(p) ?? []
    list.push(e)
    byProvider.set(p, list)
  }
  const providerOwners = new Map<string, Set<string>>()
  const providerGalleries = new Map<string, number>()
  for (const o of ctx.owners) {
    for (const s of o.account.sources) {
      const set = providerOwners.get(s.provider) ?? new Set()
      set.add(o.account.accountId)
      providerOwners.set(s.provider, set)
      providerGalleries.set(s.provider, (providerGalleries.get(s.provider) ?? 0) + s.count)
    }
  }
  const rows = [...new Set([...providerOwners.keys(), ...byProvider.keys()])].map((provider) => {
    const events = byProvider.get(provider) ?? []
    const failures24h = events.filter((e) => opsTimeMs(e.at) >= ctx.now - DAY_MS).length
    const failures7d = events.filter((e) => opsTimeMs(e.at) >= ctx.now - 7 * DAY_MS).length
    const failures28d = events.filter((e) => opsTimeMs(e.at) >= ctx.now - 28 * DAY_MS).length
    const baselineDaily = failures28d / 28
    // MEGA's rate-limit class is expected noise — it never marks degraded.
    const hardFailures7d = events.filter((e) =>
      opsTimeMs(e.at) >= ctx.now - 7 * DAY_MS && e.detail !== 'rate_limited').length
    const degraded = hardFailures7d > Math.max(3, baselineDaily * 7 * 2)
    const classCounts = new Map<string, number>()
    for (const e of events) classCounts.set(e.detail ?? 'other', (classCounts.get(e.detail ?? 'other') ?? 0) + 1)
    const topErrorClass = [...classCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null
    const affected = new Set(events.map((e) => e.accountId))
    return {
      provider,
      owners: providerOwners.get(provider)?.size ?? 0,
      galleries: providerGalleries.get(provider) ?? 0,
      failures24h,
      failures7d,
      topErrorClass,
      ownersAffected: affected.size,
      baselineDaily,
      degraded,
    }
  }).sort((a, b) => b.failures7d - a.failures7d || b.owners - a.owners)
  return rows
}

/* ------------------------------------------------------------------ */
/* Acquisition                                                          */
/* ------------------------------------------------------------------ */

export const computeAcquisition = (ctx: OpsContext) => {
  const slugById = new Map(ctx.owners.map((o) => [o.account.accountId, o.account.ownerSlug]))
  const attrById = new Map(
    ctx.attributions.map((a) => [a.accountId, a]),
  )
  const inRange = ctx.owners.filter((o) => o.createdMs >= ctx.rangeStartMs)
  const byVia = new Map<string, { signups: number; activated: number }>()
  for (const o of inRange) {
    const via = o.account.attribution?.via ?? 'direct'
    const entry = byVia.get(via) ?? { signups: 0, activated: 0 }
    entry.signups += 1
    if (o.activated7d) entry.activated += 1
    byVia.set(via, entry)
  }
  const byCampaign = new Map<string, number>()
  for (const o of inRange) {
    const campaign = o.account.attribution?.campaign
    if (campaign) byCampaign.set(campaign, (byCampaign.get(campaign) ?? 0) + 1)
  }
  const viewerReferred = inRange.filter((o) => o.account.attribution?.via === 'gallery')
  const referrerCounts = new Map<string, number>()
  for (const o of inRange) {
    const row = attrById.get(o.account.accountId)
    if (row?.referrerOwnerId) {
      const slug = slugById.get(row.referrerOwnerId) ?? row.referrerOwnerId
      referrerCounts.set(slug, (referrerCounts.get(slug) ?? 0) + 1)
    }
  }
  // k = viewer-referred signups ÷ WAO who shared a link in the period —
  // the sharers must themselves be active owners, not dormant accounts.
  const activeIds = new Set(ctx.owners.filter((o) => o.active7d).map((o) => o.account.accountId))
  const sharers = new Set(
    ctxEvents(ctx)
      .filter((e) => e.kind === 'link_shared' && opsTimeMs(e.at) >= ctx.rangeStartMs)
      .map((e) => e.accountId),
  )
  const activeSharers = [...sharers].filter((id) => activeIds.has(id)).length
  const platformMix = new Map<DeviceKind, number>()
  for (const o of ctx.owners) {
    for (const d of o.account.devices) platformMix.set(d.kind, (platformMix.get(d.kind) ?? 0) + 1)
  }
  return {
    byVia: [...byVia.entries()].map(([via, v]) => ({
      via, signups: v.signups, activated: v.activated,
      activationRate: v.signups ? v.activated / v.signups : null,
    })).sort((a, b) => b.signups - a.signups),
    byCampaign: [...byCampaign.entries()].map(([campaign, signups]) => ({ campaign, signups }))
      .sort((a, b) => b.signups - a.signups),
    viewerReferred: {
      signups: viewerReferred.length,
      accountIds: viewerReferred.map((o) => o.account.accountId),
    },
    topReferrers: [...referrerCounts.entries()]
      .map(([ownerSlug, signups]) => ({ ownerSlug, signups }))
      .sort((a, b) => b.signups - a.signups)
      .slice(0, 10),
    k: activeSharers > 0 ? viewerReferred.length / activeSharers : null,
    sharersInRange: activeSharers,
    platformMix: DEVICE_KINDS.map((kind) => ({ kind, owners: platformMix.get(kind) ?? 0 }))
      .filter((p) => p.owners > 0),
  }
}

/* ------------------------------------------------------------------ */
/* Action queues                                                        */
/* ------------------------------------------------------------------ */

export type QueueRow = {
  accountId: string
  ownerSlug: string
  displayName: string
  email?: string
  galleryCount: number
  /** Human reason + trigger age for the row. */
  reason: string
  ageHours: number
  provider?: string
  errorClass?: string
}

export const computeQueues = (ctx: OpsContext) => {
  const queue = (
    pred: (o: OwnerComputation) => boolean,
    build: (o: OwnerComputation) => QueueRow | null,
  ): QueueRow[] =>
    ctx.owners
      .filter((o) => !o.account.isMaster && pred(o))
      .map(build)
      .filter((r): r is QueueRow => r !== null)
      .sort((a, b) => b.ageHours - a.ageHours)
      .slice(0, 25)

  return {
    stalled: queue(
      (o) => o.stalled,
      (o) => ({
        accountId: o.account.accountId, ownerSlug: o.account.ownerSlug,
        displayName: o.account.displayName, email: o.account.email,
        galleryCount: o.galleryTotal,
        reason: 'Signed up over 48h ago, no gallery yet',
        ageHours: Math.max(0, Math.round((ctx.now - o.createdMs) / 3600000)),
      }),
    ),
    neverShared: queue(
      (o) => o.neverShared,
      (o) => ({
        accountId: o.account.accountId, ownerSlug: o.account.ownerSlug,
        displayName: o.account.displayName, email: o.account.email,
        galleryCount: o.galleryTotal,
        reason: `${o.galleryTotal} ${o.galleryTotal === 1 ? 'gallery' : 'galleries'}, never shared a link`,
        ageHours: Math.max(0, Math.round((ctx.now - opsTimeMs(o.account.firstGalleryAt)) / 3600000)),
      }),
    ),
    lapsing: queue(
      (o) => o.lapsing && o.active28d,
      (o) => ({
        accountId: o.account.accountId, ownerSlug: o.account.ownerSlug,
        displayName: o.account.displayName, email: o.account.email,
        galleryCount: o.galleryTotal,
        reason: 'Active in the prior 28 days, silent for 14',
        ageHours: 14 * 24,
      }),
    ),
    sourceTrouble: queue(
      (o) => o.sourceTrouble !== null,
      (o) => ({
        accountId: o.account.accountId, ownerSlug: o.account.ownerSlug,
        displayName: o.account.displayName, email: o.account.email,
        galleryCount: o.galleryTotal,
        reason: `Scan failures on ${o.sourceTrouble!.provider} (${o.sourceTrouble!.errorClass})`,
        ageHours: Math.max(0, Math.round((ctx.now - opsTimeMs(o.sourceTrouble!.at)) / 3600000)),
        provider: o.sourceTrouble!.provider,
        errorClass: o.sourceTrouble!.errorClass,
      }),
    ),
    newPaid: queue(
      (o) => o.newPaid,
      (o) => ({
        accountId: o.account.accountId, ownerSlug: o.account.ownerSlug,
        displayName: o.account.displayName, email: o.account.email,
        galleryCount: o.galleryTotal,
        reason: 'Upgraded to Visionary in the last 7 days',
        ageHours: 0,
      }),
    ),
  }
}

/* ------------------------------------------------------------------ */
/* Pulse — secondary rates shown under the north star                  */
/* ------------------------------------------------------------------ */

/** Stickiness for one window: mean distinct owners per day ÷ distinct
 *  owners across the window. Returns null when nobody was active. */
const windowStickiness = (ctx: OpsContext, fromDay: string, toDay: string): number | null => {
  let dailySum = 0
  let days = 0
  const active = new Set<string>()
  for (let day = fromDay; day <= toDay; day = addDays(day, 1)) {
    const owners = ctx.dayOwners.get(day)
    if (!owners) { days += 1; continue }
    dailySum += owners.size
    days += 1
    for (const id of owners) active.add(id)
  }
  if (!active.size || !days) return null
  return (dailySum / days) / active.size
}

export const computePulse = (ctx: OpsContext) => {
  const stickiness = windowStickiness(ctx, addDays(ctx.today, -27), ctx.today)
  const priorStickiness = windowStickiness(ctx, addDays(ctx.today, -55), addDays(ctx.today, -28))
  const spark: number[] = []
  for (let w = 11; w >= 0; w -= 1) {
    const weekEnd = addDays(ctx.today, -w * 7)
    spark.push(windowStickiness(ctx, addDays(weekEnd, -6), weekEnd) ?? 0)
  }
  const active28 = ctx.owners.filter((o) => o.active28d).length
  const paidActive = ctx.owners.filter((o) => o.paid && o.active28d).length
  const paidShare = active28 ? paidActive / active28 : null
  const priorWindowActive = ownersActiveIn(ctx, addDays(ctx.today, -55), addDays(ctx.today, -28))
  const priorPaidActive = ctx.owners.filter((o) => o.paid
    && [...o.days].some((d) => d >= addDays(ctx.today, -55) && d <= addDays(ctx.today, -28))).length
  const priorPaidShare = priorWindowActive.size ? priorPaidActive / priorWindowActive.size : null
  return {
    stickiness: {
      key: 'stickiness', value: stickiness ?? 0, prior: priorStickiness, unit: 'ratio' as const,
      sparkline: spark, n: active28,
    },
    paidShare: {
      key: 'paidShare', value: paidShare ?? 0, prior: priorPaidShare, unit: 'ratio' as const,
      // No sparkline: weekly paid-share history is not derivable from the
      // event table, and borrowing the promotions shape (which belongs to
      // the paid-owners tile) would dress a count up as a rate.
      sparkline: [], n: active28,
    },
  }
}

/* ------------------------------------------------------------------ */
/* Assembly                                                             */
/* ------------------------------------------------------------------ */

export const computeServiceUsage = (ctx: OpsContext, samples?: ServiceSample[] | null) => {
  const start = addDays(ctx.today, 1 - ctx.rangeDays)
  const traffic = (bucket: ServiceSample['bucket']) => {
    const row = samples?.find(r => r.bucket === bucket)
    return row ? { requests: row.requests, samples: row.samples, firstDay: row.firstDay } : null
  }
  const plan = (tier: 'free' | 'pro') => {
    const owners = ctx.owners.filter(o => o.account.tier === tier)
    let active = 0, manifestBytes = 0
    for (const owner of owners) {
      if ([...owner.days].some(day => day >= start && day <= ctx.today)) active++
      manifestBytes += owner.account.manifestBytes ?? 0
    }
    return { accounts: owners.length, active, manifestBytes, traffic: traffic(tier) }
  }
  return {
    available: samples != null, start, end: ctx.today,
    free: plan('free'), pro: plan('pro'), media: traffic('media'), shared: traffic('shared'),
  }
}

export type OpsMetrics = {
  service: ReturnType<typeof computeServiceUsage>
  generatedAt: string
  range: { days: number }
  includeOperators: boolean
  northStar: ReturnType<typeof computeNorthStar>
  pulse: ReturnType<typeof computePulse>
  funnel: ReturnType<typeof computeFunnel>
  cohorts: ReturnType<typeof computeRetentionCohorts>
  plans: ReturnType<typeof computePlans>
  sourceHealth: ReturnType<typeof computeSourceHealth>
  acquisition: ReturnType<typeof computeAcquisition>
  queues: ReturnType<typeof computeQueues>
  totals: {
    accounts: number
    newInRange: number
    galleries: number
    media: number
    active7d: number
    active28d: number
    onNative: number
    sources: { provider: string; galleries: number; owners: number }[]
    countries: { code: string; count: number }[]
  }
}

export const computeOpsMetrics = (bundle: OpsBundle, opts: { rangeDays?: number; includeOperators?: boolean; now?: number; eventsCollectionStartMs?: number } = {}): OpsMetrics => {
  const rangeDays = opts.rangeDays ?? 28
  const ctx = buildContext(bundle, { now: opts.now, rangeDays, includeOperators: opts.includeOperators ?? false, eventsCollectionStartMs: opts.eventsCollectionStartMs })

  const sourceMap = new Map<string, { galleries: number; owners: Set<string> }>()
  const countryMap = new Map<string, number>()
  let galleries = 0
  let media = 0
  for (const o of ctx.owners) {
    galleries += o.galleryTotal
    media += o.account.mediaCount
    for (const s of o.account.sources) {
      const entry = sourceMap.get(s.provider) ?? { galleries: 0, owners: new Set() }
      entry.galleries += s.count
      entry.owners.add(o.account.accountId)
      sourceMap.set(s.provider, entry)
    }
    if (o.account.lastSeenCountry) {
      countryMap.set(o.account.lastSeenCountry, (countryMap.get(o.account.lastSeenCountry) ?? 0) + 1)
    }
  }

  return {
    generatedAt: new Date(ctx.now).toISOString(),
    range: { days: rangeDays },
    includeOperators: opts.includeOperators ?? false,
    northStar: computeNorthStar(ctx),
    pulse: computePulse(ctx),
    funnel: computeFunnel(ctx),
    cohorts: computeRetentionCohorts(ctx),
    plans: computePlans(ctx),
    service: computeServiceUsage(ctx, bundle.serviceSamples),
    sourceHealth: computeSourceHealth(ctx),
    acquisition: computeAcquisition(ctx),
    queues: computeQueues(ctx),
    totals: {
      accounts: ctx.owners.length,
      newInRange: ctx.owners.filter((o) => o.createdMs >= ctx.rangeStartMs).length,
      galleries,
      media,
      active7d: ctx.owners.filter((o) => o.active7d).length,
      active28d: ctx.owners.filter((o) => o.active28d).length,
      onNative: ctx.owners.filter((o) => o.onNative).length,
      sources: [...sourceMap.entries()].map(([provider, v]) => ({
        provider, galleries: v.galleries, owners: v.owners.size,
      })).sort((a, b) => b.galleries - a.galleries),
      countries: [...countryMap.entries()].map(([code, count]) => ({ code, count }))
        .sort((a, b) => b.count - a.count),
    },
  }
}

/* ------------------------------------------------------------------ */
/* Loaders — D1 and the in-memory fallbacks                            */
/* ------------------------------------------------------------------ */

type UserSqlRow = Record<string, unknown>

const OPS_USER_SELECT = `
  SELECT
    u.account_id, u.owner_slug, u.display_name, u.email, u.tier,
    u.created_at, u.updated_at, u.last_seen_country, u.last_seen_at,
    u.disabled_at, u.camera_roll_trial_revoked_at,
    CASE WHEN u.account_id = ? OR EXISTS (
      SELECT 1 FROM master_accounts m WHERE m.account_id = u.account_id
    ) THEN 1 ELSE 0 END AS is_master,
    (SELECT COUNT(*) FROM galleries g WHERE g.owner_id = u.account_id) AS gallery_count,
    (SELECT COUNT(*) FROM device_galleries d WHERE d.owner_id = u.account_id) AS local_gallery_count,
    (SELECT COUNT(*) FROM auth_identities i WHERE i.account_id = u.account_id) AS identity_count,
    (SELECT i.provider FROM auth_identities i WHERE i.account_id = u.account_id
      ORDER BY i.created_at ASC, i.provider ASC LIMIT 1) AS primary_provider
  FROM users u`

const str = (v: unknown): string | undefined => typeof v === 'string' && v ? v : undefined
const num = (v: unknown): number => Number(v) || 0

const loadOpsAccountsD1 = async (env: OpsEnv & { DB: D1Database }, bootstrapAccountId: string): Promise<OpsAccount[]> => {
  const [userResult, galleryRows, deviceGalleryRows, deviceRows] = await Promise.all([
    env.DB.prepare(OPS_USER_SELECT).bind(bootstrapAccountId).all<UserSqlRow>(),
    env.DB.prepare(`
      SELECT owner_id, source_url, read_only, hidden_at, created_at,
        length(CAST(images_json AS BLOB)) AS manifest_bytes,
        CASE WHEN json_valid(images_json) THEN json_array_length(images_json) ELSE 0 END AS media_count
      FROM galleries`).all<UserSqlRow>(),
    env.DB.prepare(`
      SELECT owner_id, created_at, read_only, hidden FROM device_galleries`).all<UserSqlRow>(),
    env.DB.prepare('SELECT owner_id, kind, last_seen_at FROM devices').all<UserSqlRow>(),
  ])
  const activity = summarizeAccountActivity(galleryRows.results ?? [], deviceRows.results ?? [])
  // Device mirrors fold separately: counts, read-only flags and the
  // earliest creation stamp — the cloud fold never sees these rows.
  const deviceFold = new Map<string, { count: number; readOnly: number; hidden: number; firstAt?: string }>()
  for (const row of deviceGalleryRows.results ?? []) {
    const ownerId = str(row.owner_id)
    if (!ownerId) continue
    const entry = deviceFold.get(ownerId) ?? { count: 0, readOnly: 0, hidden: 0 }
    entry.count += 1
    if (num(row.read_only) === 1) entry.readOnly += 1
    if (num(row.hidden) === 1) entry.hidden += 1
    const created = str(row.created_at) || str(row.updated_at)
    if (created && (!entry.firstAt || created < entry.firstAt)) entry.firstAt = created
    deviceFold.set(ownerId, entry)
  }
  const cloudFirst = new Map<string, string>()
  const manifestSizes = new Map<string, number>()
  for (const row of galleryRows.results ?? []) {
    const ownerId = str(row.owner_id)
    if (ownerId) manifestSizes.set(ownerId, (manifestSizes.get(ownerId) ?? 0) + num(row.manifest_bytes))
    const created = str(row.created_at)
    if (ownerId && created && (!cloudFirst.get(ownerId) || created < cloudFirst.get(ownerId)!)) {
      cloudFirst.set(ownerId, created)
    }
  }
  return (userResult.results ?? []).flatMap((row) => {
    const accountId = str(row.account_id)
    const ownerSlug = str(row.owner_slug)
    if (!accountId || !ownerSlug) return []
    const act = activity.get(accountId) ?? emptyAccountActivity()
    const dg = deviceFold.get(accountId)
    const firstCloud = cloudFirst.get(accountId)
    const firstDevice = dg?.firstAt
    const firstGalleryAt = [firstCloud, firstDevice].filter(Boolean).sort()[0]
    return [{
      accountId,
      ownerSlug,
      displayName: str(row.display_name) ?? 'Photographer',
      ...(str(row.email) ? { email: str(row.email) } : {}),
      tier: row.tier === 'pro' ? 'pro' as const : 'free' as const,
      isMaster: num(row.is_master) === 1,
      ...(str(row.disabled_at) ? { disabledAt: str(row.disabled_at) } : {}),
      ...(str(row.created_at) ? { createdAt: str(row.created_at) } : {}),
      ...(str(row.last_seen_at) ? { lastSeenAt: str(row.last_seen_at) } : {}),
      ...(str(row.last_seen_country) ? { lastSeenCountry: str(row.last_seen_country) } : {}),
      ...(str(row.primary_provider) ? { primaryProvider: str(row.primary_provider) } : {}),
      ...(str(row.camera_roll_trial_revoked_at) ? { cameraRollTrialRevokedAt: str(row.camera_roll_trial_revoked_at) } : {}),
      identityCount: num(row.identity_count),
      galleryCount: num(row.gallery_count),
      localGalleryCount: num(row.local_gallery_count) || dg?.count || 0,
      mediaCount: act.mediaCount,
      manifestBytes: manifestSizes.get(accountId) ?? 0,
      hiddenGalleryCount: act.hiddenGalleryCount + (dg?.hidden ?? 0),
      readOnlyGalleryCount: act.readOnlyGalleryCount + (dg?.readOnly ?? 0),
      sources: [
        ...act.sources,
        ...(dg?.count ? [{ provider: 'local', count: dg.count }] : []),
      ],
      devices: act.devices,
      ...(firstGalleryAt ? { firstGalleryAt } : {}),
    }]
  })
}

/** Memory-mode account fold: the user store plus whatever the gallery and
 *  device stores hold — best-effort like listUsersForAdmin's fallback. */
const loadOpsAccountsMemory = async (env: OpsEnv): Promise<OpsAccount[]> => {
  const { listUsersForAdmin } = await import('./user-repository')
  const { listGalleries } = await import('./gallery-repository')
  const { memoryDeviceGalleries } = await import('./device-gallery-repository')
  const { listDevices } = await import('./device-repository')
  const listed = await listUsersForAdmin(env, {})
  const now = Date.now()
  const out: OpsAccount[] = []
  for (const u of listed.users) {
    const galleries = await listGalleries(u.accountId, env).catch(() => [])
    const deviceGalleries = [...memoryDeviceGalleries(u.accountId).values()]
    const devices = await listDevices(u.accountId, env).catch(() => [])
    const liveDevices = devices.filter((d) => !isDeviceExpired(d, now))
    const kinds = new Map<DeviceKind, number>()
    for (const d of liveDevices) if (isDeviceKind(d.kind)) kinds.set(d.kind, (kinds.get(d.kind) ?? 0) + 1)
    const sources = new Map<string, number>()
    let media = 0
    let hidden = 0
    let readOnly = 0
    let firstAt: string | undefined
    for (const g of galleries) {
      media += g.images?.length ?? 0
      if (g.hiddenAt) hidden += 1
      if (g.readOnly) readOnly += 1
      const provider = g.sourceUrl ? (detectSource(g.sourceUrl) ?? 'other') : null
      if (provider) sources.set(provider, (sources.get(provider) ?? 0) + 1)
      if (g.createdAt && (!firstAt || g.createdAt < firstAt)) firstAt = g.createdAt
    }
    for (const dg of deviceGalleries) {
      if (dg.hidden) hidden += 1
      if (dg.readOnly) readOnly += 1
      if (dg.createdAt && (!firstAt || dg.createdAt < firstAt)) firstAt = dg.createdAt
    }
    if (deviceGalleries.length) sources.set('local', deviceGalleries.length)
    out.push({
      accountId: u.accountId,
      ownerSlug: u.ownerSlug,
      displayName: u.displayName,
      ...(u.email ? { email: u.email } : {}),
      tier: u.tier,
      isMaster: u.isMaster,
      ...(u.disabledAt ? { disabledAt: u.disabledAt } : {}),
      ...(u.createdAt ? { createdAt: u.createdAt } : {}),
      ...(u.lastSeenAt ? { lastSeenAt: u.lastSeenAt } : {}),
      ...(u.lastSeenCountry ? { lastSeenCountry: u.lastSeenCountry } : {}),
      ...(u.primaryProvider ? { primaryProvider: u.primaryProvider } : {}),
      identityCount: u.identityCount,
      galleryCount: galleries.length,
      localGalleryCount: deviceGalleries.length,
      mediaCount: media,
      manifestBytes: galleries.reduce((sum, g) => sum + new TextEncoder().encode(JSON.stringify(g.images)).length, 0),
      hiddenGalleryCount: hidden,
      readOnlyGalleryCount: readOnly,
      sources: [...sources.entries()].map(([provider, count]) => ({ provider, count })),
      devices: [...kinds.entries()].map(([kind, count]) => ({ kind, count })),
      ...(firstAt ? { firstGalleryAt: firstAt } : {}),
    })
  }
  return out
}

/** The metrics loaders read this much activity/event history. Activity
 *  retention is 400 days; the read window is what the folds can see, and
 *  eligibility windows must stay inside it. Event history covers the
 *  funnel's eight signup weeks plus the twelve-week sparklines. */
export const OPS_ACTIVITY_HORIZON_DAYS = 200
export const OPS_EVENTS_HORIZON_MIN_DAYS = 91
/** owner_events begins with migration 0029. This is the migration's commit
 *  time — only a lower bound, never the production collection start. The
 *  production floor comes from the ops_meta row the collection-start
 *  migration wrote when it actually ran; this constant remains only as the
 *  pure-function default for tests and the memory backend. */
export const OPS_EVENTS_COLLECTION_START_MS = Date.parse('2026-12-10T00:00:00Z')
/** Event reads must cover the longest consumer: activation compares two
 *  ranges and then looks seven days before the earlier closer; funnel and
 *  sparklines retain their own minimum horizon. */
export const opsEventHistoryDays = (rangeDays: number): number =>
  Math.max(rangeDays, 2 * rangeDays + 7, OPS_EVENTS_HORIZON_MIN_DAYS)

export const loadOpsAccounts = async (env: OpsEnv | undefined, bootstrapAccountId = ''): Promise<OpsAccount[]> => {
  if (d1Configured(env)) return loadOpsAccountsD1(env, bootstrapAccountId)
  return loadOpsAccountsMemory(env ?? {})
}

/** Attaches saved signup attribution (and the referrer's slug) to account
 *  rows in place — shared by the metrics loader and the detail endpoint so
 *  the drawer never contradicts the directory. */
const attachAttributions = (accounts: OpsAccount[], attributions: SignupAttributionRow[]): void => {
  const slugById = new Map(accounts.map((a) => [a.accountId, a.ownerSlug]))
  const attrByAccount = new Map(attributions.map((a) => [a.accountId, a]))
  for (const account of accounts) {
    const attr = attrByAccount.get(account.accountId)
    if (attr) {
      account.attribution = {
        via: attr.via,
        campaign: attr.campaign,
        referrerSlug: attr.referrerOwnerId ? slugById.get(attr.referrerOwnerId) ?? null : null,
      }
    }
  }
}

/** The collection start the event floor is measured from. The database
 *  carries the deployment time in ops_meta; when it is missing on D1 the
 *  floor is +Infinity — an empty never-shared queue is the safe degradation,
 *  while a commit-time floor would invent wrongful outreach. The memory
 *  backend is dev-only, so it keeps the earliest theoretical start. */
const resolveEventsCollectionStartMs = async (env: OpsEnv | undefined): Promise<number> => {
  const stored = await ownerEventsCollectionStartMs(env)
  if (stored !== null) return stored
  return d1Configured(env) ? Number.POSITIVE_INFINITY : OPS_EVENTS_COLLECTION_START_MS
}

/** Loads the full metrics bundle: accounts + the three history tables. */
export const loadOpsMetrics = async (
  env: OpsEnv | undefined,
  opts: { rangeDays?: number; includeOperators?: boolean; bootstrapAccountId?: string; now?: number } = {},
): Promise<OpsMetrics> => {
  const rangeDays = opts.rangeDays ?? 28
  const now = opts.now ?? Date.now()
  const sinceDay = opsDayString(now - 200 * DAY_MS)
  const sinceIso = new Date(now - opsEventHistoryDays(rangeDays) * DAY_MS).toISOString()
  const [accounts, activityDays, events, attributions, eventsCollectionStartMs, sharedAccountIds, serviceSamples] = await Promise.all([
    loadOpsAccounts(env, opts.bootstrapAccountId ?? ''),
    listActivityDaysSince(sinceDay, env),
    listOwnerEventsSince(sinceIso, env),
    listSignupAttributions(env),
    resolveEventsCollectionStartMs(env),
    listSharingAccountIdsSince(sinceIso, env),
    loadServiceSamples(env, addDays(opsDayString(now), 1 - rangeDays), opsDayString(now), opts.includeOperators ?? false),
  ])
  attachAttributions(accounts, attributions)
  return computeOpsMetrics({ accounts, activityDays, events, attributions, sharedAccountIds, serviceSamples }, {
    rangeDays, includeOperators: opts.includeOperators, now, eventsCollectionStartMs,
  })
}

/* ------------------------------------------------------------------ */
/* Account directory                                                    */
/* ------------------------------------------------------------------ */

export type OpsAccountQuery = {
  q?: string
  tier?: 'free' | 'pro' | 'master'
  disabled?: 'any' | 'yes' | 'no'
  country?: string
  device?: 'any' | 'yes' | 'no'
  source?: string
  createdWithinDays?: number
  lastSeenWithinDays?: number
  lastSeenNever?: boolean
  metric?: string
  /** Drill-throughs carry the console's selected range so the directory
   *  counts match the tile the operator clicked. */
  rangeDays?: number
  sort?: 'created' | 'lastSeen' | 'name' | 'galleries'
  dir?: 'asc' | 'desc'
  cursor?: string
  limit?: number
  includeOperators?: boolean
}

export type OpsAccountPage = {
  accounts: OpsAccount[]
  total: number
  nextCursor: string | null
}

const metricPredicate = (metric: string): ((o: OwnerComputation) => boolean) | null => {
  switch (metric) {
    case 'active7d': return (o) => o.active7d
    case 'active28d': return (o) => o.active28d
    case 'activated': return null // range-dependent — refined below
    case 'shared7d': return (o) => o.shared7d
    case 'returnedW2': return (o) => o.returnedW2
    case 'retainedW4': return null // range-dependent — refined below
    case 'onNative': return (o) => o.onNative
    case 'paid': return (o) => o.paid
    case 'stalled': return (o) => o.stalled
    case 'neverShared': return (o) => o.neverShared
    case 'lapsing': return (o) => o.lapsing
    case 'sourceTrouble': return (o) => o.sourceTrouble !== null
    case 'newPaid': return (o) => o.newPaid
    case 'newInRange': return (o) => o.createdMs >= 0 // refined below with range
    case 'viewerReferred': return (o) => o.account.attribution?.via === 'gallery'
    default: return null
  }
}

export const listOpsAccounts = async (
  env: OpsEnv | undefined,
  query: OpsAccountQuery,
  opts: { bootstrapAccountId?: string; now?: number } = {},
): Promise<OpsAccountPage> => {
  const now = opts.now ?? Date.now()
  const rangeDays = [7, 28, 90].includes(query.rangeDays ?? 0) ? query.rangeDays! : 90
  const sinceDay = opsDayString(now - 200 * DAY_MS)
  const sinceIso = new Date(now - opsEventHistoryDays(rangeDays) * DAY_MS).toISOString()
  const needsFlags = Boolean(query.metric)
  const [accounts, activityDays, events, attributions, eventsCollectionStartMs, sharedAccountIds] = await Promise.all([
    loadOpsAccounts(env, opts.bootstrapAccountId ?? ''),
    needsFlags ? listActivityDaysSince(sinceDay, env) : Promise.resolve([]),
    needsFlags ? listOwnerEventsSince(sinceIso, env) : Promise.resolve([]),
    listSignupAttributions(env),
    needsFlags ? resolveEventsCollectionStartMs(env) : Promise.resolve(OPS_EVENTS_COLLECTION_START_MS),
    needsFlags ? listSharingAccountIdsSince(sinceIso, env) : Promise.resolve(new Set<string>()),
  ])
  attachAttributions(accounts, attributions)

  // Flags are only computed when a metric filter needs them.
  const flagsById = new Map<string, OwnerComputation>()
  if (needsFlags) {
    const ctx = buildContext({ accounts, activityDays, events, attributions, sharedAccountIds }, {
      now, rangeDays, includeOperators: true, eventsCollectionStartMs,
    })
    for (const o of ctx.owners) flagsById.set(o.account.accountId, o)
  }

  const q = (query.q ?? '').trim().toLowerCase()
  const limit = Math.max(1, Math.min(100, query.limit ?? 50))
  const offset = (() => {
    if (!query.cursor) return 0
    try {
      const parsed = JSON.parse(atob(query.cursor.replace(/-/g, '+').replace(/_/g, '/'))) as { o?: number }
      return typeof parsed.o === 'number' && parsed.o >= 0 ? parsed.o : 0
    } catch { return 0 }
  })()

  let rows = accounts.filter((a) => {
    if (!query.includeOperators && a.isMaster) return false
    if (q) {
      const hay = `${a.displayName} ${a.ownerSlug} ${a.accountId} ${a.email ?? ''}`.toLowerCase()
      if (!hay.includes(q)) return false
    }
    if (query.tier === 'master' && !a.isMaster) return false
    if ((query.tier === 'free' || query.tier === 'pro') && (a.isMaster || a.tier !== query.tier)) return false
    if (query.disabled === 'yes' && !a.disabledAt) return false
    if (query.disabled === 'no' && a.disabledAt) return false
    if (query.country) {
      if (query.country === '__none__') { if (a.lastSeenCountry) return false }
      else if (a.lastSeenCountry !== query.country) return false
    }
    if (query.device === 'yes' && a.devices.length === 0) return false
    if (query.device === 'no' && a.devices.length > 0) return false
    if (query.source && !a.sources.some((s) => s.provider === query.source)) return false
    if (query.createdWithinDays) {
      const ms = opsTimeMs(a.createdAt)
      if (!Number.isFinite(ms) || ms < now - query.createdWithinDays * DAY_MS) return false
    }
    if (query.lastSeenWithinDays) {
      const ms = opsTimeMs(a.lastSeenAt)
      if (!Number.isFinite(ms) || ms < now - query.lastSeenWithinDays * DAY_MS) return false
    }
    if (query.lastSeenNever && a.lastSeenAt) return false
    if (query.metric) {
      const flag = flagsById.get(a.accountId)
      if (!flag) return false
      if (query.metric === 'newInRange') {
        if (!(flag.createdMs >= now - rangeDays * DAY_MS)) return false
      } else if (query.metric === 'activated') {
        const closeMs = flag.createdMs + 7 * DAY_MS
        if (!(Number.isFinite(flag.createdMs) && closeMs > now - rangeDays * DAY_MS && closeMs <= now && flag.activated7d)) return false
      } else if (query.metric === 'retainedW4') {
        const closeMs = flag.createdMs + 28 * DAY_MS
        const horizonMs = now - OPS_ACTIVITY_HORIZON_DAYS * DAY_MS
        if (!(Number.isFinite(flag.createdMs) && flag.createdMs + 21 * DAY_MS >= horizonMs
          && closeMs > now - rangeDays * DAY_MS && closeMs <= now && flag.retainedW4)) return false
      } else {
        const pred = metricPredicate(query.metric)
        if (pred && !pred(flag)) return false
      }
    }
    return true
  })

  const dir = query.dir === 'asc' ? 1 : -1
  const sortKey = query.sort ?? 'created'
  rows = [...rows].sort((a, b) => {
    let primary = 0
    if (sortKey === 'name') primary = (a.displayName || a.ownerSlug).localeCompare(b.displayName || b.ownerSlug)
    else if (sortKey === 'lastSeen') primary = opsTimeMs(a.lastSeenAt) - opsTimeMs(b.lastSeenAt)
    else if (sortKey === 'galleries') primary = (a.galleryCount + a.localGalleryCount) - (b.galleryCount + b.localGalleryCount)
    else primary = opsTimeMs(a.createdAt) - opsTimeMs(b.createdAt)
    if (Number.isNaN(primary)) primary = 0
    return primary * dir || a.accountId.localeCompare(b.accountId)
  })

  const page = rows.slice(offset, offset + limit)
  const nextOffset = offset + limit
  return {
    accounts: page,
    total: rows.length,
    nextCursor: nextOffset < rows.length
      ? btoa(JSON.stringify({ o: nextOffset })).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
      : null,
  }
}

/* ------------------------------------------------------------------ */
/* Directory detail                                                     */
/* ------------------------------------------------------------------ */

export const loadOpsAccountDetail = async (
  accountId: string,
  env: OpsEnv | undefined,
  bootstrapAccountId = '',
): Promise<{ account: OpsAccount | null; events: OwnerEventRow[]; activityDays: ActivityDayRow[] }> => {
  // The bootstrap master carries no master_accounts row — passing its id
  // through keeps the drawer consistent with the directory, which matters
  // because the drawer's actions key off isMaster.
  const [accounts, attributions] = await Promise.all([
    loadOpsAccounts(env, bootstrapAccountId),
    listSignupAttributions(env),
  ])
  attachAttributions(accounts, attributions)
  const account = accounts.find((a) => a.accountId === accountId) ?? null
  const sinceDay = opsDayString(Date.now() - 200 * DAY_MS)
  const [events, days] = await Promise.all([
    listOwnerEventsForAccount(accountId, env, 200),
    listActivityDaysSince(sinceDay, env),
  ])
  return { account, events, activityDays: days.filter((d) => d.accountId === accountId) }
}
