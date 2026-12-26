import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { cachedVaultKey, cacheVaultKey, configureKeyVault, createVault, unwrapSourceForVault, wrapSourceForVault } from '../../app/lib/key-vault'
import { NativeGalleryKeyStore, type NativeKeyStorage } from './gallery-key-store'
import {
  NoKeyVaultError, UnlockLinkError, WrongPassphraseError, clearKeySync, galleryKeyEpoch, installNativeKeyVault, isKeySyncEnrolled, retireKeySync,
  keySyncResetNotice, keyVaultStatus, resetKeySync, shareableKeys,
  lockedGalleryIds, resetGalleryKeySubscribers, syncGalleryKeysIfEnrolled, turnOnKeySync, unlockHints, unlockWithLink, unlockWithPassphrase,
  type KeySyncGallery,
} from './key-sync'

class MemoryStorage implements NativeKeyStorage {
  readonly values = new Map<string, string>()
  async getItem(key: string) { return this.values.get(key) ?? null }
  async setItem(key: string, value: string) { this.values.set(key, value) }
  async removeItem(key: string) { this.values.delete(key) }
}

const COAST = { id: '0123456789abcdef0123456789abcde1', slug: 'coast', sourceUrl: 'https://mega.nz/folder/AbCdEf12' }
const NIGHT = { id: '0123456789abcdef0123456789abcde2', slug: 'night', sourceUrl: 'https://mega.nz/folder/ZyXwVu98' }
const PLAIN = { id: '0123456789abcdef0123456789abcde3', slug: 'plain', sourceUrl: 'https://www.dropbox.com/scl/fo/abc/def?rlkey=x' }
const COAST_KEY = `${COAST.sourceUrl}#Y29hc3Qtc2VjcmV0LWtleQ`
const NIGHT_KEY = `${NIGHT.sourceUrl}#bmlnaHQtc2VjcmV0LWtleQ`
const galleries: KeySyncGallery[] = [COAST, NIGHT, PLAIN]
const PASSPHRASE = 'harbour lights'

/** The server as the API sees it: ciphertext and KDF parameters only. */
let server: { vault: Record<string, unknown> | null; keys: Map<string, Record<string, unknown>>; bodies: string[]; down: boolean; refuse?: string; vaultReads?: number }
const globals = globalThis as Record<string, unknown>
const previousLocalStorage = globals.localStorage

/** One device: its own secure storage for gallery keys and the vault key. */
const device = () => {
  const storage = new MemoryStorage()
  const store = new NativeGalleryKeyStore(storage)
  const use = () => configureKeyVault({
    slot: {
      read: () => storage.getItem('vk'),
      write: (value) => storage.setItem('vk', value),
      clear: () => storage.removeItem('vk'),
    },
    request: async (path, init) => {
      if (server.down) return new Response('{}', { status: 503 })
      const body = typeof init?.body === 'string' ? init.body : ''
      if (body) server.bodies.push(body)
      const stamp = () => new Date(Date.now() + server.bodies.length).toISOString()
      if (path === '/api/account/key-vault') {
        if (init?.method === 'PUT') {
          const { expectedUpdatedAt, ...record } = JSON.parse(body)
          if ((server.vault?.updatedAt ?? null) !== expectedUpdatedAt) return new Response(JSON.stringify({ error: 'conflict', vault: server.vault }), { status: 409 })
          server.vault = { ...record, updatedAt: stamp() }
          return new Response(JSON.stringify({ vault: server.vault }))
        }
        // `vaultReads` is how many more reads answer before the line drops.
        if (server.vaultReads !== undefined && server.vaultReads-- <= 0) return new Response('{}', { status: 503 })
        return new Response(JSON.stringify({ vault: server.vault }))
      }
      const slug = decodeURIComponent(path.split('/')[3]!)
      if (init?.method === 'PUT') {
        if (server.refuse === slug) return new Response('{}', { status: 503 })
        const { expectedUpdatedAt, ...wrapped } = JSON.parse(body)
        if ((server.keys.get(slug)?.updatedAt ?? null) !== expectedUpdatedAt) return new Response('{}', { status: 409 })
        server.keys.set(slug, { ...wrapped, updatedAt: stamp() })
        return new Response(JSON.stringify({ ok: true }))
      }
      return new Response(JSON.stringify({ key: server.keys.get(slug) ?? null }))
    },
  })
  return { storage, store, use }
}

