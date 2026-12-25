import { describe, expect, test } from 'bun:test'
import {
  computeOpsMetrics, computeOwnerFlags, opsTimeMs,
  type OpsAccount, type OpsBundle,
} from './admin-metrics'
import { recordOwnerEvent, resetOwnerEventStore, listAllOwnerEvents, listOwnerEventsForAccount, eventProviderFor, dropOwnerEvents, type OwnerEventRow } from './owner-events'
import { recordAccountActivity, resetAccountActivityStore, listAllActivityDays } from './account-activity'
import { recordSignupAttribution, resetSignupAttributionStore, listSignupAttributions } from './signup-attribution'
import { attributionFromParams, attributionFromCookie } from './attribution-cookie'
import { sourceErrorClass } from './source-errors'
import { bandForActivation, bandForW4Retention, bandForWaoGrowth, bandForPaidShare, bandForStickiness, MIN_JUDGEMENT_N } from './ops-targets'

const DAY = 24 * 60 * 60 * 1000
const NOW = Date.parse('2027-06-15T12:00:00Z')
const iso = (ms: number) => new Date(ms).toISOString()
const day = (ms: number) => iso(ms).slice(0, 10)

const account = (over: Partial<OpsAccount>): OpsAccount => ({
  accountId: 'a1',
  ownerSlug: 'alice',
  displayName: 'Alice',
  tier: 'free',
  isMaster: false,
  identityCount: 1,
  galleryCount: 2,
  localGalleryCount: 0,
  mediaCount: 40,
  hiddenGalleryCount: 0,
  readOnlyGalleryCount: 0,
  sources: [{ provider: 'dropbox', count: 2 }],
  devices: [],
  ...over,
})

const bundle = (over: Partial<OpsBundle> = {}): OpsBundle => ({
  accounts: [],
  activityDays: [],
  events: [],
  attributions: [],
  ...over,
})

