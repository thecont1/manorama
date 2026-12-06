import { afterEach, describe, expect, test } from 'bun:test'
import { createGalleryFromManifest, createGalleryFromQuickAdd, createGalleryFromSource, fetchAccountGalleries, fetchAccountOwnerSlug, fetchAccountProfile, fetchDeviceGalleries, fetchGallery, NativeGalleryHttpError, refreshGalleryWithManifest, unlinkAccountIdentity } from './api'

const originalFetch = globalThis.fetch
const localStorageDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')

const STORAGE_PREFIX = 'capacitor-storage_'
const TOKEN_KEY = `${STORAGE_PREFIX}manorama.session-token`

/** The SecureStorage web fallback persists under prefixed localStorage keys;
 *  the tests stand in for it the same way the browser preview does. */
const installLocalStorage = () => {
  const data = new Map<string, string>()
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    writable: true,
    value: {
      getItem: (key: string) => (data.has(key) ? data.get(key)! : null),
      setItem: (key: string, value: string) => void data.set(key, String(value)),
      removeItem: (key: string) => void data.delete(key),
      key: (index: number) => [...data.keys()][index] ?? null,
      get length() { return data.size },
      clear: () => data.clear(),
    },
  })
  return data
}

const restoreLocalStorage = () => {
  if (localStorageDescriptor) {
    Object.defineProperty(globalThis, 'localStorage', localStorageDescriptor)
  } else {
    delete (globalThis as Record<string, unknown>).localStorage
  }
}

type Call = { url: string; init?: RequestInit }

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

const fetchSpy = (handler: (url: string) => Response) => {
  const calls: Call[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input)
    calls.push({ url, init })
    return handler(url)
  }) as typeof fetch
  return calls
}

afterEach(() => {
  globalThis.fetch = originalFetch
  restoreLocalStorage()
})

describe('native gallery HTTP errors', () => {
  test('preserves the response status for non-OK gallery responses', async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({ error: 'Gallery has gone' }), {
      status: 410,
      headers: { 'content-type': 'application/json' },
    })) as typeof fetch

    const opening = fetchGallery('https://manorama.xyz', 'photographer', 'quiet-light')

    await expect(opening).rejects.toBeInstanceOf(NativeGalleryHttpError)
    await expect(opening).rejects.toMatchObject({ status: 410, message: 'Gallery has gone' })
  })
})

describe('the manifest rewrite', () => {
  test('an encrypted photograph keeps its empty address', async () => {
    globalThis.fetch = (async () => json({
      manifest: {
        slug: 'secret-album',
        title: 'Secret album',
        caption: '',
        date: '',
        images: [{
          id: 'node-1',
          filename: 'IMG_0001.jpg',
          // An encrypted source has no address at all.
          src: '',
          media: { kind: 'encrypted', provider: 'mega', sourceKind: 'folder', sourceId: 'F', nodeId: 'N' },
          width: 3000,
          height: 2000,
          alt: 'A photograph',
          c2pa: false,
          placeholder: 'data:image/svg+xml,svg',
        }],
      },
      settings: {},
    })) as typeof fetch

    const response = await fetchGallery('https://manorama.xyz', 'photographer', 'secret-album')

    // Resolving an empty address against the API base would hand the caller
    // the site's own front page where the original should have been.
    expect(response.manifest.images[0]?.src).toBe('')
  })

  test('a provider address becomes absolute', async () => {
    globalThis.fetch = (async () => json({
      manifest: {
        slug: 'quiet-album',
        title: 'Quiet album',
        caption: '',
        date: '',
        images: [{
          id: 'one',
          filename: 'one.jpg',
          src: '/api/dropbox/file?filename=one.jpg',
          width: 3000,
          height: 2000,
          alt: 'A photograph',
          c2pa: false,
          placeholder: 'data:image/svg+xml,svg',
        }],
      },
      settings: {},
    })) as typeof fetch

    const response = await fetchGallery('https://manorama.xyz', 'photographer', 'quiet-album')

    expect(response.manifest.images[0]?.src).toBe('https://manorama.xyz/api/dropbox/file?filename=one.jpg')
  })
})