beforeEach(() => {
  // An island mounted by an earlier file in this process may still be
  // listening; its re-render has no document here.
  resetGalleryKeySubscribers()
  server = { vault: null, keys: new Map(), bodies: [], down: false }
  const flags = new Map<string, string>()
  globals.localStorage = {
    getItem: (key: string) => flags.get(key) ?? null,
    setItem: (key: string, value: string) => { flags.set(key, value) },
    removeItem: (key: string) => { flags.delete(key) },
  }
})
afterAll(() => {
  if (previousLocalStorage === undefined) delete globals.localStorage
  else globals.localStorage = previousLocalStorage
  configureKeyVault({ slot: null, request: null })
})

/** A Mac that holds both keys turns sync on. */
const seedFromMac = async () => {
  const mac = device()
  mac.use()
  await mac.store.put(COAST.id, COAST_KEY)
  await mac.store.put(NIGHT.id, NIGHT_KEY)
  const result = await turnOnKeySync(PASSPHRASE, galleries, mac.store)
  return { mac, result }
}

describe('unlocking encrypted galleries across devices', () => {
  test('one passphrase entry on a new device unlocks every synced gallery', async () => {
    const { result } = await seedFromMac()
    expect(result).toEqual({ unlocked: 0, shared: 2 })

    const phone = device()
    phone.use()
    expect(await lockedGalleryIds(galleries, phone.store)).toEqual(new Set([COAST.id, NIGHT.id]))
    expect(await unlockHints(galleries)).toEqual({ vaultExists: true, synced: new Set([COAST.id, NIGHT.id]) })
    const before = galleryKeyEpoch()
    expect(await unlockWithPassphrase(PASSPHRASE, galleries, phone.store)).toEqual({ unlocked: 2, shared: 0 })
    expect(await phone.store.get(COAST.id)).toBe(COAST_KEY)
    expect(await phone.store.get(NIGHT.id)).toBe(NIGHT_KEY)
    expect(await lockedGalleryIds(galleries, phone.store)).toEqual(new Set())
    expect(galleryKeyEpoch()).toBeGreaterThan(before)
    expect(await isKeySyncEnrolled()).toBe(true)
  })

  test('nothing the server receives contains a key, a link or the passphrase', async () => {
    await seedFromMac()
    const phone = device()
    phone.use()
    await unlockWithPassphrase(PASSPHRASE, galleries, phone.store)
    expect(server.bodies.length).toBeGreaterThan(0)
    for (const body of server.bodies) {
      for (const secret of [PASSPHRASE, 'Y29hc3Qtc2VjcmV0LWtleQ', 'bmlnaHQtc2VjcmV0LWtleQ', 'mega.nz']) expect(body.includes(secret)).toBe(false)
    }
  })

  test('a wrong passphrase unlocks nothing and enrols nothing', async () => {
    await seedFromMac()
    const phone = device()
    phone.use()
    await expect(unlockWithPassphrase('harbor lights', galleries, phone.store)).rejects.toBeInstanceOf(WrongPassphraseError)
    expect(await phone.store.get(COAST.id)).toBeNull()
    expect(await isKeySyncEnrolled()).toBe(false)
  })

  test('an account without a vault says so instead of creating one on unlock', async () => {
    const phone = device()
    phone.use()
    expect(await unlockHints(galleries)).toEqual({ vaultExists: false, synced: new Set() })
    await expect(unlockWithPassphrase(PASSPHRASE, galleries, phone.store)).rejects.toBeInstanceOf(NoKeyVaultError)
    expect(server.vault).toBeNull()
  })

  test('an enrolled device unlocks a gallery added elsewhere without asking again', async () => {
    const mac = device()
    mac.use()
    await mac.store.put(COAST.id, COAST_KEY)
    await turnOnKeySync(PASSPHRASE, galleries, mac.store)
    const phone = device()
    phone.use()
    expect(await unlockWithPassphrase(PASSPHRASE, galleries, phone.store)).toEqual({ unlocked: 1, shared: 0 })
    // Later the Mac gains another encrypted gallery and shares it quietly.
    mac.use()
    await mac.store.put(NIGHT.id, NIGHT_KEY)
    expect(await syncGalleryKeysIfEnrolled(galleries, mac.store)).toEqual({ unlocked: 0, shared: 1 })
    // The phone's next Library load picks it up with no prompt.
    phone.use()
    expect(await syncGalleryKeysIfEnrolled(galleries, phone.store)).toEqual({ unlocked: 1, shared: 0 })
    expect(await phone.store.get(NIGHT.id)).toBe(NIGHT_KEY)
  })

  test('a device that never entered the passphrase stays out of the quiet pass', async () => {
    await seedFromMac()
    const phone = device()
    phone.use()
    expect(await syncGalleryKeysIfEnrolled(galleries, phone.store)).toBeNull()
    expect(await phone.store.get(COAST.id)).toBeNull()
  })

  test('a synced record moved onto another gallery never enters custody', async () => {
    await seedFromMac()
    // Current records authenticate the gallery id as well as the link.
    server.keys.set(NIGHT.slug, server.keys.get(COAST.slug)!)
    const phone = device()
    phone.use()
    const result = await unlockWithPassphrase(PASSPHRASE, galleries, phone.store)
    expect(result.unlocked).toBe(1)
    expect(await phone.store.get(COAST.id)).toBe(COAST_KEY)
    expect(await phone.store.get(NIGHT.id)).toBeNull()
  })

  test('a legacy record opens without a gallery binding but only enters custody for its own album', async () => {
    await seedFromMac()
    const key = (await cachedVaultKey())!
    const legacy = await wrapSourceForVault(key, COAST_KEY)
    expect(await unwrapSourceForVault(key, legacy, NIGHT.id)).toBe(COAST_KEY)
    for (const { slug } of [COAST, NIGHT]) {
      server.keys.set(slug, { ...legacy, updatedAt: server.keys.get(slug)!.updatedAt })
    }
    const phone = device()
    phone.use()
    const result = await unlockWithPassphrase(PASSPHRASE, galleries, phone.store)
    expect(result.unlocked).toBe(1)
    expect(await phone.store.get(COAST.id)).toBe(COAST_KEY)
    expect(await phone.store.get(NIGHT.id)).toBeNull()
  })

  test('a read-only gallery is unlocked here but never written to the vault', async () => {
    const mac = device()
    mac.use()
    await mac.store.put(COAST.id, COAST_KEY)
    await turnOnKeySync(PASSPHRASE, [{ ...COAST, readOnly: true }], mac.store)
    expect(server.keys.has(COAST.slug)).toBe(false)
  })

  test('an outage leaves custody untouched and retries on the next pass', async () => {
    const { mac } = await seedFromMac()
    const phone = device()
    phone.use()
    await unlockWithPassphrase(PASSPHRASE, [COAST], phone.store)
    server.down = true
    expect(await syncGalleryKeysIfEnrolled(galleries, phone.store)).toEqual({ unlocked: 0, shared: 0 })
    expect(await unlockHints(galleries)).toEqual({ vaultExists: false, synced: new Set() })
    server.down = false
    expect(await syncGalleryKeysIfEnrolled(galleries, phone.store)).toEqual({ unlocked: 1, shared: 0 })
    expect(await mac.store.get(NIGHT.id)).toBe(NIGHT_KEY)
  })

  test('a new sync passphrase needs six characters; an existing one is never second-guessed', async () => {
    const mac = device()
    mac.use()
    await mac.store.put(COAST.id, COAST_KEY)
    await expect(turnOnKeySync('short', galleries, mac.store)).rejects.toBeInstanceOf(UnlockLinkError)
    expect(server.vault).toBeNull()
    await turnOnKeySync('sixsix', galleries, mac.store)
    expect(server.vault).not.toBeNull()
    const phone = device()
    phone.use()
    await phone.store.put(NIGHT.id, NIGHT_KEY)
    await expect(turnOnKeySync('wrong one', galleries, phone.store)).rejects.toBeInstanceOf(WrongPassphraseError)
    expect(await turnOnKeySync('sixsix', galleries, phone.store)).toEqual({ unlocked: 1, shared: 1 })
  })

  test('sign-out forgets the vault key along with the sync notes', async () => {
    const { mac } = await seedFromMac()
    expect(await isKeySyncEnrolled()).toBe(true)
    await clearKeySync()
    expect(await isKeySyncEnrolled()).toBe(false)
    expect(await mac.storage.getItem('vk')).toBeNull()
  })
})