describe('computeOpsMetrics', () => {
  test('cost cohorts deduplicate active days and omit operators and disabled accounts', () => {
    const data = bundle({
      accounts: [account({ manifestBytes: 123 }), account({ accountId: 'b', tier: 'pro' }),
        account({ accountId: 'c', isMaster: true }), account({ accountId: 'd', disabledAt: iso(NOW) })],
      activityDays: [
        { accountId: 'a1', day: day(NOW), surface: 'web' },
        { accountId: 'a1', day: day(NOW), surface: 'ios' },
        { accountId: 'b', day: day(NOW - 7 * DAY), surface: 'mac' },
        { accountId: 'c', day: day(NOW), surface: 'web' },
      ],
      serviceSamples: [{ bucket: 'media', requests: 200, samples: 10, firstDay: day(NOW) }],
    })
    const result = computeOpsMetrics(data, { now: NOW, rangeDays: 7 }).service
    expect(result.free).toEqual({ accounts: 1, active: 1, manifestBytes: 123, traffic: null })
    expect(result.pro.active).toBe(0)
    expect(result.media?.requests).toBe(200)
    expect(result.shared).toBeNull()
    const all = computeOpsMetrics(data, { now: NOW, rangeDays: 28, includeOperators: true }).service
    expect(all.pro.active).toBe(1)
    expect(all.free.active).toBe(2)
    expect(all.free.accounts).toBe(2)
  })

  test('folds accounts, activity days, events and attributions into one payload', () => {
    const created = NOW - 40 * DAY
    const accounts = [
      // Active this week, activated, shared, retained — the healthy owner.
      account({
        accountId: 'healthy', ownerSlug: 'healthy', createdAt: iso(created),
        firstGalleryAt: iso(created + DAY), tier: 'pro',
        devices: [{ kind: 'iphone', count: 1 }],
        attribution: { via: 'gallery', campaign: null, referrerSlug: 'referrer' },
      }),
      // Signed up 10 days ago, one gallery, never shared — inside the
      // event-history window so neverShared must fire. Referred from
      // 'healthy's gallery so acquisition has a top referrer.
      account({
        accountId: 'stalled-never-shared', ownerSlug: 'quiet', createdAt: iso(NOW - 10 * DAY),
        firstGalleryAt: iso(NOW - 9 * DAY), galleryCount: 1, mediaCount: 12,
        attribution: { via: 'gallery', campaign: null, referrerSlug: 'healthy' },
      }),
      // Signed up 100 days ago, BEFORE the 91-day event read horizon —
      // neverShared must not fire on accounts whose early history the
      // loaders cannot see.
      account({
        accountId: 'pre-history', ownerSlug: 'old', createdAt: iso(NOW - 100 * DAY),
        firstGalleryAt: iso(NOW - 99 * DAY), galleryCount: 3, mediaCount: 30,
      }),
      // Master, excluded unless operators are included.
      account({ accountId: 'boss', ownerSlug: 'boss', isMaster: true, createdAt: iso(NOW - 5 * DAY) }),
    ]
    const activityDays = [
      // healthy: active this week, in the week-2 return window and the
      // week-4 retention window relative to its signup 40d ago.
      { accountId: 'healthy', day: day(NOW - 2 * DAY), surface: 'web' as const },
      { accountId: 'healthy', day: day(NOW - 15 * DAY), surface: 'ios' as const },
      { accountId: 'healthy', day: day(NOW - 30 * DAY), surface: 'web' as const },
      // pre-history: still around
      { accountId: 'pre-history', day: day(NOW - DAY), surface: 'web' as const },
    ]
    const events: OwnerEventRow[] = [
      { id: 'e1', accountId: 'healthy', kind: 'gallery_created', provider: 'dropbox', detail: null, at: iso(created + DAY) },
      { id: 'e2', accountId: 'healthy', kind: 'link_shared', provider: null, detail: null, at: iso(created + 2 * DAY) },
      { id: 'e3', accountId: 'healthy', kind: 'tier_changed', provider: null, detail: 'free->pro:webhook', at: iso(NOW - 3 * DAY) },
      { id: 'e4', accountId: 'stalled-never-shared', kind: 'gallery_created', provider: 'gdrive', detail: null, at: iso(NOW - 9 * DAY) },
      // A scan failure inside 72h — sourceTrouble queue material.
      { id: 'e5', accountId: 'stalled-never-shared', kind: 'source_scan_failed', provider: 'gdrive', detail: 'password_protected', at: iso(NOW - DAY) },
    ]
    const attributions = [
      { accountId: 'healthy', via: 'gallery' as const, campaign: null, referrerOwnerId: 'referrer', at: iso(created) },
      { accountId: 'stalled-never-shared', via: 'gallery' as const, campaign: null, referrerOwnerId: 'healthy', at: iso(NOW - 10 * DAY) },
    ]

    const metrics = computeOpsMetrics(bundle({ accounts, activityDays, events, attributions }), { now: NOW })

    // Masters are hidden by default.
    expect(metrics.totals.accounts).toBe(3)
    const again = computeOpsMetrics(bundle({ accounts, activityDays, events, attributions }), { now: NOW, includeOperators: true })
    expect(again.totals.accounts).toBe(4)

    // North star: WAO counts the two active owners; paid counts the pro.
    expect(metrics.northStar.weeklyActiveOwners.value).toBe(2)
    expect(metrics.northStar.paidOwners.value).toBe(1)

    // Funnel: two in-window cohorts (healthy + quiet; pre-history signed
    // up 60d ago, outside the 8-week window). Both activated inside 7d;
    // only healthy shared, returned in week 2 and reached a device.
    const funnelTotals = (key: 'signedUp' | 'firstGallery7d' | 'shared7d' | 'returnedW2' | 'onNative') =>
      metrics.funnel.flat().reduce((sum, c) => sum + c[key], 0)
    expect(funnelTotals('signedUp')).toBe(2)
    expect(funnelTotals('firstGallery7d')).toBe(2)
    expect(funnelTotals('shared7d')).toBe(1)
    expect(funnelTotals('returnedW2')).toBe(1)
    expect(funnelTotals('onNative')).toBe(1)

    // Queues: never-shared fires only for the post-floor account; the
    // source trouble row carries provider + class.
    for (const kind of ['stalled', 'neverShared', 'lapsing', 'sourceTrouble', 'newPaid'] as const) {
      expect(metrics.queues[kind]).toBeDefined()
    }
    expect(metrics.queues.neverShared.map((r) => r.accountId)).toEqual(['stalled-never-shared'])
    const trouble = metrics.queues.sourceTrouble[0]!
    expect(trouble.provider).toBe('gdrive')
    expect(trouble.errorClass).toBe('password_protected')

    // newPaid comes from the tier_changed detail prefix.
    expect(metrics.queues.newPaid.map((r) => r.accountId)).toEqual(['healthy'])

    // Acquisition folds the gallery referral: 'quiet' was referred by
    // 'healthy's gallery inside the range window.
    expect(metrics.acquisition.viewerReferred.signups).toBe(1)
    expect(metrics.acquisition.topReferrers[0]).toEqual({ ownerSlug: 'healthy', signups: 1 })
  })

  test('stalled queue needs 48h and zero galleries; gallery counts never trigger upsells', () => {
    const fresh = account({ accountId: 'fresh', ownerSlug: 'fresh', createdAt: iso(NOW - DAY), galleryCount: 0, firstGalleryAt: undefined })
    const emptyOld = account({ accountId: 'empty', ownerSlug: 'empty', createdAt: iso(NOW - 4 * DAY), galleryCount: 0 })
    const nearCap = account({ accountId: 'near', ownerSlug: 'near', createdAt: iso(NOW - 30 * DAY), galleryCount: 8, firstGalleryAt: iso(NOW - 29 * DAY) })
    const m = computeOpsMetrics(bundle({ accounts: [fresh, emptyOld, nearCap] }), { now: NOW })
    const stalled = m.queues.stalled.map((r) => r.accountId)
    expect(stalled).toEqual(['empty'])
    expect(m.queues).not.toHaveProperty('nearCap')
  })

  test('operators toggle and disabled accounts are excluded from every fold', () => {
    const disabled = account({ accountId: 'off', ownerSlug: 'off', disabledAt: iso(NOW - DAY), createdAt: iso(NOW - 60 * DAY) })
    const boss = account({ accountId: 'boss', ownerSlug: 'boss', isMaster: true, createdAt: iso(NOW - 60 * DAY) })
    const m = computeOpsMetrics(bundle({ accounts: [disabled, boss] }), { now: NOW })
    expect(m.totals.accounts).toBe(0)
  })

  test('masters and disabled accounts cannot leak into event-derived folds', () => {
    // The master is the ONLY account with a tier_changed event: if the
    // bundle arrays are not filtered by the visible owner set, promotions
    // and new-paid counts credit an operator the console cannot see.
    const master = account({ accountId: 'boss', ownerSlug: 'boss', isMaster: true, tier: 'pro', createdAt: iso(NOW - 90 * DAY) })
    const plain = account({ accountId: 'plain', ownerSlug: 'plain', createdAt: iso(NOW - 90 * DAY), firstGalleryAt: iso(NOW - 89 * DAY) })
    const events: OwnerEventRow[] = [
      { id: 'm1', accountId: 'boss', kind: 'tier_changed', provider: null, detail: 'free->pro:webhook', at: iso(NOW - 2 * DAY) },
      { id: 'm2', accountId: 'boss', kind: 'link_shared', provider: null, detail: null, at: iso(NOW - DAY) },
    ]
    const m = computeOpsMetrics(bundle({ accounts: [master, plain], events }), { now: NOW })
    expect(m.plans.conversions.promotions).toBe(0)
    expect(m.queues.newPaid).toEqual([])
    expect(m.acquisition.sharersInRange).toBe(0)
    // With operators included the plan fold counts them — the filter
    // follows the toggle. (The action queues never list masters, whoever
    // is included: you do not send yourself a nudge email.)
    const withOps = computeOpsMetrics(bundle({ accounts: [master, plain], events }), { now: NOW, includeOperators: true })
    expect(withOps.plans.conversions.promotions).toBe(1)
  })

  test('freeAtStart excludes owners who signed up inside the range', () => {
    // One 8-minute-old free signup plus nothing else: there was no free
    // base at period start, so the conversion rate must be null, not 50%.
    const newborn = account({ accountId: 'new', ownerSlug: 'new', createdAt: iso(NOW - 8 * 60000), galleryCount: 0 })
    const m = computeOpsMetrics(bundle({ accounts: [newborn] }), { now: NOW, rangeDays: 28 })
    expect(m.plans.conversions.rate).toBeNull()
    // An old free owner with one in-range promotion converts against a real base.
    const old = account({ accountId: 'old', ownerSlug: 'old', createdAt: iso(NOW - 90 * DAY), firstGalleryAt: iso(NOW - 89 * DAY) })
    const convert = account({ accountId: 'conv', ownerSlug: 'conv', tier: 'pro', createdAt: iso(NOW - 90 * DAY), firstGalleryAt: iso(NOW - 89 * DAY) })
    const events: OwnerEventRow[] = [
      { id: 'p1', accountId: 'conv', kind: 'tier_changed', provider: null, detail: 'free->pro:webhook', at: iso(NOW - 2 * DAY) },
    ]
    const m2 = computeOpsMetrics(bundle({ accounts: [old, convert], events }), { now: NOW, rangeDays: 28 })
    expect(m2.plans.conversions.promotions).toBe(1)
    // free base at start = 2 (both existed, both free then) → 1/2.
    expect(m2.plans.conversions.rate).toBe(0.5)
  })
})

