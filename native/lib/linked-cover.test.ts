import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { LOCAL_COVER_ENTRY_ID, localCoverGalleryId, localCoverIdentity, type LocalCoverStore } from '../../desktop/lib/local-covers'
import type { EventPhoto } from './event-clustering'
import type { EventAssetRequest } from '../../packages/core/event-clustering'
import { forgetLinkedCoverSize, readLinkedCoverSizes, vaultLinkedCover } from './linked-cover'

const RECORD_ID = '1c470ee2-4f31-4e1d-94c7-37f8d7cf70cc'
const ASSET_ID = 'A1B2C3D4-0000-0000-0000-000000000001/L0/001'
const RENDITION = 'capacitor://localhost/_capacitor_file_/Caches/event-thumbs/a.jpg'

const globals = globalThis as Record<string, unknown>
const previousLocalStorage = globals.localStorage
let flags: Map<string, string>
beforeEach(() => {
  flags = new Map()
  globals.localStorage = {
    getItem: (key: string) => flags.get(key) ?? null,
    setItem: (key: string, value: string) => { flags.set(key, value) },
    removeItem: (key: string) => { flags.delete(key) },
  }
})
afterAll(() => {
  if (previousLocalStorage === undefined) delete globals.localStorage
  else globals.localStorage = previousLocalStorage
})

const harness = (photo: Partial<EventPhoto> | Error) => {
  const requests: EventAssetRequest[] = []
  const writes: { galleryId: string; entryId: string; identity?: string; bytes: number[] }[] = []
  const reads: string[] = []
  const store: LocalCoverStore = {
    async ensureCoverBytes(options) {
      const bytes = await options.load()
      if (bytes) writes.push({ galleryId: options.galleryId, entryId: options.entryId, identity: options.identity, bytes: [...bytes] })
    },
    async readThumbnail() { return undefined },
  }
  const client = {
    async images(request: EventAssetRequest): Promise<EventPhoto[]> {
      requests.push(request)
      if (photo instanceof Error) throw photo
      return [{ id: ASSET_ID, url: '/Caches/event-thumbs/a.jpg', src: RENDITION, width: 1024, height: 683, state: 'ready', ...photo }]
    },
  }
  const run = () => vaultLinkedCover({
    store, client, recordId: RECORD_ID, item: { id: ASSET_ID },
    readBytes: async (url) => { reads.push(url); return new Uint8Array([9, 9, 9]) },
    derive: async ({ bytes, name }) => bytes && name === 'cover.jpg' ? { bytes: new Uint8Array([1, 2, 3]), width: 1024, height: 683 } : null,
  })
  return { requests, writes, reads, run }
}

describe('linked Camera Roll covers', () => {
  test('the first photograph’s own rendition is stored as the gallery’s cover, and its shape remembered', async () => {
    const { requests, writes, reads, run } = harness({})
    expect(await run()).toEqual({ itemId: ASSET_ID, width: 1024, height: 683 })
    // Asked of the photo library only, bounded to the cover size, never the network.
    expect(requests).toEqual([{ ids: [ASSET_ID], purpose: 'thumbnail', maxPixelSize: 1024 }])
    expect(reads).toEqual([RENDITION])
    expect(writes).toEqual([{ galleryId: localCoverGalleryId(RECORD_ID), entryId: LOCAL_COVER_ENTRY_ID, identity: localCoverIdentity(ASSET_ID), bytes: [1, 2, 3] }])
    expect(readLinkedCoverSizes()).toEqual({ [RECORD_ID]: { itemId: ASSET_ID, width: 1024, height: 683 } })
    // Two numbers and an id beside the catalogue; no image data.
    expect([...flags.values()].join('')).not.toContain('event-thumbs')
  })

  test('a photograph still in the cloud, or missing, stores nothing and remembers nothing', async () => {
    for (const photo of [{ state: 'cloudOnly' as const, url: null, src: null }, { state: 'missing' as const, url: null, src: null }]) {
      const { writes, reads, run } = harness(photo)
      expect(await run()).toBeNull()
      expect(writes).toEqual([])
      expect(reads).toEqual([])
    }
    expect(readLinkedCoverSizes()).toEqual({})
  })

  test('a gallery removed while the photo library answers gets neither its cover nor its shape back', async () => {
    let mutation = 0
    const written: unknown[] = []
    const libraryVault = {
      epoch: () => ({ clear: 0, mutation }),
      read: async () => undefined,
      write: async (_scope: unknown, _entry: unknown, _bytes: unknown, guard: { since: { mutation: number } }) => {
        if (guard.since.mutation !== mutation) throw new Error('stale')
        written.push(1)
      },
    } as unknown as NonNullable<LocalCoverStore['libraryVault']>
    await expect(vaultLinkedCover({
      store: { libraryVault, ensureCoverBytes: async () => {}, readThumbnail: async () => undefined },
      client: { images: async () => {
        mutation += 1
        return [{ id: ASSET_ID, url: '/a.jpg', src: RENDITION, width: 1024, height: 683, state: 'ready' }]
      } },
      recordId: RECORD_ID, item: { id: ASSET_ID }, readBytes: async () => new Uint8Array([9]),
      derive: async () => ({ bytes: new Uint8Array([1]), width: 1024, height: 683 }),
    })).rejects.toThrow('stale')
    expect(written).toEqual([])
    expect(readLinkedCoverSizes()).toEqual({})
  })

  test('an undeclared or unreachable Camera Roll rejects without touching the Vault', async () => {
    const { writes, run } = harness(new Error('No reachable Camera Roll is declared'))
    await expect(run()).rejects.toThrow('No reachable Camera Roll')
    expect(writes).toEqual([])
  })

  test('removing the gallery forgets its shape; malformed notes are ignored', async () => {
    await harness({}).run()
    forgetLinkedCoverSize(RECORD_ID)
    expect(readLinkedCoverSizes()).toEqual({})
    flags.set('manorama.linked-cover-size.v1', JSON.stringify({ a: { itemId: 'x', width: 0, height: 10 }, b: 'no', c: { itemId: 'y', width: 3, height: 2 } }))
    expect(readLinkedCoverSizes()).toEqual({ c: { itemId: 'y', width: 3, height: 2 } })
    flags.set('manorama.linked-cover-size.v1', 'not json')
    expect(readLinkedCoverSizes()).toEqual({})
  })
})