describe('unlocking one gallery from its link', () => {
  const opener = (answer: string | Error) => async () => {
    if (answer instanceof Error) throw answer
    return { sourceUrl: answer, dispose() {} }
  }

  test('the provider link or the full Manorama link both unlock', async () => {
    const phone = device()
    phone.use()
    const before = galleryKeyEpoch()
    await unlockWithLink(COAST, `  ${COAST_KEY} `, phone.store, opener(COAST.sourceUrl))
    expect(await phone.store.get(COAST.id)).toBe(COAST_KEY)
    expect(galleryKeyEpoch()).toBe(before + 1)
    const manorama = `https://manorama.xyz/owner/night#source=${encodeURIComponent(NIGHT_KEY)}&gallery=${NIGHT.id}`
    await unlockWithLink(NIGHT, manorama, phone.store, opener(NIGHT.sourceUrl))
    expect(await phone.store.get(NIGHT.id)).toBe(NIGHT_KEY)
  })

  test('a link without its key, for another album, or that does not open is refused before custody', async () => {
    const phone = device()
    phone.use()
    await expect(unlockWithLink(COAST, COAST.sourceUrl, phone.store, opener(COAST.sourceUrl))).rejects.toThrow('needs the key')
    await expect(unlockWithLink(COAST, 'not a link', phone.store, opener(COAST.sourceUrl))).rejects.toThrow('needs the key')
    await expect(unlockWithLink(COAST, NIGHT_KEY, phone.store, opener(NIGHT.sourceUrl))).rejects.toThrow('different album')
    await expect(unlockWithLink(COAST, COAST_KEY, phone.store, opener(new Error('decrypt failed')))).rejects.toThrow('did not open')
    await expect(unlockWithLink(COAST, COAST_KEY, phone.store, opener(NIGHT.sourceUrl))).rejects.toThrow('different album')
    expect(await phone.store.get(COAST.id)).toBeNull()
  })
})

