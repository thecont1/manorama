import { expect, test } from 'bun:test'
import { createSavedScope, openSavedSnapshot, type Attestation, type SavedCloudRow, type SavedMirrorRow, type SavedRow } from './offline-library'
import { deriveLibraryKeys, sealSnapshot } from './offline-unlock'
import type { OfflineGalleryLease, OfflineGalleryStore } from '../../native/lib/offline-gallery'

const digest = (c: string) => c.repeat(64)

const row = (over: Partial<SavedCloudRow> = {}): SavedCloudRow => ({
  kind: 'cloud', account: 'owner', id: 'stable', sourceDigest: digest('a'),
  hidden: false, owner: 'owner', slug: 'trip', title: 'Trip', ...over,
})
const attestation = (r: SavedRow, over: Partial<Attestation> = {}): Attestation => ({
  kind: r.kind, account: r.account, id: r.id, sourceDigest: r.sourceDigest, hidden: r.hidden,
  complete: true, confirmed: true, ...over,
})
const grant = { iat: 90, highestIat: 90, trustedAt: 95, observedAt: 100, exp: 110 }

const lease = (id = 'stable') => {
  const l = { manifest: { id }, committedManifest: { id }, disposed: 0, dispose() { l.disposed++ } }
  return l
}
const asLease = (l: ReturnType<typeof lease>) => l as unknown as OfflineGalleryLease

function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}
const tick = () => new Promise(r => setTimeout(r, 0))

const listeners = () => {
  const map = new Map<string, Set<() => void>>()
  return {
    map,
    addEventListener: (type: string, fn: () => void) => {
      let set = map.get(type)
      if (!set) map.set(type, set = new Set())
      set.add(fn)
    },
    removeEventListener: (type: string, fn: () => void) => { map.get(type)?.delete(fn) },
    fire: (type: string) => { for (const fn of [...(map.get(type) ?? [])]) fn() },
  }
}

function harness() {
  let now = 100_000
  const timers: { fn: () => void; ms: number; cleared: boolean }[] = []
  const win = listeners()
  const env = {
    wall: () => now,
    elapsed: () => 0,
    setTimeout: (fn: () => void, ms: number) => {
      const t = { fn, ms, cleared: false }
      timers.push(t)
      return t
    },
    clearTimeout: (handle: unknown) => { (handle as { cleared: boolean }).cleared = true },
    window: win,
  }
  return {
    env, timers, win,
    setNow: (ms: number) => { now = ms },
    fireTimers: () => { for (const t of timers.filter(t => !t.cleared)) t.fn() },
  }
}

function makeStore(handler?: (locator: { owner: string; slug: string }, options: { readOnly?: boolean; expectedSourceDigest?: string }) => Promise<OfflineGalleryLease | undefined>,
  thumbnail?: (galleryId: string, entryId: string) => Promise<Uint8Array | undefined>) {
  const calls: { locator: { owner: string; slug: string }; options: { readOnly?: boolean; expectedSourceDigest?: string } | undefined }[] = []
  const thumbnailCalls: string[] = []
  const store: Pick<OfflineGalleryStore, 'open' | 'readThumbnail'> = {
    open: (locator, options) => {
      calls.push({ locator: { owner: locator.owner, slug: locator.slug }, options })
      return (handler ?? (async () => asLease(lease())))(locator, options ?? {})
    },
    readThumbnail: (galleryId, entryId) => {
      thumbnailCalls.push(`${galleryId}/${entryId}`)
      return thumbnail ? thumbnail(galleryId, entryId) : Promise.resolve(undefined)
    },
  }
  return { store, calls, thumbnailCalls }
}

type Input = Parameters<typeof createSavedScope>[0]
function makeInput(rows: SavedRow[], over: Partial<Input> = {}) {
  const locks: string[] = []
  const input: Input = {
    account: 'owner',
    rows,
    grant,
    evidence: async () => rows.map(r => attestation(r)),
    authorized: () => true,
    onLock: () => { locks.push('lock') },
    ...over,
  }
  return { input, locks }
}

const create = (input: Input, store: Pick<OfflineGalleryStore, 'open' | 'readThumbnail'>, h: ReturnType<typeof harness>) =>
  createSavedScope(input, store, h.env)

test('list exposes only eligible visible rows across the whole snapshot', async () => {
  const visible = row()
  const hidden = row({ id: 'hidden-row', hidden: true, title: 'Hidden' })
  const unproven = row({ id: 'unproven', title: 'Unproven' })
  const { input } = makeInput([visible, hidden, unproven], {
    evidence: async () => [attestation(visible), attestation(hidden)],
  })
  const h = harness()
  const { store } = makeStore()
  const scope = create(input, store, h)
  expect((await scope.list()).rows).toEqual([{ id: 'stable', title: 'Trip', section: 'cloud' }])
  expect((await scope.list()).hiddenCount).toBe(1)
})