describe('computeOwnerFlags edge cases', () => {
  test('lapsing needs activity in days 14–27 ago and silence since', () => {
    const a = account({ accountId: 'lap', createdAt: iso(NOW - 60 * DAY) })
    const days = new Set([day(NOW - 20 * DAY)])
    const flags = computeOwnerFlags(a, days, [], NOW, 0)
    expect(flags.lapsing).toBe(true)
    expect(flags.active7d).toBe(false)
    const recent = computeOwnerFlags(a, new Set([...days, day(NOW - DAY)]), [], NOW, 0)
    expect(recent.lapsing).toBe(false)
  })

  test('neverShared requires galleries, age, post-floor creation and no link_shared', () => {
    const base = account({ accountId: 'x', createdAt: iso(NOW - 10 * DAY), galleryCount: 1 })
    expect(computeOwnerFlags(base, new Set(), [], NOW, NOW - 30 * DAY).neverShared).toBe(true)
    // shared recently → not never-shared
    const shared = [{ id: 's', accountId: 'x', kind: 'link_shared' as const, provider: null, detail: null, at: iso(NOW - 2 * DAY) }]
    expect(computeOwnerFlags(base, new Set(), shared, NOW, NOW - 30 * DAY).neverShared).toBe(false)
    // created before the floor → unknowable
    expect(computeOwnerFlags(base, new Set(), [], NOW, NOW - 5 * DAY).neverShared).toBe(false)
    // too young → give them time
    expect(computeOwnerFlags(account({ accountId: 'y', createdAt: iso(NOW - DAY), galleryCount: 1 }), new Set(), [], NOW, 0).neverShared).toBe(false)
  })
})