describe('native quick-add', () => {
  test('creates from the wrapped provider URL and returns its canonical selection', async () => {
    installLocalStorage().set(TOKEN_KEY, 'session-token-1')
    const calls = fetchSpy(() => json({ galleryUrl: '/thecontrarian/quiet-album' }, 201))
    const selection = await createGalleryFromQuickAdd(
      'https://manorama.xyz/',
      'https://www.dropbox.com/scl/fo/folder/key?rlkey=read-key&dl=0',
    )

    expect(selection).toEqual({ owner: 'thecontrarian', slug: 'quiet-album' })
    expect(calls[0]?.url).toBe('https://manorama.xyz/api/galleries')
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      url: 'https://www.dropbox.com/scl/fo/folder/key?rlkey=read-key&dl=0',
      quick: true,
    })
    expect((calls[0]?.init?.headers as Record<string, string>).Authorization).toBe('Bearer session-token-1')
  })

  test('an ordinary create sends its optional title without the quick flag', async () => {
    installLocalStorage().set(TOKEN_KEY, 'session-token-1')
    const calls = fetchSpy(() => json({ galleryUrl: '/thecontrarian/named-album' }, 201))
    await createGalleryFromSource('https://manorama.xyz', 'https://www.dropbox.com/scl/fo/folder/key', { title: '  Named Album  ' })
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      url: 'https://www.dropbox.com/scl/fo/folder/key',
      title: 'Named Album',
    })
  })

  test('an ordinary create omits a blank optional title', async () => {
    installLocalStorage().set(TOKEN_KEY, 'session-token-1')
    const calls = fetchSpy(() => json({ galleryUrl: '/thecontrarian/provider-album' }, 201))
    await createGalleryFromSource('https://manorama.xyz', 'https://www.dropbox.com/scl/fo/folder/key', { title: '   ' })
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      url: 'https://www.dropbox.com/scl/fo/folder/key',
    })
  })

  test('encrypted create submits only the keyless manifest — never the keyed URL', async () => {
    installLocalStorage().set(TOKEN_KEY, 'session-token-1')
    const calls = fetchSpy(() => json({ galleryUrl: '/thecontrarian/encrypted-album', gallery: { id: '0123456789abcdef' } }, 201))
    const keyed = 'https://mega.nz/folder/AbCdEf12#a2V5LXNlY3JldA'
    const images = [{
      id: 'mega-FiLeHaNd',
      ref: 'FiLeHaNd',
      filename: 'IMG_0001.jpg',
      src: '',
      media: { kind: 'encrypted', provider: 'mega', sourceKind: 'folder', sourceId: 'AbCdEf12', nodeId: 'FiLeHaNd', previewId: undefined },
      contentVersion: 'a'.repeat(64),
      fidelity: 'original',
      width: 6000,
      height: 4000,
      alt: 'IMG 0001',
      c2pa: true,
      placeholder: 'data:image/svg+xml,x',
    }]
    const selection = await createGalleryFromManifest('https://manorama.xyz', {
      provider: 'mega',
      sourceUrl: 'https://mega.nz/folder/AbCdEf12',
      title: 'Monsoon',
      images: images as never,
    })
    expect(selection).toEqual({ owner: 'thecontrarian', slug: 'encrypted-album', galleryId: '0123456789abcdef' })
    const body = JSON.parse(String(calls[0]?.init?.body)) as Record<string, unknown>
    expect(body.url).toBeUndefined()
    expect(String(JSON.stringify(body))).not.toContain('a2V5LXNlY3JldA')
    expect(body.manifest).toMatchObject({
      provider: 'mega',
      sourceUrl: 'https://mega.nz/folder/AbCdEf12',
      title: 'Monsoon',
    })
    expect((body.manifest as { images: unknown[] }).images).toHaveLength(1)
  })

  test('encrypted refresh submits only the keyless manifest', async () => {
    installLocalStorage().set(TOKEN_KEY, 'session-token-1')
    const calls = fetchSpy(() => json({ gallery: { slug: 'encrypted-album', imageCount: 1 } }))
    const summary = await refreshGalleryWithManifest('https://manorama.xyz', 'encrypted-album', {
      provider: 'mega',
      sourceUrl: 'https://mega.nz/folder/AbCdEf12',
      title: 'Monsoon',
      images: [],
    })
    expect(summary.slug).toBe('encrypted-album')
    expect(calls[0]?.url).toBe('https://manorama.xyz/api/galleries/encrypted-album/refresh')
    const body = JSON.parse(String(calls[0]?.init?.body)) as Record<string, unknown>
    expect(String(JSON.stringify(body))).not.toContain('a2V5')
    expect(body.manifest).toMatchObject({ provider: 'mega', sourceUrl: 'https://mega.nz/folder/AbCdEf12' })
  })

  test('accepts a duplicate response when it includes the existing gallery URL', async () => {
    installLocalStorage().set(TOKEN_KEY, 'session-token-1')
    fetchSpy(() => json({ galleryUrl: '/thecontrarian/existing-album' }, 409))

    await expect(createGalleryFromQuickAdd('https://manorama.xyz', 'https://www.dropbox.com/scl/fo/folder/key'))
      .resolves.toEqual({ owner: 'thecontrarian', slug: 'existing-album' })
  })

  test('rejects other non-OK responses even when they include a gallery URL', async () => {
    installLocalStorage()
    fetchSpy(() => json({ galleryUrl: '/thecontrarian/should-not-open' }, 503))

    await expect(createGalleryFromQuickAdd('https://manorama.xyz', 'https://www.dropbox.com/scl/fo/folder/key'))
      .rejects.toMatchObject({ status: 503 })
  })
})