test('hidden rows are counted from evidence but never listed or opened while concealed', async () => {
  const visible = row()
  const hidden = row({ id: 'hidden-row', hidden: true, title: 'Hidden' })
  const { input } = makeInput([visible, hidden])
  const h = harness()
  const { store, calls } = makeStore()
  const scope = create(input, store, h)

  const listing = await scope.list()
  expect(listing.rows).toEqual([{ id: 'stable', title: 'Trip', section: 'cloud' }])
  expect(listing.hiddenCount).toBe(1)
  expect(await scope.listHidden()).toEqual([])
  expect(await scope.open('hidden-row')).toBeUndefined()
  expect(calls).toEqual([])
})

test('a hidden row whose evidence is excluded is not counted', async () => {
  const visible = row()
  const hidden = row({ id: 'hidden-row', hidden: true, title: 'Hidden' })
  const { input } = makeInput([visible, hidden], {
    evidence: async () => [attestation(visible)],
  })
  const h = harness()
  const scope = create(input, makeStore().store, h)
  expect((await scope.list()).hiddenCount).toBe(0)
  scope.reveal()
  expect(await scope.listHidden()).toEqual([])
})

test('reveal exposes eligible hidden rows and conceal relocks them', async () => {
  const visible = row()
  const hidden = row({ id: 'hidden-row', hidden: true, title: 'Hidden', slug: 'hidden-trip' })
  const { input } = makeInput([visible, hidden])
  const h = harness()
  const { store } = makeStore(async locator => asLease(lease(locator.slug === 'hidden-trip' ? 'hidden-row' : 'stable')))
  const scope = create(input, store, h)

  scope.reveal()
  expect(await scope.listHidden()).toEqual([{ id: 'hidden-row', title: 'Hidden' }])
  const listing = await scope.list()
  expect(listing.rows).toEqual([{ id: 'stable', title: 'Trip', section: 'cloud' }])
  expect(listing.hiddenCount).toBe(1)
  const opened = await scope.open('hidden-row')
  expect(opened).toBeDefined()

  scope.conceal()
  expect(await scope.listHidden()).toEqual([])
  expect(await scope.open('hidden-row')).toBeUndefined()
  // Revealing again restores access without a new scope.
  scope.reveal()
  expect(await scope.listHidden()).toEqual([{ id: 'hidden-row', title: 'Hidden' }])
})

test('conceal disposes a held hidden lease but leaves a visible one open', async () => {
  const visible = row()
  const hidden = row({ id: 'hidden-row', hidden: true, title: 'Hidden', slug: 'hidden-trip' })
  const { input } = makeInput([visible, hidden])
  const h = harness()
  const leases = new Map<string, ReturnType<typeof lease>>()
  const { store } = makeStore(async locator => {
    const id = locator.slug === 'trip' ? 'stable' : 'hidden-row'
    const l = lease(id)
    leases.set(id, l)
    return asLease(l)
  })
  const scope = create(input, store, h)
  scope.reveal()

  await scope.open('hidden-row')
  expect(leases.get('hidden-row')!.disposed).toBe(0)
  scope.conceal()
  expect(leases.get('hidden-row')!.disposed).toBe(1)

  await scope.open('stable')
  scope.reveal()
  scope.conceal()
  expect(leases.get('stable')!.disposed).toBe(0)
})

test('a hidden open in flight when conceal lands is never published', async () => {
  const visible = row()
  const hidden = row({ id: 'hidden-row', hidden: true, title: 'Hidden', slug: 'hidden-trip' })
  const { input } = makeInput([visible, hidden])
  const h = harness()
  const pending = deferred<OfflineGalleryLease | undefined>()
  const { store } = makeStore(async locator => locator.slug === 'hidden-trip' ? pending.promise : asLease(lease()))
  const scope = create(input, store, h)
  scope.reveal()

  const opening = scope.open('hidden-row')
  await tick()
  scope.conceal()
  const l = lease('hidden-row')
  pending.resolve(asLease(l))
  expect(await opening).toBeUndefined()
  expect(l.disposed).toBe(1)
})

test('open passes the row-derived locator with read-only digest-pinned options', async () => {
  const r = row()
  const { input } = makeInput([r])
  const h = harness()
  const { store, calls } = makeStore()
  const scope = create(input, store, h)
  const opened = await scope.open('stable')
  expect(opened).toBeDefined()
  expect(calls).toEqual([{
    locator: { owner: 'owner', slug: 'trip' },
    options: { readOnly: true, expectedSourceDigest: digest('a') },
  }])
})

test('home order only permutes proven local cards, never Hidden, unproven or foreign IDs', async () => {
  const folder = (n: number): SavedMirrorRow => ({
    kind: 'mirror', account: 'owner', id: `1c470ee2-4f31-4e1d-94c7-37f8d7cf70c${n}`,
    sourceDigest: digest('c'), hidden: n === 3, title: `Folder ${n}`,
  })
  const first = folder(1), second = folder(2), hidden = folder(3), blocked = folder(4)
  const cloud = row()
  let order = [blocked.id, hidden.id, second.id, 'foreign', first.id]
  const { input } = makeInput([first, cloud, second, hidden, blocked], {
    evidence: async () => [first, second, hidden, cloud].map(item => attestation(item)),
    localHomeOrder: async () => order,
  })
  const scope = create(input, makeStore().store, harness())
  const listing = await scope.list()
  expect(listing.rows.map(item => item.id)).toEqual([second.id, cloud.id, first.id])
  expect(listing.hiddenCount).toBe(1)
  expect(await scope.listHidden()).toEqual([])
  order = [second.id, second.id, first.id]
  expect((await scope.list()).rows.map(item => item.id)).toEqual([first.id, cloud.id, second.id])
  order = [second.id]
  expect((await scope.list()).rows.map(item => item.id)).toEqual([first.id, cloud.id, second.id])
})

