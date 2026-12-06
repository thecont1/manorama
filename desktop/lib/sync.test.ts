import { describe, expect, test } from 'bun:test'
import { parseDeviceGalleryInput } from '../../packages/core/device-gallery'
import { newCatalogue, type LocalCatalogue, type LocalGalleryRecord } from './catalogue'
import { applyCatalogueSync, removeDeviceGallery, syncDeviceGalleries } from './sync'

const record = (id: string, title: string): LocalGalleryRecord => ({
  id,
  title,
  rootPath: `/Volumes/${title}`,
  sourceKind: 'card',
  mountPoint: `/Volumes/${title}`,
  itemCount: 3,
  items: [
    { id: `DCIM/${title}_1.jpg`, name: `${title}_1.jpg`, path: `/Volumes/${title}/DCIM/${title}_1.jpg` },
  ],
  addedAt: '2026-10-01T00:00:00.000Z',
  lastSeenAt: '2026-10-01T00:00:00.000Z',
})

const catalogue = (galleries: LocalGalleryRecord[]): LocalCatalogue => ({
  ...newCatalogue('1f2e3d4c-5b6a-4978-8a7b-6c5d4e3f2a1b', 'This Mac'),
  galleries,
})

const captureFetch = (handler: (url: string) => Response) => {
  const calls: { url: string; init?: RequestInit }[] = []
  const fetcher = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init })
    return handler(url)
  }) as typeof fetch
  return { calls, fetcher }
}

