import { describe, expect, test } from 'bun:test'
import type { GallerySummary } from '../../app/lib/gallery-repository'
import { acquirePreview, iCloudCoverCandidates, libraryIdentityFor } from './library-acquisition'
import { libraryCards } from './library-index'
import { LibraryMediaLoader } from './library-media'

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