test('open delegates folder rows to the scoped local resolver, never the cloud Vault locator', async () => {
  const folder: SavedMirrorRow = {
    kind: 'mirror',
    account: 'owner',
    id: '1c470ee2-4f31-4e1d-94c7-37f8d7cf70cc',
    sourceDigest: digest('c'),
    hidden: false,
    title: 'Folder',
  }
  const localLease = lease(folder.id)
  const localCalls: SavedMirrorRow[] = []
  const { input } = makeInput([folder], {
    openLocal: async (row) => {
      localCalls.push(row as SavedMirrorRow)
      return asLease(localLease)
    },
  })
  const h = harness()
  const { store, calls } = makeStore()
  const scope = create(input, store, h)
  expect(await scope.open(folder.id)).toBeDefined()
  expect(localCalls).toHaveLength(1)
  expect(localCalls[0]).toEqual(folder)
  expect(calls).toEqual([])
  expect(localLease.disposed).toBe(0)
})

test('a folder row without a scoped local resolver does not fall back to cloud custody', async () => {
  const folder: SavedMirrorRow = {
    kind: 'mirror',
    account: 'owner',
    id: '1c470ee2-4f31-4e1d-94c7-37f8d7cf70cc',
    sourceDigest: digest('c'),
    hidden: false,
    title: 'Folder',
  }
  const { input } = makeInput([folder])
  const h = harness()
  const { store, calls } = makeStore()
  const scope = create(input, store, h)
  expect(await scope.open(folder.id)).toBeUndefined()
  expect(calls).toEqual([])
})

test('open never reaches the store for unknown, hidden, unproven, ambiguous or stale rows', async () => {
  const visible = row()
  const hidden = row({ id: 'hidden-row', hidden: true })
  const h = harness()
  for (const [, evidence, id] of [
    ['unknown id', [attestation(visible)], 'nonexistent'],
    ['hidden row', [attestation(visible), attestation(hidden)], 'hidden-row'],
    ['unproven row', [], 'stable'],
    ['ambiguous custody', [attestation(visible), attestation(visible)], 'stable'],
    ['unconfirmed evidence', [{ ...attestation(visible), confirmed: false }], 'stable'],
    ['incomplete evidence', [{ ...attestation(visible), complete: false }], 'stable'],
    ['digest drift', [{ ...attestation(visible), sourceDigest: digest('b') }], 'stable'],
  ] as const) {
    const { input, locks } = makeInput([visible, hidden], { evidence: async () => evidence as unknown as readonly Attestation[] })
    const { store, calls } = makeStore()
    const scope = create(input, store, h)
    expect(await scope.open(id)).toBeUndefined()
    expect(calls).toEqual([])
    // Ineligibility is a refusal, not a terminal event: the evidence is
    // well-formed, the row simply is not the owner's to show right now.
    expect(locks).toEqual([])
  }
})

test('a lease whose manifest id does not match the row is disposed', async () => {
  const { input } = makeInput([row()])
  const h = harness()
  const wrong = lease('other-gallery')
  const { store } = makeStore(async () => asLease(wrong))
  const scope = create(input, store, h)
  expect(await scope.open('stable')).toBeUndefined()
  expect(wrong.disposed).toBe(1)
})

test('overlapping opens: only the latest can win, the loser disposes its lease', async () => {
  const a = row({ id: 'a', slug: 'alpha', title: 'Alpha' })
  const b = row({ id: 'b', slug: 'beta', title: 'Beta' })
  const { input } = makeInput([a, b])
  const h = harness()
  const gate = deferred<OfflineGalleryLease>()
  const leaseA = lease('a')
  const leaseB = lease('b')
  let count = 0
  const { store } = makeStore(() => {
    count++
    return count === 1 ? gate.promise : Promise.resolve(asLease(leaseB))
  })
  const scope = create(input, store, h)
  const openA = scope.open('a')
  await tick()
  const openB = scope.open('b')
  gate.resolve(asLease(leaseA))
  expect(await openA).toBeUndefined()
  expect(leaseA.disposed).toBe(1)
  expect(await openB).toBe(asLease(leaseB))
  expect(leaseB.disposed).toBe(0)
})

test('losing authorization mid-open disposes the lease and locks the scope for good', async () => {
  let authorized = true
  const { input, locks } = makeInput([row()], { authorized: () => authorized })
  const h = harness()
  const gate = deferred<OfflineGalleryLease>()
  const delayed = lease()
  const { store } = makeStore(() => gate.promise)
  const scope = create(input, store, h)
  const opening = scope.open('stable')
  await tick()
  authorized = false
  gate.resolve(asLease(delayed))
  expect(await opening).toBeUndefined()
  expect(delayed.disposed).toBe(1)
  expect(locks).toEqual(['lock'])
  // Reauthorization cannot revive a locked scope.
  authorized = true
  expect((await scope.list()).rows).toEqual([])
  expect(await scope.open('stable')).toBeUndefined()
  expect(locks).toEqual(['lock'])
})

