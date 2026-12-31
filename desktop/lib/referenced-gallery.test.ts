import { describe, expect, test } from 'bun:test'
import { MAX_GALLERY_ITEMS } from '../../packages/core/imagesource'
import type { RawDumpScanResult } from '../../packages/core/event-clustering'
import { deserializeLocalCatalogue, newCatalogue, serializeLocalCatalogue, type LocalGalleryRecord } from './catalogue'
import {
  buildReferencedRecord,
  isReferencedRecord,
  referencedServingItems,
  refreshedReferencedRecord,
  scanMemberIds,
  scanReferenceAvailable,
  validateReferencedRecord,
} from './referenced-gallery'

const DEVICE_ID = '1f2e3d4c-5b6a-4978-8a7b-6c5d4e3f2a1b'
const RECORD_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const NOW = '2026-11-28T00:00:00.000Z'

const scan = (over: Partial<RawDumpScanResult> = {}): RawDumpScanResult => ({
  clusters: [
    {
      id: 'evt-1',
      startDate: 1_760_000_000_000,
      endDate: 1_760_000_100_000,
      isMultiDay: false,
      coverItemId: '2026/10/IMG_1.jpg',
      itemIds: ['2026/10/IMG_1.jpg', '2026/10/IMG_2.jpg'],
      subDays: null,
    },
    {
      id: 'evt-2',
      startDate: 1_760_100_000_000,
      endDate: 1_760_100_100_000,
      isMultiDay: false,
      coverItemId: '2026/10/IMG_3.jpg',
      itemIds: ['2026/10/IMG_3.jpg'],
      subDays: null,
    },
  ],
  screenshotCount: 0,
  rootPath: '/Volumes/DUMP',
  dimensions: {
    '2026/10/IMG_1.jpg': { width: 4032, height: 3024 },
    '2026/10/IMG_2.jpg': { width: 3024, height: 4032 },
  },
  byteSizes: { '2026/10/IMG_1.jpg': 2_400_000 },
  ...over,
})

const entries = (ids: string[]) =>
  ids.map((id) => ({ id, name: id.split('/').pop()! }))

