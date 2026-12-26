import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { Window } from 'happy-dom'
import {
  cachedVaultKey, configureKeyVault, ensureVaultKey, fetchGalleryKey, putGalleryKey, unwrapSourceForVault, wrapSourceForVault,
} from '../../app/lib/key-vault'
import { clearDesktopKeySync, installDesktopKeyVault } from './key-sync'

/**
 * The key vault on the desktop: requests reach the account with the shell's
 * bearer session, and the vault key rests in the Keychain through the
 * vault_key_* bridge, so one passphrase entry lasts across launches.
 */

const keychain = new Map<string, string>()
let bridgeUp = true
let refuse: string | null = null
const notes = new Map<string, string>()
let token: string | undefined = 'desktop-token'
const requests: { url: string; authorization: string | null; body: string }[] = []
const server: { vault: Record<string, unknown> | null; keys: Map<string, Record<string, unknown>> } = { vault: null, keys: new Map() }
const SLOT = 'manorama.vault-key.v1'
const GALLERY_ID = '7410582470ff056c2d3beaff6eec9ac5'
const SOURCE = 'https://mega.nz/folder/AbCdEfGhIj#KlMnOpQrStUvWxYz0123'
const globals = globalThis as Record<string, unknown>
const previous = { window: globals.window, sessionStorage: globals.sessionStorage, localStorage: globals.localStorage, fetch: globalThis.fetch }

beforeAll(() => {
  const win = new Window() as unknown as Record<string, unknown>
  win.__TAURI_INTERNALS__ = {
    invoke: async (command: string, args?: Record<string, unknown>) => {
      if (!bridgeUp) throw new Error('no bridge')
      if (command === refuse) throw new Error('keychain refused')
      if (command === 'vault_key_get') return keychain.get(String(args?.name)) ?? null
      if (command === 'vault_key_set') { keychain.set(String(args?.name), String(args?.value)); return null }
      if (command === 'vault_key_remove') { keychain.delete(String(args?.name)); return null }
      return null
    },
    transformCallback: () => 1,
    metadata: { currentWebview: { label: 'main' }, currentWindow: { label: 'main' } },
  }
  globals.window = win
  globals.sessionStorage = win.sessionStorage
  globals.localStorage = {
    getItem: (key: string) => notes.get(key) ?? null,
    setItem: (key: string, value: string) => { notes.set(key, value) },
    removeItem: (key: string) => { notes.delete(key) },
  }
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const body = typeof init?.body === 'string' ? init.body : ''
    requests.push({ url, authorization: new Headers(init?.headers).get('Authorization'), body })
    const stamp = `2026-12-0${requests.length % 9 + 1}T00:00:00.000Z`
    if (url.endsWith('/api/account/key-vault')) {
      if (init?.method === 'PUT') {
        const { expectedUpdatedAt: _expected, ...record } = JSON.parse(body)
        server.vault = { ...record, updatedAt: stamp }
      }
      return new Response(JSON.stringify({ vault: server.vault }))
    }
    const slug = url.split('/').at(-2)!
    if (init?.method === 'PUT') {
      const { expectedUpdatedAt: _expected, ...wrapped } = JSON.parse(body)
      server.keys.set(slug, { ...wrapped, updatedAt: stamp })
      return new Response(JSON.stringify({ ok: true }))
    }
    return new Response(JSON.stringify({ key: server.keys.get(slug) ?? null }))
  }) as typeof fetch
})
afterAll(() => {
  configureKeyVault({ slot: null, request: null })
  globals.window = previous.window
  globals.sessionStorage = previous.sessionStorage
  if (previous.localStorage === undefined) delete globals.localStorage
  else globals.localStorage = previous.localStorage
  globalThis.fetch = previous.fetch
})
beforeEach(() => {
  keychain.clear()
  ;(globals.sessionStorage as Storage).clear()
  requests.length = 0
  server.vault = null
  server.keys.clear()
  bridgeUp = true
  refuse = null
  notes.clear()
  token = 'desktop-token'
  installDesktopKeyVault('https://manorama.xyz/', () => token)
})

describe('desktop key vault', () => {
  test('the passphrase is asked once per machine: the vault key rests in the Keychain', async () => {
    const vaultKey = await ensureVaultKey('harbour lights')
    expect(keychain.has(SLOT)).toBe(true)
    expect((globals.sessionStorage as Storage).getItem(SLOT)).toBeNull()
    // A key this Mac holds is shared, and a later launch unwraps it with
    // the Keychain's vault key, no passphrase.
    expect(await putGalleryKey('coast', await wrapSourceForVault(vaultKey, SOURCE, GALLERY_ID), null)).toBe('stored')
    const relaunched = await cachedVaultKey()
    expect(relaunched).not.toBeNull()
    const escrowed = await fetchGalleryKey('coast')
    expect(await unwrapSourceForVault(relaunched!, escrowed!.wrapped, GALLERY_ID)).toBe(SOURCE)
  })

  test('every request goes to the account API with the shell’s bearer session and no secret', async () => {
    const vaultKey = await ensureVaultKey('harbour lights')
    await putGalleryKey('coast', await wrapSourceForVault(vaultKey, SOURCE, GALLERY_ID), null)
    expect(requests.length).toBeGreaterThan(0)
    for (const request of requests) {
      expect(request.url.startsWith('https://manorama.xyz/api/')).toBe(true)
      expect(request.authorization).toBe('Bearer desktop-token')
      for (const secret of ['harbour lights', 'KlMnOpQrStUvWxYz0123', 'mega.nz']) expect(request.body.includes(secret)).toBe(false)
    }
    token = undefined
    await fetchGalleryKey('coast')
    expect(requests.at(-1)!.authorization).toBeNull()
  })

  test('sign-out removes the vault key', async () => {
    await ensureVaultKey('harbour lights')
    await clearDesktopKeySync()
    expect(keychain.has(SLOT)).toBe(false)
    expect(await cachedVaultKey()).toBeNull()
  })

  test('a Keychain that refuses the write still leaves the key for the session', async () => {
    refuse = 'vault_key_set'
    await ensureVaultKey('harbour lights')
    expect(keychain.has(SLOT)).toBe(false)
    expect(await cachedVaultKey()).not.toBeNull()
  })

  test('a Keychain that refuses the removal: the key is never used again, and the removal is retried', async () => {
    await ensureVaultKey('harbour lights')
    notes.set('manorama.key-shared.v1', '["a"]')
    refuse = 'vault_key_remove'
    await clearDesktopKeySync()
    // The rest of sign-out's work happened regardless.
    expect(notes.has('manorama.key-shared.v1')).toBe(false)
    expect(keychain.has(SLOT)).toBe(true)
    expect(await cachedVaultKey()).toBeNull()
    refuse = null
    expect(await cachedVaultKey()).toBeNull()
    expect(keychain.has(SLOT)).toBe(false)
    // The next account's own key is kept as usual.
    await ensureVaultKey('harbour lights')
    expect(await cachedVaultKey()).not.toBeNull()
  })

  test('without the bridge the key lasts the session only, as on the web', async () => {
    bridgeUp = false
    await ensureVaultKey('harbour lights')
    expect(keychain.has(SLOT)).toBe(false)
    expect((globals.sessionStorage as Storage).getItem(SLOT)).not.toBeNull()
    expect(await cachedVaultKey()).not.toBeNull()
    await clearDesktopKeySync()
    expect(await cachedVaultKey()).toBeNull()
  })
})