test('evidence going stale during a delayed open disposes the lease without locking', async () => {
  const r = row()
  let calls = 0
  const { input, locks } = makeInput([r], {
    evidence: async () => {
      calls++
      return calls === 1 ? [attestation(r)] : [{ ...attestation(r), confirmed: false }]
    },
  })
  const h = harness()
  const stale = lease()
  const { store } = makeStore(async () => asLease(stale))
  const scope = create(input, store, h)
  expect(await scope.open('stable')).toBeUndefined()
  expect(stale.disposed).toBe(1)
  expect(locks).toEqual([])
})

test('close cancels pending opens and disposes the current lease', async () => {
  const { input } = makeInput([row()])
  const h = harness()
  const gate = deferred<OfflineGalleryLease>()
  const first = lease()
  let count = 0
  const { store } = makeStore(() => {
    count++
    return count === 1 ? Promise.resolve(asLease(first)) : gate.promise
  })
  const scope = create(input, store, h)
  expect(await scope.open('stable')).toBeDefined()
  scope.close()
  expect(first.disposed).toBe(1)
  const delayed = lease()
  const pending = scope.open('stable')
  await tick()
  scope.close()
  gate.resolve(asLease(delayed))
  expect(await pending).toBeUndefined()
  expect(delayed.disposed).toBe(1)
})

test('lock is terminal, idempotent and side-effect-free', async () => {
  const { input, locks } = makeInput([row()])
  const h = harness()
  const current = lease()
  const { store, calls } = makeStore(async () => asLease(current))
  const scope = create(input, store, h)
  expect(await scope.open('stable')).toBeDefined()
  expect(h.win.map.get('pagehide')?.size).toBe(1)
  scope.lock()
  scope.lock()
  expect(locks).toEqual(['lock'])
  expect(current.disposed).toBe(1)
  expect(h.timers[0].cleared).toBe(true)
  expect(h.win.map.get('pagehide')?.size ?? 0).toBe(0)
  expect((await scope.list()).rows).toEqual([])
  expect(await scope.open('stable')).toBeUndefined()
  const before = calls.length
  h.fireTimers()
  scope.close()
  expect(locks).toEqual(['lock'])
  expect(calls.length).toBe(before)
  expect(current.disposed).toBe(1)
})

test('expiry disposes the held lease and locks the scope exactly once', async () => {
  const { input, locks } = makeInput([row()])
  const h = harness()
  const held = lease()
  const { store } = makeStore(async () => asLease(held))
  const scope = create(input, store, h)
  expect(await scope.open('stable')).toBeDefined()
  expect(h.timers.length).toBe(1)
  expect(h.timers[0].ms).toBe(10_000)
  h.setNow(110_000)
  h.fireTimers()
  h.fireTimers()
  expect(locks).toEqual(['lock'])
  expect(held.disposed).toBe(1)
  expect((await scope.list()).rows).toEqual([])
})

test('a thirty-day grant chains capped browser timers instead of overflowing into an immediate lock', async () => {
  const exp = 95 + 30 * 86_400
  const { input, locks } = makeInput([row()], { grant: { ...grant, exp } })
  const h = harness()
  const scope = create(input, makeStore().store, h)
  expect(h.timers).toHaveLength(1)
  expect(h.timers[0].ms).toBe(2_147_000_000)
  h.timers[0].fn()
  expect(locks).toEqual([])
  expect(h.timers).toHaveLength(2)
  expect(h.timers[1].ms).toBe(2_147_000_000)
  h.setNow(exp * 1000)
  h.timers[1].fn()
  expect(locks).toEqual(['lock'])
  expect((await scope.list()).rows).toEqual([])
})

test('observing wall-clock expiry closes the scope even before the timer fires', async () => {
  const { input, locks } = makeInput([row()])
  const h = harness()
  const { store, calls } = makeStore()
  const scope = create(input, store, h)
  h.setNow(110_000)
  expect(await scope.open('stable')).toBeUndefined()
  expect(calls).toEqual([])
  expect(locks).toEqual(['lock'])
})

test('pagehide locks immediately; visibility is not terminal', async () => {
  // pagehide is genuine navigation teardown — the plaintext must not
  // survive the page. Display sleep, screen lock, minimization and
  // occlusion are everyday events in a single-user library and deliberately
  // do not end the session. (Owner decision, 24 Dec 2026.)
  const first = makeInput([row()])
  const h1 = harness()
  const scope1 = create(first.input, makeStore().store, h1)
  h1.win.fire('pagehide')
  expect(first.locks).toEqual(['lock'])
  expect((await scope1.list()).rows).toEqual([])

  const second = makeInput([row()])
  const h2 = harness()
  const { store: store2 } = makeStore()
  const scope2 = create(second.input, store2, h2)
  expect(second.locks).toEqual([])
  expect((await scope2.list()).rows).not.toEqual([])
  expect(second.locks).toEqual([])
})

test('a scope constructed while the screen is dark opens normally', async () => {
  // The scope never consults document visibility: a cold boot on a dimmed or
  // locked screen is not a privacy event — the gate itself is the privacy.
  const { input, locks } = makeInput([row()])
  const h = harness()
  const { store } = makeStore()
  const scope = create(input, store, h)
  expect(locks).toEqual([])
  expect((await scope.list()).rows).not.toEqual([])
})