describe('fetchAccountGalleries', () => {
  test('requests the session gallery list with the stored bearer token', async () => {
    const storage = installLocalStorage()
    storage.set(TOKEN_KEY, 'session-token-1')
    const summary = { slug: 'kashmir', title: 'Kashmir', imageCount: 12 }
    const calls = fetchSpy(() => json({ galleries: [summary] }))

    const galleries = await fetchAccountGalleries('https://manorama.xyz/')

    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe('https://manorama.xyz/api/galleries')
    expect((calls[0].init?.headers as Record<string, string>).Authorization).toBe('Bearer session-token-1')
    expect(galleries).toEqual([summary])
  })

  test('sends no Authorization header when no session is stored', async () => {
    installLocalStorage()
    const calls = fetchSpy(() => json({ galleries: [] }))

    const galleries = await fetchAccountGalleries('https://manorama.xyz')

    expect(calls[0].init?.headers).toBeUndefined()
    expect(galleries).toEqual([])
  })

  test('maps a non-OK response to NativeGalleryHttpError with the server message', async () => {
    installLocalStorage()
    fetchSpy(() => json({ error: 'The gallery list is temporarily unavailable' }, 503))

    const listing = fetchAccountGalleries('https://manorama.xyz')

    await expect(listing).rejects.toBeInstanceOf(NativeGalleryHttpError)
    await expect(listing).rejects.toMatchObject({ status: 503, message: 'The gallery list is temporarily unavailable' })
  })

  test('rejects a response without a galleries array', async () => {
    installLocalStorage()
    fetchSpy(() => json({}))

    await expect(fetchAccountGalleries('https://manorama.xyz')).rejects.toThrow('Gallery list response was incomplete')
  })
})

describe('fetchDeviceGalleries', () => {
  const device = {
    id: '12345678-1234-1234-1234-1234567890ab',
    title: 'Living room folder',
    sourceKind: 'folder',
    itemCount: 34,
    deviceId: '87654321-4321-4321-4321-ba0987654321',
    publicGallerySlug: 'mac-light',
    updatedAt: '2026-10-01T00:00:00Z',
  }

  test('requests the bearer-only device catalogue with the stored token', async () => {
    const storage = installLocalStorage()
    storage.set(TOKEN_KEY, 'session-token-1')
    const calls = fetchSpy(() => json({ galleries: [device] }))

    const galleries = await fetchDeviceGalleries('https://manorama.xyz/')

    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe('https://manorama.xyz/api/device-galleries')
    expect((calls[0].init?.headers as Record<string, string>).Authorization).toBe('Bearer session-token-1')
    expect(galleries).toEqual([device])
  })

  test('maps a non-OK response to NativeGalleryHttpError', async () => {
    installLocalStorage()
    fetchSpy(() => json({ error: 'Authentication required' }, 401))

    const listing = fetchDeviceGalleries('https://manorama.xyz')

    await expect(listing).rejects.toBeInstanceOf(NativeGalleryHttpError)
    await expect(listing).rejects.toMatchObject({ status: 401, message: 'Authentication required' })
  })

  test('rejects a response without a galleries array', async () => {
    installLocalStorage()
    fetchSpy(() => json({ galleries: 'not-an-array' }))

    await expect(fetchDeviceGalleries('https://manorama.xyz')).rejects.toThrow('Device gallery list response was incomplete')
  })
})

