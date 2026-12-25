import { expect, test } from 'bun:test'
import { CARD_DETAIL_ENTRY_ID, readOfflineCardDetail, vaultOfflineCardDetail, type OfflineCardDetail } from './offline-card-details'
import { offlineGalleryId } from '../../native/lib/offline-gallery'
import { localCoverGalleryId } from './local-covers'
import type { SavedRow } from './offline-library'

const cloudRow = (): SavedRow => ({
  account: 'account',
  hidden: false,
  id: 'gallery-stable-id',
  kind: 'cloud',
  owner: 'owner',
  slug: 'mist',
  sourceDigest: 'a'.repeat(64),
  title: 'Mist',
} as SavedRow)

const localRow = (): SavedRow => ({
  account: 'account',
  hidden: false,
  id: '0b9f3188-e636-4ab4-b2fb-f73f933ce810',
  kind: 'local',
  sourceDigest: 'b'.repeat(64),
  title: 'Folder',
} as SavedRow)

const detail: OfflineCardDetail = { stills: 24, videos: 1, hidden: 2, source: 'Dropbox' }

/** The store double runs the real bargain: identity-stamped entries the
 *  writer dedupes against, byte copies on read. */
const storeFor = () => {
  const entries = new Map<string, Uint8Array>()
  const stamps = new Map<string, string>()
  const writes: string[] = []
  return {
    entries,
    writes,
    store: {
      readThumbnail: async (galleryId: string, entryId: string) => {
        const bytes = entries.get(`${galleryId}/${entryId}`)
        return bytes ? bytes.slice() : undefined
      },
      ensureCoverBytes: async (options: { galleryId: string; entryId: string; identity?: string; itemId?: string; load: () => Promise<Uint8Array | null> }) => {
        const key = `${options.galleryId}/${options.entryId}`
        if (options.identity && stamps.get(key) === options.identity) return
        const bytes = await options.load()
        if (!bytes) return
        entries.set(key, bytes)
        if (options.identity) stamps.set(key, options.identity)
        writes.push(key)
      },
    },
  }
}

test('a cloud detail vaults in the gallery scope and reads back exactly', async () => {
  const { store } = storeFor()
  await vaultOfflineCardDetail({ store, row: cloudRow(), detail })
  const read = await readOfflineCardDetail(store, cloudRow())
  expect(read).toEqual(detail)
})

test('a folder detail vaults under the record scope lane-1 covers use', async () => {
  const { store, writes } = storeFor()
  const folderDetail: OfflineCardDetail = { stills: 41, videos: 0, hidden: 0, device: { label: 'Mac 1', colour: 3 } }
  await vaultOfflineCardDetail({ store, row: localRow(), detail: folderDetail })
  expect(writes).toEqual([`${localCoverGalleryId('0b9f3188-e636-4ab4-b2fb-f73f933ce810')}/${CARD_DETAIL_ENTRY_ID}`])
  const read = await readOfflineCardDetail(store, localRow())
  expect(read).toEqual(folderDetail)
})

test('pending registration preserves only a verified badge, not an old cover or count', async () => {
  const { store } = storeFor()
  const row = localRow()
  const device = { label: 'Mac 2', colour: 3 }
  await vaultOfflineCardDetail({ store, row, detail: { ...detail, device, coverItemId: 'old' } })
  await vaultOfflineCardDetail({ store, row, pendingDevice: true, detail: {
    stills: 12, hidden: 0, videos: 0, device: { label: 'This Mac', colour: null }, coverItemId: 'current',
  } })
  expect(await readOfflineCardDetail(store, row)).toEqual({ stills: 12, hidden: 0, videos: 0, device, coverItemId: 'current' })
})

test('a slow provisional write cannot overwrite a later registration', async () => {
  const { store } = storeFor()
  const row = localRow()
  const save = store.ensureCoverBytes
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  store.ensureCoverBytes = async options => {
    if (options.identity?.includes('This Mac')) await gate
    return save(options)
  }
  const first = vaultOfflineCardDetail({ store, row, detail: { ...detail, device: { label: 'This Mac', colour: null } } })
  const device = { label: 'Mac', colour: 0 }
  const second = vaultOfflineCardDetail({ store, row, detail: { ...detail, device } })
  await new Promise(resolve => setTimeout(resolve, 0))
  release()
  await Promise.all([first, second])
  expect((await readOfflineCardDetail(store, row))?.device).toEqual(device)
})

test('the cloud write lands in the owner/slug gallery scope', async () => {
  const { store, writes } = storeFor()
  await vaultOfflineCardDetail({ store, row: cloudRow(), detail })
  const galleryId = await offlineGalleryId({ owner: 'owner', slug: 'mist' })
  expect(writes).toEqual([`${galleryId}/${CARD_DETAIL_ENTRY_ID}`])
})

test('an unchanged detail never rewrites; a changed count refreshes the entry', async () => {
  const { store, writes } = storeFor()
  await vaultOfflineCardDetail({ store, row: cloudRow(), detail })
  await vaultOfflineCardDetail({ store, row: cloudRow(), detail })
  expect(writes).toHaveLength(1)
  await vaultOfflineCardDetail({ store, row: cloudRow(), detail: { ...detail, stills: 25 } })
  expect(writes).toHaveLength(2)
  const read = await readOfflineCardDetail(store, cloudRow())
  expect(read?.stills).toBe(25)
})

test('a missing entry, corrupt bytes and a wrong shape all read as no detail', async () => {
  const { store, entries } = storeFor()
  expect(await readOfflineCardDetail(store, cloudRow())).toBeUndefined()
  const galleryId = await offlineGalleryId({ owner: 'owner', slug: 'mist' })
  entries.set(`${galleryId}/${CARD_DETAIL_ENTRY_ID}`, new Uint8Array([1, 2, 3]))
  expect(await readOfflineCardDetail(store, cloudRow())).toBeUndefined()
  entries.set(`${galleryId}/${CARD_DETAIL_ENTRY_ID}`, new TextEncoder().encode(JSON.stringify({ stills: 'many' })))
  expect(await readOfflineCardDetail(store, cloudRow())).toBeUndefined()
})

test('the read hands the caller no alias of the vaulted bytes', async () => {
  const { store, entries } = storeFor()
  await vaultOfflineCardDetail({ store, row: cloudRow(), detail })
  const galleryId = await offlineGalleryId({ owner: 'owner', slug: 'mist' })
  const stored = entries.get(`${galleryId}/${CARD_DETAIL_ENTRY_ID}`)
  await readOfflineCardDetail(store, cloudRow())
  // The stored bytes survive the read — a slice left the vault copy intact,
  // and the reader's own zeroing never reaches the vault.
  expect(stored && stored.length > 0 && stored.some(byte => byte !== 0)).toBe(true)
})