describe('sign-out while a sync is running', () => {
  test('nothing is stored here and nothing is uploaded after it begins', async () => {
    await seedFromMac()
    const phone = device()
    phone.use()
    const puts: string[] = []
    // The purge begins while the first gallery's key is being looked up.
    const store = {
      get: async (id: string) => { retireKeySync(); return phone.store.get(id) },
      put: async (id: string) => { puts.push(id) },
    }
    await unlockWithPassphrase(PASSPHRASE, [], phone.store)
    expect(await syncGalleryKeysIfEnrolled(galleries, store)).toEqual({ unlocked: 0, shared: 0 })
    expect(puts).toEqual([])

    server.keys.clear()
    const sent = server.bodies.length
    await phone.store.put(COAST.id, COAST_KEY)
    await syncGalleryKeysIfEnrolled(galleries, store)
    expect(server.bodies.length).toBe(sent)
    expect(server.keys.size).toBe(0)
  })

  test('a pasted link still being checked does not enter custody', async () => {
    const phone = device()
    phone.use()
    await expect(unlockWithLink(COAST, COAST_KEY, phone.store, async () => {
      retireKeySync()
      return { sourceUrl: COAST.sourceUrl, dispose: () => {} }
    })).rejects.toThrow('signed out')
    expect(await phone.store.get(COAST.id)).toBeNull()
  })

  test('a store that will not give up the vault key still loses the notes, and says so', async () => {
    const phone = device()
    phone.use()
    localStorage.setItem('manorama.key-shared.v1', '["a"]')
    phone.storage.removeItem = async () => { throw new Error('refused') }
    const before = galleryKeyEpoch()
    await expect(clearKeySync()).rejects.toThrow('refused')
    expect(localStorage.getItem('manorama.key-shared.v1')).toBeNull()
    expect(galleryKeyEpoch()).toBeGreaterThan(before)
  })
})