describe('unlinkAccountIdentity', () => {
  test('deletes the provider identity with the stored bearer token', async () => {
    installLocalStorage().set(TOKEN_KEY, 'session-token-1')
    const calls = fetchSpy(() => json({ ok: true }))

    await unlinkAccountIdentity('https://manorama.xyz/', 'dropbox')

    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe('https://manorama.xyz/api/account/identities/dropbox')
    expect(calls[0].init?.method).toBe('DELETE')
    expect((calls[0].init?.headers as Record<string, string>).Authorization).toBe('Bearer session-token-1')
  })

  test('maps a non-OK response to NativeGalleryHttpError with the server message', async () => {
    installLocalStorage()
    fetchSpy(() => json({ error: 'That sign-in method could not be removed' }, 400))

    const unlinking = unlinkAccountIdentity('https://manorama.xyz', 'google')

    await expect(unlinking).rejects.toBeInstanceOf(NativeGalleryHttpError)
    await expect(unlinking).rejects.toMatchObject({ status: 400, message: 'That sign-in method could not be removed' })
  })
})


describe('fetchAccountOwnerSlug', () => {
  test('uses only the explicitly marked account-recovery 503 payload', async () => {
    installLocalStorage().set(TOKEN_KEY, 'session-token-1')
    fetchSpy(() => json({ ownerSlug: 'recovered-name', accountRecovery: true, error: 'count unavailable' }, 503))
    await expect(fetchAccountOwnerSlug('https://manorama.xyz')).resolves.toBe('recovered-name')

    fetchSpy(() => json({ ownerSlug: 'not-safe' }, 503))
    await expect(fetchAccountOwnerSlug('https://manorama.xyz')).resolves.toBeUndefined()
  })
})

describe('fetchAccountProfile', () => {
  test('requests the account record with the stored bearer token and returns the tier', async () => {
    const storage = installLocalStorage()
    storage.set(TOKEN_KEY, 'session-token-1')
    const calls = fetchSpy(() => json({ ownerSlug: 'mahesh', tier: 'pro' }))

    const tier = await fetchAccountProfile('https://manorama.xyz/')

    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe('https://manorama.xyz/api/account')
    expect((calls[0].init?.headers as Record<string, string>).Authorization).toBe('Bearer session-token-1')
    expect(tier).toMatchObject({ tier: 'pro', trialEndsAt: null, galleryCount: 0, galleryLimit: 99 })
  })

  test('returns undefined when the record carries no recognizable tier — unanswered, not free', async () => {
    installLocalStorage()
    fetchSpy(() => json({ ownerSlug: 'mahesh' }))
    expect((await fetchAccountProfile('https://manorama.xyz')).tier).toBeUndefined()

    fetchSpy(() => json({ tier: 'enterprise' }))
    expect((await fetchAccountProfile('https://manorama.xyz')).tier).toBeUndefined()
  })

  test('maps a non-OK response to NativeGalleryHttpError', async () => {
    installLocalStorage()
    fetchSpy(() => json({ error: 'Authentication required' }, 401))

    const request = fetchAccountProfile('https://manorama.xyz')
    await expect(request).rejects.toBeInstanceOf(NativeGalleryHttpError)
    await expect(request).rejects.toMatchObject({ status: 401, message: 'Authentication required' })
  })
})


test('account thumbnail and video poster URLs resolve against the API, never the bundled app', async () => {
  installLocalStorage()
  fetchSpy(() => json({ galleries: [{ slug: 'album', images: [
    { id: 'a', src: '/api/dropbox/file?a', variants: [{ src: '/api/dropbox/thumb?a', width: 100, format: 'jpeg' }] },
    { id: 'b', type: 'video', src: '/api/icloud/video', poster: { src: '/api/icloud/poster' } },
  ] }] }))
  const [gallery] = await fetchAccountGalleries('https://manorama.xyz')
  expect(gallery.images[0].src).toBe('https://manorama.xyz/api/dropbox/file?a')
  expect(gallery.images[0].variants?.[0].src).toBe('https://manorama.xyz/api/dropbox/thumb?a')
  const video = gallery.images[1]
  expect('poster' in video && video.poster.src).toBe('https://manorama.xyz/api/icloud/poster')
})