test('missing, throwing or malformed evidence is terminal, not a soft refusal', async () => {
  const visible = row()
  for (const bad of [
    async () => { throw Error('revoked') },
    async () => undefined,
    async () => 'not-an-array',
    async () => [null],
    async () => [{ ...attestation(visible), confirmed: 'yes' }],
    async () => [{ ...attestation(visible), hidden: 0 }],
    async () => [{ ...attestation(visible), sourceDigest: 'short' }],
    async () => [{ ...attestation(visible), complete: undefined }],
  ] as const) {
    const { input, locks } = makeInput([visible], { evidence: bad as never })
    const h = harness()
    const { store, calls } = makeStore()
    const scope = create(input, store, h)
    expect((await scope.list()).rows).toEqual([])
    expect(locks).toEqual(['lock'])
    expect(calls).toEqual([])
    // Terminal: recovery of the evidence cannot revive the scope.
    expect((await scope.list()).rows).toEqual([])
    expect(locks).toEqual(['lock'])
  }
})

test('a held lease that new evidence no longer carries locks the scope when detected', async () => {
  const r = row()
  let current: readonly Attestation[] = [attestation(r)]
  const { input, locks } = makeInput([r], { evidence: async () => current })
  const h = harness()
  const held = lease()
  const { store } = makeStore(async () => asLease(held))
  const scope = create(input, store, h)
  expect(await scope.open('stable')).toBeDefined()
  current = []
  expect((await scope.list()).rows).toEqual([])
  expect(locks).toEqual(['lock'])
  expect(held.disposed).toBe(1)
})

test('invalid snapshots are rejected at construction', () => {
  const valid = row()
  const base = makeInput([valid]).input
  const h = harness()
  const { store } = makeStore()
  const attempt = (input: Input) => () => createSavedScope(input, store, h.env)
  expect(attempt({ ...base, account: ' ' })).toThrow('Invalid snapshot')
  expect(attempt({ ...base, rows: [valid, valid] })).toThrow('Invalid snapshot')
  expect(attempt({ ...base, rows: [row({ account: 'other-account' })] })).toThrow('Invalid snapshot')
  expect(attempt({ ...base, rows: [row({ kind: 'mirror' as never })] })).toThrow('Invalid snapshot')
  expect(attempt({ ...base, rows: [row({ sourceDigest: 'xyz' })] })).toThrow('Invalid snapshot')
  expect(attempt({ ...base, rows: [row({ hidden: 0 as never })] })).toThrow('Invalid snapshot')
  expect(attempt({ ...base, rows: [row({ title: ' ' })] })).toThrow('Invalid snapshot')
  expect(attempt({ ...base, rows: [row({ slug: '' })] })).toThrow('Invalid snapshot')
  expect(attempt({ ...base, grant: { ...grant, exp: -1 } })).toThrow('Invalid snapshot')
  expect(attempt({ ...base, grant: { ...grant, iat: 1.5 } })).toThrow('Invalid snapshot')
  expect(attempt({ ...base, evidence: undefined as never })).toThrow('Invalid snapshot')
  expect(attempt(base)).not.toThrow()
})

test('throwing authorization is terminal and lock never throws, even when dispose does', async () => {
  const { input, locks } = makeInput([row()], { authorized: () => { throw Error('boom') } })
  const h = harness()
  const { store, calls } = makeStore()
  const scope = create(input, store, h)
  expect(await scope.open('stable')).toBeUndefined()
  expect(calls).toEqual([])
  expect(locks).toEqual(['lock'])

  // A throwing store open fails closed without locking: no observation of
  // invalid state happened — the copy simply is not there.
  const throwingStore = create(makeInput([row()]).input, makeStore(async () => { throw Error('boom') }).store, h)
  expect(await throwingStore.open('stable')).toBeUndefined()

  // lock never throws: a broken dispose and a broken hook are both contained.
  let count = 0
  const broken = makeInput([row()], {
    onLock: () => { count++; throw Error('hook') },
  })
  const h2 = harness()
  const brokenLease = {
    manifest: { id: 'stable' },
    dispose() { throw Error('dispose') },
  }
  const scope2 = create(broken.input, makeStore(async () => brokenLease as unknown as OfflineGalleryLease).store, h2)
  expect(await scope2.open('stable')).toBeDefined()
  scope2.lock()
  scope2.lock()
  expect(count).toBe(1)
  expect((await scope2.list()).rows).toEqual([])
})

test('reentrant callbacks meet an already-dead scope', async () => {
  let scope: ReturnType<typeof createSavedScope>
  const reentrant = makeInput([row()])
  reentrant.input.onLock = () => {
    reentrant.locks.push('lock')
    // Reentrant cleanup and even a reentrant open are inert no-ops.
    scope.lock()
    scope.close()
    void scope.open('stable')
    void scope.list()
  }
  const h = harness()
  const { store, calls } = makeStore()
  scope = create(reentrant.input, store, h)
  scope.lock()
  expect(reentrant.locks).toEqual(['lock'])
  await tick()
  expect(calls).toEqual([])
})