describe('owner events + activity memory stores', () => {
  test('record/note round-trip, detail sanitisation, drop on account delete', async () => {
    resetOwnerEventStore()
    resetAccountActivityStore()
    await recordOwnerEvent({ accountId: 'acc', kind: 'gallery_created', provider: 'dropbox' })
    await recordOwnerEvent({ accountId: 'acc', kind: 'link_shared' })
    await recordAccountActivity('acc', 'web')
    const events = await listOwnerEventsForAccount('acc')
    expect(events.map((e) => e.kind).sort()).toEqual(['gallery_created', 'link_shared'])
    expect(events.find((e) => e.kind === 'gallery_created')!.provider).toBe('dropbox')
    const today = new Date().toISOString().slice(0, 10)
    expect(listAllActivityDays().some((d) => d.accountId === 'acc' && d.day === today && d.surface === 'web')).toBe(true)
    const { dropOwnerEvents } = await import('./owner-events')
    const { dropOwnerActivityDays } = await import('./account-activity')
    dropOwnerEvents('acc')
    dropOwnerActivityDays('acc')
    expect((await import('./owner-events')).listAllOwnerEvents().length).toBe(0)
  })

  test('eventProviderFor maps gallery source URLs to provider names', () => {
    expect(eventProviderFor('https://www.dropbox.com/scl/fo/abc')).toBe('dropbox')
    expect(eventProviderFor('https://drive.google.com/drive/folders/x')).toBe('gdrive')
    expect(eventProviderFor(null)).toBeNull()
  })
})