describe('buildReferencedRecord', () => {
  test('assembles the selection in order, dims riding the scan', () => {
    const built = buildReferencedRecord({
      id: RECORD_ID,
      title: 'Kerala fortnight',
      entries: entries(['2026/10/IMG_2.jpg', '2026/10/IMG_1.jpg', '2026/10/IMG_3.jpg']),
      scan: scan(),
      rootPath: '/Volumes/DUMP',
      now: NOW,
    })!
    expect(built).not.toBeNull()
    expect(built.items.map((item) => item.id)).toEqual([
      '2026/10/IMG_2.jpg',
      '2026/10/IMG_1.jpg',
      '2026/10/IMG_3.jpg',
    ])
    // The selection order is the persisted order — not scan order.
    expect(built.items[0]).toMatchObject({ width: 3024, height: 4032 })
    expect(built.items[1]).toMatchObject({ width: 4032, height: 3024 })
    // A member the scan never measured carries no dims rather than a guess.
    expect(built.items[2].width).toBeUndefined()
    expect(built.itemCount).toBe(3)
    expect(built.reference).toEqual({ kind: 'event-scan' })
    expect(built.addedAt).toBe(NOW)
    expect(built.lastSeenAt).toBe(NOW)
  })

  test('non-bare scan roots are captured without the compatibility root', () => {
    const roots = { '': '/Volumes/One', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb': '/Volumes/Two' }
    const built = buildReferencedRecord({
      id: RECORD_ID,
      title: 'x',
      entries: entries(['2026/10/IMG_1.jpg']),
      scan: scan({ roots }),
      rootPath: '/Volumes/One',
      now: NOW,
    })!
    expect(built.reference).toEqual({
      kind: 'event-scan',
      roots: { 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb': '/Volumes/Two' },
    })
  })

  test('the item path is the scan id verbatim — never a filesystem path', () => {
    const built = buildReferencedRecord({
      id: RECORD_ID,
      title: 'x',
      entries: entries(['2026/10/IMG_1.jpg']),
      scan: scan(),
      rootPath: '/Volumes/DUMP',
      now: NOW,
    })!
    expect(built.items[0].path).toBe('2026/10/IMG_1.jpg')
    expect(built.items[0].name).toBe('IMG_1.jpg')
  })

  test('duplicate ids collapse to their first position rather than doubling a frame', () => {
    const built = buildReferencedRecord({
      id: RECORD_ID,
      title: 'x',
      entries: entries(['2026/10/IMG_1.jpg', '2026/10/IMG_2.jpg', '2026/10/IMG_1.jpg']),
      scan: scan(),
      rootPath: '/Volumes/DUMP',
      now: NOW,
    })!
    expect(built.items.map((item) => item.id)).toEqual(['2026/10/IMG_1.jpg', '2026/10/IMG_2.jpg'])
  })

  test('rejects what cannot honestly become a gallery', () => {
    const base = {
      id: RECORD_ID,
      title: 'x',
      scan: scan(),
      rootPath: '/Volumes/DUMP',
      now: NOW,
    }
    expect(buildReferencedRecord({ ...base, entries: [] })).toBeNull()
    expect(buildReferencedRecord({ ...base, entries: entries(['2026/10/IMG_1.jpg']), title: '  ' })).toBeNull()
    expect(buildReferencedRecord({ ...base, entries: [{ id: '', name: 'x.jpg' }] })).toBeNull()
    expect(buildReferencedRecord({ ...base, entries: [{ id: 'a.jpg', name: '' }] })).toBeNull()
    const oversized = entries(Array.from({ length: MAX_GALLERY_ITEMS + 1 }, (_, i) => `f/${i}.jpg`))
    // Never a silent truncation: the user picked those frames.
    expect(buildReferencedRecord({ ...base, entries: oversized })).toBeNull()
    expect(buildReferencedRecord({ ...base, entries: entries(Array.from({ length: MAX_GALLERY_ITEMS }, (_, i) => `f/${i}.jpg`)) })).not.toBeNull()
  })
})

describe('isReferencedRecord', () => {
  test('distinguishes the two record kinds', () => {
    const referenced = buildReferencedRecord({
      id: RECORD_ID,
      title: 'x',
      entries: entries(['2026/10/IMG_1.jpg']),
      scan: scan(),
      rootPath: '/Volumes/DUMP',
      now: NOW,
    })!
    expect(isReferencedRecord(referenced)).toBe(true)
    const folder: LocalGalleryRecord = {
      id: RECORD_ID,
      title: 'CARD',
      rootPath: '/Volumes/CARD',
      sourceKind: 'card',
      itemCount: 0,
      items: [],
      addedAt: NOW,
      lastSeenAt: NOW,
    }
    expect(isReferencedRecord(folder)).toBe(false)
  })
})

describe('scanMemberIds', () => {
  test('unions every event in scan order', () => {
    expect([...scanMemberIds(scan())]).toEqual(['2026/10/IMG_1.jpg', '2026/10/IMG_2.jpg', '2026/10/IMG_3.jpg'])
  })
})

describe('validateReferencedRecord', () => {
  test('partitions membership without editing the record', () => {
    const record = buildReferencedRecord({
      id: RECORD_ID,
      title: 'x',
      entries: entries(['2026/10/IMG_1.jpg', '2026/10/IMG_2.jpg', '2026/10/IMG_3.jpg']),
      scan: scan(),
      rootPath: '/Volumes/DUMP',
      now: NOW,
    })!
    const members = scanMemberIds(scan())
    // One member gone from the scan — the dump re-declared or the frame deleted.
    members.delete('2026/10/IMG_2.jpg')
    const validation = validateReferencedRecord(record, members)
    expect(validation.present).toEqual(['2026/10/IMG_1.jpg', '2026/10/IMG_3.jpg'])
    expect(validation.missing).toEqual(['2026/10/IMG_2.jpg'])
    expect(validation.complete).toBe(false)
    // The record itself is untouched — degradation is a display state, not
    // an edit.
    expect(record.items).toHaveLength(3)
    const full = validateReferencedRecord(record, scanMemberIds(scan()))
    expect(full.complete).toBe(true)
    expect(full.missing).toEqual([])
  })
})

describe('catalogue persistence of referenced records', () => {
  const referenced = () =>
    buildReferencedRecord({
      id: RECORD_ID,
      title: 'Kerala fortnight',
      entries: entries(['2026/10/IMG_1.jpg']),
      scan: scan(),
      rootPath: '/Volumes/DUMP',
      now: NOW,
    })!

  test('a referenced record round-trips intact', () => {
    const cat = { ...newCatalogue(DEVICE_ID, 'This Mac'), galleries: [referenced()] }
    expect(deserializeLocalCatalogue(serializeLocalCatalogue(cat))).toEqual(cat)
  })

  test('an empty rootPath parses only when the record is referenced', () => {
    const mobile = { ...referenced(), rootPath: '' }
    const cat = { ...newCatalogue(DEVICE_ID, 'Phone'), galleries: [mobile] }
    expect(deserializeLocalCatalogue(serializeLocalCatalogue(cat))).toEqual(cat)
    // A folder record with no path is still nonsense — reference or none,
    // the relaxation belongs to the marker alone.
    const bare = { ...mobile, reference: undefined }
    delete (bare as Record<string, unknown>).reference
    const broken = { ...newCatalogue(DEVICE_ID, 'Phone'), galleries: [bare] }
    expect(deserializeLocalCatalogue(serializeLocalCatalogue(broken))).toBeNull()
  })

  test('an unknown reference kind fails closed', () => {
    const foreign = JSON.parse(JSON.stringify({ ...referenced(), reference: { kind: 'event-scan-v2' } }))
    const cat = { ...newCatalogue(DEVICE_ID, 'This Mac'), galleries: [foreign] }
    expect(deserializeLocalCatalogue(serializeLocalCatalogue(cat))).toBeNull()
  })
})

describe('referencedServingItems', () => {
  const record = (): LocalGalleryRecord => buildReferencedRecord({
    id: RECORD_ID,
    title: 'Kerala fortnight',
    entries: entries(['2026/10/IMG_1.jpg', '2026/10/IMG_3.jpg']),
    scan: scan(),
    rootPath: '/Volumes/DUMP',
    now: NOW,
  })!

  test('the serving path joins the dump root and the member id', () => {
    const served = referencedServingItems(record())
    expect(served.map((item) => item.path)).toEqual([
      '/Volumes/DUMP/2026/10/IMG_1.jpg',
      '/Volumes/DUMP/2026/10/IMG_3.jpg',
    ])
    // The id is never rewritten — membership validation keeps answering
    // against the scan; only the serving path is joined.
    expect(served.map((item) => item.id)).toEqual(['2026/10/IMG_1.jpg', '2026/10/IMG_3.jpg'])
  })

  test('a trailing slash on the root does not double', () => {
    const joined = referencedServingItems({ ...record(), rootPath: '/Volumes/DUMP/' })
    expect(joined[0].path).toBe('/Volumes/DUMP/2026/10/IMG_1.jpg')
  })

  test('a record with no root joins to nothing — the lease viewer keeps serving it', () => {
    const joined = referencedServingItems({ ...record(), rootPath: '' })
    expect(joined[0].path).toBe('2026/10/IMG_1.jpg')
  })

  test('a namespaced id joins its own root and a bare id keeps the compatibility root', () => {
    const namespace = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const base = record()
    const rooted: LocalGalleryRecord = {
      ...base,
      reference: { kind: 'event-scan', roots: { [namespace]: '/Volumes/Two/' } },
      items: [
        { id: `${namespace}/2026/10/IMG_9.jpg`, name: 'IMG_9.jpg', path: `${namespace}/2026/10/IMG_9.jpg` },
        { id: '2026/10/IMG_1.jpg', name: 'IMG_1.jpg', path: '2026/10/IMG_1.jpg' },
      ],
    }
    expect(referencedServingItems(rooted).map((item) => item.path)).toEqual([
      '/Volumes/Two/2026/10/IMG_9.jpg',
      '/Volumes/DUMP/2026/10/IMG_1.jpg',
    ])
  })

  test('roots survive the catalogue codec byte-for-byte', () => {
    const namespace = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const base = { ...record(), reference: { kind: 'event-scan' as const, roots: { [namespace]: '/Volumes/Two' } } }
    const cat = { ...newCatalogue(DEVICE_ID, 'This Mac'), galleries: [base] }
    expect(deserializeLocalCatalogue(serializeLocalCatalogue(cat))).toEqual(cat)
  })

  test('the join never mutates the record itself', () => {
    const original = record()
    referencedServingItems(original)
    expect(original.items[0].path).toBe('2026/10/IMG_1.jpg')
  })
})

describe('refreshedReferencedRecord', () => {
  const namespace = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  const row = (over: Record<string, unknown>) => ({
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    label: 'DCIM', location: '/Volumes/One', selected: true,
    isAvailable: true, needsReselection: false, itemCount: 1,
    ...over,
  })
  const record = (): LocalGalleryRecord => {
    const base = buildReferencedRecord({
      id: RECORD_ID,
      title: 'Kerala fortnight',
      entries: entries(['2026/10/IMG_1.jpg']),
      scan: scan(),
      rootPath: '/Volumes/DUMP',
      now: NOW,
    })!
    return { ...base, reference: { kind: 'event-scan', roots: { [namespace]: '/Volumes/Two' } } }
  }

  test('a folder re-pinned elsewhere re-points its root', () => {
    const updated = refreshedReferencedRecord(record(), [
      row({ namespace, path: '/Volumes/Three' }),
    ])
    expect(updated?.reference?.roots?.[namespace]).toBe('/Volumes/Three')
    expect(updated?.rootPath).toBe('/Volumes/DUMP')
  })

  test('the compatibility root refreshes from the bare namespace row', () => {
    const updated = refreshedReferencedRecord(record(), [
      row({ namespace: '', path: '/Volumes/Moved' }),
    ])
    expect(updated?.rootPath).toBe('/Volumes/Moved')
  })

  test('nothing to update returns null so the caller skips the write', () => {
    expect(refreshedReferencedRecord(record(), [
      row({ namespace: '', path: '/Volumes/DUMP' }),
      row({ namespace, path: '/Volumes/Two' }),
    ])).toBeNull()
    expect(refreshedReferencedRecord(record(), [])).toBeNull()
  })

  test('an offline row updates nothing — the last-known root is the best hint there is', () => {
    expect(refreshedReferencedRecord(record(), [
      row({ namespace: '', isAvailable: false }),
    ])).toBeNull()
  })

  test('rows without a namespace — an older bridge answering — are ignored', () => {
    expect(refreshedReferencedRecord(record(), [
      row({ path: '/Volumes/Elsewhere' }),
    ])).toBeNull()
  })
})

describe('scanReferenceAvailable', () => {
  test('folder rows mean any declared reachable folder, selected or not', () => {
    expect(scanReferenceAvailable({ configured: true, isAvailable: false, folders: [
      { isAvailable: false }, { isAvailable: true },
    ] })).toBe(true)
    expect(scanReferenceAvailable({ configured: true, isAvailable: false, folders: [{ isAvailable: false }] })).toBe(false)
    expect(scanReferenceAvailable({ configured: true, isAvailable: true })).toBe(true)
    expect(scanReferenceAvailable({ configured: false, isAvailable: false, folders: [] })).toBe(false)
  })
})