describe('syncDeviceGalleries', () => {
  test('PUTs one metadata-only record per gallery with a bearer token', async () => {
    const galleries = [
      record('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', 'CARD_A'),
      record('bbbbbbbb-cccc-4ddd-8eee-ffffffffffff', 'CARD_B'),
    ]
    const { calls, fetcher } = captureFetch((url) =>
      url === 'https://manorama.xyz/api/device-galleries'
        ? new Response(JSON.stringify({ galleries: [] }), { status: 200 })
        : new Response('{}', { status: 200 }))
    const result = await syncDeviceGalleries('https://manorama.xyz', 'token-value', catalogue(galleries), fetcher)
    expect(result).toEqual({ observed: true, synced: 2, failed: 0, adoptedHidden: [], states: {}, syncGeneration: 0 })
    // The mirror read lands first — the hidden reconcile needs it before
    // any PUT writes a stale flag.
    expect(calls[0]!.url).toBe('https://manorama.xyz/api/device-galleries')
    const puts = calls.slice(1)
    expect(puts.map((call) => call.url)).toEqual([
      'https://manorama.xyz/api/device-galleries/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      'https://manorama.xyz/api/device-galleries/bbbbbbbb-cccc-4ddd-8eee-ffffffffffff',
    ])
    for (const call of puts) {
      expect(call.init?.method).toBe('PUT')
      const headers = call.init?.headers as Record<string, string>
      expect(headers.Authorization).toBe('Bearer token-value')
      expect(headers['Content-Type']).toBe('application/json')
      const body = JSON.parse(call.init?.body as string)
      // The server parser is the contract — and the serialized body can
      // carry no path material by construction.
      expect(parseDeviceGalleryInput(body)).not.toBeNull()
      expect(call.init?.body as string).not.toContain('/Volumes')
      expect(call.init?.body as string).not.toContain('.jpg')
    }
  })

  test('counts failures quietly — sync never throws at the caller', async () => {
    const galleries = [
      record('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', 'CARD_A'),
      record('bbbbbbbb-cccc-4ddd-8eee-ffffffffffff', 'CARD_B'),
      record('cccccccc-dddd-4eee-8fff-000000000000', 'CARD_C'),
    ]
    let n = 0
    const { fetcher } = captureFetch(() => {
      n += 1
      if (n === 1) return new Response(JSON.stringify({ galleries: [] }), { status: 200 })
      if (n === 2) return new Response('{}', { status: 401 })
      if (n === 3) throw new Error('network down')
      return new Response('{}', { status: 200 })
    })
    const result = await syncDeviceGalleries('https://manorama.xyz', 'token', catalogue(galleries), fetcher)
    expect(result).toEqual({ observed: true, synced: 1, failed: 2, adoptedHidden: [], states: {}, syncGeneration: 0 })
  })

  test('a remote-hidden mirror wins over a source record that never chose', async () => {
    const galleries = [
      record('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', 'CARD_A'),
      record('bbbbbbbb-cccc-4ddd-8eee-ffffffffffff', 'CARD_B'),
    ]
    const { calls, fetcher } = captureFetch((url) =>
      url === 'https://manorama.xyz/api/device-galleries'
        ? new Response(JSON.stringify({ galleries: [{ id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', hidden: true }] }), { status: 200 })
        : new Response('{}', { status: 200 }))
    const result = await syncDeviceGalleries('https://manorama.xyz', 'token', catalogue(galleries), fetcher)
    expect(result.adoptedHidden).toEqual(['aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'])
    const adoptedPut = calls.find((call) => call.url.endsWith('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'))!
    expect(JSON.parse(adoptedPut.init?.body as string).hidden).toBe(true)
    const otherPut = calls.find((call) => call.url.endsWith('bbbbbbbb-cccc-4ddd-8eee-ffffffffffff'))!
    expect(JSON.parse(otherPut.init?.body as string).hidden).toBe(false)
  })

  test('a failed mirror read aborts before any PUT is sent', async () => {
    const galleries = [
      record('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', 'CARD_A'),
      record('bbbbbbbb-cccc-4ddd-8eee-ffffffffffff', 'CARD_B'),
    ]
    const { calls, fetcher } = captureFetch((url) =>
      url === 'https://manorama.xyz/api/device-galleries'
        ? new Response('{}', { status: 500 })
        : new Response('{}', { status: 200 }))
    const result = await syncDeviceGalleries('https://manorama.xyz', 'token', catalogue(galleries), fetcher)
    expect(result).toEqual({ observed: false, synced: 0, failed: 2, adoptedHidden: [], states: {}, syncGeneration: 0 })
    // The read was the only request — no PUT went out blind.
    expect(calls.length).toBe(1)
  })

  test('a rejected mirror read aborts before any PUT is sent', async () => {
    const throwing = (async () => {
      throw new Error('offline')
    }) as typeof fetch
    const result = await syncDeviceGalleries(
      'https://manorama.xyz', 'token',
      catalogue([record('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', 'CARD_A')]), throwing,
    )
    expect(result).toEqual({ observed: false, synced: 0, failed: 1, adoptedHidden: [], states: {}, syncGeneration: 0 })
  })

  test('a source record with its own hiddenAt stays authoritative', async () => {
    const own = { ...record('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', 'CARD_A'), hiddenAt: '2026-10-02T00:00:00.000Z' }
    const { calls, fetcher } = captureFetch((url) =>
      url === 'https://manorama.xyz/api/device-galleries'
        ? new Response(JSON.stringify({ galleries: [{ id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', hidden: false }] }), { status: 200 })
        : new Response('{}', { status: 200 }))
    const result = await syncDeviceGalleries('https://manorama.xyz', 'token', catalogue([own]), fetcher)
    expect(result.adoptedHidden).toEqual([])
    const put = calls.find((call) => call.init?.method === 'PUT')!
    expect(JSON.parse(put.init?.body as string).hidden).toBe(true)
  })
})

test('sync orders demotion then upgrade revival by generation without removing local records', async () => {
  const local = record('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', 'CARD_A')
  let current = catalogue([local])
  let generation = 0
  for (const readOnly of [true, false]) {
    const { fetcher } = captureFetch((url) => new Response(JSON.stringify(url.endsWith('/api/device-galleries')
      ? { galleries: [{ id: local.id, readOnly: !readOnly }] }
      : { gallery: { id: local.id, readOnly, createdAt: '2026-10-01T00:00:00Z' } })))
    current = applyCatalogueSync(current, await syncDeviceGalleries('https://manorama.xyz', 'token', current, fetcher))
    generation += 1
    expect(current.syncGeneration).toBe(generation)
    expect(current.galleries).toHaveLength(1)
    expect(current.galleries[0].readOnly).toBe(readOnly)
    expect(current.galleries[0].items).toEqual(local.items)
    expect(current.galleries[0].createdAt).toBe('2026-10-01T00:00:00Z')
  }
})

test('a failed mirror read leaves generation and a successful lock observation untouched', async () => {
  const locked = { ...record('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', 'CARD_A'), readOnly: true }
  const current = { ...catalogue([locked]), syncGeneration: 4 }
  const result = await syncDeviceGalleries('https://manorama.xyz', 'token', current, async () => new Response('{}', { status: 500 }))
  expect(result.observed).toBe(false)
  const next = applyCatalogueSync(current, result)
  expect(next.syncGeneration).toBe(4)
  expect(next.galleries[0]?.readOnly).toBe(true)
})

test('mirror observation generation cannot retreat when the wall clock moves backwards', () => {
  const locked = { ...record('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', 'CARD_A'), readOnly: true, readOnlyObservedAt: 20 }
  const current = { ...catalogue([locked]), syncGeneration: 4 }
  const unlocked = applyCatalogueSync(current, {
    observed: true, synced: 1, failed: 0, adoptedHidden: [],
    states: { [locked.id]: { readOnly: false, observedAt: 10 } },
  })
  expect(unlocked.galleries[0]?.readOnly).toBe(false)
  expect(unlocked.galleries[0]?.readOnlyObservedAt).toBe(10)
  expect(unlocked.galleries[0]?.readOnlyObservedGeneration).toBe(5)
  const relocked = applyCatalogueSync(unlocked, {
    observed: true, synced: 1, failed: 0, adoptedHidden: [],
    states: { [locked.id]: { readOnly: true, observedAt: 5 } },
  })
  expect(relocked.galleries[0]?.readOnly).toBe(true)
  expect(relocked.galleries[0]?.readOnlyObservedAt).toBe(5)
  expect(relocked.galleries[0]?.readOnlyObservedGeneration).toBe(6)
})

test('a record from a newer generation ignores an older synthetic observation', () => {
  const locked = {
    ...record('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', 'CARD_A'),
    readOnly: true, readOnlyObservedAt: 20, readOnlyObservedGeneration: 6,
  }
  const current = { ...catalogue([locked]), syncGeneration: 4 }
  const older = applyCatalogueSync(current, {
    observed: true, synced: 1, failed: 0, adoptedHidden: [],
    states: { [locked.id]: { readOnly: false, observedAt: 30 } },
  })
  expect(older.galleries[0]?.readOnly).toBe(true)
  expect(older.galleries[0]?.readOnlyObservedGeneration).toBe(6)
})


test('a gallery unhidden during a sync cannot be re-hidden by that stale answer', () => {
  const gallery = record('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', 'CARD_A')
  const beforeUnhide = { ...catalogue([{ ...gallery, hiddenAt: '2026-01-01T00:00:00.000Z' }]), syncGeneration: 4 }
  const afterUnhide = { ...beforeUnhide, galleries: [{ ...gallery, hiddenEditGeneration: 5 }], syncGeneration: 5 }
  const stale = applyCatalogueSync(afterUnhide, {
    observed: true, synced: 1, failed: 0, syncGeneration: 4,
    adoptedHidden: [gallery.id], states: {},
  })
  // The pass that started before the unhide must not re-hide this record —
  // but it still applies, because nothing else about it is stale.
  expect(stale).not.toBe(afterUnhide)
  expect(stale.galleries[0]?.hiddenAt).toBeUndefined()
  const fresh = applyCatalogueSync(afterUnhide, {
    observed: true, synced: 1, failed: 0, syncGeneration: 5,
    adoptedHidden: [gallery.id], states: {},
  })
  expect(fresh.galleries[0]?.hiddenAt).toBeDefined()
})

test('a local edit to one gallery never costs another gallery its observation', () => {
  const base = record('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', 'CARD_A')
  const edited = { ...base, hiddenEditGeneration: 5 }
  const bystander = { ...base, id: 'bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee' }
  const catalogue = { syncGeneration: 5, galleries: [edited, bystander] } as unknown as Parameters<typeof applyCatalogueSync>[0]
  const applied = applyCatalogueSync(catalogue, {
    observed: true, synced: 2, failed: 0, syncGeneration: 4,
    adoptedHidden: [edited.id, bystander.id],
    states: { [bystander.id]: { readOnly: true, observedAt: Date.now() } },
  })
  // The edited record refuses only the stale hidden adoption…
  expect(applied.galleries[0]?.hiddenAt).toBeUndefined()
  // …while the bystander adopts hidden AND accepts its read-only state.
  expect(applied.galleries[1]?.hiddenAt).toBeDefined()
  expect(applied.galleries[1]?.readOnly).toBe(true)
})

describe('removeDeviceGallery', () => {
  test('DELETEs the remote row, accepts already absent, and surfaces failures', async () => {
    const { calls, fetcher } = captureFetch(() => new Response('{}', { status: 404 }))
    await expect(
      removeDeviceGallery('https://manorama.xyz', 'token-value', record('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', 'CARD_A'), fetcher),
    ).resolves.toBeUndefined()
    expect(calls[0]!.init?.method).toBe('DELETE')
    expect(calls[0]!.url).toBe('https://manorama.xyz/api/device-galleries/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee')
    const throwing = (async () => {
      throw new Error('offline')
    }) as typeof fetch
    await expect(
      removeDeviceGallery('https://manorama.xyz', 'token', record('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', 'CARD_A'), throwing),
    ).rejects.toThrow('offline')
  })
})
