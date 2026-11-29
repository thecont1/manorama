import { describe, expect, test } from 'bun:test'
import { graduateReferencedRecord } from './event-graduation'
import type { LocalGalleryRecord } from './catalogue'

const referencedRecord = (): LocalGalleryRecord => ({
  id: 'g1',
  title: 'The trip',
  rootPath: '',
  sourceKind: 'folder',
  itemCount: 3,
  items: [
    { id: 'asset/L0/001', name: 'Photo 1', path: 'asset/L0/001', width: 4000, height: 3000 },
    { id: 'asset/L0/002', name: 'Photo 2', path: 'asset/L0/002' },
    { id: 'asset/L0/003', name: 'Photo 3', path: 'asset/L0/003' },
  ],
  reference: { kind: 'event-scan' },
  addedAt: '2026-01-01T00:00:00.000Z',
  lastSeenAt: '2026-01-01T00:00:00.000Z',
})

const readDirFor = (names: string[]) => async () =>
  names.map((name) => ({ name, isFile: true, isDirectory: false }))

const readDir = readDirFor(['IMG_1.jpg', 'IMG_2.jpg', 'IMG_3.jpg'])

describe('graduate-before-publish', () => {
  test('the record becomes the copy — same id, no reference, scan order folded into the frozen arrangement', async () => {
    const outcome = await graduateReferencedRecord(referencedRecord(), {
      parentPath: '/picked',
      copy: {
        rootPath: '/picked/the-trip',
        copied: 3,
        failed: [],
        renamed: { 'asset/L0/001': 'IMG_1.jpg', 'asset/L0/002': 'IMG_2.jpg', 'asset/L0/003': 'IMG_3.jpg' },
      },
      readDir,
      now: '2026-02-02T00:00:00.000Z',
    })
    if (outcome.kind !== 'graduated') throw new Error('expected graduation')
    expect(outcome.record.id).toBe('g1')
    expect(outcome.record.reference).toBeUndefined()
    expect(outcome.record.rootPath).toBe('/picked/the-trip')
    // Frozen arrangement — record order, not scan order.
    expect(outcome.record.items.map((item) => item.name)).toEqual(['IMG_1.jpg', 'IMG_2.jpg', 'IMG_3.jpg'])
    // Copy items are real files now — absolute paths under the copy root.
    expect(outcome.record.items[0].path).toBe('/picked/the-trip/IMG_1.jpg')
    expect(outcome.failed).toEqual([])
    expect(outcome.record.lastSeenAt).toBe('2026-02-02T00:00:00.000Z')
  })

  test('members that failed to copy are reported and drop out of the arrangement', async () => {
    const outcome = await graduateReferencedRecord(referencedRecord(), {
      parentPath: '/picked',
      copy: {
        rootPath: '/picked/the-trip',
        copied: 2,
        failed: ['asset/L0/002'],
        renamed: { 'asset/L0/001': 'IMG_1.jpg', 'asset/L0/003': 'IMG_3.jpg' },
      },
      readDir: readDirFor(['IMG_1.jpg', 'IMG_3.jpg']),
    })
    if (outcome.kind !== 'graduated') throw new Error('expected graduation')
    expect(outcome.record.items.map((item) => item.name)).toEqual(['IMG_1.jpg', 'IMG_3.jpg'])
    expect(outcome.failed).toEqual(['asset/L0/002'])
  })

  test('a wholly failed copy graduates nothing', async () => {
    const outcome = await graduateReferencedRecord(referencedRecord(), {
      parentPath: '/picked',
      copy: { rootPath: '/picked/the-trip', copied: 0, failed: ['asset/L0/001'], renamed: {} },
      readDir,
    })
    expect(outcome.kind).toBe('empty')
  })

  test('a non-referenced record cannot graduate', async () => {
    const plain = referencedRecord()
    delete (plain as { reference?: unknown }).reference
    await expect(graduateReferencedRecord(plain, {
      parentPath: '/picked',
      copy: { rootPath: '/x', copied: 1, failed: [], renamed: {} },
      readDir,
    })).rejects.toThrow('Only a referenced record can graduate')
  })

  test('a desktop shell reply — renamed only on collision — still graduates with nothing failed', async () => {
    // Both desktop shells fill `renamed` only when a collision forced a
    // suffix (EventAssetSupport.copy, copy_verified_assets). Every id that
    // landed under its own leaf name is therefore absent from the map, and
    // this is what a wholly successful desktop copy actually answers.
    const frozen = referencedRecord()
    frozen.items = [
      { id: '2024/05/IMG_9.jpg', name: 'IMG_9.jpg', path: '2024/05/IMG_9.jpg' },
      { id: '2024/05/IMG_1.jpg', name: 'IMG_1.jpg', path: '2024/05/IMG_1.jpg' },
    ]
    const outcome = await graduateReferencedRecord(frozen, {
      parentPath: '/picked',
      copy: { rootPath: '/picked/the-trip', copied: 2, failed: [], renamed: {} },
      readDir: readDirFor(['IMG_1.jpg', 'IMG_9.jpg']),
    })
    if (outcome.kind !== 'graduated') throw new Error('expected graduation')
    expect(outcome.failed).toEqual([])
    // The frozen arrangement (9 then 1) survives, rather than collapsing to
    // the copy folder's scan order.
    expect(outcome.record.items.map((item) => item.name)).toEqual(['IMG_9.jpg', 'IMG_1.jpg'])
  })
})
