import { describe, expect, test } from 'bun:test'
import { coverSourceEntryId } from '../../native/lib/thumbs'
import {
  LOCAL_COVER_ENTRY_ID,
  coverTargetSize,
  localCoverGalleryId,
  localCoverIdentity,
  probeLocalCover,
  vaultLocalCover,
  type LocalCoverStore,
} from './local-covers'

const RECORD_ID = '1c470ee2-4f31-4e1d-94c7-37f8d7cf70cc'
const COVER_BYTES = new Uint8Array([1, 2, 3, 4])
const STAMP = new TextEncoder().encode(localCoverIdentity('alpha.jpg'))

type Harness = {
  store: LocalCoverStore
  loads: number
  writes: Map<string, Uint8Array>
}

/** A minimal fake of the store's cover contract: the entry-exists check and
 *  stamp comparison decide whether load runs — the real store's dedupe and
 *  headroom logic is covered in native/lib/offline-gallery.test.ts. */
const makeStore = (seeded: { bytes?: Uint8Array; stamp?: string } = {}): Harness => {
  const writes = new Map<string, Uint8Array>()
  if (seeded.bytes) writes.set(LOCAL_COVER_ENTRY_ID, seeded.bytes)
  if (seeded.stamp) writes.set(coverSourceEntryId(LOCAL_COVER_ENTRY_ID), new TextEncoder().encode(seeded.stamp))
  let loads = 0
  return {
    writes,
    get loads() { return loads },
    store: {
      async ensureCoverBytes(options) {
        const key = `${options.galleryId} ${options.entryId}`
        void key
        const existing = writes.get(options.entryId)
        if (existing) {
          const stamp = writes.get(coverSourceEntryId(options.entryId))
          if (!options.identity || (stamp && new TextDecoder().decode(stamp) === options.identity)) return
        }
        loads += 1
        const bytes = await options.load()
        if (!bytes) return
        writes.set(options.entryId, new Uint8Array(bytes))
        if (options.identity) writes.set(coverSourceEntryId(options.entryId), new TextEncoder().encode(options.identity))
      },
      async readThumbnail(_galleryId, entryId) {
        const bytes = writes.get(entryId)
        return bytes ? new Uint8Array(bytes) : undefined
      },
    },
  }
}

describe('coverTargetSize', () => {
  test('shrinks the long edge to the cap, preserving aspect', () => {
    expect(coverTargetSize(4000, 2000, 1024)).toEqual({ width: 1024, height: 512 })
    expect(coverTargetSize(2000, 4000, 1024)).toEqual({ width: 512, height: 1024 })
  })

  test('never upscales a small original', () => {
    expect(coverTargetSize(300, 200, 1024)).toEqual({ width: 300, height: 200 })
  })

  test('rejects dishonest dimensions', () => {
    expect(() => coverTargetSize(0, 100)).toThrow()
    expect(() => coverTargetSize(100, -1)).toThrow()
    expect(() => coverTargetSize(NaN, 100)).toThrow()
  })
})