describe('the vault key at sign-out', () => {
  test('a device that refuses the removal never reads the key again, retries, and keeps the next one', async () => {
    const storage = new MemoryStorage()
    installNativeKeyVault('https://manorama.xyz', storage)
    await cacheVaultKey((await createVault(PASSPHRASE)).vaultKey)
    expect(storage.values.size).toBe(1)
    const remove = storage.removeItem.bind(storage)
    storage.removeItem = async () => { throw new Error('refused') }
    await expect(clearKeySync()).rejects.toThrow('refused')
    expect(storage.values.size).toBe(1)
    expect(await cachedVaultKey()).toBeNull()
    // A later launch over the same storage is no different.
    installNativeKeyVault('https://manorama.xyz', storage)
    expect(await isKeySyncEnrolled()).toBe(false)
    storage.removeItem = remove
    expect(await cachedVaultKey()).toBeNull()
    expect(storage.values.size).toBe(0)
    await cacheVaultKey((await createVault(PASSPHRASE)).vaultKey)
    expect(await cachedVaultKey()).not.toBeNull()
  })

  test('a removal being retried cannot take a key written meanwhile', async () => {
    const storage = new MemoryStorage()
    installNativeKeyVault('https://manorama.xyz', storage)
    await cacheVaultKey((await createVault(PASSPHRASE)).vaultKey)
    const remove = storage.removeItem.bind(storage)
    storage.removeItem = async () => { throw new Error('refused') }
    await expect(clearKeySync()).rejects.toThrow('refused')
    // The retry starts, and the next owner's key arrives before it lands.
    let release = () => {}
    const held = new Promise<void>((resolve) => { release = resolve })
    let removing = () => {}
    const begun = new Promise<void>((resolve) => { removing = resolve })
    storage.removeItem = async (key) => { removing(); await held; return remove(key) }
    const reading = cachedVaultKey()
    await begun
    const writing = cacheVaultKey((await createVault('monsoon window')).vaultKey)
    release()
    await Promise.all([reading, writing])
    expect(await cachedVaultKey()).not.toBeNull()
  })

  test('an attempt retired mid-write cannot take the next account’s key with it', async () => {
    await seedFromMac()
    const phone = device()
    phone.use()
    const write = phone.storage.setItem.bind(phone.storage)
    let release = () => {}
    const held = new Promise<void>((resolve) => { release = resolve })
    let writing = () => {}
    const started = new Promise<void>((resolve) => { writing = resolve })
    let first = true
    phone.storage.setItem = async (key, value) => {
      if (key === 'vk' && first) { first = false; writing(); await held }
      return write(key, value)
    }
    const retired = unlockWithPassphrase(PASSPHRASE, [], phone.store).catch((error: Error) => error.message)
    await started
    const signedOut = clearKeySync()
    const next = unlockWithPassphrase(PASSPHRASE, [], phone.store)
    release()
    expect(await retired).toContain('signed out')
    await signedOut
    await next
    expect(await isKeySyncEnrolled()).toBe(true)
  })

  test('a new vault is not kept on this device when sign-out overtakes its creation', async () => {
    const phone = device()
    phone.use()
    const kept: string[] = []
    phone.storage.setItem = async (key) => { kept.push(key) }
    const creating = turnOnKeySync(PASSPHRASE, [], phone.store).catch((error: Error) => error.message)
    retireKeySync()
    expect(await creating).toContain('signed out')
    expect(kept).toEqual([])
  })
})

