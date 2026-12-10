import { describe, expect, test } from 'bun:test'
import { computeOpsMetrics, loadOpsAccounts, opsEventHistoryDays, OPS_EVENTS_COLLECTION_START_MS, type OpsAccount } from './admin-metrics'
import { friendlySourceErrorClass } from './source-errors'
import { opsDraft, opsMailto, opsDraftText } from './ops-drafts'
import { waoGrowthPct } from '../components/ops/NorthStar'
import { buildOpsAccountQuery } from '../components/ops/AccountDirectory'
import { memoryDeviceGalleries, resetDeviceGalleryStore } from './device-gallery-repository'
import { resetGalleryStore } from './gallery-repository'
import { seedTestUser } from './test-fixtures'
import { resetUserStore } from './user-repository'

const DAY = 24 * 60 * 60 * 1000
const iso = (ms: number) => new Date(ms).toISOString()
const account = (over: Partial<OpsAccount>): OpsAccount => ({
  accountId: 'a', ownerSlug: 'a', displayName: 'A', tier: 'free', isMaster: false,
  identityCount: 1, galleryCount: 1, localGalleryCount: 0, mediaCount: 1,
  hiddenGalleryCount: 0, readOnlyGalleryCount: 0, sources: [], devices: [], ...over,
})

describe('operations console review fixes', () => {
  test('waoGrowthPct reads a steady 10 percent weekly series and rejects invalid input', () => {
    const growth = waoGrowthPct([10000, 11000, 12100, 13310, 14641])
    expect(growth).not.toBeNull()
    expect(Math.abs(growth! - 10)).toBeLessThan(0.00001)
    expect(waoGrowthPct([10000, 11000, 12100, 13310])).toBeNull()
    expect(waoGrowthPct([0, 11000, 12100, 13310, 14641])).toBeNull()
  })

  test('wrong_link_kind copy is provider-aware and provider-neutral without one', () => {
    expect(friendlySourceErrorClass('wrong_link_kind', 'gdrive')).toContain('Google Drive')
    expect(friendlySourceErrorClass('wrong_link_kind', 'dropbox')).toContain('Dropbox')
    expect(friendlySourceErrorClass('wrong_link_kind')).toBe('Paste a public folder or album link, not a file link.')
    const draft = opsDraft('sourceTrouble', {
      displayName: 'A', ownerSlug: 'a', galleryCount: 1, errorClass: 'wrong_link_kind', provider: 'gdrive',
    })
    expect(draft.body).toContain('Google Drive')
    expect(draft.body).not.toContain('Dropbox folder link, not a file link')
  })

  test('ops draft encoding keeps plus signs literal and spaces percent-encoded', () => {
    const draft = opsDraft('neverShared', { displayName: 'A+B', ownerSlug: 'a', galleryCount: 2 })
    const mailto = opsMailto('a+b@example.com', draft)
    expect(mailto).toContain('a%2Bb%40example.com')
    expect(mailto).toContain('%20')
    expect(opsDraftText(draft)).toContain(draft.subject)
  })

  test('event history covers both comparison periods plus activation week', () => {
    expect(opsEventHistoryDays(7)).toBe(91)
    expect(opsEventHistoryDays(28)).toBe(91)
    expect(opsEventHistoryDays(90)).toBe(187)
  })

  test('neverShared respects the instrumentation collection boundary', () => {
    const now = OPS_EVENTS_COLLECTION_START_MS + 20 * DAY
    const metrics = computeOpsMetrics({
      accounts: [
        account({ accountId: 'before', createdAt: iso(OPS_EVENTS_COLLECTION_START_MS - DAY), firstGalleryAt: iso(now - 2 * DAY) }),
        account({ accountId: 'after', createdAt: iso(OPS_EVENTS_COLLECTION_START_MS + DAY), firstGalleryAt: iso(now - 2 * DAY) }),
      ],
      activityDays: [], events: [], attributions: [],
    }, { now, rangeDays: 7 })
    expect(metrics.queues.neverShared.map((r) => r.accountId)).toEqual(['after'])
  })

  test('the memory account loader represents local mirrors as a local source', async () => {
    resetUserStore()
    resetGalleryStore()
    resetDeviceGalleryStore()
    try {
      const owner = await seedTestUser({ accountId: 'acct_ops_local_source', displayName: 'Local Source' })
      memoryDeviceGalleries(owner.accountId).set('mirror-1', {
        id: 'mirror-1', title: 'Mirror', sourceKind: 'folder', itemCount: 3,
        deviceId: 'device-1', updatedAt: '2027-01-01T00:00:00.000Z', createdAt: '2027-01-01T00:00:00.000Z',
      })
      const rows = await loadOpsAccounts({})
      const row = rows.find((entry) => entry.accountId === owner.accountId)
      expect(row?.localGalleryCount).toBe(1)
      expect(row?.sources).toContainEqual({ provider: 'local', count: 1 })
    } finally {
      resetUserStore()
      resetGalleryStore()
      resetDeviceGalleryStore()
    }
  })

  test('directory queries carry the selected metrics range', () => {
    const query = new URLSearchParams(buildOpsAccountQuery(
      {
        q: '', tier: '', disabled: '', country: '', device: '', source: '', cap: '',
        createdWithin: '', lastSeenWithin: '', lastSeenNever: false, sort: 'created', dir: 'desc',
      },
      { metric: 'activated' }, null, false, 28,
    ))
    expect(query.get('range')).toBe('28')
    expect(query.get('metric')).toBe('activated')
  })
})