describe('vaultLocalCover', () => {
  const item = { id: 'alpha.jpg', name: 'alpha.jpg' }

  test('derives and vaults the cover with the item identity stamp', async () => {
    const harness = makeStore()
    let readPaths: string[] = []
    await vaultLocalCover({
      store: harness.store,
      recordId: RECORD_ID,
      item,
      path: '/photos/trip/alpha.jpg',
      assetUrl: 'asset://photos/trip/alpha.jpg',
      readBytes: async (path) => { readPaths.push(path); return new Uint8Array([9, 9]) },
      derive: async () => ({ bytes: new Uint8Array(COVER_BYTES), width: 1024, height: 512 }),
    })
    expect(readPaths).toEqual(['/photos/trip/alpha.jpg'])
    expect(harness.writes.get(LOCAL_COVER_ENTRY_ID)).toEqual(COVER_BYTES)
    const stamp = harness.writes.get(coverSourceEntryId(LOCAL_COVER_ENTRY_ID))
    expect(new TextDecoder().decode(stamp!)).toBe(localCoverIdentity('alpha.jpg'))
    void harness
  })

  test('skips the load entirely when a current cover is already vaulted', async () => {
    const harness = makeStore({ bytes: COVER_BYTES, stamp: localCoverIdentity('alpha.jpg') })
    let reads = 0
    await vaultLocalCover({
      store: harness.store,
      recordId: RECORD_ID,
      item,
      path: '/photos/trip/alpha.jpg',
      assetUrl: 'asset://x',
      readBytes: async () => { reads += 1; return new Uint8Array([1]) },
      derive: async () => ({ bytes: new Uint8Array(COVER_BYTES), width: 1, height: 1 }),
    })
    expect(reads).toBe(0)
    expect(harness.loads).toBe(0)
  })

  test('re-derives when the stamp names a different cover item', async () => {
    const harness = makeStore({ bytes: COVER_BYTES, stamp: localCoverIdentity('omega.jpg') })
    await vaultLocalCover({
      store: harness.store,
      recordId: RECORD_ID,
      item,
      path: '/photos/trip/alpha.jpg',
      assetUrl: 'asset://x',
      readBytes: async () => new Uint8Array([1]),
      derive: async () => ({ bytes: new Uint8Array([7, 7, 7]), width: 1, height: 1 }),
    })
    expect(harness.loads).toBe(1)
    expect(harness.writes.get(LOCAL_COVER_ENTRY_ID)).toEqual(new Uint8Array([7, 7, 7]))
  })

  test('an unreadable source yields no write', async () => {
    const harness = makeStore()
    await vaultLocalCover({
      store: harness.store,
      recordId: RECORD_ID,
      item,
      path: '/photos/trip/alpha.jpg',
      assetUrl: 'asset://x',
      readBytes: async () => { throw new Error('drive away') },
      derive: async () => ({ bytes: new Uint8Array(COVER_BYTES), width: 1, height: 1 }),
    })
    expect(harness.writes.has(LOCAL_COVER_ENTRY_ID)).toBe(false)
  })

  test('the read–derive–wipe of concurrent misses never overlaps', async () => {
    // Separate records bypass the per-entry dedupe — what remains is the
    // queue: the original's bytes, often tens of megabytes, may never be in
    // flight for two tiles at once, read through derivation.
    let active = 0
    let peak = 0
    const track = async <T>(job: () => Promise<T>): Promise<T> => {
      active += 1
      peak = Math.max(peak, active)
      try {
        await new Promise((resolve) => setTimeout(resolve, 5))
        return await job()
      } finally {
        active -= 1
      }
    }
    const runs = Array.from({ length: 4 }, (_, index) => {
      const harness = makeStore()
      return vaultLocalCover({
        store: harness.store,
        recordId: `${RECORD_ID}-${index}`,
        item,
        path: `/photos/trip/${index}.jpg`,
        assetUrl: 'asset://x',
        readBytes: () => track(async () => new Uint8Array([index + 1])),
        derive: ({ bytes }) => track(async () => ({ bytes: bytes ?? new Uint8Array([0]), width: 1, height: 1 })),
      })
    })
    await Promise.all(runs)
    expect(peak).toBe(1)
  })

  test('HEIC items skip the byte read and derive through the asset URL', async () => {
    const harness = makeStore()
    let reads = 0
    let seenBytes: Uint8Array | undefined
    await vaultLocalCover({
      store: harness.store,
      recordId: RECORD_ID,
      item: { id: 'alpha.heic', name: 'alpha.heic' },
      path: '/photos/trip/alpha.heic',
      assetUrl: 'asset://photos/trip/alpha.heic',
      readBytes: async () => { reads += 1; return new Uint8Array([1]) },
      derive: async ({ bytes, assetUrl }) => {
        seenBytes = bytes
        expect(assetUrl).toBe('asset://photos/trip/alpha.heic')
        return { bytes: new Uint8Array(COVER_BYTES), width: 1, height: 1 }
      },
    })
    expect(reads).toBe(0)
    expect(seenBytes).toBeUndefined()
    expect(harness.writes.get(LOCAL_COVER_ENTRY_ID)).toEqual(COVER_BYTES)
  })
})

describe('probeLocalCover', () => {
  test('returns the bytes when the stamp names the current cover item', async () => {
    const harness = makeStore({ bytes: COVER_BYTES, stamp: localCoverIdentity('alpha.jpg') })
    const bytes = await probeLocalCover({ store: harness.store, recordId: RECORD_ID, itemId: 'alpha.jpg' })
    expect(bytes).toEqual(COVER_BYTES)
  })

  test('misses when the stamp names a stale cover item', async () => {
    const harness = makeStore({ bytes: COVER_BYTES, stamp: localCoverIdentity('omega.jpg') })
    expect(await probeLocalCover({ store: harness.store, recordId: RECORD_ID, itemId: 'alpha.jpg' })).toBeUndefined()
  })

  test('misses when nothing is vaulted', async () => {
    const harness = makeStore()
    expect(await probeLocalCover({ store: harness.store, recordId: RECORD_ID, itemId: 'alpha.jpg' })).toBeUndefined()
  })

  test('scopes reads to the record cover gallery', async () => {
    expect(localCoverGalleryId(RECORD_ID)).toBe(`local-cover:${RECORD_ID}`)
  })
})