describe('what the passphrase form is told', () => {
  test('a device that cannot store the vault key unlocks, and says it was not kept', async () => {
    await seedFromMac()
    const phone = device()
    phone.use()
    const write = phone.storage.setItem.bind(phone.storage)
    phone.storage.setItem = async (key, value) => { if (key === 'vk') throw new Error('full'); return write(key, value) }
    expect(await unlockWithPassphrase(PASSPHRASE, galleries, phone.store)).toEqual({ unlocked: 2, shared: 0, notKept: true })
    expect(await phone.store.get(COAST.id)).toBe(COAST_KEY)
  })

  test('turning sync on reads the account once, so a dropped connection is never called a wrong passphrase', async () => {
    await seedFromMac()
    const phone = device()
    phone.use()
    server.vaultReads = 1
    expect(await turnOnKeySync(PASSPHRASE, galleries, phone.store)).toEqual({ unlocked: 2, shared: 0 })
  })
})

describe('choosing a new sync passphrase', () => {
  const NEW = 'monsoon window'

  test('the new passphrase unlocks everything elsewhere, and the old one nothing', async () => {
    const { mac } = await seedFromMac()
    // The Mac never kept the old key: it only holds the galleries' own.
    mac.storage.values.delete('vk')
    expect(await resetKeySync(NEW, galleries, mac.store)).toEqual({ unlocked: 0, shared: 2, waiting: 0 })
    expect(await isKeySyncEnrolled()).toBe(true)

    const phone = device()
    phone.use()
    await expect(unlockWithPassphrase(PASSPHRASE, galleries, phone.store)).rejects.toBeInstanceOf(WrongPassphraseError)
    expect(await unlockWithPassphrase(NEW, galleries, phone.store)).toEqual({ unlocked: 2, shared: 0 })
    expect(await phone.store.get(COAST.id)).toBe(COAST_KEY)
    for (const body of server.bodies) for (const secret of [PASSPHRASE, NEW, 'mega.nz']) expect(body.includes(secret)).toBe(false)
  })

  test('a device still on the old passphrase asks again and never writes under it', async () => {
    const { mac } = await seedFromMac()
    const phone = device()
    phone.use()
    await phone.store.put(COAST.id, COAST_KEY)
    await resetKeySync(NEW, [COAST], phone.store)

    mac.use()
    localStorage.removeItem('manorama.key-shared.v1')
    const before = JSON.stringify([...server.keys])
    expect(await syncGalleryKeysIfEnrolled(galleries, mac.store)).toBeNull()
    expect(JSON.stringify([...server.keys])).toBe(before)
    expect(await isKeySyncEnrolled()).toBe(false)
    // Its own gallery keys stay, and the one only it held is shared again.
    expect(await mac.store.get(NIGHT.id)).toBe(NIGHT_KEY)
    expect(await turnOnKeySync(NEW, galleries, mac.store)).toEqual({ unlocked: 0, shared: 1 })
  })

  test('a key held before the vault was stamped is asked for again', async () => {
    const { mac } = await seedFromMac()
    mac.storage.values.set('vk', mac.storage.values.get('vk')!.split('.')[0]!)
    expect(await isKeySyncEnrolled()).toBe(true)
    expect(await syncGalleryKeysIfEnrolled(galleries, mac.store)).toBeNull()
    expect(await isKeySyncEnrolled()).toBe(false)
  })

  test('an unreadable account is not taken for a changed passphrase', async () => {
    const { mac } = await seedFromMac()
    server.down = true
    expect(await syncGalleryKeysIfEnrolled(galleries, mac.store)).toEqual({ unlocked: 0, shared: 0 })
    expect(await isKeySyncEnrolled()).toBe(true)
  })

  test('two devices resetting at once: the second is told, and changes nothing', async () => {
    const { mac } = await seedFromMac()
    mac.storage.values.delete('vk')
    const vault = server.vault!
    const get = mac.store.get.bind(mac.store)
    const outcome = resetKeySync(NEW, galleries, { get, put: mac.store.put.bind(mac.store) })
    // Lands between this device's read of the vault and its write.
    const put = globalThis.crypto.subtle.deriveKey
    globalThis.crypto.subtle.deriveKey = (async (...args: Parameters<typeof put>) => {
      server.vault = { ...vault, updatedAt: '2030-01-01T00:00:00.000Z' }
      return put.apply(globalThis.crypto.subtle, args)
    }) as typeof put
    try { await expect(outcome).rejects.toThrow('changed on another device') } finally { globalThis.crypto.subtle.deriveKey = put }
    expect(server.vault!.updatedAt).toBe('2030-01-01T00:00:00.000Z')
    expect(await isKeySyncEnrolled()).toBe(false)
  })

  test('a key that did not reach the new vault is reported and shared by the next pass', async () => {
    const { mac } = await seedFromMac()
    server.refuse = NIGHT.slug
    const result = await resetKeySync(NEW, galleries, mac.store)
    expect(result).toEqual({ unlocked: 0, shared: 1, waiting: 1 })
    expect(keySyncResetNotice(result)).toContain('1 gallery key has not been shared yet')
    server.refuse = undefined
    expect(await syncGalleryKeysIfEnrolled(galleries, mac.store)).toEqual({ unlocked: 0, shared: 1 })
    const phone = device()
    phone.use()
    expect(await unlockWithPassphrase(NEW, galleries, phone.store)).toEqual({ unlocked: 2, shared: 0 })
  })

  test('a device with no gallery keys, or too short a passphrase, replaces nothing', async () => {
    const { mac } = await seedFromMac()
    const before = server.vault
    await expect(resetKeySync('short', galleries, mac.store)).rejects.toBeInstanceOf(UnlockLinkError)
    const phone = device()
    phone.use()
    await expect(resetKeySync(NEW, galleries, phone.store)).rejects.toBeInstanceOf(UnlockLinkError)
    expect(server.vault).toBe(before)
    expect(await shareableKeys(galleries, phone.store)).toEqual({ held: 0, missing: 2 })
  })

  test('an enrolled device first takes in what the old vault still holds', async () => {
    const { mac } = await seedFromMac()
    mac.storage.values.delete(NIGHT.id)
    for (const key of [...mac.storage.values.keys()]) if (key.includes(NIGHT.id)) mac.storage.values.delete(key)
    expect(await mac.store.get(NIGHT.id)).toBeNull()
    expect(await resetKeySync(NEW, galleries, mac.store)).toMatchObject({ shared: 2, waiting: 0 })
    expect(await mac.store.get(NIGHT.id)).toBe(NIGHT_KEY)
  })

  test('a read-only gallery is neither counted nor written', async () => {
    const { mac } = await seedFromMac()
    const readOnly = [COAST, { ...NIGHT, readOnly: true }]
    const before = server.keys.get(NIGHT.slug)
    expect(await shareableKeys(readOnly, mac.store)).toEqual({ held: 1, missing: 0 })
    expect(await resetKeySync(NEW, readOnly, mac.store)).toMatchObject({ shared: 1, waiting: 0 })
    expect(server.keys.get(NIGHT.slug)).toBe(before)
  })

  test('signing out part-way keeps no key on this device', async () => {
    const { mac } = await seedFromMac()
    const resetting = resetKeySync(NEW, galleries, mac.store).catch((error: Error) => error.message)
    await clearKeySync()
    expect(await resetting).toContain('signed out')
    expect(await isKeySyncEnrolled()).toBe(false)
  })

  test('the form is told when the passphrase was set', async () => {
    expect(await keyVaultStatus()).toEqual({ vaultExists: false })
    await seedFromMac()
    expect(await keyVaultStatus()).toEqual({ vaultExists: true, setAt: server.vault!.updatedAt as string })
    server.down = true
    expect(await keyVaultStatus()).toBeNull()
  })
})
