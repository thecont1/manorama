import { describe, expect, test } from 'bun:test'
import type { GallerySummary } from '../../app/lib/gallery-repository'
import { acquirePreview, coverUpgradeCandidates, iCloudCoverCandidates, libraryIdentityFor, reconcileLibrary } from './library-acquisition'
import { libraryCards, savedStrips } from './library-index'
import { defaultGallerySettings } from '../../packages/core/gallery-settings'
import { LibraryMediaLoader } from './library-media'
import { readLibraryRecord } from './library-record'
import { EncryptedVault, libraryScope, webCryptoProvider } from './vault'

const base = { id: 'one', src: '/api/dropbox/file?filename=a', filename: 'a.jpg',
  width: 2048, height: 1536, alt: '', ref: 'one', placeholder: '' }
const image = { ...base, variants: [{ src: '/api/dropbox/thumbnail?size=w256h256', width: 256, format: 'jpeg' }] }
const signal = new AbortController().signal
const png = (width: number) => {
  const bytes = new Uint8Array(24)
  bytes.set([137, 80, 78, 71])
  bytes.set([73, 72, 68, 82], 12)
  new DataView(bytes.buffer).setUint32(16, width)
  new DataView(bytes.buffer).setUint32(20, width)
  return bytes
}

describe('Library discovery and acquisition', () => {
  const proxy = '/api/icloud/image?album=fixture&photo=photo&c='
  const ck = (field: string) => proxy + field + '&v=ck'
  const apple = { ...base, src: ck('resOriginalRes'), fidelity: 'original' as const,
    variants: [{ src: ck('resJPEGThumbRes'), width: 340, format: 'jpeg' }] }
  test('existing CloudKit thumbnails upgrade from a medium or large JPEG, never the original', async () => {
    const urls: string[] = []
    const request = (async (url: string) => {
      urls.push(url)
      return new Response(urls.length === 1 ? 'invalid' : png(1600))
    }) as typeof fetch
    expect(await acquirePreview(apple, 'g', signal, undefined, request, 340)).toEqual(png(1600))
    expect(urls).toEqual([ck('resJPEGMedRes'), ck('resJPEGLargeRes')])
  })
  test('a failed upgrade leaves the cached image alone; a cold miss can still acquire the thumb', async () => {
    const request = (async (url: string) => new Response(png(url === ck('resJPEGThumbRes') ? 340 : 240))) as typeof fetch
    expect(await acquirePreview(apple, 'g', signal, undefined, request, 340)).toBeUndefined()
    expect(await acquirePreview(apple, 'g', signal, undefined, request)).toEqual(png(340))
    const stopped = new AbortController()
    stopped.abort()
    expect(await acquirePreview(apple, 'g', stopped.signal, undefined, request, 340)).toBeUndefined()
  })
  test('a legacy iCloud checksum must name the same photo on the same proxy', () => {
    const legacy = { ...base, src: proxy + 'display', fidelity: 'full-resolution-render' as const,
      variants: [{ src: proxy + 'small', width: 256, format: 'jpeg' }] }
    expect(iCloudCoverCandidates(legacy)).toEqual([legacy.src])
    expect(iCloudCoverCandidates({ ...legacy, src: legacy.src.replace('photo=photo', 'photo=other') })).toEqual([])
    expect(iCloudCoverCandidates({ ...legacy, src: 'https://other.example' + legacy.src })).toEqual([])
    expect(iCloudCoverCandidates({ ...legacy, fidelity: 'original' })).toEqual([])
    expect(iCloudCoverCandidates({ ...legacy, src: ck('resOriginalRes') })).toEqual([])
  })
  test('a small Dropbox response gets one larger preview, never the original', async () => {
    const urls: string[] = []
    const request = (async (url: string) => {
      urls.push(url)
      return new Response(png(urls.length === 1 ? 256 : 1024))
    }) as typeof fetch
    expect(await acquirePreview(image, 'g', signal, undefined, request)).toEqual(png(1024))
    expect(urls).toEqual(['/api/dropbox/thumbnail?size=w1024h768', '/api/dropbox/thumbnail?size=w2048h1536'])
    expect(await acquirePreview({ ...base, variants: [] }, 'g', signal, undefined, request)).toBeUndefined()
    expect(urls).toHaveLength(2)
  })
  test('a small Dropbox cover already held gets one larger attempt, unless the photograph is no bigger', async () => {
    const urls: string[] = []
    const answer = (width: number) => (async (url: string) => { urls.push(url); return new Response(png(width)) }) as typeof fetch
    expect(await acquirePreview(image, 'g', signal, undefined, answer(1024), 256)).toEqual(png(1024))
    expect(urls).toEqual(['/api/dropbox/thumbnail?size=w2048h1536'])
    // Still small: the held cover stands, and nothing else is asked for.
    expect(await acquirePreview(image, 'g', signal, undefined, answer(256), 256)).toBeUndefined()
    expect(urls).toHaveLength(2)
    expect(coverUpgradeCandidates(image, 1024)).toEqual([])
    expect(coverUpgradeCandidates({ ...image, width: 256, height: 200 }, 256)).toEqual([])
    expect(coverUpgradeCandidates({ ...image, variants: [{ src: '/api/drive/thumbnail?size=w256', width: 256, format: 'jpeg' }] }, 256)).toEqual([])
  })
  test('MEGA uses only a leased local preview and releases it even on a failed read', async () => {
    const media = { kind: 'encrypted', provider: 'mega', sourceKind: 'folder', sourceId: 'folder', nodeId: 'photo' } as const
    const ref = { ...media, previewId: 'preview' }
    const encrypted = { ...base, src: '', media, variants: [{ src: '', media: ref, width: 1024, format: 'jpeg' }] }
    const releases: string[] = []
    const acquire = async (id: string, reference: unknown, preview: boolean) => {
      expect([id, reference, preview]).toEqual(['g', ref, true])
      return { url: 'blob:preview', release: () => { releases.push(id) } }
    }
    const request = (async (url: string) => {
      expect(url).toBe('blob:preview')
      return new Response(png(1024))
    }) as typeof fetch
    expect(await acquirePreview(encrypted, 'g', signal, acquire, request)).toEqual(png(1024))
    await expect(acquirePreview(encrypted, 'g', signal, acquire, (async () => { throw Error('expired') }) as typeof fetch)).rejects.toThrow()
    expect(await acquirePreview(encrypted, undefined, signal, acquire, request)).toBeUndefined()
    expect(await acquirePreview({ ...encrypted, variants: [] }, 'g', signal, acquire, request)).toBeUndefined()
    expect(releases).toEqual(['g', 'g'])
  })
  test('a cold list excludes hidden rows and concealed first photographs', () => {
    const row = { slug: 'one', title: 'One', images: [{ ...image, hidden: true, id: 'concealed' }, image] } as unknown as GallerySummary
    const cards = libraryCards([row, { ...row, slug: 'two', hiddenAt: 'hidden' }], { one: 'a', two: 'b' })
    expect(cards).toHaveLength(1)
    expect(cards[0].image.id).toBe('one')
    expect(cards[0].image.src).toBe('')
    expect(cards[0].image.libraryOnly).toBe(libraryIdentityFor(image))
  })
  test('offline pins preserve strip order and home cards, but never project missing, stale or concealed frames', async () => {
    const photos = [image, { ...image, id: 'two', contentVersion: 'new' }]
    const slugs = ['first', 'last', 'partial', 'concealed', 'changed', 'removed', 'ordinary']
    const rows = slugs.map((slug, position) => ({
      slug, id: slug, title: slug, images: photos, position: slugs.length - position,
      pinnedAt: slug === 'ordinary' ? null : '2026-12-25',
    })) as unknown as GallerySummary[]
    const cards = libraryCards(rows, Object.fromEntries(slugs.map(slug => [slug, slug])))
    const pins = await savedStrips(JSON.parse(JSON.stringify(cards)), 'owner', {
      async inspectCopy({ slug }) {
        if (slug === 'partial') return { status: 'incomplete' }
        if (slug === 'removed') return { status: 'missing' }
        const images = slug === 'changed' ? photos.slice().reverse()
          : slug === 'concealed' ? [image, { ...photos[1], hidden: true }] : photos
        const manifest = { slug, title: slug, caption: '', date: '',
          images: images.map(item => ({ ...item, c2pa: false, caption: '' })) }
        return { status: 'complete', owner: 'owner', slug, galleryId: slug, manifest, settings: defaultGallerySettings(manifest) }
      },
    }, signal)
    expect(cards).toHaveLength(slugs.length)
    expect(pins.map(pin => pin.card.slug)).toEqual(['last', 'first'])
    expect(pins[0].images.map(item => item.id)).toEqual(['one', 'two'])
    expect(pins[0].images.every(item => item.savedFrame && !item.src)).toBe(true)
  })
  test('an arriving cover replaces a pooled thumbnail without revoking its active lease', async () => {
    let current = false
    const revoked: string[] = []
    const loader = new LibraryMediaLoader({
      readLibrary: async () => current ? new Uint8Array([2]) : undefined,
      read: async () => new Uint8Array([1]),
      objectUrls: { create: bytes => 'blob:' + bytes[0], revoke: url => { revoked.push(url) } },
    })
    const cell = { galleryId: 'g', entryId: 'thumb:one', libraryIdentity: 'first', mimeType: 'image/jpeg' }
    const first = await loader.acquire(cell)
    expect(first?.src).toBe('blob:1')
    expect((await loader.acquire({ ...cell, libraryOnly: true }))?.kind).toBe('none')
    current = true
    loader.refreshCover('g')
    const second = await loader.acquire(cell)
    expect(second?.src).toBe('blob:2')
    expect(revoked).toEqual([])
    first?.release()
    second?.release()
    loader.release()
    expect(revoked).toHaveLength(2)
  })
})

