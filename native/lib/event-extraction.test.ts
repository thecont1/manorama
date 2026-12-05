import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { deserializeLocalCatalogue } from '../../desktop/lib/catalogue'
import { addExtractedEventGallery } from './event-extraction'
import type { EventClusteringClient } from './event-clustering'
import type { LocalCatalogueStore } from './local-gallery'

const localStorageDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
let storage: Map<string, string>
const originalFetch = globalThis.fetch

const installLocalStorage = () => {
  storage = new Map<string, string>()
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    writable: true,
    value: {
      getItem: (key: string) => (storage.has(key) ? storage.get(key)! : null),
      setItem: (key: string, value: string) => void storage.set(key, String(value)),
      removeItem: (key: string) => void storage.delete(key),
      key: (index: number) => [...storage.keys()][index] ?? null,
      get length() { return storage.size },
      clear: () => storage.clear(),
    },
  })
}

const memoryStore = (): { store: LocalCatalogueStore; written: () => string | null } => {
  let contents: string | null = null
  return {
    store: {
      load: async () => contents,
      save: async (next: string) => { contents = next },
    },
    written: () => contents,
  }
}

const clientWith = (renamed: Record<string, string>, failed: string[] = []): { client: EventClusteringClient; calls: unknown[] } => {
  const calls: unknown[] = []
  const client = {
    copyAssets: async (request: { ids: string[]; folderName: string }) => {
      calls.push(request)
      return {
        rootPath: `/container/${request.folderName}`,
        copied: Object.keys(renamed).length,
        failed,
        renamed,
      }
    },
  } as unknown as EventClusteringClient
  return { client, calls }
}

beforeEach(() => {
  installLocalStorage()
  storage.set('capacitor-storage_manorama.session-token', 'session-token')
  globalThis.fetch = (async () => new Response('{"ok":true,"galleries":[]}')) as typeof fetch
})
afterEach(() => {
  globalThis.fetch = originalFetch
  if (localStorageDescriptor) Object.defineProperty(globalThis, 'localStorage', localStorageDescriptor)
  else delete (globalThis as Record<string, unknown>).localStorage
})

describe('mobile extraction registration', () => {
  test('expired Camera Roll refuses before copying and sends no asset identifiers', async () => {
    const { client, calls } = clientWith({ secret: 'private.jpg' })
    const held = memoryStore()
    let body = ''
    await expect(addExtractedEventGallery('https://api.test', { ids: ['secret'], title: 'Private' }, {
      client, store: held.store,
      fetcher: (async (_url, init) => {
        body = String(init?.body)
        return new Response(JSON.stringify({ code: 'CAMERA_ROLL_REQUIRED', error: 'Camera Roll requires Visionary' }), { status: 403 })
      }) as typeof fetch,
    })).rejects.toThrow('Camera Roll requires Visionary')
    expect(JSON.parse(body)).toEqual({ cameraRoll: true })
    expect(calls).toHaveLength(0)
    expect(held.written()).toBeNull()
  })
  test('the record is built in selection order with extraction filenames and scan dims', async () => {
    const { client, calls } = clientWith({ 'asset/L0/001': 'IMG_1.jpg', 'asset/L0/002': 'IMG_2.jpg' })
    const held = memoryStore()
    const result = await addExtractedEventGallery('https://api.test', {
      ids: ['asset/L0/002', 'asset/L0/001'],
      title: 'The trip',
      dimensions: { 'asset/L0/001': { width: 4000, height: 3000 } },
    }, { client, store: held.store })
    if (result.kind !== 'added') throw new Error('expected an added record')
    expect(result.record.title).toBe('The trip')
    expect(result.record.rootPath).toBe(result.record.id)
    // Selection order, not filename order — the arrangement the user made.
    expect(result.record.items.map((item) => item.path)).toEqual(['IMG_2.jpg', 'IMG_1.jpg'])
    expect(result.record.items[1]).toMatchObject({ width: 4000, height: 3000 })
    expect(result.record.items[0].width).toBeUndefined()
    expect(result.failed).toEqual([])
    // The folder the bytes went into is the record's own id.
    expect((calls[0] as { folderName: string }).folderName).toBe(result.record.id)
    const persisted = deserializeLocalCatalogue(held.written())
    expect(persisted?.galleries.map((gallery) => gallery.id)).toContain(result.record.id)
  })

  test('members that failed to copy drop out of the record but are reported', async () => {
    const { client } = clientWith({ 'asset/L0/001': 'IMG_1.jpg' }, ['asset/L0/002'])
    const result = await addExtractedEventGallery('https://api.test', {
      ids: ['asset/L0/001', 'asset/L0/002'], title: 'Partial',
    }, { client, store: memoryStore().store })
    if (result.kind !== 'added') throw new Error('expected an added record')
    expect(result.record.items).toHaveLength(1)
    expect(result.failed).toEqual(['asset/L0/002'])
  })

  test('a wholly failed extraction registers nothing', async () => {
    const { client } = clientWith({}, ['asset/L0/001'])
    const held = memoryStore()
    const result = await addExtractedEventGallery('https://api.test', {
      ids: ['asset/L0/001'], title: 'Nothing',
    }, { client, store: held.store })
    expect(result.kind).toBe('empty')
    const persisted = deserializeLocalCatalogue(held.written())
    expect(persisted?.galleries ?? []).toHaveLength(0)
  })

  test('an empty title or empty selection is refused before the bridge is touched', async () => {
    const { client, calls } = clientWith({ 'asset/L0/001': 'IMG_1.jpg' })
    await expect(addExtractedEventGallery('https://api.test', { ids: [], title: 'x' }, { client, store: memoryStore().store })).rejects.toThrow()
    await expect(addExtractedEventGallery('https://api.test', { ids: ['asset/L0/001'], title: '   ' }, { client, store: memoryStore().store })).rejects.toThrow()
    expect(calls).toHaveLength(0)
  })
})