test('the snapshot is immutable: mutating caller rows after construction changes nothing', async () => {
  const mutable = row()
  const { input } = makeInput([mutable], {
    // Pristine attestation — the point is the scope's copy, not the evidence.
    evidence: async () => [attestation(row())],
  })
  const h = harness()
  const { store, calls } = makeStore()
  const scope = create(input, store, h)
  mutable.slug = 'moved'
  mutable.title = 'Retitled'
  ;(mutable as { hidden: boolean }).hidden = true
  expect((await scope.list()).rows).toEqual([{ id: 'stable', title: 'Trip', section: 'cloud' }])
  await scope.open('stable')
  expect((calls[0].locator as { slug: string }).slug).toBe('trip')
  expect((await scope.list()).rows.length).toBe(1)
})

test('authorization lost during a rejected second open disposes the held lease, locking once', async () => {
  const a = row({ id: 'a', slug: 'alpha', title: 'Alpha' })
  const b = row({ id: 'b', slug: 'beta', title: 'Beta' })
  let authorized = true
  const { input, locks } = makeInput([a, b], { authorized: () => authorized })
  const h = harness()
  const heldA = lease('a')
  const gate = deferred<OfflineGalleryLease>()
  let count = 0
  const { store } = makeStore(() => {
    count++
    return count === 1 ? Promise.resolve(asLease(heldA)) : gate.promise
  })
  const scope = create(input, store, h)
  expect(await scope.open('a')).toBeDefined()
  const second = scope.open('b')
  await tick()
  authorized = false
  gate.reject(Error('vault unavailable'))
  expect(await second).toBeUndefined()
  // The failed open observed the auth loss: terminal — the lease already on
  // screen is gone, exactly one lock, and reauthorization cannot revive.
  expect(locks).toEqual(['lock'])
  expect(heldA.disposed).toBe(1)
  authorized = true
  expect(await scope.open('a')).toBeUndefined()
  expect(locks).toEqual(['lock'])
})

test('a prior lease whose dispose reentrantly locks never lets the candidate publish', async () => {
  const a = row({ id: 'a', slug: 'alpha', title: 'Alpha' })
  const b = row({ id: 'b', slug: 'beta', title: 'Beta' })
  const { input, locks } = makeInput([a, b])
  const h = harness()
  const heldA = lease('a')
  const candidateB = lease('b')
  let scope: ReturnType<typeof createSavedScope>
  const originalDispose = heldA.dispose.bind(heldA)
  heldA.dispose = () => {
    originalDispose()
    scope.lock()
  }
  let count = 0
  const { store } = makeStore(() => {
    count++
    return Promise.resolve(asLease(count === 1 ? heldA : candidateB))
  })
  scope = create(input, store, h)
  expect(await scope.open('a')).toBeDefined()
  expect(await scope.open('b')).toBeUndefined()
  expect(locks).toEqual(['lock'])
  expect(heldA.disposed).toBe(1)
  // The candidate was never published — it is disposed, never returned,
  // and the scope is dead rather than holding either lease.
  expect(candidateB.disposed).toBe(1)
  expect(await scope.open('b')).toBeUndefined()
  expect(locks).toEqual(['lock'])
})

// Authenticated-envelope path: real sealSnapshot cryptography, real
// nonextractable snapshot keys from the production derive. PBKDF2 cost is
// paid once per fixture and shared across the tests.
const binding = { account: 'owner', device: 'device', origin: 'https://manorama.xyz', passwordGeneration: 1, snapshotGeneration: 1 }
const password = 'correct horse battery staple'
const snapshotRows = [row(), row({ id: 'second', slug: 'beta', title: 'Beta' })]
// One spec for every fixture: the derive is deterministic, so a single key
// opens them all and the PBKDF2 cost stays bounded.
const fixture = (async () => {
  const payload = JSON.stringify({ version: 1, rows: snapshotRows })
  const sealed = await sealSnapshot(password, binding, payload)
  const { key } = await deriveLibraryKeys(password, sealed.spec)
  const sealWith = (plaintext: string) => sealSnapshot(password, binding, plaintext, sealed.spec)
  const nonCanonical = await sealWith(JSON.stringify({ version: 1, rows: snapshotRows }, null, 2))
  const foreign = await sealWith(JSON.stringify({ version: 1, rows: [{ ...snapshotRows[0], sourceUrl: 'https://evil.invalid' }] }))
  const alien = await sealWith(JSON.stringify({ version: 1, rows: [row({ account: 'someone-else' })] }))
  return { sealed, key, payload, nonCanonical, foreign, alien }
})()

const tamper = (text: string, at: number) => {
  const replacement = text[at] === 'A' ? 'B' : 'A'
  return text.slice(0, at) + replacement + text.slice(at + 1)
}

type SnapshotInput = Omit<Parameters<typeof createSavedScope>[0], 'rows' | 'account'>
function makeSnapshotInput(over: Partial<SnapshotInput> = {}) {
  const locks: string[] = []
  const input: SnapshotInput = {
    grant,
    evidence: async () => snapshotRows.map(r => attestation(r)),
    authorized: () => true,
    onLock: () => { locks.push('lock') },
    ...over,
  }
  return { input, locks }
}

