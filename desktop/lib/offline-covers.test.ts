import { expect, test } from 'bun:test'
import { resolveOfflineCover } from './offline-covers'
import { coverEntryId } from '../../native/lib/thumbs'
import { METADATA_ENTRY_ID, offlineGalleryId } from '../../native/lib/offline-gallery'
import { LOCAL_COVER_ENTRY_ID, localCoverGalleryId, localCoverIdentity } from './local-covers'
import { CARD_DETAIL_ENTRY_ID } from './offline-card-details'
import { coverSourceEntryId } from '../../native/lib/thumbs'
import type { LibraryVault } from '../../native/lib/library-record'
import type { SavedRow } from './offline-library'

const cloudRow = (over: Partial<SavedRow & { kind: 'cloud' }> = {}): SavedRow => ({
  account: 'account',
  hidden: false,
  id: 'gallery-stable-id',
  kind: 'cloud',
  owner: 'owner',
  slug: 'mist',
  sourceDigest: 'a'.repeat(64),
  title: 'Mist',
  ...over,
} as SavedRow)

const localRow = (over: Partial<SavedRow> = {}): SavedRow => ({
  account: 'account',
  hidden: false,
  id: '0b9f3188-e636-4ab4-b2fb-f73f933ce810',
  kind: 'local',
  sourceDigest: 'b'.repeat(64),
  title: 'Folder',
  ...over,
} as SavedRow)

const metadataFor = (items: { id: string; hidden?: boolean }[]): Uint8Array =>
  new TextEncoder().encode(JSON.stringify({
    version: 1,
    owner: 'owner',
    slug: 'mist',
    manifest: { slug: 'mist', title: 'Mist', caption: '', date: '', images: items.map(item => ({ id: item.id, ...(item.hidden ? { hidden: true } : {}) })) },
    settings: {},
    images: items.map(item => ({ id: item.id, entryId: `thumb:${item.id}`, mimeType: 'image/jpeg' })),
  }))

const storeFor = (entries: Record<string, Uint8Array>) => {
  const reads: string[] = []
  return {
    reads,
    store: {
      readThumbnail: async (galleryId: string, entryId: string) => {
        reads.push(`${galleryId}/${entryId}`)
        const bytes = entries[`${galleryId}/${entryId}`]
        return bytes ? bytes.slice() : undefined
      },
    },
  }
}

test('the cloud cover follows manifest order and skips owner-concealed items', async () => {
  const galleryId = await offlineGalleryId({ owner: 'owner', slug: 'mist' })
  const entries: Record<string, Uint8Array> = {
    [`${galleryId}/${METADATA_ENTRY_ID}`]: metadataFor([
      { id: 'concealed-one', hidden: true },
      { id: 'visible-two' },
      { id: 'visible-three' },
    ]),
    [`${galleryId}/${coverEntryId('visible-two')}`]: new Uint8Array([9, 8, 7]),
  }
  const { store } = storeFor(entries)
  const cover = await resolveOfflineCover(store, cloudRow())
  expect(cover).not.toBeUndefined()
  expect([...(cover?.bytes ?? [])]).toEqual([9, 8, 7])
  expect(cover?.mimeType).toBe('image/jpeg')
})

test('a cloud row without a vaulted cover entry resolves to no cover, never the original bytes', async () => {
  const galleryId = await offlineGalleryId({ owner: 'owner', slug: 'mist' })
  const entries: Record<string, Uint8Array> = {
    [`${galleryId}/${METADATA_ENTRY_ID}`]: metadataFor([{ id: 'visible-one' }]),
    // The original bytes exist — the cover must still miss rather than
    // decode a kept original for a list tile.
    [`${galleryId}/thumb:visible-one`]: new Uint8Array([4, 4, 4]),
  }
  const { store, reads } = storeFor(entries)
  const cover = await resolveOfflineCover(store, cloudRow())
  expect(cover).toBeUndefined()
  expect(reads.some(read => read.includes('thumb:visible-one'))).toBe(false)
})

test('a missing or corrupt metadata entry means no cover rather than a failure', async () => {
  const galleryId = await offlineGalleryId({ owner: 'owner', slug: 'mist' })
  for (const entries of [
    {},
    { [`${galleryId}/${METADATA_ENTRY_ID}`]: new TextEncoder().encode('not json') },
    { [`${galleryId}/${METADATA_ENTRY_ID}`]: new TextEncoder().encode('{"manifest":{"images":[]},"images":[{}]}') },
  ]) {
    const { store } = storeFor(entries as Record<string, Uint8Array>)
    expect(await resolveOfflineCover(store, cloudRow())).toBeUndefined()
  }
})