test('a gallery removed during the cover pass keeps no cover; the others still get theirs', async () => {
  const files = new Map<string, Uint8Array>()
  const keys = new Map<string, string>()
  const vault = new EncryptedVault({
    storage: {
      async read(path) { return files.get(path)?.slice() ?? null },
      async write(path, bytes) { files.set(path, bytes.slice()) },
      async remove(path) { files.delete(path) },
      async move(from, to) { files.set(to, files.get(from)!); files.delete(from) },
      async list() { return [...files].map(([path, bytes]) => ({ path, bytes: bytes.length })) },
    },
    keys: {
      async get(name) { return keys.get(name) ?? null },
      async set(name, value) { keys.set(name, value) },
      async remove(name) { keys.delete(name) },
    },
    crypto: webCryptoProvider,
  })
  const globals = globalThis as Record<string, unknown>
  const previous = { window: globals.window, fetch: globalThis.fetch }
  const page = new EventTarget()
  globals.window = page
  let release = () => {}
  const held = new Promise<void>((resolve) => { release = resolve })
  let asked = 0
  globalThis.fetch = (async () => { asked += 1; await held; return new Response(png(1024)) }) as unknown as typeof fetch
  const slugs = ['gone', 'stays', 'gone-later', 'stays-too']
  const rows = slugs.map((slug) => ({ slug, id: slug, title: slug, images: [{ ...image, id: slug }] })) as unknown as GallerySummary[]
  const loader = new LibraryMediaLoader({ read: async () => undefined, objectUrls: { create: () => 'blob:x', revoke: () => {} } })
  const cover = async (slug: string) => Boolean(await readLibraryRecord(vault, slug, libraryIdentityFor({ ...image, id: slug })!))
  const task = reconcileLibrary(vault, loader, rows, Object.fromEntries(slugs.map((slug) => [slug, slug])), { yieldControl: async () => {} })
  try {
    for (let i = 0; i < 100 && !asked; i += 1) await new Promise((resolve) => setTimeout(resolve, 2))
    expect(asked).toBeGreaterThan(0)
    await vault.clearGallery(libraryScope('gone'))
    await vault.clearGallery(libraryScope('gone-later'))
    release()
    // Work that straddled the removal is refused and comes round again.
    for (let i = 0; i < 100 && !(await cover('stays') && await cover('stays-too')); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5))
      page.dispatchEvent(new Event('online'))
    }
    expect(await cover('stays')).toBe(true)
    expect(await cover('stays-too')).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 30))
    page.dispatchEvent(new Event('online'))
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(await cover('gone')).toBe(false)
    expect(await cover('gone-later')).toBe(false)
  } finally {
    task.cancel()
    globalThis.fetch = previous.fetch
    if (previous.window === undefined) delete globals.window
    else globals.window = previous.window
  }
})