test('openSavedSnapshot decrypts a canonical envelope into a working scope', async () => {
  const { sealed, key } = await fixture
  const { input } = makeSnapshotInput()
  const h = harness()
  const { store, calls } = makeStore(async locator => asLease(lease(locator.slug === 'beta' ? 'second' : 'stable')))
  const scope = await openSavedSnapshot(input, binding, key, sealed.envelope, sealed.digest, store, h.env)
  expect(scope).toBeDefined()
  expect((await scope!.list()).rows).toEqual([
    { id: 'stable', title: 'Trip', section: 'cloud' },
    { id: 'second', title: 'Beta', section: 'cloud' },
  ])
  expect(await scope!.open('second')).toBeDefined()
  expect(calls[0].locator).toEqual({ owner: 'owner', slug: 'beta' })
}, 30000)

test('openSavedSnapshot refuses mismatched digest, tampered envelope and wrong binding', async () => {
  const { sealed, key } = await fixture
  const h = harness()
  const { store } = makeStore()
  const attempt = (over: { envelope?: string; digest?: string; binding?: typeof binding }) =>
    openSavedSnapshot(makeSnapshotInput().input, over.binding ?? binding, key,
      over.envelope ?? sealed.envelope, over.digest ?? sealed.digest, store, h.env)
  await expect(attempt({ digest: tamper(sealed.digest, 0) })).rejects.toThrow()
  await expect(attempt({ envelope: sealed.envelope + ' ' })).rejects.toThrow()
  await expect(attempt({ envelope: tamper(sealed.envelope, 20) })).rejects.toThrow()
  for (const change of [{ account: 'other' }, { device: 'other' }, { origin: 'https://other.invalid' },
    { passwordGeneration: 2 }, { snapshotGeneration: 2 }]) {
    await expect(attempt({ binding: { ...binding, ...change } })).rejects.toThrow()
  }
}, 30000)

test('openSavedSnapshot refuses before decryption while unauthorized', async () => {
  const { sealed, key } = await fixture
  const h = harness()
  const { store } = makeStore()
  // The envelope is tampered and the digest mismatched: any decryption
  // attempt throws. A clean undefined is therefore proof the refusal ran
  // before the decrypt, not after it.
  const scope = await openSavedSnapshot(makeSnapshotInput({ authorized: () => false }).input,
    binding, key, tamper(sealed.envelope, 20), tamper(sealed.digest, 0), store, h.env)
  expect(scope).toBeUndefined()
}, 30000)

test('openSavedSnapshot refuses before decryption when the grant clock is already invalid', async () => {
  const { sealed, key } = await fixture
  const h = harness()
  const { store } = makeStore()
  // Same proof through the clock gate: the grant expired long ago, and the
  // tampered inputs throw if decryption is so much as attempted.
  const scope = await openSavedSnapshot(makeSnapshotInput().input,
    binding, key, tamper(sealed.envelope, 20), tamper(sealed.digest, 0), store,
    { ...h.env, wall: () => 999_999_000 })
  expect(scope).toBeUndefined()
}, 30000)

test('a grant expiring while decryption is in flight means no display', async () => {
  const { sealed, key } = await fixture
  // Each wall-clock read jumps five seconds: valid before the asynchronous
  // decryption, past exp when the post-decryption check runs.
  let now = 100_000
  const env = {
    ...harness().env,
    wall: () => {
      const value = now
      now += 5_000
      return value
    },
  }
  const { store } = makeStore()
  const scope = await openSavedSnapshot(makeSnapshotInput().input, binding, key, sealed.envelope, sealed.digest, store, env)
  expect(scope).toBeUndefined()
}, 30000)

test('extending the input grant expiry during decryption cannot move the bound expiry', async () => {
  const { sealed, key } = await fixture
  let now = 100_000
  const env = {
    ...harness().env,
    wall: () => {
      const value = now
      now += 5_000
      return value
    },
  }
  const mutableGrant = { ...grant }
  let calls = 0
  const { store } = makeStore()
  const scope = await openSavedSnapshot(makeSnapshotInput({
    grant: mutableGrant,
    authorized: () => {
      calls++
      if (calls > 1) mutableGrant.exp = 999_999
      return true
    },
  }).input, binding, key, sealed.envelope, sealed.digest, store, env)
  // The wall clock crossed the original exp mid-decrypt. Had the mutation
  // reached the post-decryption check, the scope would open — it must not.
  expect(mutableGrant.exp).toBe(999_999)
  expect(scope).toBeUndefined()
}, 30000)

test('openSavedSnapshot rejects non-canonical or foreign payloads', async () => {
  const { key, nonCanonical, foreign, alien } = await fixture
  const h = harness()
  const { store } = makeStore()
  const attempt = (sealed: { envelope: string; digest: string }) =>
    openSavedSnapshot(makeSnapshotInput().input, binding, key, sealed.envelope, sealed.digest, store, h.env)
  // Pretty-printed JSON decrypts fine but is not the canonical payload.
  await expect(attempt(nonCanonical)).rejects.toThrow('Invalid snapshot')
  // A canonically serialized payload carrying a foreign row field or a row
  // of another account is equally refused, even though it decrypts.
  await expect(attempt(foreign)).rejects.toThrow('Invalid snapshot')
  await expect(attempt(alien)).rejects.toThrow('Invalid snapshot')
}, 30000)