describe('signup attribution', () => {
  test('normalises via/campaign and records once per account', async () => {
    resetSignupAttributionStore()
    const row = await recordSignupAttribution({ accountId: 'acc', via: 'gallery', campaign: '  launch-2026  ', referrerSlug: 'nobody' })
    expect(row?.via).toBe('gallery')
    expect(row?.campaign).toBe('launch-2026')
    // A campaign with spaces is not a slug — dropped, not mangled.
    const spaced = await recordSignupAttribution({ accountId: 'spaced', campaign: 'Launch 2026' })
    expect(spaced?.campaign).toBeNull()
    // Unknown referrer slug resolves to NULL, not a crash.
    expect(row?.referrerOwnerId).toBeNull()
    // Second write does not overwrite (INSERT OR IGNORE semantics).
    await recordSignupAttribution({ accountId: 'acc', via: 'utm', campaign: 'other' })
    const all = await listSignupAttributions()
    expect(all.filter((r) => r.accountId === 'acc').length).toBe(1)
    expect(all.find((r) => r.accountId === 'acc')!.via).toBe('gallery')
  })

  test('campaign without via infers utm; garbage via falls back to direct', async () => {
    resetSignupAttributionStore()
    const utm = await recordSignupAttribution({ accountId: 'b', campaign: 'spring' })
    expect(utm?.via).toBe('utm')
    const direct = await recordSignupAttribution({ accountId: 'c', via: 'bogus!!' })
    expect(direct?.via).toBe('direct')
  })
})

describe('attribution cookie helpers', () => {
  test('params: via wins, o becomes ref, utm_campaign is campaign', () => {
    const touch = attributionFromParams(new URLSearchParams('via=gallery&o=alice&utm_campaign=launch'))
    expect(touch).toEqual({ via: 'gallery', ref: 'alice', campaign: 'launch' })
  })
  test('params: bare utm_campaign without via still records as utm', () => {
    const touch = attributionFromParams(new URLSearchParams('utm_campaign=x'))
    expect(touch?.via).toBe('utm')
    expect(attributionFromParams(new URLSearchParams('foo=bar'))).toBeNull()
  })
  test('cookie round-trips the compact encoding', () => {
    const touch = { via: 'gallery' as const, ref: 'alice', campaign: 'launch' }
    // setAttributionCookie writes JSON; simulate by encoding the same shape.
    const raw = JSON.stringify(touch)
    expect(attributionFromCookie(raw)).toEqual(touch)
    expect(attributionFromCookie('not-json')).toBeNull()
    expect(attributionFromCookie(undefined)).toBeNull()
  })
})

describe('sourceErrorClass + target bands', () => {
  test('source errors map to stable classes the console can group', () => {
    expect(sourceErrorClass(new Error('This link is a file, not a folder'))).toBeTruthy()
    expect(typeof sourceErrorClass(new Error('whatever'))).toBe('string')
  })
  test('bands: small n is always too-few-to-judge', () => {
    for (const band of [
      bandForWaoGrowth(MIN_JUDGEMENT_N - 1, 50),
      bandForActivation(0, 0.9),
      bandForW4Retention(0, 0.9),
      bandForPaidShare(0, 0.9),
      bandForStickiness(0, 0.9),
    ]) {
      expect(band.band).toBe('unknown')
      expect(band.label).toBe('too few to judge')
    }
    expect(bandForActivation(100, 0.5).band).toBe('healthy')
    expect(bandForW4Retention(100, 0.1).band).toBe('below')
  })
})