test('an all-concealed manifest yields no cover image id', async () => {
  const galleryId = await offlineGalleryId({ owner: 'owner', slug: 'mist' })
  const entries: Record<string, Uint8Array> = {
    [`${galleryId}/${METADATA_ENTRY_ID}`]: metadataFor([{ id: 'concealed', hidden: true }]),
  }
  const { store } = storeFor(entries)
  expect(await resolveOfflineCover(store, cloudRow())).toBeUndefined()
})

/** The trio a paintable folder cover needs: cover bytes, the stamp naming
 *  the item they were derived from, and the detail entry — warmed by the
 *  same online visit — confirming that item is still the first visible
 *  one. */
const folderCoverEntries = (scope: string, itemId: string, bytes: number[]): Record<string, Uint8Array> => ({
  [`${scope}/${LOCAL_COVER_ENTRY_ID}`]: new Uint8Array(bytes),
  [`${scope}/${coverSourceEntryId(LOCAL_COVER_ENTRY_ID)}`]: new TextEncoder().encode(localCoverIdentity(itemId)),
  [`${scope}/${CARD_DETAIL_ENTRY_ID}`]: new TextEncoder().encode(JSON.stringify({
    coverItemId: itemId, device: null, hidden: 0, source: null, stills: 3, videos: 0,
  })),
})

test('a local row resolves the derived cover from its per-record scope', async () => {
  const row = localRow()
  const scope = localCoverGalleryId(row.id)
  const { store } = storeFor(folderCoverEntries(scope, 'item-one', [5, 6, 7]))
  const cover = await resolveOfflineCover(store, row)
  expect(cover).not.toBeUndefined()
  expect([...(cover?.bytes ?? [])]).toEqual([5, 6, 7])
})

test('a mirror row uses the same per-record cover scope as a local row', async () => {
  const row = localRow({ kind: 'mirror' } as Partial<SavedRow>)
  const scope = localCoverGalleryId(row.id)
  const { store } = storeFor(folderCoverEntries(scope, 'item-one', [1]))
  expect(await resolveOfflineCover(store, row)).not.toBeUndefined()
})

test('a folder cover whose stamp names another item never paints — the concealed-photo case', async () => {
  const row = localRow()
  const scope = localCoverGalleryId(row.id)
  // The detail says the first visible item moved on — reordered away, or
  // the cover item itself concealed. The bytes are not a cover anymore.
  const entries: Record<string, Uint8Array> = {
    [`${scope}/${LOCAL_COVER_ENTRY_ID}`]: new Uint8Array([5, 6, 7]),
    [`${scope}/${coverSourceEntryId(LOCAL_COVER_ENTRY_ID)}`]: new TextEncoder().encode(localCoverIdentity('concealed-item')),
    [`${scope}/${CARD_DETAIL_ENTRY_ID}`]: new TextEncoder().encode(JSON.stringify({
      coverItemId: 'item-one', device: null, hidden: 1, source: null, stills: 3, videos: 0,
    })),
  }
  const { store } = storeFor(entries)
  expect(await resolveOfflineCover(store, row)).toBeUndefined()
})

test('a folder cover without a stamp or detail confirmation never paints', async () => {
  const row = localRow()
  const scope = localCoverGalleryId(row.id)
  // Bytes alone prove nothing — the pre-validation cache shape.
  const { store } = storeFor({ [`${scope}/${LOCAL_COVER_ENTRY_ID}`]: new Uint8Array([5, 6, 7]) })
  expect(await resolveOfflineCover(store, row)).toBeUndefined()
})

test('a local row without a derived cover resolves to no cover', async () => {
  const { store } = storeFor({})
  expect(await resolveOfflineCover(store, localRow())).toBeUndefined()
})

test('an unreadable current record falls back to the earlier cover, cloud and local', async () => {
  const libraryVault = { read: async () => { throw new Error('damaged') } } as unknown as LibraryVault
  const galleryId = await offlineGalleryId({ owner: 'owner', slug: 'mist' })
  const metadata = JSON.parse(new TextDecoder().decode(metadataFor([{ id: 'one' }])))
  Object.assign(metadata.manifest.images[0], { src: '/api/drive/file?id=one', filename: 'one.jpg' })
  const cloud = storeFor({
    [`${galleryId}/${METADATA_ENTRY_ID}`]: new TextEncoder().encode(JSON.stringify(metadata)),
    [`${galleryId}/${coverEntryId('one')}`]: new Uint8Array([4]),
  })
  expect([...(await resolveOfflineCover({ ...cloud.store, libraryVault }, cloudRow()))!.bytes]).toEqual([4])
  const row = localRow()
  const local = storeFor(folderCoverEntries(localCoverGalleryId(row.id), 'item-one', [5]))
  expect([...(await resolveOfflineCover({ ...local.store, libraryVault }, row))!.bytes]).toEqual([5])
})