test('a concealed hidden row cover never reaches the vault, and reveal restores it', async () => {
  const visible = row()
  const hidden = row({ id: 'hidden-row', hidden: true, title: 'Hidden', slug: 'hidden-trip' })
  const { input } = makeInput([visible, hidden])
  const h = harness()
  const { store, thumbnailCalls } = makeStore(undefined, async () => new Uint8Array([1, 2]))
  const scope = create(input, store, h)

  // The hidden row's cover is content the concealed section does not
  // disclose — the store is never even asked.
  expect(await scope.cover('hidden-row')).toBeUndefined()
  expect(thumbnailCalls).toEqual([])

  scope.reveal()
  // The read reaches the vault now; the cover entry itself is absent in
  // this fixture, but the metadata probe proves the path opened.
  await scope.cover('hidden-row')
  expect(thumbnailCalls.length).toBeGreaterThan(0)

  scope.conceal()
  const before = thumbnailCalls.length
  expect(await scope.cover('hidden-row')).toBeUndefined()
  expect(thumbnailCalls.length).toBe(before)
})

test('an unknown or locked-out row never resolves a cover', async () => {
  const visible = row()
  const { input, locks } = makeInput([visible])
  const h = harness()
  const { store, thumbnailCalls } = makeStore(undefined, async () => new Uint8Array([1]))
  const scope = create(input, store, h)

  expect(await scope.cover('not-a-row')).toBeUndefined()
  expect(thumbnailCalls).toEqual([])

  scope.lock()
  expect(locks).toEqual(['lock'])
  expect(await scope.cover('stable')).toBeUndefined()
  expect(thumbnailCalls).toEqual([])
})

test('a visible row detail round-trips through the vault read-only path', async () => {
  const visible = row()
  const { input } = makeInput([visible])
  const payload = new TextEncoder().encode(JSON.stringify({
    coverItemId: null, device: null, hidden: 2, source: 'Dropbox', stills: 24, videos: 1,
  }))
  const { store, thumbnailCalls } = makeStore(undefined, async (_galleryId, entryId) =>
    entryId === 'detail:card' ? payload.slice() : undefined)
  const scope = create(input, store, harness())
  const detail = await scope.detail('stable')
  expect(detail).toEqual({ stills: 24, videos: 1, hidden: 2, source: 'Dropbox' })
  expect(thumbnailCalls.some(key => key.endsWith('/detail:card'))).toBe(true)
})

test('a concealed hidden row detail never reaches the vault, and reveal restores it', async () => {
  const visible = row()
  const hidden = row({ id: 'hidden-row', hidden: true, title: 'Hidden', slug: 'hidden-trip' })
  const { input } = makeInput([visible, hidden])
  const { store, thumbnailCalls } = makeStore(undefined, async () => new Uint8Array([1]))
  const scope = create(input, store, harness())

  expect(await scope.detail('hidden-row')).toBeUndefined()
  expect(thumbnailCalls).toEqual([])

  scope.reveal()
  await scope.detail('hidden-row')
  expect(thumbnailCalls.length).toBeGreaterThan(0)

  scope.conceal()
  const before = thumbnailCalls.length
  expect(await scope.detail('hidden-row')).toBeUndefined()
  expect(thumbnailCalls.length).toBe(before)
})

test('an unknown or locked-out row never resolves a detail', async () => {
  const visible = row()
  const { input, locks } = makeInput([visible])
  const { store, thumbnailCalls } = makeStore(undefined, async () => new Uint8Array([1]))
  const scope = create(input, store, harness())

  expect(await scope.detail('not-a-row')).toBeUndefined()
  expect(thumbnailCalls).toEqual([])

  scope.lock()
  expect(locks).toEqual(['lock'])
  expect(await scope.detail('stable')).toBeUndefined()
  expect(thumbnailCalls).toEqual([])
})

test('cover bytes are zeroed when the read outlives the scope', async () => {
  const visible = row()
  const { input } = makeInput([visible])
  const metadata = new TextEncoder().encode(JSON.stringify({
    manifest: { images: [{ id: 'frame-1' }] },
    images: [{ id: 'frame-1', entryId: 'thumb:frame-1', mimeType: 'image/jpeg' }],
  }))
  const gate = deferred<Uint8Array | undefined>()
  const slowStore: Pick<OfflineGalleryStore, 'open' | 'readThumbnail'> = {
    open: async () => asLease(lease()),
    readThumbnail: (_galleryId, entryId) =>
      entryId === 'offline-gallery:metadata:v1' ? Promise.resolve(metadata.slice()) : gate.promise,
  }
  const scope = create(input, slowStore, harness())
  const pending = scope.cover('stable')
  await tick()
  // The metadata answered; the cover entry read is still in flight when
  // the scope locks. Its late bytes must be zeroed, never published.
  scope.lock()
  const coverBytes = new Uint8Array([7, 7, 7])
  gate.resolve(coverBytes)
  expect(await pending).toBeUndefined()
  expect([...coverBytes].every(byte => byte === 0)).toBe(true)
})
