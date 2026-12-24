import { expect, test } from 'bun:test'
import { resolveOfflineCover } from './offline-covers'
import { coverEntryId } from '../../native/lib/thumbs'
import { METADATA_ENTRY_ID, offlineGalleryId } from '../../native/lib/offline-gallery'
import { LOCAL_COVER_ENTRY_ID, localCoverGalleryId } from './local-covers'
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

test('a local row resolves the derived cover from its per-record scope', async () => {
  const row = localRow()
  const scope = localCoverGalleryId(row.id)
  const entries: Record<string, Uint8Array> = {
    [`${scope}/${LOCAL_COVER_ENTRY_ID}`]: new Uint8Array([5, 6, 7]),
  }
  const { store } = storeFor(entries)
  const cover = await resolveOfflineCover(store, row)
  expect(cover).not.toBeUndefined()
  expect([...(cover?.bytes ?? [])]).toEqual([5, 6, 7])
})

test('a mirror row uses the same per-record cover scope as a local row', async () => {
  const row = localRow({ kind: 'mirror' } as Partial<SavedRow>)
  const scope = localCoverGalleryId(row.id)
  const { store } = storeFor({ [`${scope}/${LOCAL_COVER_ENTRY_ID}`]: new Uint8Array([1]) })
  expect(await resolveOfflineCover(store, row)).not.toBeUndefined()
})

test('a local row without a derived cover resolves to no cover', async () => {
  const { store } = storeFor({})
  expect(await resolveOfflineCover(store, localRow())).toBeUndefined()
})
