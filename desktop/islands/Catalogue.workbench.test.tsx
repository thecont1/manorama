import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { Window } from 'happy-dom'
import { unmountTracker } from '../../test/unmount'
import { releaseAllOverlays } from '../../app/lib/overlay-stack'
import { hashPassword } from '../lib/library-prefs'
import { vaultFilePathIdentity } from '../../native/lib/vault'
import { offlineGalleryId, offlineSourceDigest } from '../../native/lib/offline-gallery'
import { coverEntryId } from '../../native/lib/thumbs'
import { coverSourceIdentity } from '../../native/lib/library-media'
import { desktopOfflineStore } from '../lib/offline-gallery'
import { sealSnapshot } from '../lib/offline-unlock'
import { snapshotPayload } from '../lib/offline-ownership'
import { libraryLockBlockedIdHash, type LibraryLockMaterial } from '../lib/library-lock-ipc'
import { storeSession } from '../lib/session'
import Catalogue from './Catalogue'

/**
 * The catalogue's account pane is a lifecycle feature — open, focus, theme,
 * close — so it is exercised through a mounted island rather than a stringified
 * render. The Tauri IPC the island talks to is stubbed at the one place the
 * official API reads it (`window.__TAURI_INTERNALS__`), so the island runs its
 * real launch path: restore the session, read the catalogue, probe the sources.
 *
 * The integration contract is proved here end-to-end: the card menu opens
 * final Gallery Settings or the shared publish sheet directly; history/Back
 * work; Open, rename, rescan, confirmed remove and publish run through the real
 * handlers; and the shared sheet is non-dismissible during upload while
 * dismissing mid-connect cancels the pending provider connection.
 */

const globals = globalThis as Record<string, unknown>
let previousWindow: unknown
let previousDocument: unknown
let previousGetComputedStyle: unknown
let previousLocalStorage: unknown
let previousFetch: unknown
let previousHTMLElement: unknown
let previousMutationObserver: unknown
let previousIntersectionObserver: unknown
let previousDropboxClientId: string | undefined
let previousGoogleClientId: string | undefined

/** happy-dom's IntersectionObserver is a stub that never notifies; the real
 *  API delivers an initial record on observe, so the bench stub fires
 *  intersecting once — mounted cells read as in-view. */
class BenchIntersectionObserver {
  constructor(private callback: IntersectionObserverCallback) {}
  observe(target: Element) {
    queueMicrotask(() => this.callback(
      [{ isIntersecting: true, target } as IntersectionObserverEntry],
      this as unknown as IntersectionObserver,
    ))
  }
  disconnect() {}
  unobserve(_el: Element) {}
  takeRecords(): IntersectionObserverEntry[] { return [] }
}

type Frame = { id: number; callback: FrameRequestCallback }
let frames: Frame[] = []
let nextFrameId = 0

// Mounts leave through the tracker: its drop removes the child via a
// flushed state update, so reconciliation runs effect cleanup — a root
// render(null) skips it exactly like wiping innerHTML does.
const mounts = unmountTracker()
const runFrames = () => {
  const queued = frames
  frames = []
  for (const frame of queued) frame.callback(0)
}
/** Drain effects, microtask state flushes and any creative they resolve. */
const settle = async () => {
  for (let round = 0; round < 8; round++) {
    runFrames()
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

/** PBKDF2 is deliberately expensive. Unlike ordinary effect flushing, this
 *  wait gives real time for the password derivation while still pumping the
 *  fake animation-frame queue happy-dom needs. */
const waitFor = async <T,>(check: () => T, timeoutMs = 3000): Promise<T> => {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    runFrames()
    await new Promise((resolve) => setTimeout(resolve, 10))
    const value = check()
    if (value) return value
  }
  await settle()
  return check()
}

const ACCOUNT_URL = 'https://manorama.xyz/api/account'
/** No connection. Unlocking asks the account once; anything else recorded
 *  here is network use the saved Library must never make. */
const severed = (calls: string[]) => (async (url: string) => {
  calls.push(String(url))
  throw new TypeError('offline')
}) as unknown as typeof fetch

const DEVICE_ID = '11111111-2222-3333-4444-555555555555'
/** This Mac's row in the account's device list — anonymous, slot 0. */
const selfDevice = {
  id: DEVICE_ID,
  kind: 'mac',
  ordinal: 1,
  colour: 0,
  firstSeenAt: '2026-10-01T00:00:00.000Z',
  lastSeenAt: '2026-10-11T00:00:00.000Z',
}
const GALLERY_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
const TITLE = 'italy, amore mio'
const ROOT_PATH = `/Users/home/Pictures/${TITLE}`

const item = (id: string, width: number, height: number) => ({
  id,
  name: id,
  path: `${ROOT_PATH}/${id}`,
  width,
  height,
})

const record = {
  id: GALLERY_ID,
  title: TITLE,
  rootPath: ROOT_PATH,
  sourceKind: 'folder' as const,
  itemCount: 2,
  items: [
    item('MS201810-Italy0005.jpg', 4000, 3000),
    item('MS201810-Italy0100.jpg', 3000, 4000),
  ],
  addedAt: '2026-10-11T00:00:00.000Z',
  lastSeenAt: '2026-10-11T00:00:00.000Z',
}

type DirEntry = { name: string; isDirectory: boolean; isFile: boolean }
type Gate = { promise: Promise<unknown>; resolve: (value?: unknown) => void; reject: (reason?: unknown) => void }

const deferred = (): Gate => {
  let resolve!: (value?: unknown) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<unknown>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

let dom: Window
let files: Record<string, string>
let dirs: Record<string, DirEntry[]>
let readFileGate: Gate | null
let catalogueGate: Gate | null
let commitRootsGate: Gate | null
let invokeLog: string[]
let invokeCalls: { command: string; args?: Record<string, unknown> }[]
let pickedFolder: string | null
let vaultFiles: Map<string, Uint8Array>
let vaultKeys: Map<string, string>
let eventsEnabled: boolean
let sessionToken: string
let lockMaterial: LibraryLockMaterial | null
let lockInventory: 'absent' | 'protected' | 'repair' | null
let lockRevokeGate: Gate | null
let lockRevokeFailure: boolean
let lockBlockFailure: boolean
let lockVerifier: string | null
let lockMaterialError: string | null
let lockRecoverEffect: (() => void) | null
let migrationPending: number
let migrationRefusalAt: number
let migrationFailureAt: number

const encodeJwtPart = (value: unknown) => btoa(JSON.stringify(value)).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_')

/** A structurally valid seven-day desktop bearer. The server response remains
 *  the authentication; this shape merely lets the launch path exercise the
 *  offline-grant synchronization that real sign-in tokens always have. */
const validSessionToken = (account = 'account'): string => {
  const now = Math.floor(Date.now() / 1000)
  return [
    encodeJwtPart({ alg: 'HS256' }),
    encodeJwtPart({ sub: account, iat: now, exp: now + 604800 }),
    'a'.repeat(43),
  ].join('.')
}

const base64Bytes = (byte: number, length: number) =>
  btoa(String.fromCharCode(...Array.from({ length }, () => byte)))

const hexDigest = async (value: string): Promise<string> => {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

const offlineGrantExp = (iat: number) => Math.min(iat + 2_592_000, 9_007_199_254_740_991)

let lockRevision = 0
const nextLockSlot = async (label: string): Promise<string> => {
  lockRevision += 1
  return `account-${await hexDigest(`account-${label}-${lockRevision}`)}-${await hexDigest(`record-${label}-${lockRevision}`)}`
}

const emptyLockSnapshot = () => sealSnapshot('correct library password', {
  account: 'account',
  device: DEVICE_ID,
  origin: 'https://manorama.xyz',
  passwordGeneration: 1,
  snapshotGeneration: 1,
}, snapshotPayload([]))

const activeLockMaterial = async (overrides: Partial<LibraryLockMaterial> = {}): Promise<LibraryLockMaterial> => {
  const now = Math.floor(Date.now() / 1000)
  return {
    slot: await nextLockSlot('initial'),
    account: 'account',
    backend: 'macos-keychain',
    device: DEVICE_ID,
    origin: 'https://manorama.xyz',
    state: 'active',
    digest: base64Bytes(1, 32),
    fingerprint: base64Bytes(2, 32),
    iat: now - 60,
    highestIat: now - 60,
    exp: offlineGrantExp(now),
    trustedAt: now,
    observedAt: now,
    failedAttempts: 0,
    nextAttemptAt: 0,
    passwordGeneration: 1,
    snapshotGeneration: 1,
    kdf: {
      alg: 'PBKDF2',
      dkLen: 32,
      hash: 'SHA-256',
      iterations: 600000,
      normalization: 'NFKC',
      salt: base64Bytes(3, 16),
      version: 1,
    },
    ...overrides,
  }
}

const installTauri = (signedIn: boolean, providerTokens?: Record<string, unknown>, tier: 'free' | 'pro' = 'pro', extraFiles?: Record<string, string>, withEvents = false) => {
  files = {
    'catalogue.json': JSON.stringify({ version: 1, deviceId: DEVICE_ID, deviceLabel: 'This Mac', galleries: [record] }),
    ...(extraFiles ?? {}),
    ...(signedIn ? { 'session.json': JSON.stringify({ token: sessionToken, ownerSlug: 'thecontrarian', tier }) } : {}),
    ...(providerTokens ? { 'providers.json': JSON.stringify(providerTokens) } : {}),
  }
  dirs = {
    [ROOT_PATH]: [
      { name: 'MS201810-Italy0005.jpg', isDirectory: false, isFile: true },
      { name: 'MS201810-Italy0100.jpg', isDirectory: false, isFile: true },
    ],
  }
  readFileGate = null
  // catalogueGate is deliberately NOT reset here — a test arms it before
  // mount() so the catalogue read is already gated when the boot effect
  // asks for it; beforeEach/afterEach own the cleanup.
  invokeLog = []
  invokeCalls = []
  pickedFolder = null
  vaultFiles = new Map()
  vaultKeys = new Map()
  eventsEnabled = withEvents
  // The event plugin's listener table — `plugin:event|listen` records the
  // transformCallback id per event name, and `__manoramaEmitEvent` delivers
  // `{event, id, payload}` to them exactly like the shell's emitter does.
  const eventHandlers = new Map<string, Set<number>>()
  const eventCallbacks = new Map<number, (payload: unknown) => void>()
  let nextEventCallback = 1
  ;(dom as unknown as { __manoramaEmitEvent?: (event: string, payload: unknown) => void }).__manoramaEmitEvent = (event, payload) => {
    for (const id of eventHandlers.get(event) ?? []) {
      eventCallbacks.get(id)?.({ event, id, payload })
    }
  }
  ;(dom as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = {
    invoke: async (command: string, args?: Record<string, unknown> | Uint8Array, options?: { headers?: Record<string, string> }) => {
      invokeLog.push(command)
      invokeCalls.push({ command, args: args as Record<string, unknown> })
      if (command === 'plugin:event|listen') {
        const event = String((args as Record<string, unknown> | undefined)?.event ?? '')
        const handler = Number((args as Record<string, unknown> | undefined)?.handler)
        if (event && handler) {
          let set = eventHandlers.get(event)
          if (!set) { set = new Set(); eventHandlers.set(event, set) }
          set.add(handler)
        }
        return null
      }
      if (command === 'plugin:event|unlisten') {
        const record = args as Record<string, unknown> | undefined
        const event = String(record?.event ?? '')
        const handler = Number(record?.handler ?? record?.eventId)
        if (event && handler) eventHandlers.get(event)?.delete(handler)
        return null
      }
      // The Rust vault seam, replicated in memory: writes carry their path
      // as request metadata and their record as the raw body; reads answer
      // raw bytes and an empty body means absent — the same contract the
      // fill's commit verification relies on.
      if (command === 'vault_write') {
        vaultFiles.set(String(options?.headers?.['x-vault-path'] ?? ''), args as Uint8Array)
        return null
      }
      if (command === 'vault_read') {
        const bytes = vaultFiles.get(String((args as Record<string, unknown>)?.path))
        return bytes ? bytes.slice().buffer as ArrayBuffer : new ArrayBuffer(0)
      }
      if (command === 'vault_move') {
        const record = args as Record<string, unknown>
        const from = String(record?.from); const to = String(record?.to)
        const bytes = vaultFiles.get(from)
        if (bytes) { vaultFiles.set(to, bytes); vaultFiles.delete(from) }
        return null
      }
      if (command === 'vault_remove') {
        vaultFiles.delete(String((args as Record<string, unknown>)?.path))
        return null
      }
      if (command === 'vault_list') {
        return [...vaultFiles.entries()].map(([path, bytes]) => ({ path, bytes: bytes.length }))
      }
      if (command === 'vault_key_get' || command === 'vault_key_get_strict') return vaultKeys.get(String((args as Record<string, unknown>)?.name)) ?? null
      if (command === 'vault_key_set') { vaultKeys.set(String((args as Record<string, unknown>)?.name), String((args as Record<string, unknown>)?.value)); return null }
      if (command === 'vault_key_remove') { vaultKeys.delete(String((args as Record<string, unknown>)?.name)); return null }
      if (command === 'vault_migration_status') return { remaining: migrationPending }
      if (command === 'vault_migrate_next') {
        if (migrationRefusalAt >= 0 && migrationPending === migrationRefusalAt) {
          migrationRefusalAt = -1
          throw Error('user declined')
        }
        if (migrationFailureAt >= 0 && migrationPending === migrationFailureAt) {
          migrationFailureAt = -1
          throw Error('the shared keychain refused the write')
        }
        if (migrationPending === 0) return { migrated: false, remaining: 0 }
        migrationPending -= 1
        return { migrated: true, remaining: migrationPending }
      }
      const params = args as Record<string, unknown> | undefined
      if (command === 'library_lock_inventory') return lockInventory ?? (lockMaterial ? 'protected' : 'absent')
      if (command === 'library_lock_material') {
        if (lockMaterialError) throw Error(lockMaterialError)
        return lockMaterial ? JSON.parse(JSON.stringify(lockMaterial)) : null
      }
      if (command === 'library_lock_attempt') {
        if (!lockMaterial || params?.expectedSlot !== lockMaterial.slot) throw Error('library-lock-stale')
        const accepted = params?.candidate === lockVerifier
        lockMaterial = {
          ...lockMaterial,
          failedAttempts: accepted ? 0 : lockMaterial.failedAttempts + 1,
          observedAt: Math.floor(Date.now() / 1000),
          slot: await nextLockSlot('attempt'),
        }
        return { slot: lockMaterial.slot, accepted }
      }
      if (command === 'library_lock_verify_password') {
        if (!lockMaterial || params?.expectedSlot !== lockMaterial.slot) throw Error('library-lock-stale')
        const accepted = params?.candidate === lockVerifier
        lockMaterial = {
          ...lockMaterial,
          failedAttempts: accepted ? 0 : lockMaterial.failedAttempts + 1,
          observedAt: Math.floor(Date.now() / 1000),
          slot: await nextLockSlot('verify'),
        }
        return { slot: lockMaterial.slot, accepted }
      }
      if (command === 'library_lock_recover') {
        lockRecoverEffect?.()
        return null
      }
      if (command === 'library_lock_rebind') {
        if (!lockMaterial || params?.expectedSlot !== lockMaterial.slot) throw Error('library-lock-stale')
        const session = params.session as { account: string; fingerprint: string; iat: number; exp: number }
        if (lockMaterial.state !== 'active' || session.account !== lockMaterial.account) throw Error('library-lock-invalid')
        const now = Math.floor(Date.now() / 1000)
        lockMaterial = {
          ...lockMaterial,
          fingerprint: session.fingerprint,
          iat: session.iat,
          highestIat: session.iat,
          exp: offlineGrantExp(now),
          trustedAt: now,
          observedAt: now,
          slot: await nextLockSlot('rebind'),
        }
        return { slot: lockMaterial.slot, accepted: true }
      }
      if (command === 'library_lock_block') {
        if (lockBlockFailure) throw Error('the native block write was refused')
        if (!lockMaterial || params?.expectedSlot !== lockMaterial.slot) throw Error('library-lock-stale')
        const idHash = String(params?.idHash ?? '')
        if (!/^[0-9a-f]{32}$/.test(idHash)) throw Error('library-lock-invalid')
        const before = lockMaterial.blocked ?? []
        let blocked = before
        if (!before.includes('*') && !before.includes(idHash)) {
          blocked = before.length >= 24 ? ['*'] : [...before, idHash].sort()
        }
        const changed = blocked.length !== before.length || blocked.some((entry, index) => entry !== before[index])
        lockMaterial = {
          ...lockMaterial,
          blocked,
          observedAt: Math.max(Math.floor(Date.now() / 1000), lockMaterial.observedAt),
          slot: changed ? await nextLockSlot('block') : lockMaterial.slot,
        }
        return { slot: lockMaterial.slot, accepted: true }
      }
      if (command === 'library_lock_revoke') {
        if (lockRevokeGate) await lockRevokeGate.promise
        if (lockRevokeFailure) throw Error('the native revocation write was refused')
        if (!lockMaterial || params?.expectedSlot !== lockMaterial.slot) throw Error('library-lock-stale')
        if (lockMaterial.state === 'active') {
          lockMaterial = {
            ...lockMaterial,
            state: 'revoked',
            observedAt: Math.floor(Date.now() / 1000),
            slot: await nextLockSlot('revoke'),
          }
        }
        return { slot: lockMaterial.slot, accepted: true }
      }
      // The remaining transitions replicate library_transition.rs faithfully
      // enough for integration: the same refusals in the same order, the same
      // state preservation, and generations that move exactly when the native
      // core moves them. The verifier is write-only across the real IPC too,
      // so the harness tracks it the way the record would.
      if (command === 'library_lock_reactivate') {
        if (!lockMaterial || params?.expectedSlot !== lockMaterial.slot) throw Error('library-lock-stale')
        const session = params.session as { account: string; fingerprint: string; iat: number; exp: number }
        const now = Math.floor(Date.now() / 1000)
        if (lockMaterial.state !== 'revoked' || now < lockMaterial.observedAt) throw Error('library-lock-invalid')
        if (session.account !== lockMaterial.account || session.iat < lockMaterial.highestIat) throw Error('library-lock-invalid')
        lockMaterial = {
          ...lockMaterial,
          state: 'active',
          fingerprint: session.fingerprint,
          iat: session.iat,
          highestIat: session.iat,
          exp: offlineGrantExp(now),
          trustedAt: now,
          observedAt: now,
          slot: await nextLockSlot('reactivate'),
        }
        return { slot: lockMaterial.slot, accepted: true }
      }
      if (command === 'library_lock_rotate_password') {
        if (!lockMaterial || params?.expectedSlot !== lockMaterial.slot) throw Error('library-lock-stale')
        const rotation = params.rotation as {
          session: { account: string; fingerprint: string; iat: number; exp: number }
          candidate: string; verifier: string; digest: string; kdf: typeof lockMaterial.kdf
        }
        const now = Math.floor(Date.now() / 1000)
        if (now < lockMaterial.observedAt || now < lockMaterial.nextAttemptAt) throw Error('library-lock-invalid')
        if (rotation.session.account !== lockMaterial.account || rotation.session.iat < lockMaterial.highestIat) throw Error('library-lock-invalid')
        const accepted = rotation.candidate === lockVerifier
        if (accepted) {
          lockVerifier = rotation.verifier
          lockMaterial = {
            ...lockMaterial,
            fingerprint: rotation.session.fingerprint,
            iat: rotation.session.iat,
            highestIat: rotation.session.iat,
            exp: offlineGrantExp(now),
            trustedAt: now,
            observedAt: now,
            failedAttempts: 0,
            nextAttemptAt: 0,
            kdf: rotation.kdf,
            digest: rotation.digest,
            passwordGeneration: lockMaterial.passwordGeneration + 1,
            snapshotGeneration: lockMaterial.snapshotGeneration + 1,
            slot: await nextLockSlot('rotate'),
          }
        } else {
          lockMaterial = {
            ...lockMaterial,
            failedAttempts: lockMaterial.failedAttempts + 1,
            observedAt: now,
            slot: await nextLockSlot('rotate'),
          }
        }
        return { slot: lockMaterial.slot, accepted }
      }
      if (command === 'library_lock_reset_password') {
        if (!lockMaterial || params?.expectedSlot !== lockMaterial.slot) throw Error('library-lock-stale')
        const reset = params.reset as {
          session: { account: string; fingerprint: string; iat: number; exp: number }
          verifier: string; digest: string; kdf: typeof lockMaterial.kdf
        }
        const now = Math.floor(Date.now() / 1000)
        if (now < lockMaterial.observedAt) throw Error('library-lock-invalid')
        if (reset.session.account !== lockMaterial.account || reset.session.iat < lockMaterial.highestIat) throw Error('library-lock-invalid')
        lockVerifier = reset.verifier
        lockMaterial = {
          ...lockMaterial,
          fingerprint: reset.session.fingerprint,
          iat: reset.session.iat,
          highestIat: reset.session.iat,
          exp: offlineGrantExp(now),
          trustedAt: now,
          observedAt: now,
          failedAttempts: 0,
          nextAttemptAt: 0,
          kdf: reset.kdf,
          digest: reset.digest,
          blocked: undefined,
          passwordGeneration: lockMaterial.passwordGeneration + 1,
          snapshotGeneration: lockMaterial.snapshotGeneration + 1,
          slot: await nextLockSlot('reset'),
        }
        return { slot: lockMaterial.slot, accepted: true }
      }
      if (command === 'library_lock_refresh') {
        if (!lockMaterial || params?.expectedSlot !== lockMaterial.slot) throw Error('library-lock-stale')
        const refresh = params.refresh as {
          session: { account: string; fingerprint: string; iat: number; exp: number }
          candidate: string; digest: string
        }
        const now = Math.floor(Date.now() / 1000)
        if (lockMaterial.state !== 'active' || now < lockMaterial.observedAt || now < lockMaterial.nextAttemptAt) throw Error('library-lock-invalid')
        if (refresh.session.account !== lockMaterial.account || refresh.session.iat < lockMaterial.highestIat) throw Error('library-lock-invalid')
        const accepted = refresh.candidate === lockVerifier
        if (accepted) {
          lockMaterial = {
            ...lockMaterial,
            fingerprint: refresh.session.fingerprint,
            iat: refresh.session.iat,
            highestIat: refresh.session.iat,
            exp: offlineGrantExp(now),
            trustedAt: now,
            observedAt: now,
            failedAttempts: 0,
            nextAttemptAt: 0,
            digest: refresh.digest,
            blocked: undefined,
            snapshotGeneration: lockMaterial.snapshotGeneration + 1,
            slot: await nextLockSlot('refresh'),
          }
        } else {
          lockMaterial = {
            ...lockMaterial,
            failedAttempts: lockMaterial.failedAttempts + 1,
            observedAt: now,
            slot: await nextLockSlot('refresh'),
          }
        }
        return { slot: lockMaterial.slot, accepted }
      }
      if (command === 'read_private_file') {
        // A gate can hold the catalogue read open so a drop can land while
        // the Library is still loading — the queue path's whole point.
        if (String(params?.name) === 'catalogue.json' && catalogueGate) {
          await catalogueGate.promise
        }
        return files[String(params?.name)] ?? null
      }
      if (command === 'write_private_file') {
        files[String(params?.name)] = String(params?.contents)
        return null
      }
      if (command === 'delete_private_file') {
        delete files[String(params?.name)]
        return null
      }
      // `pick_gallery_root` — the folder dialog answers whatever the test staged.
      if (command === 'pick_gallery_root') return pickedFolder
      if (command === 'get_raw_dump_status') return {
        configured: eventsEnabled,
        label: eventsEnabled ? 'Camera Roll' : null,
        isAvailable: eventsEnabled,
        lastIndexedAt: null,
        eventCount: eventsEnabled ? 1 : 0,
      }
      if (command === 'scan_raw_dump_events') return {
        clusters: eventsEnabled ? [{
          id: 'evt_0123456789abcdef0123',
          startDate: Date.UTC(2026, 2, 15, 9),
          endDate: Date.UTC(2026, 2, 15, 11),
          isMultiDay: false,
          coverItemId: 'IMG_0001.jpg',
          itemIds: ['IMG_0001.jpg'],
        }] : [],
        screenshotCount: 0,
        rootPath: null,
      }
      if (command === 'get_event_asset_image') {
        const ids = (params?.ids ?? []) as string[]
        return { items: ids.map((id) => ({
          id,
          url: `file:///Users/home/Pictures/Camera%20Roll/${id}`,
          width: 1024,
          height: 683,
          state: 'ready',
        })) }
      }
      // `plugin:fs|exists` — every saved root is reported mounted.
      if (command === 'plugin:fs|exists') return true
      // `plugin:fs|read_dir` — a virtual directory tree per root.
      if (command === 'plugin:fs|read_dir') return dirs[String(params?.path)] ?? []
      // `plugin:fs|read_file` — bytes; a gate can hold the read open so an
      // upload stays in flight deterministically.
      if (command === 'plugin:fs|read_file') {
        if (readFileGate) {
          await readFileGate.promise
          return new ArrayBuffer(8)
        }
        return new ArrayBuffer(8)
      }
      // The OAuth loopback listener: begin answers a port; finish waits
      // for the browser callback like the native TcpListener — resolving
      // it eagerly would race a bogus redirect through completeProviderConnect.
      if (command === 'oauth_loopback_begin') return 40123
      if (command === 'oauth_loopback_finish') return new Promise(() => {})
      if (command === 'oauth_loopback_cancel') return null
      // The drop grant seam: commit answers the paths it was given (the
      // shell commits every still-pending path it is handed), discard is
      // bookkeeping the assertions read through invokeCalls. A gate can
      // hold the commit open so a second drop lands mid-flight.
      if (command === 'commit_dropped_roots') {
        if (commitRootsGate) await commitRootsGate.promise
        return (args as Record<string, unknown> | undefined)?.paths ?? []
      }
      if (command === 'discard_dropped_roots') return null
      return null
    },
    convertFileSrc: (path: string) => `asset://localhost${path}`,
    transformCallback: (callback?: (payload: unknown) => void) => {
      const id = nextEventCallback++
      if (callback) eventCallbacks.set(id, callback)
      return id
    },
    metadata: { currentWebview: { label: 'main' }, currentWindow: { label: 'main' } },
  }
  // The event plugin's unlisten path reaches past invoke to the plugin
  // internals — a mounted island's cleanups call it on the way down.
  ;(dom as unknown as { __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => void } }).__TAURI_EVENT_PLUGIN_INTERNALS__ = {
    unregisterListener: () => {},
  }
}

const mount = async (signedIn: boolean, providerTokens?: Record<string, unknown>, tier: 'free' | 'pro' = 'pro', extraFiles?: Record<string, string>, withEvents = false): Promise<HTMLElement> => {
  installTauri(signedIn, providerTokens, tier, extraFiles, withEvents)
  // happy-dom's element types are not lib.dom's; the repo's render tests cast at
  // this one boundary so every query below is typed by the DOM library.
  const container = dom.document.createElement('div') as unknown as HTMLElement
  dom.document.body.appendChild(container as unknown as Parameters<typeof dom.document.body.appendChild>[0])
  mounts.mount(<Catalogue apiBase="https://manorama.xyz" />, container)
  await settle()
  return container
}

const byText = (container: HTMLElement, text: string) =>
  [...container.querySelectorAll('button')].find((button) => button.textContent?.trim() === text)

/** An action row's clickable element, found by its visible label. */
const row = (container: HTMLElement, label: string) =>
  [...container.querySelectorAll('.m-actionrow-label')]
    .find((el) => el.textContent === label)
    ?.closest<HTMLElement>('.m-actionrow')

const setInput = (input: HTMLInputElement, value: string) => {
  input.value = value
  input.dispatchEvent(new dom.Event('input', { bubbles: true }) as unknown as Event)
}

/** The shared edit sheet submits on Enter — the real user path. */
const pressEnter = (input: HTMLInputElement) => {
  input.dispatchEvent(new dom.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }) as unknown as KeyboardEvent)
}

/** A button inside the currently open sheet, by visible text. */
const sheetButton = (container: HTMLElement, text: string) =>
  [...container.querySelectorAll<HTMLButtonElement>('.m-sheet button')].find((button) => button.textContent?.trim() === text)

/** An item inside the currently open card ··· sheet, by visible text. */
const menuItem = (container: HTMLElement, text: string) =>
  [...container.querySelectorAll<HTMLElement>('.m-sheet .lib-menu > *')]
    .find((el) => el.textContent?.trim() === text)

/** The publish flow's sheet host — details is a sheet itself now, so a bare
 *  `.m-sheet-host` selector can land on the settings panel instead. */
const shareSheetHost = (container: HTMLElement) =>
  [...container.querySelectorAll<HTMLElement>('.m-sheet-host')]
    .find((host) => host.querySelector('.desktop-share--sheet') !== null)

/** Dispatch a local gallery action from the card's Level0 menu. */
const openCardMenuAction = async (container: HTMLElement, label: string) => {
  container.querySelector<HTMLButtonElement>(`[aria-label="${TITLE} actions"]`)!.click()
  await settle()
  const action = menuItem(container, label)
  expect(action).toBeDefined()
  action!.click()
  await settle()
}

/** Gallery Settings is the final panel, one step from the card menu. */
const openCardDetails = (container: HTMLElement) => openCardMenuAction(container, 'More settings…')

beforeAll(() => {
  dom = new Window({ width: 1280, height: 840, url: 'http://localhost/' })
  previousWindow = globals.window
  previousDocument = globals.document
  previousGetComputedStyle = globals.getComputedStyle
  previousLocalStorage = globals.localStorage
  previousFetch = globals.fetch
  previousHTMLElement = globals.HTMLElement
  previousMutationObserver = globals.MutationObserver
  previousIntersectionObserver = globals.IntersectionObserver
  previousDropboxClientId = process.env.MANORAMA_DESKTOP_DROPBOX_CLIENT_ID
  previousGoogleClientId = process.env.MANORAMA_DESKTOP_GOOGLE_CLIENT_ID
  globals.window = dom
  globals.document = dom.document
  globals.getComputedStyle = dom.getComputedStyle.bind(dom)
  globals.SVGElement = dom.SVGElement
  globals.HTMLElement = dom.HTMLElement
  globals.MutationObserver = dom.MutationObserver
  globals.IntersectionObserver = BenchIntersectionObserver
  // The island reads the shared theme key from bare `localStorage`.
  globals.localStorage = dom.localStorage
  // Provider OAuth client ids make the share sheet's providers "configured",
  // so the flow can be driven to connect/confirm/upload in the harness.
  process.env.MANORAMA_DESKTOP_DROPBOX_CLIENT_ID = 'dropbox-client-id'
  process.env.MANORAMA_DESKTOP_GOOGLE_CLIENT_ID = 'google-client-id'
  // Sync is fire-and-forget at launch: answer it locally instead of reaching
  // the real API.
  globals.fetch = (async (url: string, init?: RequestInit) => {
    const path = String(url)
    const json = (body: unknown) => new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
    if (path.endsWith('/api/galleries/creation-access')) return json({ ok: true })
    if (path.endsWith('/api/account')) {
      const saved = JSON.parse(files['session.json'] ?? '{}')
      return json({ ownerSlug: 'thecontrarian', tier: saved.tier ?? 'pro', trialEndsAt: null, galleryCount: 2, galleryLimit: saved.tier === 'free' ? 9 : 99 })
    }
    // The account's device list: this Mac registered, alone, in slot 0.
    if (path.endsWith('/api/devices')) return json({ devices: [selfDevice] })
    if (init?.method === 'PUT' && /\/api\/devices\/[^/]+$/.test(path)) return json({ device: selfDevice })
    if (init?.method === 'DELETE' && /\/api\/devices\/[^/]+$/.test(path)) return json({ ok: true })
    return json({ galleries: [] })
  }) as unknown as typeof fetch
  globals.requestAnimationFrame = ((callback: FrameRequestCallback) => {
    nextFrameId += 1
    frames.push({ id: nextFrameId, callback })
    return nextFrameId
  }) as unknown as typeof requestAnimationFrame
  globals.cancelAnimationFrame = ((id: number) => {
    frames = frames.filter((frame) => frame.id !== id)
  }) as unknown as typeof cancelAnimationFrame
})

afterAll(() => {
  globals.window = previousWindow
  globals.document = previousDocument
  globals.getComputedStyle = previousGetComputedStyle
  globals.localStorage = previousLocalStorage
  globals.fetch = previousFetch
  globals.HTMLElement = previousHTMLElement
  globals.MutationObserver = previousMutationObserver
  globals.IntersectionObserver = previousIntersectionObserver
  if (previousDropboxClientId === undefined) delete process.env.MANORAMA_DESKTOP_DROPBOX_CLIENT_ID
  else process.env.MANORAMA_DESKTOP_DROPBOX_CLIENT_ID = previousDropboxClientId
  if (previousGoogleClientId === undefined) delete process.env.MANORAMA_DESKTOP_GOOGLE_CLIENT_ID
  else process.env.MANORAMA_DESKTOP_GOOGLE_CLIENT_ID = previousGoogleClientId
  // SVGElement and the rAF pair stay installed: hono keeps its namespace
  // context once an <svg> has rendered, and clearing the DOM does not run
  // effect cleanup, so a later post-effect pass would call the bare globals.
})

beforeEach(() => {
  frames = []
  sessionToken = 'token'
  lockMaterial = null
  lockInventory = null
  lockVerifier = null
  lockMaterialError = null
  lockRecoverEffect = null
  migrationPending = 0
  migrationRefusalAt = -1
  migrationFailureAt = -1
  lockRevokeGate?.reject(new Error('test teardown'))
  lockRevokeGate = null
  lockRevokeFailure = false
  lockBlockFailure = false
  lockRevision = 0
  readFileGate?.reject(new Error('test teardown'))
  readFileGate = null
  catalogueGate?.reject(new Error('test teardown'))
  catalogueGate = null
  commitRootsGate?.reject(new Error('test teardown'))
  commitRootsGate = null
  dom.localStorage.clear()
  dom.document.documentElement.className = ''
  mounts.unmountAll()
  dom.document.body.innerHTML = ''
  dom.window.history.replaceState(null, '', 'http://localhost/')
})

afterEach(() => {
  releaseAllOverlays()
  lockRevokeGate?.reject(new Error('test teardown'))
  lockRevokeGate = null
  readFileGate?.reject(new Error('test teardown'))
  readFileGate = null
  catalogueGate?.reject(new Error('test teardown'))
  catalogueGate = null
  commitRootsGate?.reject(new Error('test teardown'))
  commitRootsGate = null
  mounts.unmountAll()
  dom.document.body.innerHTML = ''
})

describe('desktop catalogue workbench', () => {
  test('renders the shared admin layout, account pane closed', async () => {
    const container = await mount(true)

    expect(container.querySelector('.admin-page.admin-page--selector')).not.toBeNull()
    expect(container.querySelector('.desktop-catalogue')).not.toBeNull()
    expect(container.querySelector('.desktop-shell')).toBeNull()

    // The web Library's anatomy: the shared mark heads the left rail, then
    // a Library + actions row, with the cards scrolling beside.
    const galleries = container.querySelector('#galleries-heading')
    expect(galleries?.textContent).toBe('Library')
    expect(container.querySelector('.admin-brand-mark')?.getAttribute('src')).toBe('/manorama-merged-logo.png')
    const addButton = byText(container, '+ Add Gallery')
    expect(addButton).toBeDefined()
    const html = container.innerHTML
    expect(html.indexOf('admin-rail')).toBeLessThan(html.indexOf('galleries-heading'))
    expect(html.indexOf('admin-library-heading')).toBeLessThan(html.indexOf('lib-compact-grid'))

    // The gear in the rail's heading opens the shared Settings surface —
    // the old slide-in account drawer is gone, replaced by the web's groups.
    const tab = container.querySelector<HTMLButtonElement>('button[aria-label="Settings"]')
    expect(tab?.getAttribute('aria-label')).toBe('Settings')
    expect(container.querySelector('#admin-account-drawer')).toBeNull()
    expect(container.querySelector('.web-settings')).toBeNull()
  })

  test('the vault meter owns one poller and releases it when the Library unmounts', async () => {
    const start = dom.setInterval
    const stop = dom.clearInterval
    const live = new Set<ReturnType<typeof start>>()
    dom.setInterval = (callback, delay, ...args) => {
      const timer = start.call(dom, callback, delay, ...args)
      if (delay === 2500) live.add(timer)
      return timer
    }
    dom.clearInterval = (timer) => {
      live.delete(timer)
      stop.call(dom, timer)
    }
    try {
      await mount(true)
      expect(live.size).toBe(1)
      mounts.unmountAll()
      await settle()
      expect(live.size).toBe(0)
    } finally {
      dom.setInterval = start
      dom.clearInterval = stop
      for (const timer of live) dom.clearInterval(timer)
    }
  })

  test('the unlimited Vault preference survives a change from Visionary to Free', async () => {
    const { desktopVault } = await import('../lib/vault')
    const { desktopVaultPersistence } = await import('../lib/offline-gallery')
    const { resolveVaultCap, saveVaultCapPreference, VAULT_CAP_PREFERENCE_KEY } = await import('../../native/lib/vault-settings')
    const previousCap = desktopVault.cap
    const start = dom.setInterval
    const get = desktopVaultPersistence.get
    const gate = deferred()
    let poll: (() => void) | undefined
    let held = false
    dom.setInterval = (callback, delay, ...args) => {
      if (delay === 2500) poll = () => callback(...args)
      return start.call(dom, callback, delay, ...args)
    }
    try {
      await saveVaultCapPreference(null, desktopVaultPersistence)
      await mount(true, undefined, 'pro')
      expect(desktopVault.cap).toBeNull()
      // Only intercept the meter's next tick, not the separate tier effect.
      desktopVaultPersistence.get = async (key) => {
        const value = get(key)
        if (key === VAULT_CAP_PREFERENCE_KEY) {
          held = true
          await gate.promise
        }
        return value
      }
      poll!()
      desktopVaultPersistence.get = get
      expect(held).toBe(true)
      mounts.unmountAll()
      await mount(true, undefined, 'free')
      const freeCap = resolveVaultCap(null)
      expect(desktopVault.cap).toBe(freeCap)
      gate.resolve()
      await settle()
      expect(desktopVault.cap).toBe(freeCap)
    } finally {
      desktopVaultPersistence.get = get
      dom.setInterval = start
      mounts.unmountAll()
      gate.resolve()
      await settle()
      desktopVault.setCap(previousCap)
    }
  })

  test('the rail carries a live vault tracker — figures and meter', async () => {
    const container = await mount(true)

    const tracker = container.querySelector('.lib-vault-tracker')
    expect(tracker).not.toBeNull()
    // The IPC stub has no vault files, so the honest figure is an empty
    // vault measured against the default cap it actually enforces.
    const figures = tracker!.querySelector('.lib-vault-tracker-figures')
    expect(figures?.textContent).toBe('0 B of 256.0 MiB')
    const meter = tracker!.querySelector('[role="meter"]')
    expect(meter?.getAttribute('aria-valuenow')).toBe('0')
    expect(meter?.getAttribute('aria-valuemax')).toBe(String(256 * 1024 * 1024))
    expect(meter?.getAttribute('aria-valuetext')).toBe('0 B of 256.0 MiB')
    // It is rail furniture: it must sit inside the rail, not the card column.
    expect(container.querySelector('.admin-rail .lib-vault-tracker')).not.toBeNull()
    const html = container.innerHTML
    expect(html.indexOf('lib-vault-tracker')).toBeLessThan(html.indexOf('admin-copyright'))
  })

  test('the theme action flips the shared class and key', async () => {
    const container = await mount(true)
    expect(dom.document.documentElement.classList.contains('light')).toBe(false)

    container.querySelector<HTMLButtonElement>('button[aria-label="Settings"]')!.click()
    await settle()
    // Theme lives in the Settings surface's Segmented, same as the web.
    const light = [...container.querySelectorAll<HTMLElement>('[role="radio"]')]
      .find((el) => el.textContent === 'Light')!
    expect(light).not.toBeUndefined()
    light.click()
    await settle()

    expect(dom.document.documentElement.classList.contains('light')).toBe(true)
    expect(dom.localStorage.getItem('manorama:theme')).toBe('light')
    expect(light.getAttribute('aria-checked')).toBe('true')

    const dark = [...container.querySelectorAll<HTMLElement>('[role="radio"]')]
      .find((el) => el.textContent === 'Dark')!
    dark.click()
    await settle()
    expect(dom.document.documentElement.classList.contains('light')).toBe(false)
    expect(dom.localStorage.getItem('manorama:theme')).toBe('dark')
  })

  test('a stored light choice is applied at launch', async () => {
    dom.localStorage.setItem('manorama:theme', 'light')
    await mount(true)
    expect(dom.document.documentElement.classList.contains('light')).toBe(true)
  })

  test('the sign-in surface always launches dark, even with a stored light choice', async () => {
    dom.localStorage.setItem('manorama:theme', 'light')
    await mount(false)
    expect(dom.document.documentElement.classList.contains('light')).toBe(false)
    expect(dom.localStorage.getItem('manorama:theme')).toBe('light')
  })

  test('a gallery card shows one Details action, thumbnails, and no local paths', async () => {
    const container = await mount(true)
    const card = container.querySelector<HTMLElement>(`[data-gallery-card="${GALLERY_ID}"]`)!
    expect(card.getAttribute('data-availability')).toBe('available')
    expect(card.querySelector('.lib-card-title')?.textContent).toBe(TITLE)
    expect(card.querySelector('.lib-card-sub')?.textContent).toBe('2 photographs · Mac')

    // The sub-line names the source kind only — the root path never renders as
    // metadata (the thumbnail src is the asset protocol referencing originals
    // in place, which is separate and intended).
    expect(card.querySelector('.lib-card-sub')?.textContent).toContain('Mac')
    expect(card.textContent).not.toContain(ROOT_PATH)

    // Unpinned, the local card is the compact cover form — the same shape
    // an account gallery collapses to in "Cloud galleries". The cover is the
    // first visible original, referenced in place through the asset
    // protocol: no copy, no derivative, no thumbnail.
    const cover = card.querySelector<HTMLElement>('.lib-compact-cover')!
    expect(cover.tagName).toBe('A')
    expect(cover.getAttribute('aria-label')).toBe(`${TITLE} cover`)
    expect(cover.querySelector('img')?.getAttribute('src')).toBe(`asset://localhost${record.items[0].path}`)

    // The ··· menu replaces the four v1 icon verbs; Details sits behind it.
    expect(card.querySelector(`[aria-label="${TITLE} actions"]`)).not.toBeNull()
    for (const name of [`View ${TITLE}`, `Rescan ${TITLE}`, `Share ${TITLE}`, `Remove ${TITLE}`]) {
      expect(card.querySelector(`[aria-label="${name}"]`)).toBeNull()
    }
    expect(card.querySelector('.desktop-share-host')).toBeNull()
  })

  test('lists account cloud galleries ahead of the local folders', async () => {
    const defaultFetch = globals.fetch
    globals.fetch = (async (url: string) => {
      const path = String(url)
      if (path.endsWith('/api/device-galleries')) {
        return new Response(JSON.stringify({ galleries: [] }), { status: 200 })
      }
      // The stored session says 'thecontrarian'; the account row says the
      // owner renamed to 'fresh-name'. Open must use the fresh slug.
      if (path.endsWith('/api/account')) {
        return new Response(JSON.stringify({ ownerSlug: 'fresh-name' }), { status: 200 })
      }
      if (path.endsWith('/api/galleries')) {
        return new Response(JSON.stringify({
          galleries: [{
            slug: 'kashmir',
            title: 'kashmir, in winter',
            caption: '',
            date: '',
            imageCount: 1,
            sourceUrl: 'https://www.dropbox.com/scl/fo/x',
            createdAt: '2026-10-01T00:00:00.000Z',
            readOnly: false,
            images: [
              { id: 'a', ref: undefined, filename: 'a.jpg', src: '/img/a.jpg', width: 4000, height: 3000, alt: '', placeholder: '', variants: [{ src: '/img/a-sm.jpg', width: 400, format: 'image/jpeg' }] },
            ],
          }],
        }), { status: 200 })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    }) as unknown as typeof fetch
    try {
      const container = await mount(true)
      // Section order is Pinned → Local galleries → Cloud galleries; the
      // account card lands in Cloud galleries after the local cards. The
      // collapsible headers lead with a chevron glyph — strip it before
      // matching on the title text.
      const headings = [...container.querySelectorAll<HTMLElement>('.lib-section-title')].map((el) => (el.textContent ?? '').replace(/^[▸▾]/, ''))
      const localHeading = headings.findIndex((text) => text.startsWith('Local galleries'))
      const cloudHeading = headings.findIndex((text) => text.startsWith('Cloud galleries'))
      expect(localHeading).toBeGreaterThanOrEqual(0)
      expect(localHeading).toBeLessThan(cloudHeading)
      const localSection = container.querySelector<HTMLElement>('[aria-labelledby="local-galleries-title"]')!
      const accountSection = container.querySelector<HTMLElement>('[aria-labelledby="lib-compact-title"]')!
      expect(localSection).not.toBeNull()
      expect(accountSection).not.toBeNull()
      expect(localSection.textContent).toContain(TITLE)
      expect(accountSection.querySelector('.lib-compact-card .lib-card-title')?.textContent).toBe('kashmir, in winter')

      const card = accountSection.querySelector<HTMLElement>('.lib-compact-card')!
      expect(card.querySelector('.lib-card-sub')?.textContent).toBe('1 photograph from Dropbox')
      // The preview is painted from the provider once, vaulted under a
      // `cover:` entry, and the cell re-acquires the same bytes locally —
      // the img settles on the vault object URL, not the remote one.
      const localCover = await waitFor(() => {
        const src = accountSection.querySelector('.lib-compact-card img')?.getAttribute('src')
        return src?.startsWith('blob:') ? src : undefined
      })
      expect(localCover).toMatch(/^blob:/)
      const coverEntries = [...vaultFiles.keys()].filter((path) => vaultFilePathIdentity(path).entryId === 'cover:a')
      expect(coverEntries.length).toBe(1)
      // Common actions live directly in the card menu; source and removal
      // stay in the final Gallery Settings panel.
      card.querySelector<HTMLButtonElement>(`[aria-label="kashmir, in winter actions"]`)!.click()
      await settle()
      expect([...container.querySelectorAll('.lib-menu button')].map((button) => button.textContent?.trim())).toEqual([
        'Pin gallery',
        'Hide this gallery',
        'Copy link',
        'Reorder photos',
        'Refresh gallery',
        'Post to X',
        'More settings…',
      ])
      for (const item of ['Reorder photographs', 'View source', 'Refresh gallery contents', 'Remove gallery', 'Open']) {
        expect(menuItem(container, item)).toBeUndefined()
      }

      // The card itself opens — the manifest fetch fails in this mock, so the
      // fallback hands the renamed owner's URL to the system browser.
      card.querySelector<HTMLElement>('.lib-card-title')!.click()
      await settle()
      const opener = invokeCalls.find((call) => call.command === 'plugin:opener|open_url')
      expect(opener?.args?.url).toBe('https://manorama.xyz/fresh-name/kashmir')
    } finally {
      globals.fetch = defaultFetch
    }
  })

  test('an encrypted cover paints its vaulted cover entry — no materialize, no remote', async () => {
    const defaultFetch = globals.fetch
    globals.fetch = (async (url: string) => {
      const path = String(url)
      if (path.endsWith('/api/device-galleries')) return new Response(JSON.stringify({ galleries: [] }), { status: 200 })
      if (path.endsWith('/api/account')) return new Response(JSON.stringify({ ownerSlug: 'thecontrarian' }), { status: 200 })
      if (path.endsWith('/api/galleries')) {
        return new Response(JSON.stringify({
          galleries: [{
            slug: 'nagaland',
            title: 'welcome to naglund',
            caption: '',
            date: '',
            imageCount: 1,
            sourceUrl: 'https://mega.nz/folder/x',
            createdAt: '2026-10-01T00:00:00.000Z',
            readOnly: false,
            images: [
              // A MEGA-style manifest item: rendition URLs are dead by
              // design; the media refs are the only route to bytes.
              { id: 'mega-node1', ref: undefined, filename: 'IMG_001.jpg', src: '', width: 4000, height: 3000, alt: '', placeholder: '', media: { kind: 'encrypted', provider: 'mega', sourceKind: 'folder', sourceId: 'folder-x', nodeId: 'node-1' }, variants: [{ src: '', width: 400, format: 'image/jpeg', media: { kind: 'encrypted', provider: 'mega', sourceKind: 'folder', sourceId: 'folder-x', nodeId: 'node-1', previewId: 'prev-1' } }] },
            ],
          }],
        }), { status: 200 })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    }) as unknown as typeof fetch
    try {
      installTauri(true)
      // A previous session vaulted the rendition it already paid to decrypt
      // — the seed runs the same encrypted write path the cell itself uses.
      const vaultGalleryId = await offlineGalleryId({ owner: 'thecontrarian', slug: 'nagaland' })
      await desktopOfflineStore.ensureCoverBytes?.({
        galleryId: vaultGalleryId,
        entryId: coverEntryId('mega-node1'),
        mimeType: 'image/jpeg',
        itemId: 'mega-node1',
        // The write carries the same source stamp the resolving path writes
        // — an un-stamped cover entry reads as stale and never paints.
        identity: coverSourceIdentity({ media: { kind: 'encrypted', provider: 'mega', sourceKind: 'folder', sourceId: 'folder-x', nodeId: 'node-1' } }),
        load: async () => new TextEncoder().encode('jpeg bytes'),
      })
      const container = dom.document.createElement('div') as unknown as HTMLElement
      dom.document.body.appendChild(container as unknown as Parameters<typeof dom.document.body.appendChild>[0])
      mounts.mount(<Catalogue apiBase="https://manorama.xyz" />, container)
      await settle()
      const card = container.querySelector<HTMLElement>('.lib-compact-card[data-gallery-card="nagaland"]')!
      await settle()
      // The probe hits the cover entry and the img paints vault bytes. Before
      // the fix, media-carrying cells skipped the vault probe entirely: the
      // only route was a materialize that needs the gallery key — which this
      // bench deliberately does not hold — so the cover could never appear.
      expect(card.querySelector('img')?.getAttribute('src')).toMatch(/^blob:/)
      expect(invokeLog.filter((command) => command.startsWith('plugin:http'))).toEqual([])
    } finally {
      globals.fetch = defaultFetch
    }
  })

  test('section labels count the whole category — hidden galleries included', async () => {
    const hiddenRecord = { ...record, id: 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff', title: 'secret album', hiddenAt: '2026-11-01T00:00:00.000Z' }
    const defaultFetch = globals.fetch
    globals.fetch = (async (url: string) => {
      const path = String(url)
      if (path.endsWith('/api/device-galleries')) return new Response(JSON.stringify({ galleries: [] }), { status: 200 })
      if (path.endsWith('/api/account')) return new Response(JSON.stringify({ ownerSlug: 'thecontrarian' }), { status: 200 })
      if (path.endsWith('/api/galleries')) {
        return new Response(JSON.stringify({
          galleries: [
            { slug: 'kashmir', title: 'kashmir, in winter', caption: '', date: '', imageCount: 1, sourceUrl: 'https://www.dropbox.com/scl/fo/x', createdAt: '2026-10-01T00:00:00.000Z', readOnly: false, hiddenAt: null, images: [{ id: 'a', ref: undefined, filename: 'a.jpg', src: '/img/a.jpg', width: 4000, height: 3000, alt: '', placeholder: '', variants: [{ src: '/img/a-sm.jpg', width: 400, format: 'image/jpeg' }] }] },
            { slug: 'meadow', title: 'meadow, kept quiet', caption: '', date: '', imageCount: 1, sourceUrl: 'https://www.dropbox.com/scl/fo/y', createdAt: '2026-10-01T00:00:00.000Z', readOnly: false, hiddenAt: '2026-11-05T00:00:00.000Z', images: [{ id: 'b', ref: undefined, filename: 'b.jpg', src: '/img/b.jpg', width: 4000, height: 3000, alt: '', placeholder: '', variants: [{ src: '/img/b-sm.jpg', width: 400, format: 'image/jpeg' }] }] },
          ],
        }), { status: 200 })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    }) as unknown as typeof fetch
    try {
      const container = await mount(true, undefined, 'pro', {
        'catalogue.json': JSON.stringify({ version: 1, deviceId: DEVICE_ID, deviceLabel: 'This Mac', galleries: [record, hiddenRecord] }),
      })
      // The rail's "hosting N" line counts the category; the section label
      // now reads the same number — the grid alone shows only what is not
      // parked under Hidden galleries.
      const localSection = container.querySelector<HTMLElement>('[aria-labelledby="local-galleries-title"]')!
      expect(localSection.querySelector('.lib-hidden-count')?.textContent).toBe('(2)')
      expect(localSection.textContent).toContain('1 shown here · 1 in Hidden galleries')
      expect(localSection.querySelectorAll('[data-gallery-card]')).toHaveLength(1)
      const cloudSection = container.querySelector<HTMLElement>('[aria-labelledby="lib-compact-title"]')!
      expect(cloudSection.querySelector('.lib-hidden-count')?.textContent).toBe('(2)')
      expect(cloudSection.textContent).toContain('1 shown here · 1 in Hidden galleries')
      expect(cloudSection.querySelectorAll('[data-gallery-card]')).toHaveLength(1)
      expect(container.querySelector('.lib-hidden-section .lib-hidden-count')?.textContent).toBe('(2)')
    } finally {
      globals.fetch = defaultFetch
    }
  })

  test('a failed device feed still shows the cloud galleries', async () => {
    const defaultFetch = globals.fetch
    globals.fetch = (async (url: string) => {
      const path = String(url)
      if (path.endsWith('/api/device-galleries')) return new Response('down', { status: 500 })
      if (path.endsWith('/api/account')) return new Response(JSON.stringify({ ownerSlug: 'thecontrarian' }), { status: 200 })
      if (path.endsWith('/api/galleries')) {
        return new Response(JSON.stringify({
          galleries: [{
            slug: 'kashmir', title: 'kashmir, in winter', caption: '', date: '',
            imageCount: 1, sourceUrl: 'https://www.dropbox.com/scl/fo/x',
            createdAt: '2026-10-01T00:00:00.000Z', readOnly: false, images: [],
          }],
        }), { status: 200 })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    }) as unknown as typeof fetch
    try {
      const container = await mount(true)
      const titles = [...container.querySelectorAll('.lib-card-title')].map((el) => el.textContent)
      // The device feed died; the account read survived it.
      expect(titles).toContain('kashmir, in winter')
      expect(container.querySelector('.desktop-toast-stack .admin-toast')?.textContent).toContain('could not be loaded')
    } finally {
      globals.fetch = defaultFetch
    }
  })

  test('cloud galleries render while the device feed is still in flight', async () => {
    const defaultFetch = globals.fetch
    globals.fetch = (async (url: string) => {
      const path = String(url)
      // The device feed hangs forever — the cloud card must not wait on it.
      if (path.endsWith('/api/device-galleries')) return new Promise<Response>(() => {})
      if (path.endsWith('/api/account')) return new Response(JSON.stringify({ ownerSlug: 'thecontrarian' }), { status: 200 })
      if (path.endsWith('/api/galleries')) {
        return new Response(JSON.stringify({
          galleries: [{
            slug: 'kashmir', title: 'kashmir, in winter', caption: '', date: '',
            imageCount: 1, sourceUrl: 'https://www.dropbox.com/scl/fo/x',
            createdAt: '2026-10-01T00:00:00.000Z', readOnly: false, images: [],
          }],
        }), { status: 200 })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    }) as unknown as typeof fetch
    try {
      const container = await mount(true)
      const titles = [...container.querySelectorAll('.lib-card-title')].map((el) => el.textContent)
      expect(titles).toContain('kashmir, in winter')
      expect(container.querySelector('.desktop-toast-stack .admin-toast')).toBeNull()
    } finally {
      globals.fetch = defaultFetch
    }
  })

  test('a failed slug refresh warns and falls back to the saved slug', async () => {
    const defaultFetch = globals.fetch
    let accountReads = 0
    globals.fetch = (async (url: string) => {
      const path = String(url)
      if (path.endsWith('/api/account')) {
        accountReads += 1
        if (accountReads > 1) return new Response('down', { status: 500 })
        return new Response(JSON.stringify({ ownerSlug: 'thecontrarian' }), { status: 200 })
      }
      if (path.endsWith('/api/galleries')) {
        return new Response(JSON.stringify({
          galleries: [{
            slug: 'kashmir', title: 'kashmir, in winter', caption: '', date: '',
            imageCount: 1, sourceUrl: 'https://www.dropbox.com/scl/fo/x',
            createdAt: '2026-10-01T00:00:00.000Z', readOnly: false, images: [],
          }],
        }), { status: 200 })
      }
      return new Response(JSON.stringify({ galleries: [] }), { status: 200 })
    }) as unknown as typeof fetch
    try {
      const container = await mount(true)
      const notes = [...container.querySelectorAll('.desktop-toast-stack .admin-toast')].map((el) => el.textContent)
      expect(notes.some((text) => text?.includes('older account address'))).toBe(true)

      // The card itself opens — the manifest fetch fails in this mock, so the
      // fallback hands the stored session slug's URL to the system browser.
      const title = [...container.querySelectorAll<HTMLElement>('.lib-card-title')]
        .find((el) => el.textContent === 'kashmir, in winter')!
      title.click()
      await settle()
      const opener = invokeCalls.find((call) => call.command === 'plugin:opener|open_url')
      expect(opener?.args?.url).toBe('https://manorama.xyz/thecontrarian/kashmir')
    } finally {
      globals.fetch = defaultFetch
    }
  })

  for (const action of ['sync', 'settings', 'add']) test(`without a connection the password opens the saved Library, and ${action} works once it returns`, async () => {
    sessionToken = validSessionToken()
    const password = 'correct library password'
    const now = Math.floor(Date.now() / 1000)
    const sealed = await sealSnapshot(password, {
      account: 'account',
      device: DEVICE_ID,
      origin: 'https://manorama.xyz',
      passwordGeneration: 1,
      snapshotGeneration: 1,
    }, snapshotPayload([]))
    lockMaterial = await activeLockMaterial({ digest: sealed.digest, kdf: sealed.spec, exp: now + 3600 })
    lockVerifier = sealed.verifier
    const defaultFetch = globals.fetch
    const calls: string[] = []
    let down = true
    globals.fetch = (async (url: string, init?: RequestInit) => {
      const path = String(url)
      calls.push(path)
      if (down && path.endsWith('/api/account')) throw new TypeError('offline')
      if (path.endsWith('/api/account')) return new Response(JSON.stringify({ ownerSlug: 'thecontrarian' }), { status: 200 })
      return (defaultFetch as typeof fetch)(url, init)
    }) as unknown as typeof fetch
    try {
      const container = await mount(true, undefined, 'pro', {
        'offline-library.json': sealed.envelope,
        'library-prefs.json': JSON.stringify({ version: 2, hidden: [], lockRequired: true }),
      })
      expect(container.querySelector('.library-lock-panel h1 img')?.getAttribute('alt')).toBe('manorama')
      expect(calls.some((path) => path.endsWith('/api/account'))).toBe(false)
      expect(dom.document.activeElement).toBe(container.querySelector('#library-password'))

      setInput(container.querySelector<HTMLInputElement>('#library-password')!, password)
      await settle()
      const lockForm = container.querySelector('form.library-lock-form')!
      lockForm.dispatchEvent(new dom.Event('submit', { bubbles: true, cancelable: true }) as unknown as Event)
      expect(await waitFor(() => container.querySelector('.offline-library-shell'))).not.toBeNull()
      expect(container.querySelector('[data-admin-ready]')).toBeNull()
      expect(container.querySelector('.admin-rail')).not.toBeNull()
      container.querySelector<HTMLButtonElement>('.lib-quiet-toggle')!.click()
      await settle()
      expect(container.querySelector('.gallery-list.lib-quiet')).not.toBeNull()
      calls.length = 0
      down = false

      if (action === 'sync') byText(container, 'Sync Library')!.click()
      else container.querySelector<HTMLButtonElement>(action === 'settings' ? '.admin-settings-pill' : '.admin-add-pill')!.click()
      expect(await waitFor(() => calls.some((path) => path.endsWith('/api/account')))).toBe(true)
      expect(await waitFor(() => container.querySelector('[data-admin-ready]'))).not.toBeNull()
      if (action === 'settings') expect(await waitFor(() => row(container, 'Offline viewing'))).toBeTruthy()
      if (action === 'add') expect(await waitFor(() => container.textContent?.includes('A folder on this Mac'))).toBe(true)
      if (action === 'sync') {
        expect(container.querySelector('.gallery-list.lib-quiet')).not.toBeNull()
        const before = files['session.json']
        expect(before).toBeDefined()
        byText(container, 'Lock Library')!.click()
        expect(await waitFor(() => container.querySelector('#library-password'))).toBeTruthy()
        await settle()
        expect(container.querySelector('.library-account-host, [data-gallery-card], .admin-rail')).toBeNull()
        expect(container.querySelector('[data-admin-ready]')).toBeNull()
        expect(invokeCalls.filter(call => call.command === 'library_online').map(call => call.args?.online)).toEqual([true, false])
        expect(invokeCalls.some(call => call.command === 'library_lock_revoke')).toBe(false)
        expect(files['session.json']).toBe(before)
        expect(lockMaterial?.state).toBe('active')
      }
    } finally {
      globals.fetch = defaultFetch
    }
  })

  test('an unlocked cloud row opens through the scoped vault viewer without further network use', async () => {
    sessionToken = validSessionToken()
    installTauri(true)
    const owner = 'thecontrarian'
    const slug = 'saved-album'
    const stableId = 'cloud-gallery-stable-id'
    const sourceUrl = 'https://www.dropbox.com/scl/fo/verified-source'
    const association = { id: stableId, sourceUrl }
    const still = (id: string) => ({
      id, filename: `${id}.jpg`, src: `https://media.example/${id}.jpg`,
      width: 4000, height: 3000, alt: id, c2pa: false,
      placeholder: 'data:image/svg+xml,%3Csvg/%3E',
    })
    // The server manifest deliberately carries no immutable id. The lease's
    // identity must come from the verified association after the digest proof.
    const manifest = { slug, title: 'Saved Album', caption: '', date: '', images: [still('img-1')] }
    const settings = {
      title: 'Saved Album', caption: '', date: '', curtainKicker: '', curtainPrompt: '',
      defaultMode: 'strip', defaultShowCaptions: false, defaultShowArrows: true,
      imageCaptions: {}, imageAlts: {},
    }
    const { desktopVault } = await import('../lib/vault')
    const vaultGalleryId = await offlineGalleryId({ owner, slug })
    await desktopVault.write(vaultGalleryId, 'thumb:img-1', new Uint8Array(64).fill(7))
    await desktopVault.write(vaultGalleryId, 'offline-gallery:metadata:v1', new TextEncoder().encode(JSON.stringify({
      version: 1,
      owner,
      slug,
      manifest,
      settings,
      images: [{ id: 'img-1', entryId: 'thumb:img-1', mimeType: 'image/jpeg' }],
      association,
    })))
    const sourceDigest = await offlineSourceDigest(manifest, association)
    if (!sourceDigest) throw Error('fixture digest missing')

    const password = 'correct library password'
    const row = {
      account: 'account',
      hidden: false,
      id: stableId,
      kind: 'cloud' as const,
      owner,
      slug,
      sourceDigest,
      title: 'Saved Album',
    }
    const sealed = await sealSnapshot(password, {
      account: 'account',
      device: DEVICE_ID,
      origin: 'https://manorama.xyz',
      passwordGeneration: 1,
      snapshotGeneration: 1,
    }, snapshotPayload([row]))
    lockMaterial = await activeLockMaterial({ digest: sealed.digest, kdf: sealed.spec })
    lockVerifier = sealed.verifier
    files['offline-library.json'] = sealed.envelope

    let blobUrls = 0
    const priorCreateObjectURL = URL.createObjectURL
    URL.createObjectURL = ((...args: Parameters<typeof URL.createObjectURL>) => {
      blobUrls += 1
      return priorCreateObjectURL ? priorCreateObjectURL(...args) : `blob:vault-${blobUrls}`
    }) as typeof URL.createObjectURL
    if (typeof URL.revokeObjectURL !== 'function') URL.revokeObjectURL = () => {}

    const defaultFetch = globals.fetch
    const calls: string[] = []
    globals.fetch = severed(calls)
    try {
      const container = dom.document.createElement('div') as unknown as HTMLElement
      dom.document.body.appendChild(container as unknown as Parameters<typeof dom.document.body.appendChild>[0])
      mounts.mount(<Catalogue apiBase="https://manorama.xyz" />, container)
      await settle()
      setInput(container.querySelector<HTMLInputElement>('#library-password')!, password)
      await settle()
      container.querySelector('form.library-lock-form')!.dispatchEvent(new dom.Event('submit', { bubbles: true, cancelable: true }) as unknown as Event)
      expect(await waitFor(() => container.querySelector<HTMLButtonElement>('[data-offline-row="cloud-gallery-stable-id"]'))).not.toBeNull()
      expect(calls).toEqual([ACCOUNT_URL])

      container.querySelector<HTMLButtonElement>('[data-offline-row="cloud-gallery-stable-id"]')!.click()
      expect(await waitFor(() => container.querySelector('.viewer-stage'))).not.toBeNull()
      expect(container.querySelector('.gallery-shell')).not.toBeNull()
      expect(container.querySelector('[data-settings-role]')).toBeNull()
      // Sync Library and Lock Library belong only on the Library.
      expect(container.textContent).not.toContain('Offline')
      for (const label of ['Sync Library', 'Lock Library']) {
        expect(container.textContent).not.toContain(label)
      }
      expect(calls).toEqual([ACCOUNT_URL])
    } finally {
      globals.fetch = defaultFetch
      URL.createObjectURL = priorCreateObjectURL
    }
  })

  test('a hidden row reveals on expansion inside the unlocked offline Library', async () => {
    sessionToken = validSessionToken()
    installTauri(true)
    const owner = 'thecontrarian'
    const associationFor = (id: string, sourceUrl: string) => ({ id, sourceUrl })
    const still = (id: string) => ({
      id, filename: `${id}.jpg`, src: `https://media.example/${id}.jpg`,
      width: 4000, height: 3000, alt: id, c2pa: false,
      placeholder: 'data:image/svg+xml,%3Csvg/%3E',
    })
    const settingsFor = (title: string) => ({
      title, caption: '', date: '', curtainKicker: '', curtainPrompt: '',
      defaultMode: 'strip', defaultShowCaptions: false, defaultShowArrows: true,
      imageCaptions: {}, imageAlts: {},
    })
    const writeCopy = async (stableId: string, slug: string, title: string, frame: string) => {
      const manifest = { slug, title, caption: '', date: '', images: [still(frame)] }
      const association = associationFor(stableId, `https://www.dropbox.com/scl/fo/${stableId}`)
      const { desktopVault } = await import('../lib/vault')
      const vaultGalleryId = await offlineGalleryId({ owner, slug })
      await desktopVault.write(vaultGalleryId, `thumb:${frame}`, new Uint8Array(64).fill(7))
      await desktopVault.write(vaultGalleryId, 'offline-gallery:metadata:v1', new TextEncoder().encode(JSON.stringify({
        version: 1,
        owner,
        slug,
        manifest,
        settings: settingsFor(title),
        images: [{ id: frame, entryId: `thumb:${frame}`, mimeType: 'image/jpeg' }],
        association,
      })))
      const sourceDigest = await offlineSourceDigest(manifest, association)
      if (!sourceDigest) throw Error('fixture digest missing')
      return sourceDigest
    }
    const visibleDigest = await writeCopy('visible-stable-id', 'visible-album', 'Visible Album', 'img-visible')
    const hiddenDigest = await writeCopy('hidden-stable-id', 'hidden-album', 'Hidden Album', 'img-hidden')

    const password = 'correct library password'
    const rows = [
      {
        account: 'account', hidden: false, id: 'visible-stable-id', kind: 'cloud' as const,
        owner, slug: 'visible-album', sourceDigest: visibleDigest, title: 'Visible Album',
      },
      {
        account: 'account', hidden: true, id: 'hidden-stable-id', kind: 'cloud' as const,
        owner, slug: 'hidden-album', sourceDigest: hiddenDigest, title: 'Hidden Album',
      },
    ]
    const sealed = await sealSnapshot(password, {
      account: 'account',
      device: DEVICE_ID,
      origin: 'https://manorama.xyz',
      passwordGeneration: 1,
      snapshotGeneration: 1,
    }, snapshotPayload(rows))
    lockMaterial = await activeLockMaterial({ digest: sealed.digest, kdf: sealed.spec })
    lockVerifier = sealed.verifier
    files['offline-library.json'] = sealed.envelope

    const defaultFetch = globals.fetch
    const calls: string[] = []
    globals.fetch = severed(calls)
    try {
      const container = dom.document.createElement('div') as unknown as HTMLElement
      dom.document.body.appendChild(container as unknown as Parameters<typeof dom.document.body.appendChild>[0])
      mounts.mount(<Catalogue apiBase="https://manorama.xyz" />, container)
      await settle()
      setInput(container.querySelector<HTMLInputElement>('#library-password')!, password)
      await settle()
      container.querySelector('form.library-lock-form')!.dispatchEvent(new dom.Event('submit', { bubbles: true, cancelable: true }) as unknown as Event)
      expect(await waitFor(() => container.querySelector('[data-offline-row="visible-stable-id"]'))).not.toBeNull()

      // The hidden title never renders while the section is collapsed, but
      // the header promises exactly the evidence-proven count. The owner
      // already proved themselves at the unlock gate — one deliberate
      // expansion reveals the rows directly, with no second password proof.
      expect(container.querySelector('[data-offline-row="hidden-stable-id"]')).toBeNull()
      expect(container.textContent).not.toContain('Hidden Album')
      const toggle = container.querySelector<HTMLButtonElement>('.offline-hidden-toggle')!
      expect(toggle.textContent).toContain('(1)')

      toggle.click()
      expect(await waitFor(() => container.querySelector('[data-offline-row="hidden-stable-id"]'))).not.toBeNull()
      expect(container.querySelector('input[type="password"]')).toBeNull()
      expect(calls).toEqual([ACCOUNT_URL])

      // Collapsing conceals the section again; re-expanding reveals it, and
      // opening a revealed row uses the same scoped vault viewer as any row.
      container.querySelector<HTMLButtonElement>('.offline-hidden-toggle')!.click()
      expect(await waitFor(() => container.querySelector('[data-offline-row="hidden-stable-id"]') === null)).toBe(true)

      container.querySelector<HTMLButtonElement>('.offline-hidden-toggle')!.click()
      expect(await waitFor(() => container.querySelector('[data-offline-row="hidden-stable-id"]'))).not.toBeNull()
      container.querySelector<HTMLButtonElement>('[data-offline-row="hidden-stable-id"]')!.click()
      expect(await waitFor(() => container.querySelector('.viewer-stage'))).not.toBeNull()
      expect(calls).toEqual([ACCOUNT_URL])
    } finally {
      globals.fetch = defaultFetch
    }
  })

  const enrolled = async (rows: Parameters<typeof snapshotPayload>[0] = []) => {
    sessionToken = validSessionToken()
    const password = 'correct library password'
    const sealed = await sealSnapshot(password, {
      account: 'account', device: DEVICE_ID, origin: 'https://manorama.xyz', passwordGeneration: 1, snapshotGeneration: 1,
    }, snapshotPayload(rows))
    lockMaterial = await activeLockMaterial({ digest: sealed.digest, kdf: sealed.spec })
    lockVerifier = sealed.verifier
    return { password, launchFiles: { 'offline-library.json': sealed.envelope } }
  }
  const unlockWith = async (container: HTMLElement, password: string) => {
    setInput(container.querySelector<HTMLInputElement>('#library-password')!, password)
    await settle()
    container.querySelector('form.library-lock-form')!.dispatchEvent(new dom.Event('submit', { bubbles: true, cancelable: true }) as unknown as Event)
  }

  test('the password leads straight to the full Library while the sign-in is valid', async () => {
    const { password, launchFiles } = await enrolled()
    const container = await mount(true, undefined, 'pro', launchFiles)
    let savedShown = false
    await unlockWith(container, password)
    expect(await waitFor(() => {
      savedShown ||= !!container.querySelector('.offline-library-shell')
      return container.querySelector('[data-admin-ready]')
    })).not.toBeNull()
    expect(savedShown).toBe(false)
  })

  test('the saved Library moves on by itself when the connection returns', async () => {
    const { password, launchFiles } = await enrolled()
    const container = await mount(true, undefined, 'pro', launchFiles)
    const connected = globals.fetch
    globals.fetch = severed([])
    try {
      await unlockWith(container, password)
      expect(await waitFor(() => container.querySelector('.offline-library-shell'))).not.toBeNull()
      globals.fetch = connected
      window.dispatchEvent(new dom.Event('online') as unknown as Event)
      expect(await waitFor(() => container.querySelector('[data-admin-ready]'))).not.toBeNull()
    } finally {
      globals.fetch = connected
    }
  })

  test('a slow account answer opens the saved Library first, then the full one', async () => {
    const { password, launchFiles } = await enrolled()
    const container = await mount(true, undefined, 'pro', launchFiles)
    const connected = globals.fetch
    let answer = () => {}
    const held = new Promise<void>((resolve) => { answer = resolve })
    globals.fetch = (async (url: string, init?: RequestInit) => { await held; return (connected as typeof fetch)(url, init) }) as unknown as typeof fetch
    try {
      await unlockWith(container, password)
      expect(await waitFor(() => container.querySelector('.offline-library-shell'), 6000)).not.toBeNull()
      answer()
      expect(await waitFor(() => container.querySelector('[data-admin-ready]'))).not.toBeNull()
    } finally {
      globals.fetch = connected
    }
  }, 12000)

  test('a connection that returns while the first answer is still awaited is not missed', async () => {
    const { password, launchFiles } = await enrolled()
    const container = await mount(true, undefined, 'pro', launchFiles)
    const connected = globals.fetch
    globals.fetch = (() => new Promise(() => {})) as unknown as typeof fetch
    try {
      await unlockWith(container, password)
      expect(await waitFor(() => container.querySelector('.offline-library-shell'), 6000)).not.toBeNull()
      globals.fetch = connected
      window.dispatchEvent(new dom.Event('online') as unknown as Event)
      expect(await waitFor(() => container.querySelector('[data-admin-ready]'))).not.toBeNull()
    } finally {
      globals.fetch = connected
    }
  }, 12000)

  test('an owner who signed out on purpose is left with the saved Library', async () => {
    const { password, launchFiles } = await enrolled()
    const container = await mount(false, undefined, 'pro', launchFiles)
    const connected = globals.fetch
    const calls: string[] = []
    globals.fetch = severed(calls)
    try {
      await unlockWith(container, password)
      expect(await waitFor(() => container.querySelector('.offline-library-shell'))).not.toBeNull()
      expect(calls).toEqual([])
    } finally {
      globals.fetch = connected
    }
  })

  test('a failed sync restores the authorised Library without an extra password or a sign-in detour', async () => {
    sessionToken = validSessionToken()
    const password = 'correct library password'
    const sealed = await sealSnapshot(password, {
      account: 'account',
      device: DEVICE_ID,
      origin: 'https://manorama.xyz',
      passwordGeneration: 1,
      snapshotGeneration: 1,
    }, snapshotPayload([]))
    lockMaterial = await activeLockMaterial({ digest: sealed.digest, kdf: sealed.spec })
    lockVerifier = sealed.verifier
    const defaultFetch = globals.fetch
    const accountCalls: string[] = []
    globals.fetch = (async (url: string, init?: RequestInit) => {
      const path = String(url)
      if (path.endsWith('/api/account')) {
        accountCalls.push(path)
        return new Response('down', { status: 500 })
      }
      return (defaultFetch as typeof fetch)(url, init)
    }) as unknown as typeof fetch
    try {
      const container = await mount(true, undefined, 'pro', { 'offline-library.json': sealed.envelope })
      setInput(container.querySelector<HTMLInputElement>('#library-password')!, password)
      await settle()
      container.querySelector('form.library-lock-form')!.dispatchEvent(new dom.Event('submit', { bubbles: true, cancelable: true }) as unknown as Event)
      expect(await waitFor(() => container.querySelector('.offline-library-shell'))).not.toBeNull()
      expect(accountCalls).toHaveLength(1)

      byText(container, 'Sync Library')!.click()
      expect(await waitFor(() => container.textContent?.includes('Could not sync your Library'))).toBe(true)
      expect(container.querySelector('.desktop-welcome')).toBeNull()
      expect(container.querySelector('[data-admin-ready]')).toBeNull()
      expect(await waitFor(() => container.querySelector('.offline-library-shell'))).not.toBeNull()
      expect(accountCalls).toHaveLength(2)

      byText(container, 'Lock Library')!.click()
      expect(await waitFor(() => container.querySelector('.library-lock-panel'))).not.toBeNull()
      expect(container.querySelector('.admin-page')).toBeNull()
      expect(accountCalls).toHaveLength(2)
    } finally {
      globals.fetch = defaultFetch
    }
  })

  test('a sign-in the server rejects after unlocking revokes the offline grant instead of offering return', async () => {
    sessionToken = validSessionToken()
    const password = 'correct library password'
    const sealed = await sealSnapshot(password, {
      account: 'account',
      device: DEVICE_ID,
      origin: 'https://manorama.xyz',
      passwordGeneration: 1,
      snapshotGeneration: 1,
    }, snapshotPayload([]))
    lockMaterial = await activeLockMaterial({ digest: sealed.digest, kdf: sealed.spec })
    lockVerifier = sealed.verifier
    const defaultFetch = globals.fetch
    let refusals = 0
    globals.fetch = (async (url: string, init?: RequestInit) => {
      const path = String(url)
      if (path.endsWith('/api/account')) {
        // The connection drops right after the refusal: it must still count.
        if (refusals++) throw new TypeError('Failed to fetch')
        return new Response('no', { status: 401 })
      }
      return (defaultFetch as typeof fetch)(url, init)
    }) as unknown as typeof fetch
    try {
      const container = await mount(true, undefined, 'pro', { 'offline-library.json': sealed.envelope })
      setInput(container.querySelector<HTMLInputElement>('#library-password')!, password)
      await settle()
      container.querySelector('form.library-lock-form')!.dispatchEvent(new dom.Event('submit', { bubbles: true, cancelable: true }) as unknown as Event)
      expect(await waitFor(() => container.textContent?.includes('no longer valid'))).toBe(true)
      expect(await waitFor(() => lockMaterial?.state === 'revoked')).toBe(true)
      expect(files['session.json']).toBeUndefined()
      expect(byText(container, 'Back to Library')).toBeUndefined()
      expect(container.querySelector('.offline-library-shell')).toBeNull()
    } finally {
      globals.fetch = defaultFetch
    }
  })

  test('Lock Library preserves the session and expiry and allows a fresh unlock without a connection', async () => {
    sessionToken = validSessionToken()
    const password = 'correct library password'
    const sealed = await sealSnapshot(password, {
      account: 'account',
      device: DEVICE_ID,
      origin: 'https://manorama.xyz',
      passwordGeneration: 1,
      snapshotGeneration: 1,
    }, snapshotPayload([]))
    lockMaterial = await activeLockMaterial({ digest: sealed.digest, kdf: sealed.spec })
    lockVerifier = sealed.verifier
    const defaultFetch = globals.fetch
    const networkCalls: string[] = []
    globals.fetch = severed(networkCalls)
    try {
      const container = await mount(true, undefined, 'pro', { 'offline-library.json': sealed.envelope })
      setInput(container.querySelector<HTMLInputElement>('#library-password')!, password)
      await settle()
      container.querySelector('form.library-lock-form')!.dispatchEvent(new dom.Event('submit', { bubbles: true, cancelable: true }) as unknown as Event)
      expect(await waitFor(() => container.querySelector('.offline-library-shell'))).not.toBeNull()
      expect(networkCalls).toEqual([ACCOUNT_URL])

      const session = files['session.json']
      expect(session).toBeDefined()
      const expiry = lockMaterial.exp
      byText(container, 'Lock Library')!.click()
      const gate = await waitFor(() => container.querySelector<HTMLInputElement>('#library-password'))
      expect(gate?.value).toBe('')
      expect(container.querySelector('.offline-library-shell')).toBeNull()
      expect(files['session.json']).toBe(session)
      expect(lockMaterial?.state).toBe('active')
      expect(lockMaterial?.exp).toBe(expiry)
      expect(invokeCalls.some(call => call.command === 'library_lock_revoke')).toBe(false)

      setInput(gate!, password)
      await settle()
      container.querySelector('form.library-lock-form')!.dispatchEvent(new dom.Event('submit', { bubbles: true, cancelable: true }) as unknown as Event)
      expect(await waitFor(() => container.querySelector('.offline-library-shell'))).not.toBeNull()
      expect(lockMaterial?.exp).toBe(expiry)
      expect(networkCalls).toEqual([ACCOUNT_URL, ACCOUNT_URL])
    } finally {
      globals.fetch = defaultFetch
    }
  })

  test('an enrolled launch keeps online verification behind an explicit choice', async () => {
    sessionToken = validSessionToken()
    const sealed = await emptyLockSnapshot()
    lockMaterial = await activeLockMaterial({ digest: sealed.digest, kdf: sealed.spec })
    const defaultFetch = globals.fetch
    const calls: string[] = []
    globals.fetch = (async (url: string, init?: RequestInit) => {
      const path = String(url)
      calls.push(path)
      return (defaultFetch as typeof fetch)(url, init)
    }) as unknown as typeof fetch
    try {
      const container = await mount(true, undefined, 'pro', { 'offline-library.json': sealed.envelope })
      expect(container.querySelector('.library-lock-panel h1 img')?.getAttribute('alt')).toBe('manorama')
      expect(calls.some((path) => path.endsWith('/api/account'))).toBe(false)

      byText(container, 'Open full Library online')!.click()
      expect(await waitFor(() => calls.some((path) => path.endsWith('/api/account')))).toBe(true)
      expect(await waitFor(() => container.querySelector('.admin-page'))).not.toBeNull()
      expect(invokeCalls.some((call) => call.command === 'library_lock_attempt')).toBe(false)
    } finally {
      globals.fetch = defaultFetch
    }
  })

  test('locking the Library returns to the password gate without network use', async () => {
    sessionToken = validSessionToken()
    const password = 'correct library password'
    const sealed = await sealSnapshot(password, {
      account: 'account',
      device: DEVICE_ID,
      origin: 'https://manorama.xyz',
      passwordGeneration: 1,
      snapshotGeneration: 1,
    }, snapshotPayload([]))
    lockMaterial = await activeLockMaterial({ digest: sealed.digest, kdf: sealed.spec })
    lockVerifier = sealed.verifier
    const defaultFetch = globals.fetch
    const calls: string[] = []
    globals.fetch = severed(calls)
    try {
      const container = await mount(true, undefined, 'pro', { 'offline-library.json': sealed.envelope })
      setInput(container.querySelector<HTMLInputElement>('#library-password')!, password)
      await settle()
      container.querySelector('form.library-lock-form')!.dispatchEvent(new dom.Event('submit', { bubbles: true, cancelable: true }) as unknown as Event)
      expect(await waitFor(() => container.querySelector('.offline-library-shell'))).not.toBeNull()

      calls.length = 0
      byText(container, 'Lock Library')!.click()
      expect(await waitFor(() => container.querySelector('.library-lock-panel'))).not.toBeNull()
      expect(container.querySelector('.offline-library-shell')).toBeNull()
      expect(calls).toEqual([])
    } finally {
      globals.fetch = defaultFetch
    }
  })

  test('an expired offline grant offers renewal online but no password form', async () => {
    sessionToken = validSessionToken()
    const now = Math.floor(Date.now() / 1000)
    const sealed = await emptyLockSnapshot()
    lockMaterial = await activeLockMaterial({ digest: sealed.digest, kdf: sealed.spec, exp: now - 1 })
    const defaultFetch = globals.fetch
    const calls: string[] = []
    globals.fetch = (async (url: string, init?: RequestInit) => {
      const path = String(url)
      calls.push(path)
      return (defaultFetch as typeof fetch)(url, init)
    }) as unknown as typeof fetch
    try {
      const container = await mount(true, undefined, 'pro', { 'offline-library.json': sealed.envelope })
      expect(container.querySelector('.library-lock-panel')?.textContent).toContain('Offline viewing ended')
      expect(container.querySelector('#library-password')).toBeNull()
      expect(calls.some((path) => path.endsWith('/api/account'))).toBe(false)

      byText(container, 'Open full Library online')!.click()
      expect(await waitFor(() => calls.some((path) => path.endsWith('/api/account')))).toBe(true)
    } finally {
      globals.fetch = defaultFetch
    }
  })

  test('day eight: the expired bound token bypasses verification — no bearer sent, no revocation, return preserved', async () => {
    // The online token lived its seven days and expired yesterday; the
    // thirty-day offline grant it was bound to is still valid. Choosing
    // online must not send the certainly-dead bearer (its 401 would read
    // as a rejection and revoke the independent grant): the app routes to
    // sign-in locally and keeps the offline Library one click away.
    const now = Math.floor(Date.now() / 1000)
    const iat = now - 8 * 86400
    sessionToken = [
      encodeJwtPart({ alg: 'HS256' }),
      encodeJwtPart({ sub: 'account', iat, exp: iat + 604800 }),
      'a'.repeat(43),
    ].join('.')
    const fingerprint = btoa(String.fromCharCode(...new Uint8Array(
      await crypto.subtle.digest('SHA-256', new TextEncoder().encode(sessionToken)))))
    const sealed = await emptyLockSnapshot()
    lockMaterial = await activeLockMaterial({
      digest: sealed.digest,
      kdf: sealed.spec,
      fingerprint,
      iat,
      highestIat: iat,
      trustedAt: iat,
      exp: Math.min(iat + 2_592_000, 9_007_199_254_740_991),
    })
    const defaultFetch = globals.fetch
    const calls: string[] = []
    globals.fetch = (async (url: string, init?: RequestInit) => {
      calls.push(String(url))
      return (defaultFetch as typeof fetch)(url, init)
    }) as unknown as typeof fetch
    try {
      const container = await mount(true, undefined, 'pro', { 'offline-library.json': sealed.envelope })
      expect(container.querySelector('.library-lock-panel h1 img')?.getAttribute('alt')).toBe('manorama')

      byText(container, 'Open full Library online')!.click()
      // The sign-in surface appears without a single verification request.
      expect(await waitFor(() => container.querySelector('.desktop-welcome'))).not.toBeNull()
      await settle()
      expect(calls.some((path) => path.endsWith('/api/account'))).toBe(false)
      expect(lockMaterial?.state).toBe('active')
      expect(files['session.json']).toBeDefined()
      expect(container.textContent).toContain('online sign-in has ended')

      // The way back to the still-valid offline Library is explicit.
      const back = byText(container, 'Return to saved photographs')
      expect(back).toBeDefined()
      back!.click()
      expect(await waitFor(() => container.querySelector('.library-lock-panel'))).not.toBeNull()
      expect(container.querySelector('.library-lock-panel h1 img')?.getAttribute('alt')).toBe('manorama')
    } finally {
      globals.fetch = defaultFetch
    }
  })

  test('day eight: unlocking asks for a new sign-in without sending the expired one, and the saved Library stays available', async () => {
    const now = Math.floor(Date.now() / 1000)
    const iat = now - 8 * 86400
    sessionToken = [
      encodeJwtPart({ alg: 'HS256' }),
      encodeJwtPart({ sub: 'account', iat, exp: iat + 604800 }),
      'a'.repeat(43),
    ].join('.')
    const fingerprint = btoa(String.fromCharCode(...new Uint8Array(
      await crypto.subtle.digest('SHA-256', new TextEncoder().encode(sessionToken)))))
    const password = 'correct library password'
    const sealed = await sealSnapshot(password, {
      account: 'account',
      device: DEVICE_ID,
      origin: 'https://manorama.xyz',
      passwordGeneration: 1,
      snapshotGeneration: 1,
    }, snapshotPayload([]))
    lockMaterial = await activeLockMaterial({
      fingerprint, iat, highestIat: iat, trustedAt: iat,
      exp: Math.min(iat + 2_592_000, 9_007_199_254_740_991),
      digest: sealed.digest, kdf: sealed.spec,
    })
    lockVerifier = sealed.verifier
    const defaultFetch = globals.fetch
    const calls: string[] = []
    const bearers: (string | null)[] = []
    globals.fetch = (async (url: string, init?: RequestInit) => {
      calls.push(String(url))
      bearers.push(new Headers(init?.headers).get('Authorization'))
      return new Response('no', { status: 401 })
    }) as unknown as typeof fetch
    try {
      const container = await mount(true, undefined, 'pro', { 'offline-library.json': sealed.envelope })
      setInput(container.querySelector<HTMLInputElement>('#library-password')!, password)
      await settle()
      container.querySelector('form.library-lock-form')!.dispatchEvent(new dom.Event('submit', { bubbles: true, cancelable: true }) as unknown as Event)
      expect(await waitFor(() => container.querySelector('.desktop-welcome'))).not.toBeNull()
      await settle()
      expect(calls).toEqual([ACCOUNT_URL])
      expect(bearers).toEqual([null])
      expect(lockMaterial?.state).toBe('active')

      byText(container, 'Return to saved photographs')!.click()
      expect(await waitFor(() => container.querySelector('.offline-library-shell'))).not.toBeNull()
    } finally {
      globals.fetch = defaultFetch
    }
  })

  test('an expired token that is NOT the bound one still travels — a real 401 revokes', async () => {
    // Same age, same shape — but never the token the record was bound to
    // (the fingerprint cannot match). There is no local exemption for it:
    // it goes to the server, and the server's 401 is the rejection that
    // revokes, exactly like any other invalid sign-in.
    const now = Math.floor(Date.now() / 1000)
    const iat = now - 8 * 86400
    sessionToken = [
      encodeJwtPart({ alg: 'HS256' }),
      encodeJwtPart({ sub: 'account', iat, exp: iat + 604800 }),
      'a'.repeat(43),
    ].join('.')
    lockMaterial = await activeLockMaterial({
      fingerprint: base64Bytes(2, 32), iat, highestIat: iat, trustedAt: iat,
      exp: Math.min(iat + 2_592_000, 9_007_199_254_740_991),
    })
    const defaultFetch = globals.fetch
    const calls: string[] = []
    globals.fetch = (async (url: string, init?: RequestInit) => {
      const path = String(url)
      calls.push(path)
      if (path.endsWith('/api/account')) return new Response('{"error":"Authentication required"}', { status: 401 })
      return (defaultFetch as typeof fetch)(url, init)
    }) as unknown as typeof fetch
    try {
      const container = await mount(true)
      byText(container, 'Open full Library online')!.click()
      expect(await waitFor(() => lockMaterial?.state === 'revoked')).toBe(true)
      expect(calls.some((path) => path.endsWith('/api/account'))).toBe(true)
      expect(files['session.json']).toBeUndefined()
      expect(byText(container, 'Return to saved photographs')).toBeUndefined()
    } finally {
      globals.fetch = defaultFetch
    }
  })

  test('an incorrect offline password stays local and explains the failure', async () => {
    sessionToken = validSessionToken()
    const sealed = await sealSnapshot('correct library password', {
      account: 'account',
      device: DEVICE_ID,
      origin: 'https://manorama.xyz',
      passwordGeneration: 1,
      snapshotGeneration: 1,
    }, snapshotPayload([]))
    lockMaterial = await activeLockMaterial({ digest: sealed.digest, kdf: sealed.spec })
    lockVerifier = sealed.verifier
    const defaultFetch = globals.fetch
    const calls: string[] = []
    globals.fetch = (async (url: string, init?: RequestInit) => {
      const path = String(url)
      calls.push(path)
      return (defaultFetch as typeof fetch)(url, init)
    }) as unknown as typeof fetch
    try {
      const container = await mount(true, undefined, 'pro', { 'offline-library.json': sealed.envelope })
      setInput(container.querySelector<HTMLInputElement>('#library-password')!, 'wrong library password')
      await settle()
      container.querySelector('form.library-lock-form')!.dispatchEvent(new dom.Event('submit', { bubbles: true, cancelable: true }) as unknown as Event)
      expect((await waitFor(() => container.querySelector('.library-lock-error')))?.textContent).toContain('does not match')
      expect(dom.document.activeElement).toBe(container.querySelector('#library-password'))
      expect(container.querySelector('#library-password')?.getAttribute('aria-describedby')).toBe('library-lock-error')
      expect(container.querySelector('.offline-library-shell')).toBeNull()
      expect(calls.some((path) => path.endsWith('/api/account'))).toBe(false)
    } finally {
      globals.fetch = defaultFetch
    }
  })

  test('interrupted protection repairs explicitly without turning repair into silent network use', async () => {
    sessionToken = validSessionToken()
    lockInventory = 'repair'
    lockMaterialError = 'library-lock-pending'
    lockRecoverEffect = () => {
      lockInventory = 'absent'
      lockMaterialError = null
    }
    const defaultFetch = globals.fetch
    const calls: string[] = []
    globals.fetch = (async (url: string, init?: RequestInit) => {
      const path = String(url)
      calls.push(path)
      if (path.endsWith('/api/account')) return new Response(JSON.stringify({ ownerSlug: 'thecontrarian' }), { status: 200 })
      return (defaultFetch as typeof fetch)(url, init)
    }) as unknown as typeof fetch
    try {
      const container = await mount(true)
      expect(container.querySelector('.library-lock-panel')?.textContent).toContain('needs recovery')
      expect(dom.document.activeElement).toBe(container.querySelector('#library-recovery-title'))
      expect(calls.some((path) => path.endsWith('/api/account'))).toBe(false)

      byText(container, 'Repair offline access')!.click()
      await settle()
      expect(container.querySelector('.library-lock-panel')?.textContent).toContain('Offline viewing is not set up')
      expect(dom.document.activeElement).toBe(container.querySelector('#library-unenrolled-title'))
      expect(calls.some((path) => path.endsWith('/api/account'))).toBe(false)

      byText(container, 'Open full Library online')!.click()
      await settle()
      expect(calls.some((path) => path.endsWith('/api/account'))).toBe(true)
    } finally {
      globals.fetch = defaultFetch
    }
  })

  test('the Library stays closed until a stored session is verified', async () => {
    const defaultFetch = globals.fetch
    const accountGate = deferred()
    const calls: string[] = []
    globals.fetch = (async (url: string, init?: RequestInit) => {
      const path = String(url)
      calls.push(path)
      if (path.endsWith('/api/account')) return accountGate.promise as unknown as Promise<Response>
      return (defaultFetch as typeof fetch)(url, init)
    }) as unknown as typeof fetch
    try {
      const container = await mount(true)
      expect(container.querySelector('.desktop-shell')?.textContent).toContain('Checking your sign-in')
      expect(container.querySelector('.admin-page')).toBeNull()
      expect(container.querySelector(`[data-gallery-card="${GALLERY_ID}"]`)).toBeNull()
      expect(calls.filter((path) => path.endsWith('/api/account'))).toHaveLength(1)
      expect(calls.some((path) => path.includes('/api/galleries') || path.includes('/api/device-galleries'))).toBe(false)
      accountGate.resolve(new Response(JSON.stringify({ ownerSlug: 'thecontrarian' }), { status: 200 }))
      await settle()
      expect(container.querySelector('.admin-page')).not.toBeNull()
      expect(container.querySelector(`[data-gallery-card="${GALLERY_ID}"]`)).not.toBeNull()
    } finally {
      accountGate.resolve(new Response('{}', { status: 200 }))
      globals.fetch = defaultFetch
    }
  })

  test('an expired or invalid stored session asks for sign-in and never opens the catalogue', async () => {
    sessionToken = validSessionToken()
    lockMaterial = await activeLockMaterial()
    // These tests isolate session wiring by holding the startup gate at its
    // confirmed-unenrolled path, which retains automatic verification.
    lockInventory = 'absent'
    const defaultFetch = globals.fetch
    const calls: string[] = []
    globals.fetch = (async (url: string) => {
      const path = String(url)
      calls.push(path)
      if (path.endsWith('/api/account')) return new Response(JSON.stringify({ error: 'Authentication required' }), { status: 401 })
      return new Response(JSON.stringify({ galleries: [] }), { status: 200 })
    }) as unknown as typeof fetch
    try {
      const container = await mount(true)
      expect(container.querySelector('.landing-page.desktop-welcome')).not.toBeNull()
      expect(container.querySelector('.admin-page')).toBeNull()
      expect(container.querySelector(`[data-gallery-card="${GALLERY_ID}"]`)).toBeNull()
      expect(container.querySelector('.landing-note')?.textContent).toContain('sign-in is no longer valid')
      expect(files['session.json']).toBeUndefined()
      expect(lockMaterial?.state).toBe('revoked')
      const revokeIndex = invokeCalls.findIndex((call) => call.command === 'library_lock_revoke')
      const clearIndex = invokeCalls.findIndex((call) =>
        call.command === 'delete_private_file' && call.args?.name === 'session.json')
      expect(revokeIndex).toBeGreaterThanOrEqual(0)
      expect(clearIndex).toBeGreaterThan(revokeIndex)
      expect(invokeCalls.some((call) => call.command === 'library_lock_rebind')).toBe(false)
      expect([...container.querySelectorAll('button')].some((button) => button.textContent?.trim() === 'Try again')).toBe(false)
      expect(calls.filter((path) => path.endsWith('/api/account'))).toHaveLength(1)
      expect(calls.some((path) => path.includes('/api/galleries') || path.includes('/api/device-galleries'))).toBe(false)
    } finally {
      globals.fetch = defaultFetch
    }
  })

  test('corrupt protection data never loads galleries or replaces the catalogue', async () => {
    const damaged = '{"version":1,"hiddenPassword":'
    const card = await mount(true, undefined, 'pro', { 'library-prefs.json': damaged, 'catalogue.json': 'unchanged' })
    const heading = card.querySelector('#library-repair-title')
    expect(heading?.textContent).toContain('Library protection needs repair')
    expect(heading?.getAttribute('role')).toBeNull()
    expect(dom.document.activeElement).toBe(heading)
    expect(card.querySelector('[data-gallery-card]')).toBeNull()
    expect(files['catalogue.json']).toBe('unchanged')
    expect(files['library-prefs.json']).toBe(damaged)
  })

  test('an unreachable verification keeps the session locked behind the welcome surface until retry succeeds', async () => {
    sessionToken = validSessionToken()
    lockMaterial = await activeLockMaterial()
    // This test isolates verification wiring by using the confirmed-unenrolled
    // startup path, which retains automatic verification.
    lockInventory = 'absent'
    const defaultFetch = globals.fetch
    const calls: { url: string; method?: string }[] = []
    let unreachable = true
    globals.fetch = (async (url: string, init?: RequestInit) => {
      const path = String(url)
      calls.push({ url: path, method: init?.method })
      if (unreachable && path.endsWith('/api/account')) return new Response('down', { status: 503 })
      return (defaultFetch as typeof fetch)(url, init)
    }) as unknown as typeof fetch
    try {
      const container = await mount(true)
      expect(container.querySelector('.landing-page.desktop-welcome')).not.toBeNull()
      expect(container.querySelector('.admin-page')).toBeNull()
      expect(container.querySelector(`[data-gallery-card="${GALLERY_ID}"]`)).toBeNull()
      expect(container.querySelector('.landing-note')?.textContent).toContain('could not verify your sign-in')
      expect(files['session.json']).toBeDefined()
      expect(lockMaterial?.state).toBe('active')
      expect(invokeCalls.some((call) => call.command === 'library_lock_revoke')).toBe(false)
      const retry = [...container.querySelectorAll<HTMLButtonElement>('button')]
        .find((button) => button.textContent?.trim() === 'Try again')
      expect(retry).toBeDefined()
      unreachable = false
      retry!.click()
      await settle()
      expect(container.querySelector('.admin-page')).not.toBeNull()
      expect(container.querySelector(`[data-gallery-card="${GALLERY_ID}"]`)).not.toBeNull()
      expect(calls.some((call) => call.method === 'PUT' && call.url.includes(`/api/device-galleries/${GALLERY_ID}`))).toBe(true)
    } finally {
      globals.fetch = defaultFetch
    }
  })

  test('a verified same-account sign-in rebinds active offline access', async () => {
    sessionToken = validSessionToken()
    lockMaterial = await activeLockMaterial()
    lockInventory = 'absent'
    const container = await mount(true)
    expect(container.querySelector('.admin-page')).not.toBeNull()
    expect(invokeCalls.filter((call) => call.command === 'library_lock_rebind')).toHaveLength(1)
    expect(lockMaterial?.state).toBe('active')
  })

  test('a verified sign-in never reactivates a revoked offline grant', async () => {
    sessionToken = validSessionToken()
    lockMaterial = await activeLockMaterial({ state: 'revoked' })
    lockInventory = 'absent'
    const container = await mount(true)
    expect(container.querySelector('.admin-page')).not.toBeNull()
    expect(invokeCalls.some((call) => call.command === 'library_lock_reactivate')).toBe(false)
    expect(invokeCalls.some((call) => call.command === 'library_lock_rebind')).toBe(false)
    expect(lockMaterial?.state).toBe('revoked')
  })

  test('a missing offline snapshot keeps the online Library usable and offers reset-and-rebuild', async () => {
    sessionToken = validSessionToken()
    lockMaterial = await activeLockMaterial({ state: 'revoked' })
    const container = await mount(true, undefined, 'pro', {
      'library-prefs.json': JSON.stringify({ version: 2, hidden: [], lockRequired: true }),
    })

    // The cold boot must not ask for a password that cannot possibly open a
    // file which is absent. It explains the bounded repair state instead.
    expect(container.querySelector('#library-password')).toBeNull()
    expect(container.querySelector('.library-lock-panel')?.textContent).toContain('Offline viewing needs repair')
    expect(container.querySelector('.library-lock-panel')?.textContent).toContain('Open the full Library online')

    byText(container, 'Open full Library online')!.click()
    await settle()

    // Sign-in verification and the account reads complete; the missing
    // encrypted snapshot does not escalate into the whole-Library repair surface.
    expect(container.querySelector('.admin-page')).not.toBeNull()
    expect(container.textContent).not.toContain('Library needs repair. Your files have not been replaced.')
    expect(invokeCalls.some((call) => call.command === 'library_online')).toBe(true)
    expect(invokeCalls.some((call) => call.command === 'library_lock_block')).toBe(false)

    container.querySelector<HTMLButtonElement>('button[aria-label="Settings"]')!.click()
    await settle()
    const offlineRow = row(container, 'Offline viewing')
    expect(offlineRow?.textContent).toContain('Needs repair')
    expect(byText(offlineRow!, 'Turn on')).toBeUndefined()
    expect(row(container, 'Library password')).toBeUndefined()
    const rebuild = byText(offlineRow!, 'Rebuild offline Library…')
    expect(rebuild).toBeDefined()

    rebuild!.click()
    await settle()
    const sheet = container.querySelector('.m-sheet')
    expect(sheet?.textContent).toContain('Reset Library password')
    expect(sheet?.textContent).toContain('cannot open the offline gallery list')
    expect(container.textContent).not.toContain('Library needs repair. Your files have not been replaced.')
  })

  test('an active missing snapshot blocks update without removing the explicit turn-off path', async () => {
    sessionToken = validSessionToken()
    lockMaterial = await activeLockMaterial()
    const container = await mount(true, undefined, 'pro', {
      'library-prefs.json': JSON.stringify({ version: 2, hidden: [], lockRequired: true }),
    })
    byText(container, 'Open full Library online')!.click()
    expect(await waitFor(() => container.querySelector('.admin-page'))).not.toBeNull()

    container.querySelector<HTMLButtonElement>('button[aria-label="Settings"]')!.click()
    await settle()
    const offlineRow = row(container, 'Offline viewing')
    expect(offlineRow?.textContent).toContain('Needs repair')
    expect(byText(offlineRow!, 'Update offline Library')).toBeUndefined()
    expect(byText(offlineRow!, 'Rebuild offline Library…')).toBeDefined()
    // Revocation does not depend on reading the missing snapshot, so the
    // owner keeps a safe way to end the grant explicitly.
    expect(byText(offlineRow!, 'Turn off…')).toBeDefined()
    expect(row(container, 'Library password')).toBeUndefined()
    expect(container.textContent).not.toContain('Library needs repair. Your files have not been replaced.')
  })

  test('reset-and-rebuild restores a missing snapshot, then explicit turn-on succeeds', async () => {
    sessionToken = validSessionToken()
    lockMaterial = await activeLockMaterial({ state: 'revoked' })
    const emptyCatalogue = JSON.stringify({ version: 1, deviceId: DEVICE_ID, deviceLabel: 'This Mac', galleries: [] })
    const container = await mount(true, undefined, 'pro', {
      'catalogue.json': emptyCatalogue,
      'library-prefs.json': JSON.stringify({ version: 2, hidden: [], lockRequired: true }),
    })
    byText(container, 'Open full Library online')!.click()
    expect(await waitFor(() => container.querySelector('.admin-page'))).not.toBeNull()

    await openSettings(container)
    const defaultFetch = globals.fetch
    const ceremonyToken = validSessionToken()
    globals.fetch = (async (url: string, init?: RequestInit) => {
      const path = String(url)
      if (path.endsWith('/api/auth/desktop/exchange')) {
        return new Response(JSON.stringify({ token: ceremonyToken, ownerSlug: 'thecontrarian' }), { status: 200 })
      }
      return (defaultFetch as typeof fetch)(url, init)
    }) as unknown as typeof fetch
    try {
      byText(row(container, 'Offline viewing')!, 'Rebuild offline Library…')!.click()
      await settle()
      const sheet = () => container.querySelector('.m-sheet') as HTMLElement
      expect(sheet()?.textContent).toContain('Reset Library password')
      expect(sheet()?.textContent).toContain('cannot open the offline gallery list')
      byText(sheet(), 'Continue with Dropbox')!.click()
      await settle()
      ;(dom as unknown as { __manoramaEmitEvent: (event: string, payload: unknown) => void })
        .__manoramaEmitEvent('manorama://deep-link', 'in.thecontrarian.manorama.desktop://auth/callback?handoff=reset-proof')
      await waitFor(() => sheet()?.textContent?.includes('Choose the new Library password'))

      const inputs = () => [...container.querySelectorAll<HTMLInputElement>('.m-sheet input[type="password"]')]
      setInput(inputs()[0], 'a rebuilt library password')
      setInput(inputs()[1], 'a rebuilt library password')
      await settle()
      const generationBefore = lockMaterial!.passwordGeneration
      expect(files['offline-library.json']).toBeUndefined()
      await submitSheetForm(container)
      await waitFor(() => lockMaterial!.passwordGeneration === generationBefore + 1)

      // The rebuild is real, bounded and non-activating: a fresh pinned file
      // exists, while the revoked grant still waits for the explicit turn-on.
      expect(files['offline-library.json']).toBeTruthy()
      expect(lockMaterial!.state).toBe('revoked')
      await waitFor(() => container.querySelector('.m-sheet') === null)
      expect(container.textContent).toContain('Offline viewing is still turned off')
      await waitFor(() => row(container, 'Offline viewing')?.textContent?.includes('Disabled'))

      const reactivationsBefore = invokeCalls.filter((call) => call.command === 'library_lock_reactivate').length
      byText(row(container, 'Offline viewing')!, 'Turn on')!.click()
      await settle()
      await waitFor(() => row(container, 'Offline viewing')?.textContent?.includes('Enabled'))
      expect(invokeCalls.filter((call) => call.command === 'library_lock_reactivate')).toHaveLength(reactivationsBefore + 1)
      expect(lockMaterial!.state).toBe('active')
      expect(byText(row(container, 'Offline viewing')!, 'Update offline Library')).toBeDefined()
      expect(row(container, 'Library password')).toBeDefined()
    } finally {
      globals.fetch = defaultFetch
    }
  })

  test('a verified sign-in from another account revokes the existing offline grant', async () => {
    sessionToken = validSessionToken('new-account')
    lockMaterial = await activeLockMaterial({ account: 'old-account' })
    lockInventory = 'absent'
    const container = await mount(true)
    expect(container.querySelector('.admin-page')).not.toBeNull()
    expect(lockMaterial?.state).toBe('revoked')
    expect(invokeCalls.some((call) => call.command === 'library_lock_revoke')).toBe(true)
    expect(invokeCalls.some((call) => call.command === 'library_lock_rebind')).toBe(false)
  })

  test('sign-out revokes offline access before the online session file disappears', async () => {
    sessionToken = validSessionToken()
    lockMaterial = await activeLockMaterial()
    lockInventory = 'absent'
    const container = await mount(true)
    expect(invokeCalls.some((call) => call.command === 'library_lock_rebind')).toBe(true)

    container.querySelector<HTMLButtonElement>('button[aria-label="Settings"]')!.click()
    await settle()
    invokeCalls = []
    byText(container, 'Sign out')!.click()
    await settle()

    expect(files['session.json']).toBeUndefined()
    expect(lockMaterial?.state).toBe('revoked')
    const revokeIndex = invokeCalls.findIndex((call) => call.command === 'library_lock_revoke')
    const clearIndex = invokeCalls.findIndex((call) =>
      call.command === 'delete_private_file' && call.args?.name === 'session.json')
    expect(revokeIndex).toBeGreaterThanOrEqual(0)
    expect(clearIndex).toBeGreaterThan(revokeIndex)
  })

  test('a failed offline revocation keeps the session file — the grant may still be active', async () => {
    sessionToken = validSessionToken()
    lockMaterial = await activeLockMaterial()
    lockInventory = 'absent'
    const container = await mount(true)
    expect(invokeCalls.some((call) => call.command === 'library_lock_rebind')).toBe(true)

    container.querySelector<HTMLButtonElement>('button[aria-label="Settings"]')!.click()
    await settle()
    invokeCalls = []
    lockRevokeFailure = true
    byText(container, 'Sign out')!.click()
    await settle()

    // The revocation write was refused, so the grant may still be active.
    // Deleting the credential now would leave the Library unlockable offline
    // after a sign-out the owner explicitly made — the file must survive.
    expect(lockMaterial?.state).toBe('active')
    expect(files['session.json']).toBeDefined()
    expect(invokeCalls.some((call) => call.command === 'library_lock_revoke')).toBe(true)
    expect(invokeCalls.some((call) =>
      call.command === 'delete_private_file' && call.args?.name === 'session.json')).toBe(false)
    // The online release is still attempted even when revocation fails.
    expect(invokeCalls.some((call) => call.command === 'library_online')).toBe(true)
  })

  test('a slow sign-out cannot delete the next sign-in’s serialized session', async () => {
    sessionToken = validSessionToken()
    lockMaterial = await activeLockMaterial()
    lockInventory = 'absent'
    const container = await mount(true)
    expect(invokeCalls.some((call) => call.command === 'library_lock_rebind')).toBe(true)

    container.querySelector<HTMLButtonElement>('button[aria-label="Settings"]')!.click()
    await settle()
    lockRevokeGate = deferred()
    byText(container, 'Sign out')!.click()
    await settle()
    // Revocation is still inside the older sign-out's serialized session
    // slot. A completing replacement sign-in therefore queues behind both the
    // revocation and the old file deletion rather than being deleted by them.
    expect(lockMaterial?.state).toBe('active')
    expect(files['session.json']).toBeDefined()
    const replacement = storeSession({ token: 'replacement-token', ownerSlug: 'thecontrarian', tier: 'pro' })
    await settle()
    expect(files['session.json']).not.toContain('replacement-token')

    lockRevokeGate.resolve()
    await replacement
    await settle()
    expect(lockMaterial?.state).toBe('revoked')
    expect(files['session.json']).toContain('replacement-token')
  })

  test('a Proton-backed gallery open failure stays in-app — the web can never open it', async () => {
    const defaultFetch = globals.fetch
    globals.fetch = (async (url: string) => {
      const path = String(url)
      if (path.endsWith('/api/account')) return new Response(JSON.stringify({ ownerSlug: 'thecontrarian' }), { status: 200 })
      if (path.endsWith('/api/galleries')) {
        return new Response(JSON.stringify({
          galleries: [{
            id: '2b5dee85-7a75-4c48-93ec-ea1869361480', manifestVersion: 2,
            slug: 'guinea', title: 'guinea', caption: '', date: '',
            imageCount: 40, sourceUrl: 'https://drive.proton.me/urls/15C18NM2P0',
            createdAt: '2026-10-01T00:00:00.000Z', readOnly: false, images: [],
          }],
        }), { status: 200 })
      }
      // The manifest fetch and every other call fail — the same state that
      // used to bounce the user into a browser tab that could not render.
      return new Response('down', { status: 500 })
    }) as unknown as typeof fetch
    try {
      const container = await mount(true)
      const title = [...container.querySelectorAll<HTMLElement>('.lib-card-title')]
        .find((el) => el.textContent === 'guinea')!
      title.click()
      await settle()
      expect(invokeCalls.some((call) => call.command === 'plugin:opener|open_url')).toBe(false)
      const notes = [...container.querySelectorAll('.desktop-toast-stack .admin-toast')].map((el) => el.textContent)
      expect(notes.some((text) => text?.includes('not saved on this Mac'))).toBe(true)
    } finally {
      globals.fetch = defaultFetch
    }
  })

  test('a failed MEGA gallery open hands the browser the key-bearing link', async () => {
    const megaSource = 'https://mega.nz/folder/AbCdEfGh#keymaterial'
    const defaultFetch = globals.fetch
    globals.fetch = (async (url: string) => {
      const path = String(url)
      if (path.endsWith('/api/account')) return new Response(JSON.stringify({ ownerSlug: 'thecontrarian' }), { status: 200 })
      if (path.endsWith('/api/galleries')) {
        return new Response(JSON.stringify({
          galleries: [{
            id: 'mega-gallery-id', manifestVersion: 2,
            slug: 'kashmir', title: 'kashmir, in winter', caption: '', date: '',
            imageCount: 1, sourceUrl: 'https://mega.nz/folder/AbCdEfGh',
            createdAt: '2026-10-01T00:00:00.000Z', readOnly: false, images: [],
          }],
        }), { status: 200 })
      }
      return new Response('down', { status: 500 })
    }) as unknown as typeof fetch
    try {
      installTauri(true)
      // The device holds the key — the fallback link must carry the
      // custody fragment so the browser opens the gallery, not a lock.
      vaultKeys.set('manorama.gallery-key.v1.mega-gallery-id', megaSource)
      const container = dom.document.createElement('div') as unknown as HTMLElement
      dom.document.body.appendChild(container as unknown as Parameters<typeof dom.document.body.appendChild>[0])
      mounts.mount(<Catalogue apiBase="https://manorama.xyz" />, container)
      await settle()
      const title = [...container.querySelectorAll<HTMLElement>('.lib-card-title')]
        .find((el) => el.textContent === 'kashmir, in winter')!
      title.click()
      await settle()
      const opener = invokeCalls.find((call) => call.command === 'plugin:opener|open_url')
      expect(String(opener?.args?.url)).toContain('https://manorama.xyz/thecontrarian/kashmir#source=')
      expect(String(opener?.args?.url)).toContain(encodeURIComponent(megaSource))
    } finally {
      globals.fetch = defaultFetch
    }
  })

  test('Tauri keeps its icon chooser directly after the Library headline', async () => {
    const container = await mount(false)
    const heading = container.querySelector('.desktop-welcome h1')
    expect(heading?.textContent).toBe('Your photographic life. One beautiful Library.')
    expect(heading?.nextElementSibling?.querySelectorAll('.desktop-signin-icon')).toHaveLength(3)
  })

  test('signed out, the desktop shows the welcome chooser', async () => {
    document.documentElement.dataset.macosShell = '1'
    try {
      const container = await mount(false)
      expect(container.querySelector('.admin-page')).toBeNull()
      const welcome = container.querySelector('.landing-page.desktop-welcome')!
      expect(welcome.querySelector('.desktop-welcome-header img')).not.toBeNull()
      expect(welcome.querySelector('h1')?.textContent).toBe('Your photographic life. One beautiful Library.')
      expect(welcome.querySelector('h1 + .desktop-signin')).not.toBeNull()
      const chooser = [...welcome.querySelectorAll<HTMLButtonElement>('.desktop-signin-button')]
      expect(chooser.map((button) => button.textContent?.trim())).toEqual([
        'Continue with Apple',
        'Continue with Dropbox',
        'Continue with Google Drive',
      ])
      for (const button of chooser) expect(button.querySelector('svg')).not.toBeNull()
    } finally {
      delete document.documentElement.dataset.macosShell
    }
  })

  test('details mounts from a card with the cloud sheet’s full row set and no banned surfaces', async () => {
    const container = await mount(true)
    await openCardDetails(container)
    await settle()

    const details = container.querySelector('[data-screen="local-details"]')
    expect(details).not.toBeNull()
    expect(details?.querySelector('.m-owner-panel-title')?.textContent).toBe(TITLE)
    expect(details?.querySelector('.m-owner-panel-head')?.textContent).toContain('2 photographs · Folder on this Mac')
    expect([...details!.querySelectorAll('.m-actionrow-label')].map((el) => el.textContent)).toEqual([
      'Open gallery', 'View source',
      'Name', 'Caption', 'Address',
      'Reorder photographs', 'Refresh gallery contents',
      'Remove from Library',
    ])
    for (const label of ['Publish', 'Publish this gallery', 'Copy link', 'Reorder photos', 'Refresh gallery', 'Post to X', 'More Settings']) {
      expect(row(container, label)).toBeUndefined()
    }

    // Local paths and filenames never surface in the settings panel's copy.
    // (The library beneath it legitimately carries asset:// originals in its
    // card rails — the assertion scopes to the panel itself.)
    const html = (details as HTMLElement).innerHTML
    expect(html).not.toContain(ROOT_PATH)
    expect(html).not.toContain('/Volumes/')
    expect(html).not.toContain('MS201810-Italy0005.jpg')
    expect(html).not.toContain('manorama.xyz')
    expect(html).not.toContain('Dropbox')
    expect(html).not.toContain('Google Drive')
    expect(html).not.toContain('Vault')
    expect(html).not.toContain('Offline')
  })

  test('the details sheet carries the thumbnail rail like the cloud sheet, and a cell opens the viewer', async () => {
    const container = await mount(true)
    await openCardDetails(container)
    await settle()

    const rail = container.querySelector<HTMLElement>('.m-sheet .d-rail')
    expect(rail).not.toBeNull()
    const items = [...rail!.querySelectorAll<HTMLElement>('.admin-gallery-strip-item')]
    expect(items).toHaveLength(2)
    // The preview renders the originals over the asset scheme — the same
    // srcs the viewer will use — and no hidden badges, since hidden items
    // are not in the viewer's manifest.
    for (const img of rail!.querySelectorAll<HTMLImageElement>('img')) {
      expect(img.src).toMatch(/^asset:\/\//)
    }
    expect(rail!.querySelector('.admin-strip-badge')).toBeNull()
    expect(items[0]!.querySelector('a')?.getAttribute('aria-label')).toBe('italy, amore mio, image 1 of 2')

    items[1]!.querySelector('a')!.click()
    await settle()
    expect(container.querySelector('[data-screen="local-details"]')).toBeNull()
    expect(container.querySelector('.viewer-stage')).not.toBeNull()
  })

  test('the details sheet’s management rows reorder and rescan like the cloud sheet’s', async () => {
    const container = await mount(true)
    await openCardDetails(container)
    await settle()

    // Refresh first — it works in place, so the sheet is still open to
    // carry Reorder after it.
    ;(row(container, 'Refresh gallery contents') as HTMLButtonElement).click()
    await settle()
    const rescan = invokeCalls.find((call) => call.command === 'plugin:fs|read_dir' && call.args?.path === ROOT_PATH)
    expect(rescan).not.toBeUndefined()
    expect(container.querySelector('[data-screen="local-details"]')).not.toBeNull()

    ;(row(container, 'Reorder photographs') as HTMLButtonElement).click()
    await settle()
    expect(container.querySelector('[data-screen="local-details"]')).toBeNull()
    expect(container.querySelector('.viewer-picker-mode')?.textContent).toBe('Reorder Photos')
  })

  test('a deep-linked details id opens details at launch and Back clears the URL', async () => {
    dom.window.history.replaceState(null, '', `http://localhost/?details=${GALLERY_ID}`)
    const container = await mount(true)
    expect(container.querySelector('[data-screen="local-details"]')).not.toBeNull()

    container.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click()
    await settle()
    expect(container.querySelector('[data-screen="local-details"]')).toBeNull()
    expect(container.querySelector('.admin-page')).not.toBeNull()
    expect(new URL(dom.window.location.href).searchParams.get('details')).toBeNull()
  })

  test('Back from a pushed details state returns to the library', async () => {
    const container = await mount(true)
    await openCardDetails(container)
    await settle()
    expect(new URL(dom.window.location.href).searchParams.get('details')).toBe(GALLERY_ID)

    container.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click()
    await settle()
    expect(container.querySelector('[data-screen="local-details"]')).toBeNull()
    expect(container.querySelector('.admin-page')).not.toBeNull()
    expect(new URL(dom.window.location.href).searchParams.get('details')).toBeNull()
  })

  test('Open from details launches the shared viewer', async () => {
    const container = await mount(true)
    await openCardDetails(container)
    await settle()
    ;(row(container, 'Open gallery') as HTMLButtonElement).click()
    await settle()

    expect(container.querySelector('[data-screen="local-details"]')).toBeNull()
    expect(container.querySelector('.viewer-stage')).not.toBeNull()
  })

  test('the picker renders the local photographs themselves, not placeholder boxes', async () => {
    const container = await mount(true)
    await openCardDetails(container)
    await settle()
    ;(row(container, 'Open gallery') as HTMLButtonElement).click()
    await settle()

    // The position pill opens the picker in browse mode.
    container.querySelector<HTMLButtonElement>('[data-chrome-position]')!.click()
    await settle()
    expect(container.querySelector('.viewer-picker-mode')?.textContent).toBe('Photo Picker')

    // Local items carry no rendition variants — the cells must fall back
    // to the asset-scheme original, not the SVG placeholder.
    const imgs = [...container.querySelectorAll<HTMLImageElement>('.viewer-filmstrip-item img')]
    expect(imgs.length).toBe(2)
    for (const img of imgs) expect(img.src).toMatch(/^asset:\/\//)
  })

  test('Reorder photos from the card menu opens Edit and saves into the catalogue', async () => {
    const container = await mount(true)
    await openCardMenuAction(container, 'Reorder photos')

    // The card menu left and the picker owns the screen in Edit mode —
    // the items came from the local record, not an API summary.
    expect(container.querySelector('[data-screen="local-details"]')).toBeNull()
    expect(container.querySelector('.viewer-picker-mode')?.textContent).toBe('Reorder Photos')
    const cells = [...container.querySelectorAll<HTMLButtonElement>('.viewer-edit-item')]
    expect(cells.map((cell) => cell.dataset.imageId)).toEqual(['MS201810-Italy0005.jpg', 'MS201810-Italy0100.jpg'])

    // Pick the first photograph up and put it down on the second — a
    // one-position move, then Save.
    cells[0]!.click()
    await settle()
    ;[...container.querySelectorAll<HTMLButtonElement>('.viewer-edit-item')][1]!.click()
    await settle()
    const save = [...container.querySelectorAll<HTMLButtonElement>('.viewer-picker-end')].find((b) => b.textContent?.trim() === 'Save')!
    save.click()
    await settle()

    // The catalogue file holds the new order — no API PATCH was attempted.
    const saved = JSON.parse(files['catalogue.json']!) as { galleries: { items: { id: string }[] }[] }
    expect(saved.galleries[0]!.items.map((i) => i.id)).toEqual(['MS201810-Italy0100.jpg', 'MS201810-Italy0005.jpg'])
    // Entered from the card menu — Save lands back on the Library, not the gallery.
    expect(container.querySelector('.viewer-stage')).toBeNull()
    expect(container.querySelector('.admin-page')).not.toBeNull()
  })

  test('dragging a photograph across the matrix reorders and saves', async () => {
    const container = await mount(true)
    await openCardMenuAction(container, 'Reorder photos')

    // happy-dom does no layout — the drag's hit test reads live rects, so
    // the two cells get synthetic boxes side by side for the pointer's trip.
    const rectById: Record<string, { left: number; top: number; width: number; height: number }> = {
      'MS201810-Italy0005.jpg': { left: 0, top: 0, width: 200, height: 150 },
      'MS201810-Italy0100.jpg': { left: 200, top: 0, width: 150, height: 150 },
    }
    const originalRect = dom.window.HTMLElement.prototype.getBoundingClientRect
    dom.window.HTMLElement.prototype.getBoundingClientRect = function (this: { dataset?: { imageId?: string } }) {
      const box = this.dataset?.imageId ? rectById[this.dataset.imageId] : undefined
      if (box) {
        return { ...box, right: box.left + box.width, bottom: box.top + box.height, x: box.left, y: box.top, toJSON: () => ({}) } as DOMRect
      }
      return originalRect.call(this as unknown as HTMLElement)
    } as unknown as typeof dom.window.HTMLElement.prototype.getBoundingClientRect
    const pointer = (type: string, target: Element, x: number, y: number) => {
      const event = new dom.Event(type, { bubbles: true })
      Object.assign(event, { pointerId: 1, pointerType: 'mouse', button: 0, clientX: x, clientY: y })
      target.dispatchEvent(event as unknown as Event)
    }
    try {
      const frame = container.querySelector<HTMLElement>('.viewer-filmstrip-frame')!
      const cell = (index: number) => [...container.querySelectorAll<HTMLButtonElement>('.viewer-edit-item')][index]!

      // Grab the first photograph, carry it over the second, release.
      pointer('pointerdown', cell(0), 50, 75)
      pointer('pointermove', frame, 150, 75)
      await settle()
      // Activation lifts the cell and floats a ghost under the pointer.
      expect(cell(0).classList.contains('is-held')).toBe(true)
      expect(container.querySelector('.viewer-edit-ghost')).not.toBeNull()

      pointer('pointermove', frame, 280, 75)
      await settle()
      pointer('pointerup', frame, 280, 75)
      await settle()

      // The release is the move: cell order flipped, ghost gone, Save up.
      const cells = [...container.querySelectorAll<HTMLButtonElement>('.viewer-edit-item')]
      expect(cells.map((el) => el.dataset.imageId)).toEqual(['MS201810-Italy0100.jpg', 'MS201810-Italy0005.jpg'])
      expect(container.querySelector('.viewer-edit-ghost')).toBeNull()
      ;[...container.querySelectorAll<HTMLButtonElement>('.viewer-picker-end')].find((b) => b.textContent?.trim() === 'Save')!.click()
      await settle()

      const saved = JSON.parse(files['catalogue.json']!) as { galleries: { items: { id: string }[] }[] }
      expect(saved.galleries[0]!.items.map((i) => i.id)).toEqual(['MS201810-Italy0100.jpg', 'MS201810-Italy0005.jpg'])
    } finally {
      dom.window.HTMLElement.prototype.getBoundingClientRect = originalRect
    }
  })

  test('hiding a photograph in Edit mode removes it from the manifest and the rail, not the record', async () => {
    const container = await mount(true)
    await openCardMenuAction(container, 'Reorder photos')

    // The per-cell mark hides the photograph — the draft, then Save.
    container.querySelector<HTMLButtonElement>('[aria-label="Hide MS201810-Italy0005.jpg"]')!.click()
    await settle()
    ;[...container.querySelectorAll<HTMLButtonElement>('.viewer-picker-end')].find((b) => b.textContent?.trim() === 'Save')!.click()
    await settle()

    const saved = JSON.parse(files['catalogue.json']!) as { galleries: { items: { id: string }[]; hidden?: string[] }[] }
    // The record keeps both files — concealment is a view, not a deletion.
    expect(saved.galleries[0]!.items).toHaveLength(2)
    expect(saved.galleries[0]!.hidden).toEqual(['MS201810-Italy0005.jpg'])
    // The card's cover shows only what a viewer would see.
    const card = container.querySelector(`[data-gallery-card="${GALLERY_ID}"]`)!
    expect(card.querySelector('.lib-compact-cover img')?.getAttribute('src')).toContain('MS201810-Italy0100.jpg')
  })

  test('a rename persists to the catalogue file, syncs, and updates the card', async () => {
    const container = await mount(true)
    await openCardDetails(container)
    await settle()

    let fetchCount = 0
    const originalFetch = globals.fetch as typeof fetch
    globals.fetch = ((...args: unknown[]) => {
      fetchCount += 1
      return originalFetch(...(args as Parameters<typeof fetch>))
    }) as unknown as typeof fetch
    const before = fetchCount

    ;(row(container, 'Name') as HTMLButtonElement).click()
    await settle()
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Name"]')!
    setInput(input, 'Vernazza')
    await settle()
    pressEnter(input)
    await settle()
    expect(container.textContent).toContain('Name saved')

    container.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click()
    await settle()
    expect(container.querySelector('.lib-card-title')?.textContent).toBe('Vernazza')

    const saved = JSON.parse(files['catalogue.json']) as { galleries: { title: string }[] }
    expect(saved.galleries[0]?.title).toBe('Vernazza')
    // The renamed gallery is handed back to the sync lane.
    expect(fetchCount).toBeGreaterThan(before)

    globals.fetch = originalFetch
  })

  test('Refresh gallery from the card menu rescans the source and updates details and card counts', async () => {
    const container = await mount(true)
    dirs[ROOT_PATH]!.push({ name: 'MS201810-Italy0200.jpg', isDirectory: false, isFile: true })
    await openCardMenuAction(container, 'Refresh gallery')

    expect(container.querySelector('[data-screen="local-details"]')).toBeNull()
    expect(container.querySelector('.lib-menu')).toBeNull()
    expect(container.querySelector('.desktop-toast-stack .admin-toast')?.textContent).toBe(`“${TITLE}” refreshed`)
    const card = container.querySelector<HTMLElement>(`[data-gallery-card="${GALLERY_ID}"]`)!
    expect(card.querySelector('.lib-card-sub')?.textContent).toBe('3 photographs · Mac')
    const saved = JSON.parse(files['catalogue.json']) as { galleries: { itemCount: number }[] }
    expect(saved.galleries[0]?.itemCount).toBe(3)

    await openCardDetails(container)
    expect(container.querySelector('.m-owner-panel-head')?.textContent).toContain('3 photographs')
    container.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click()
    await settle()
    expect(container.querySelector('[data-screen="local-details"]')).toBeNull()
  })

  test('confirmed remove returns to the library and touches only the catalogue entry', async () => {
    const container = await mount(true)
    await openCardDetails(container)
    await settle()
    ;(row(container, 'Remove from Library') as HTMLButtonElement).click()
    await settle()

    expect(container.textContent).toContain(`Remove “${TITLE}”?`)
    expect(container.textContent).toContain('untouched')
    sheetButton(container, 'Remove from Library')!.click()
    await settle()

    // Back on the library; the card and the catalogue entry are gone.
    expect(container.querySelector('[data-screen="local-details"]')).toBeNull()
    expect(container.querySelector('.admin-page')).not.toBeNull()
    expect(container.querySelector(`[data-gallery-card="${GALLERY_ID}"]`)).toBeNull()
    const saved = JSON.parse(files['catalogue.json']) as { galleries: unknown[] }
    expect(saved.galleries).toHaveLength(0)

    // No fs mutation of the source was ever requested.
    const fsMutations = invokeLog.filter((command) =>
      /plugin:fs\|(remove|remove_dir|remove_file|rename|trash|delete|unlink)/.test(command),
    )
    expect(fsMutations).toHaveLength(0)
  })

  test('publish opens directly over the Library and a plain close resets it', async () => {
    const container = await mount(true)
    await openCardMenuAction(container, 'Publish this gallery')

    expect(container.querySelector('[data-screen="local-details"]')).toBeNull()
    expect(container.querySelector('.lib-menu')).toBeNull()
    expect(container.querySelector('.admin-page')).not.toBeNull()
    expect(new URL(dom.window.location.href).searchParams.get('details')).toBeNull()
    const host = shareSheetHost(container)
    expect(host).not.toBeNull()
    expect(host?.querySelector('.desktop-share--sheet')).not.toBeNull()
    expect(host?.querySelector('.desktop-share-header')).toBeNull()
    expect(host?.textContent).toContain('Dropbox')
    expect(host?.textContent).toContain('Google Drive')
    // Not uploading — the shared sheet is dismissible.
    expect(host?.querySelector('button[aria-label="Close"]')).not.toBeNull()

    host?.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click()
    await settle()
    // Closing returns straight to Library, with no latent settings route.
    expect(container.querySelector('.desktop-share--sheet')).toBeNull()
    expect(container.querySelector('[data-screen="local-details"]')).toBeNull()
    expect(container.querySelector('.admin-page')).not.toBeNull()
    expect(new URL(dom.window.location.href).searchParams.get('details')).toBeNull()

    // Reopening starts from a clean choose step.
    await openCardMenuAction(container, 'Publish this gallery')
    expect(container.querySelector('.desktop-share--sheet')).not.toBeNull()
    expect(container.textContent).toContain('nothing uploads until you confirm')
  })

  test('dismissing while connecting cancels the pending provider connection', async () => {
    const container = await mount(true)
    await openCardMenuAction(container, 'Publish this gallery')

    const connectButton = byText(container, 'Connect')
    expect(connectButton).not.toBeUndefined()
    connectButton!.click()
    await settle()
    expect(container.textContent).toContain('Finish connecting Dropbox')

    shareSheetHost(container)!.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click()
    await settle()
    expect(container.querySelector('.desktop-share--sheet')).toBeNull()

    // The cancelled connect is settled, so a fresh attempt starts clean instead
    // of reporting a stale pending flow.
    await openCardMenuAction(container, 'Publish this gallery')
    byText(container, 'Connect')!.click()
    await settle()
    expect(container.textContent).toContain('Finish connecting Dropbox')
    expect(container.querySelector('[role="alert"]')).toBeNull()

    // Leave no pending connect behind for later tests: dismissal settles it.
    shareSheetHost(container)!.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click()
    await settle()
    expect(container.querySelector('.desktop-share--sheet')).toBeNull()
  })

  test('the hosted sheet cannot be dismissed during an upload', async () => {
    const container = await mount(true, {
      dropbox: { accessToken: 'token', expiresAt: Date.now() + 1e12 },
    })
    // The read gate is consulted only when the upload starts, so it can be
    // armed after mount (installTauri resets it).
    readFileGate = deferred()
    await openCardMenuAction(container, 'Publish this gallery')

    byText(container, 'Use Dropbox')!.click()
    await settle()
    expect(container.textContent).toContain('Upload 2 originals to Dropbox')
    byText(container, 'Upload and publish')!.click()
    await settle()

    // In flight: the upload is gated on the hung read, so the step is live.
    expect(container.textContent).toContain('Preparing the upload…')
    expect(shareSheetHost(container)).not.toBeNull()
    expect(shareSheetHost(container)?.querySelector('button[aria-label="Close"]')).toBeNull()

    // Escape and the scrim are both inert while uploading.
    const esc = new dom.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }) as unknown as Parameters<typeof dom.document.dispatchEvent>[0]
    dom.document.dispatchEvent(esc)
    await settle()
    expect(shareSheetHost(container)).not.toBeNull()
    shareSheetHost(container)!.querySelector<HTMLElement>('.m-scrim')!.click()
    await settle()
    expect(shareSheetHost(container)).not.toBeNull()

    // Releasing the read lands the flow in error — and only then is the sheet
    // dismissible again.
    readFileGate!.reject(new Error('halt'))
    readFileGate = null
    await settle()
    expect(shareSheetHost(container)?.querySelector('[role="alert"]')).not.toBeNull()
    expect(shareSheetHost(container)?.querySelector('button[aria-label="Close"]')).not.toBeNull()
  })

  test('navigating history while connecting settles the pending provider connection', async () => {
    const container = await mount(true)
    await openCardMenuAction(container, 'Publish this gallery')

    byText(container, 'Connect')!.click()
    await settle()
    expect(container.textContent).toContain('Finish connecting Dropbox')

    expect(new URL(dom.window.location.href).searchParams.get('details')).toBeNull()
    const authorizationUrls = () => invokeCalls
      .filter((call) => call.command === 'plugin:opener|open_url')
      .map((call) => new URL(String(call.args?.url)))
    expect(authorizationUrls()).toHaveLength(1)
    expect(authorizationUrls()[0].searchParams.get('redirect_uri')).toBe('in.thecontrarian.manorama.desktop://oauth/dropbox')
    dom.window.history.replaceState(null, '', 'http://localhost/')
    dom.window.dispatchEvent(new dom.Event('popstate'))
    await settle()
    expect(container.querySelector('.desktop-share--sheet')).toBeNull()
    expect(container.querySelector('[data-screen="local-details"]')).toBeNull()
    expect(container.querySelector('.admin-page')).not.toBeNull()
    expect(new URL(dom.window.location.href).searchParams.get('details')).toBeNull()
    expect(authorizationUrls()).toHaveLength(1)

    await openCardMenuAction(container, 'Publish this gallery')
    byText(container, 'Connect')!.click()
    await settle()
    expect(container.textContent).toContain('Finish connecting Dropbox')
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(authorizationUrls()).toHaveLength(2)
    expect(authorizationUrls()[1].searchParams.get('state')).not.toBe(authorizationUrls()[0].searchParams.get('state'))

    // Leave no pending connect behind for later tests: dismissal settles it.
    shareSheetHost(container)!.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click()
    await settle()
    expect(container.querySelector('.desktop-share--sheet')).toBeNull()
  })

  test('navigating Library history during a direct-menu upload leaves the sheet mounted', async () => {
    const container = await mount(true, {
      dropbox: { accessToken: 'token', expiresAt: Date.now() + 1e12 },
    })
    // The read gate is consulted only when the upload starts, so it can be
    // armed after mount (installTauri resets it).
    readFileGate = deferred()
    await openCardMenuAction(container, 'Publish this gallery')
    byText(container, 'Use Dropbox')!.click()
    await settle()
    byText(container, 'Upload and publish')!.click()
    await settle()
    expect(container.textContent).toContain('Preparing the upload…')

    // The same Library popstate that cancels a pending connection must be
    // inert during upload. No details route is created by this menu flow.
    const host = shareSheetHost(container)
    expect(host).toBeDefined()
    expect(container.querySelector('[data-screen="local-details"]')).toBeNull()
    expect(new URL(dom.window.location.href).searchParams.get('details')).toBeNull()
    const reads = invokeLog.filter((command) => command === 'plugin:fs|read_file').length
    expect(reads).toBeGreaterThan(0)
    dom.window.history.replaceState(null, '', 'http://localhost/')
    dom.window.dispatchEvent(new dom.Event('popstate'))
    await settle()

    expect(container.querySelector('[data-screen="local-details"]')).toBeNull()
    expect(shareSheetHost(container)).toBe(host)
    expect(shareSheetHost(container)?.querySelector('button[aria-label="Close"]')).toBeNull()
    expect(container.textContent).toContain('Preparing the upload…')
    expect(invokeLog.filter((command) => command === 'plugin:fs|read_file')).toHaveLength(reads)
    expect(new URL(dom.window.location.href).searchParams.get('details')).toBeNull()

    // Releasing the read lands the flow in error exactly once — no restart,
    // no duplicate upload phase.
    readFileGate!.reject(new Error('halt'))
    readFileGate = null
    await settle()
    expect(shareSheetHost(container)?.querySelector('[role="alert"]')).not.toBeNull()
    expect(shareSheetHost(container)?.querySelector('button[aria-label="Close"]')).not.toBeNull()
    expect(container.textContent).not.toContain('nothing uploads until you confirm')
    expect(invokeLog.filter((command) => command === 'plugin:fs|read_file')).toHaveLength(reads)

    // With the upload settled, Close returns directly to the Library.
    shareSheetHost(container)!.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click()
    await settle()
    expect(container.querySelector('.desktop-share--sheet')).toBeNull()
    expect(container.querySelector('[data-screen="local-details"]')).toBeNull()
    expect(container.querySelector('.admin-page')).not.toBeNull()
    expect(new URL(dom.window.location.href).searchParams.get('details')).toBeNull()
  })

  test('a failed source scan reports the error and marks the source unavailable', async () => {
    const container = await mount(true)

    const internals = (dom as unknown as { __TAURI_INTERNALS__: { invoke: (command: string, args?: Record<string, unknown>) => Promise<unknown> } }).__TAURI_INTERNALS__
    const originalInvoke = internals.invoke
    internals.invoke = async (command, args) => {
      if (command === 'plugin:fs|read_dir' && String(args?.path) === ROOT_PATH) {
        throw new Error('The card is not mounted')
      }
      return originalInvoke(command, args)
    }

    await openCardMenuAction(container, 'Refresh gallery')

    // The error surfaces; no success note; the prior record/count stays and
    // a genuine source read failure may flag the source unavailable.
    expect(container.textContent).toContain('The card is not mounted')
    expect(container.textContent).not.toContain(`“${TITLE}” refreshed`)
    expect(container.querySelector(`[data-gallery-card="${GALLERY_ID}"] .lib-card-sub`)?.textContent).toBe('2 photographs · Mac')
    await openCardDetails(container)
    expect(container.querySelector('.m-owner-panel-head')?.textContent).toContain('2 photographs')
    expect(container.querySelector('[data-availability="unavailable"]')).not.toBeNull()
    const saved = JSON.parse(files['catalogue.json']) as { galleries: { itemCount: number }[] }
    expect(saved.galleries[0]?.itemCount).toBe(2)
  })

  test('a failed private-store write during rescan keeps the old count and availability', async () => {
    const container = await mount(true)

    // A new photo appears on disk — the scan would succeed; only the write fails.
    dirs[ROOT_PATH]!.push({ name: 'MS201810-Italy0200.jpg', isDirectory: false, isFile: true })
    const internals = (dom as unknown as { __TAURI_INTERNALS__: { invoke: (command: string, args?: Record<string, unknown>) => Promise<unknown> } }).__TAURI_INTERNALS__
    const originalInvoke = internals.invoke
    internals.invoke = async (command, args) => {
      if (command === 'write_private_file') throw new Error('The disk is full')
      return originalInvoke(command, args)
    }

    await openCardMenuAction(container, 'Refresh gallery')

    // The error surfaces; no success note; the prior record/count stays on
    // screen and the still-available source is not flagged unavailable.
    expect(container.textContent).toContain('The disk is full')
    expect(container.textContent).not.toContain(`“${TITLE}” refreshed`)
    expect(container.querySelector(`[data-gallery-card="${GALLERY_ID}"] .lib-card-sub`)?.textContent).toBe('2 photographs · Mac')
    await openCardDetails(container)
    expect(container.querySelector('.m-owner-panel-head')?.textContent).toContain('2 photographs')
    expect(container.querySelector('[data-availability="available"]')).not.toBeNull()
    const saved = JSON.parse(files['catalogue.json']) as { galleries: { itemCount: number }[] }
    expect(saved.galleries[0]?.itemCount).toBe(2)
  })

  test('+ Add Gallery opens a chooser between a local folder and a cloud link', async () => {
    const container = await mount(true)
    byText(container, '+ Add Gallery')!.click()
    await settle()
    expect(row(container, 'A folder on this Mac')).toBeDefined()
    expect(row(container, 'A shared cloud link')).toBeDefined()
  })

  test('signed out shows the welcome surface, so the chooser stays out of reach', async () => {
    // Cloud links bind to the account — with no session the Library itself is
    // gated behind sign-in, and the disabled cloud row is belt-and-braces
    // defense for a surface the owner cannot reach.
    const container = await mount(false)
    await settle()
    expect(byText(container, '+ Add Gallery')).toBeUndefined()
    expect(row(container, 'A shared cloud link')).toBeUndefined()
  })

  test('a shared cloud link verifies against the scan endpoint, then creates the gallery', async () => {
    const cloudGallery = {
      id: 'cloud-1',
      slug: 'italy-amore',
      title: 'Italy, amore mio',
      sourceUrl: 'https://www.dropbox.com/scl/fo/abc/def',
      caption: null,
      imageCount: 4,
      itemCount: 4,
      images: [],
      readOnly: false,
      pinnedAt: '2026-11-08T00:00:00.000Z',
      deviceLabel: null,
      layout: 'compact',
    }
    const scanCalls: Record<string, unknown>[] = []
    const createCalls: Record<string, unknown>[] = []
    const seenAuth: string[] = []
    const defaultFetch = globals.fetch
    globals.fetch = (async (url: string, init?: { method?: string; headers?: Record<string, string>; body?: unknown }) => {
      const path = String(url)
      const method = init?.method ?? 'GET'
      if (init?.headers?.Authorization) seenAuth.push(init.headers.Authorization)
      if (method === 'POST' && path.endsWith('/api/galleries/scan')) {
        scanCalls.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
        return new Response(JSON.stringify({ scan: { title: 'Italy, amore mio' } }), { status: 200 })
      }
      if (method === 'POST' && path.endsWith('/api/galleries')) {
        createCalls.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
        return new Response(JSON.stringify({ gallery: cloudGallery }), { status: 200 })
      }
      if (path.endsWith('/api/galleries')) {
        return new Response(JSON.stringify({ galleries: [cloudGallery] }), { status: 200 })
      }
      if (path.endsWith('/api/device-galleries')) {
        return new Response(JSON.stringify({ galleries: [] }), { status: 200 })
      }
      if (path.endsWith('/api/account')) {
        return new Response(JSON.stringify({ ownerSlug: 'thecontrarian' }), { status: 200 })
      }
      return new Response(JSON.stringify({}), { status: 404 })
    }) as unknown as typeof fetch
    try {
      const container = await mount(true)
      byText(container, '+ Add Gallery')!.click()
      await settle()
      ;(row(container, 'A shared cloud link') as HTMLButtonElement).click()
      await settle()

      const input = container.querySelector<HTMLInputElement>('.m-sheet input[type="url"]')!
      expect(input).not.toBeNull()
      const url = 'https://www.dropbox.com/scl/fo/abc/def'
      setInput(input, url)
      // A committed paste verifies immediately — no waiting on the debounce.
      input.dispatchEvent(new dom.Event('change', { bubbles: true }) as unknown as Event)
      await settle()

      expect(scanCalls).toHaveLength(1)
      expect(scanCalls[0]).toEqual({ url })
      expect(seenAuth).toContain('Bearer token')
      // A clean scan reveals the optional fields, name pre-filled.
      expect(container.querySelector('.m-sheet textarea')).not.toBeNull()
      expect(container.querySelector<HTMLInputElement>('.m-sheet input[type="text"]')?.value).toBe('Italy, amore mio')

      sheetButton(container, 'Create gallery')!.click()
      await settle()
      expect(createCalls).toHaveLength(1)
      expect(createCalls[0]?.url).toBe(url)
      expect(createCalls[0]?.title).toBe('Italy, amore mio')
      // The sheet closed, the list refetched, and the card landed.
      expect(container.querySelector('.m-sheet input[type="url"]')).toBeNull()
      expect(container.textContent).toContain('Italy, amore mio added.')
    } finally {
      globals.fetch = defaultFetch
    }
  })

  test('an iCloud shared album link keeps its fragment token through verify and create', async () => {
    // The album token lives in the URL fragment — stripping it is what made
    // every iCloud link fail in the app while the web dashboard worked.
    const cloudGallery = {
      id: 'cloud-icloud',
      slug: 'kashmir',
      title: 'Kashmir',
      sourceUrl: 'https://www.icloud.com/sharedalbum/#D2Qv34SXb0e_MTc9s7Ac4ywYBxwCAEQARog4ioTMH9D3EKdjNaFc8Hczs_oF0FGLrTusE-rI6QvJiU',
      caption: null,
      imageCount: 4,
      itemCount: 4,
      images: [],
      readOnly: false,
      pinnedAt: null,
      deviceLabel: null,
      layout: 'compact',
    }
    const scanCalls: Record<string, unknown>[] = []
    const createCalls: Record<string, unknown>[] = []
    const defaultFetch = globals.fetch
    globals.fetch = (async (url: string, init?: { method?: string; body?: unknown }) => {
      const path = String(url)
      const method = init?.method ?? 'GET'
      if (method === 'POST' && path.endsWith('/api/galleries/scan')) {
        scanCalls.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
        return new Response(JSON.stringify({ scan: { title: 'Kashmir' } }), { status: 200 })
      }
      if (method === 'POST' && path.endsWith('/api/galleries')) {
        createCalls.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
        return new Response(JSON.stringify({ gallery: cloudGallery }), { status: 200 })
      }
      if (path.endsWith('/api/galleries')) {
        return new Response(JSON.stringify({ galleries: [cloudGallery] }), { status: 200 })
      }
      if (path.endsWith('/api/device-galleries')) {
        return new Response(JSON.stringify({ galleries: [] }), { status: 200 })
      }
      if (path.endsWith('/api/account')) {
        return new Response(JSON.stringify({ ownerSlug: 'thecontrarian' }), { status: 200 })
      }
      return new Response(JSON.stringify({}), { status: 404 })
    }) as unknown as typeof fetch
    try {
      const container = await mount(true)
      byText(container, '+ Add Gallery')!.click()
      await settle()
      ;(row(container, 'A shared cloud link') as HTMLButtonElement).click()
      await settle()

      const input = container.querySelector<HTMLInputElement>('.m-sheet input[type="url"]')!
      const url = cloudGallery.sourceUrl
      setInput(input, url)
      input.dispatchEvent(new dom.Event('change', { bubbles: true }) as unknown as Event)
      await settle()

      expect(scanCalls).toHaveLength(1)
      expect(scanCalls[0]?.url).toBe(url)
      expect(String(scanCalls[0]?.url)).toContain('#D2Qv34SXb0e')

      sheetButton(container, 'Create gallery')!.click()
      await settle()
      expect(createCalls).toHaveLength(1)
      expect(createCalls[0]?.url).toBe(url)
    } finally {
      globals.fetch = defaultFetch
    }
  })

  test('an unreadable cloud link reports the provider error, keeping the sheet open', async () => {
    const defaultFetch = globals.fetch
    globals.fetch = (async (url: string, init?: { method?: string }) => {
      const path = String(url)
      if (init?.method === 'POST' && path.endsWith('/api/galleries/scan')) {
        return new Response(JSON.stringify({ error: 'That shared link has expired' }), { status: 422 })
      }
      if (path.endsWith('/api/device-galleries')) return new Response(JSON.stringify({ galleries: [] }), { status: 200 })
      if (path.endsWith('/api/galleries')) return new Response(JSON.stringify({ galleries: [] }), { status: 200 })
      if (path.endsWith('/api/account')) return new Response(JSON.stringify({ ownerSlug: 'thecontrarian' }), { status: 200 })
      return new Response(JSON.stringify({}), { status: 404 })
    }) as unknown as typeof fetch
    try {
      const container = await mount(true)
      byText(container, '+ Add Gallery')!.click()
      await settle()
      ;(row(container, 'A shared cloud link') as HTMLButtonElement).click()
      await settle()
      const input = container.querySelector<HTMLInputElement>('.m-sheet input[type="url"]')!
      setInput(input, 'https://www.dropbox.com/scl/fo/dead/link')
      input.dispatchEvent(new dom.Event('change', { bubbles: true }) as unknown as Event)
      await settle()
      expect(container.querySelector('.m-sheet .m-error')?.textContent).toBe('That shared link has expired')
      // No optional fields, sheet stays open — the typo is fixable in place.
      expect(container.querySelector('.m-sheet textarea')).toBeNull()
      expect(container.querySelector('.m-sheet input[type="url"]')).not.toBeNull()
    } finally {
      globals.fetch = defaultFetch
    }
  })

  test('the rail keeps only the tier line — device and sync chatter is gone', async () => {
    const container = await mount(true, undefined, 'free')
    await settle()
    const rail = container.querySelector('.admin-rail')!
    expect(rail.textContent).toContain('Free User')
    const explore = rail.querySelector<HTMLButtonElement>('button.admin-upgrade-link')!
    expect(explore.textContent).toBe('Explore Visionary')
    expect(rail.querySelector('a.admin-upgrade-link')).toBeNull()
    explore.click()
    await settle()
    expect(container.textContent).toContain('Camera Roll · Italy')
    expect(container.querySelector('a.admin-upgrade-link')?.getAttribute('href')).toBe('mailto:mahesh@thecontrarian.in?subject=Manorama%20upgrade')
    expect(rail.textContent).not.toContain('This Mac')
    expect(rail.textContent).not.toContain('Catalogue synced')
    expect(rail.querySelector('.desktop-toast-stack .admin-toast')).toBeNull()
  })

  test('a folder add reports in a toast at the surface edge, never in the rail', async () => {
    const container = await mount(true)
    // Staged after mount — installTauri re-arms the folder dialog as empty.
    pickedFolder = '/Photos/empty'
    byText(container, '+ Add Gallery')!.click()
    await settle()
    ;(row(container, 'A folder on this Mac') as HTMLButtonElement).click()
    await settle()
    const toast = container.querySelector<HTMLElement>('.desktop-toast-stack .admin-toast')
    expect(toast?.textContent).toContain('That folder has no photos')
    // The visible toast is only a visual copy; the persistent announcer is
    // the live region assistive technology relies on.
    expect(toast?.getAttribute('role')).toBeNull()
    const announcer = (Array.from(dom.document.querySelectorAll('.m-sr-only[aria-live]')) as unknown as HTMLElement[])
      .find((region) => region.textContent?.includes('That folder has no photos'))
    expect(announcer).toBeDefined()
    const rail = container.querySelector('.admin-rail')!
    expect(rail.textContent).not.toContain('That folder has no photos')
    expect(rail.querySelector('.admin-toast')).toBeNull()
  })

  test('offline enrollment setup opens from Settings but stays gated by storage qualification', async () => {
    const container = await mount(true)
    container.querySelector<HTMLButtonElement>('button[aria-label="Settings"]')!.click()
    await settle()

    const offlineRow = row(container, 'Offline viewing')
    expect(offlineRow?.textContent).toContain('Not configured')
    const deviceKindCallsBefore = invokeCalls.filter((call) => call.command === 'device_kind').length
    const setup = [...offlineRow!.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === 'Set up')!
    setup.click()
    await settle()

    expect(container.querySelector('.m-sheet')?.textContent).toContain('Offline viewing is not available on this device')
    expect(container.querySelector('.m-sheet input[type="password"]')).toBeNull()
    expect(invokeCalls.filter((call) => call.command === 'device_kind').length).toBeGreaterThan(deviceKindCallsBefore)
    const commands = invokeCalls.map((call) => call.command)
    expect(commands.lastIndexOf('device_kind')).toBeLessThan(commands.lastIndexOf('vault_key_selftest'))
    expect(invokeCalls.some((call) => call.command === 'vault_key_selftest')).toBe(true)
    expect(invokeCalls.some((call) => call.command === 'library_lock_enroll')).toBe(false)
    expect(files['offline-library.json']).toBeUndefined()
  })

  /** Enrolled-online settings mounting: a sealed envelope, an active native
   *  record and the matching verifier in place before launch, then past the
   *  launch gate with the explicit online choice. */
  const mountEnrolledOnline = async (password: string, materialOverrides: Partial<LibraryLockMaterial> = {}, fileOverrides: Record<string, string> = {}) => {
    sessionToken = validSessionToken()
    const sealed = await sealSnapshot(password, {
      account: 'account',
      device: DEVICE_ID,
      origin: 'https://manorama.xyz',
      passwordGeneration: 1,
      snapshotGeneration: 1,
    }, snapshotPayload([]))
    lockMaterial = await activeLockMaterial({ digest: sealed.digest, kdf: sealed.spec, ...materialOverrides })
    lockVerifier = sealed.verifier
    const container = await mount(true, undefined, 'pro', {
      'offline-library.json': sealed.envelope,
      'library-prefs.json': JSON.stringify({ version: 2, hidden: [], lockRequired: true }),
      ...fileOverrides,
    })
    byText(container, 'Open full Library online')!.click()
    await waitFor(() => container.querySelector('.admin-page'))
    await settle()
    return { container, sealed }
  }

  const openSettings = async (container: HTMLElement) => {
    container.querySelector<HTMLButtonElement>('button[aria-label="Settings"]')!.click()
    await settle()
  }

  const submitSheetForm = async (container: HTMLElement) => {
    const form = container.querySelector('.m-sheet form')!
    form.dispatchEvent(new dom.Event('submit', { bubbles: true, cancelable: true }) as unknown as Event)
    await settle()
  }

  test('macOS keychain migration migrates one copy at a time with progress across the bridge', async () => {
    dom.document.documentElement.dataset.macosShell = '1'
    migrationPending = 3
    try {
      const { container } = await mountEnrolledOnline('correct library password')
      await openSettings(container)
      expect(await waitFor(() => row(container, 'Older saved copies'))).not.toBeNull()
      const migrationRow = row(container, 'Older saved copies')!
      expect(migrationRow.textContent).toContain('3 need migration')
      expect(migrationRow.textContent).not.toContain('secret')

      const migrate = [...migrationRow.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === 'Migrate…')!
      migrate.click()
      expect(await waitFor(() => migrationPending === 0)).toBe(true)
      expect(invokeCalls.filter((call) => call.command === 'vault_migrate_next').length).toBe(3)
      // Counts only ever cross the bridge — no account names, no values.
      for (const call of invokeCalls.filter((entry) => entry.command.startsWith('vault_migration') || entry.command === 'vault_migrate_next')) {
        expect(JSON.stringify(call.args ?? {})).not.toContain('manorama.gallery-key')
      }
      await settle()
    } finally {
      delete dom.document.documentElement.dataset.macosShell
    }
  })

  test('the migration row offers Stop only while a run is busy', async () => {
    dom.document.documentElement.dataset.macosShell = '1'
    migrationPending = 1
    try {
      const { container } = await mountEnrolledOnline('correct library password')
      await openSettings(container)
      expect(await waitFor(() => row(container, 'Older saved copies'))).not.toBeNull()
      const migrationRow = row(container, 'Older saved copies')!
      // Idle: the only action is Migrate — Stop belongs to a running loop.
      expect([...migrationRow.querySelectorAll('button')].some((button) => button.textContent === 'Stop')).toBe(false)
      expect([...migrationRow.querySelectorAll('button')].some((button) => button.textContent === 'Migrate…')).toBe(true)
    } finally {
      delete dom.document.documentElement.dataset.macosShell
    }
  })

  test('macOS keychain migration stops between items and resumes later through the same action', async () => {
    dom.document.documentElement.dataset.macosShell = '1'
    migrationPending = 3
    // One refusal mid-run: the loop ends immediately with an honest
    // remainder, and the same Migrate action resumes the rest later.
    migrationRefusalAt = 2
    try {
      const { container } = await mountEnrolledOnline('correct library password')
      await openSettings(container)
      expect(await waitFor(() => row(container, 'Older saved copies'))).not.toBeNull()

      const migrateButton = () => [...row(container, 'Older saved copies')!.querySelectorAll<HTMLButtonElement>('button')]
        .find((button) => button.textContent === 'Migrate…')!
      migrateButton().click()
      // First item migrates, the second step is refused — the run ends there.
      expect(await waitFor(() => migrationPending === 2)).toBe(true)
      expect(await waitFor(() => container.textContent?.includes('Migration paused'))).toBe(true)
      expect(invokeCalls.filter((call) => call.command === 'vault_migrate_next').length).toBe(2)

      // Resume: the remainder drains through the same action.
      migrateButton().click()
      expect(await waitFor(() => migrationPending === 0)).toBe(true)
      expect(await waitFor(() => container.textContent?.includes('are migrated'))).toBe(true)
    } finally {
      delete dom.document.documentElement.dataset.macosShell
    }
  })

  test('a generic storage failure never reads as the owner declining', async () => {
    dom.document.documentElement.dataset.macosShell = '1'
    migrationPending = 2
    migrationFailureAt = 1
    try {
      const { container } = await mountEnrolledOnline('correct library password')
      await openSettings(container)
      expect(await waitFor(() => row(container, 'Older saved copies'))).not.toBeNull()
      const migrateButton = [...row(container, 'Older saved copies')!.querySelectorAll<HTMLButtonElement>('button')]
        .find((button) => button.textContent === 'Migrate…')!
      migrateButton.click()
      expect(await waitFor(() => container.textContent?.includes('Migration could not continue'))).toBe(true)
      expect(container.textContent).not.toContain('one was declined')
      // The Migrate action returns after the run ends — the failure is not a dead end.
      expect(await waitFor(() => [...row(container, 'Older saved copies')!.querySelectorAll<HTMLButtonElement>('button')]
        .some((button) => button.textContent === 'Migrate…'))).toBe(true)
    } finally {
      delete dom.document.documentElement.dataset.macosShell
    }
  })

  test('closing Settings stops a running migration between items', async () => {
    dom.document.documentElement.dataset.macosShell = '1'
    migrationPending = 50
    try {
      const { container } = await mountEnrolledOnline('correct library password')
      await openSettings(container)
      expect(await waitFor(() => row(container, 'Older saved copies'))).not.toBeNull()
      const migrateButton = [...row(container, 'Older saved copies')!.querySelectorAll<HTMLButtonElement>('button')]
        .find((button) => button.textContent === 'Migrate…')!
      migrateButton.click()
      // Let the run start, then close the surface it belongs to mid-run.
      expect(await waitFor(() => migrationPending < 50)).toBe(true)
      container.querySelector<HTMLButtonElement>('button[aria-label="Settings"]')!.click()
      await settle()
      const remainder = migrationPending
      expect(remainder).toBeGreaterThan(0)
      // Nothing migrates after the close — the loop ended between items.
      await settle()
      expect(migrationPending).toBe(remainder)
    } finally {
      delete dom.document.documentElement.dataset.macosShell
    }
  })

  test('enrolled Settings names the real expiry and offers password management and turn-off', async () => {
    const { container } = await mountEnrolledOnline('correct library password')
    await openSettings(container)
    const offlineRow = row(container, 'Offline viewing')!
    expect(offlineRow.textContent).toContain('Enabled')
    expect([...offlineRow.querySelectorAll('button')].some((button) => button.textContent === 'Turn off…')).toBe(true)
    const passwordRow = row(container, 'Library password')!
    expect([...passwordRow.querySelectorAll('button')].some((button) => button.textContent === 'Change…')).toBe(true)
    // The note speaks the record's own expiry, never a paraphrase — the
    // launch material is a week out, so this is the future tense.
    const group = offlineRow.closest('.offline-settings-row-focus')!
    expect(group.textContent).toContain('Offline viewing ends on')
  })

  test('turning off offline viewing asks, revokes through the native transition, and turns the row around', async () => {
    const { container } = await mountEnrolledOnline('correct library password')
    await openSettings(container)
    const offlineRow = () => row(container, 'Offline viewing')!
    ;[...offlineRow().querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === 'Turn off…')!.click()
    await settle()
    // The confirmation says what survives: the Vault copies and Hidden
    // protection. Nothing is deleted here.
    const sheet = container.querySelector('.m-sheet')!
    expect(sheet.textContent).toContain('Saved photographs stay in the Vault')
    expect(sheet.textContent).toContain('hidden galleries stay protected')
    const revokesBefore = invokeCalls.filter((call) => call.command === 'library_lock_revoke').length
    ;[...sheet.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === 'Turn off')!.click()
    await settle()
    expect(invokeCalls.filter((call) => call.command === 'library_lock_revoke')).toHaveLength(revokesBefore + 1)
    await waitFor(() => row(container, 'Offline viewing')?.textContent?.includes('Disabled'))
    expect(offlineRow().textContent).toContain('Disabled')
    expect([...offlineRow().querySelectorAll('button')].some((button) => button.textContent === 'Turn on')).toBe(true)
    // Hidden protection is untouched: the verifier and the lock requirement
    // survive the grant revocation exactly as the plan demands.
    expect(lockMaterial!.state).toBe('revoked')
    expect(JSON.parse(files['library-prefs.json']).lockRequired).toBe(true)
  })

  test('cancelling the turn-off confirmation revokes nothing', async () => {
    const { container } = await mountEnrolledOnline('correct library password')
    await openSettings(container)
    ;[...row(container, 'Offline viewing')!.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === 'Turn off…')!.click()
    await settle()
    const sheet = container.querySelector('.m-sheet')!
    const revokesBefore = invokeCalls.filter((call) => call.command === 'library_lock_revoke').length
    ;[...sheet.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === 'Cancel')!.click()
    await settle()
    expect(invokeCalls.filter((call) => call.command === 'library_lock_revoke')).toHaveLength(revokesBefore)
    expect(lockMaterial!.state).toBe('active')
    expect(container.querySelector('.m-sheet')).toBeNull()
  })

  test('turning on again re-proves the sign-in and reactivates through the native transition', async () => {
    const { container } = await mountEnrolledOnline('correct library password', { state: 'revoked' })
    await openSettings(container)
    const offlineRow = () => row(container, 'Offline viewing')!
    expect(offlineRow().textContent).toContain('Disabled')
    const accountBefore = invokeCalls.filter((call) => call.command === 'library_lock_reactivate').length
    ;[...offlineRow().querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === 'Turn on')!.click()
    await settle()
    await waitFor(() => row(container, 'Offline viewing')?.textContent?.includes('Enabled'))
    expect(invokeCalls.filter((call) => call.command === 'library_lock_reactivate')).toHaveLength(accountBefore + 1)
    expect(lockMaterial!.state).toBe('active')
    // The row is whole again: the expiry sentence returns with the grant.
    expect(offlineRow().closest('.offline-settings-row-focus')!.textContent).toContain('Offline viewing ends on')
  })

  test('changing the Library password rotates through the native transition and rewrites the envelope', async () => {
    const password = 'correct library password'
    const { container } = await mountEnrolledOnline(password)
    await openSettings(container)
    const before = { generation: lockMaterial!.passwordGeneration, envelope: files['offline-library.json'] }
    ;[...row(container, 'Library password')!.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === 'Change…')!.click()
    await settle()
    expect(container.querySelector('.m-sheet')?.textContent).toContain('Change Library password')
    const inputs = () => [...container.querySelectorAll<HTMLInputElement>('.m-sheet input[type="password"]')]
    expect(inputs()).toHaveLength(3)
    setInput(inputs()[0], password)
    setInput(inputs()[1], 'a brand new library password')
    setInput(inputs()[2], 'a brand new library password')
    await settle()
    await submitSheetForm(container)
    await waitFor(() => invokeCalls.some((call) => call.command === 'library_lock_rotate_password'))
    // The rotation is real: candidate first through the persistent verifier,
    // then the atomic transition, then the envelope replacement — and the
    // record generation moved exactly once.
    expect(invokeCalls.some((call) => call.command === 'library_lock_verify_password')).toBe(true)
    expect(lockMaterial!.passwordGeneration).toBe(before.generation + 1)
    expect(files['offline-library.json']).not.toBe(before.envelope)
    await waitFor(() => container.querySelector('.m-sheet') === null)
    expect(container.textContent).toContain('Library password')
  })

  test('a wrong current password rotates nothing', async () => {
    const { container } = await mountEnrolledOnline('correct library password')
    await openSettings(container)
    const before = { generation: lockMaterial!.passwordGeneration, digest: lockMaterial!.digest }
    ;[...row(container, 'Library password')!.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === 'Change…')!.click()
    await settle()
    const inputs = () => [...container.querySelectorAll<HTMLInputElement>('.m-sheet input[type="password"]')]
    setInput(inputs()[0], 'the wrong password altogether')
    setInput(inputs()[1], 'a brand new library password')
    setInput(inputs()[2], 'a brand new library password')
    await settle()
    await submitSheetForm(container)
    await waitFor(() => container.querySelector('.m-sheet')?.textContent?.includes('does not match'))
    expect(invokeCalls.some((call) => call.command === 'library_lock_rotate_password')).toBe(false)
    expect(lockMaterial!.passwordGeneration).toBe(before.generation)
    expect(lockMaterial!.digest).toBe(before.digest)
  })

  test('resetting the Library password rides the proof-only ceremony and rebuilds from current custody', async () => {
    // An empty catalogue keeps the ownership rebuild on the cloud-only path:
    // what this test proves is the ceremony, the proof binding and the reset
    // transition — folder probing has its own enrollment coverage.
    const emptyCatalogue = JSON.stringify({ version: 1, deviceId: DEVICE_ID, deviceLabel: 'This Mac', galleries: [] })
    const { container } = await mountEnrolledOnline('correct library password', {}, { 'catalogue.json': emptyCatalogue })
    await openSettings(container)
    // The browser ceremony completes through the deep-link machinery, and
    // the exchange answers a fresh valid session for the same account.
    const defaultFetch = globals.fetch
    const ceremonyToken = validSessionToken()
    globals.fetch = (async (url: string, init?: RequestInit) => {
      const path = String(url)
      if (path.endsWith('/api/auth/desktop/exchange')) {
        return new Response(JSON.stringify({ token: ceremonyToken, ownerSlug: 'thecontrarian' }), { status: 200 })
      }
      return (defaultFetch as typeof fetch)(url, init)
    }) as unknown as typeof fetch
    try {
      ;[...row(container, 'Library password')!.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === 'Change…')!.click()
      await settle()
      byText(container.querySelector('.m-sheet') as HTMLElement, 'Forgot the current password?')!.click()
      await settle()
      byText(container.querySelector('.m-sheet') as HTMLElement, 'Continue with Dropbox')!.click()
      await settle()
      expect(container.querySelector('.m-sheet')?.textContent).toContain('Finish signing in in your browser')
      // No ordinary sign-in completes from what arrives next: the ceremony
      // claims the handoff before the ordinary path ever sees it.
      const storesBefore = invokeCalls.filter((call) => call.command === 'write_private_file'
        && (call.args as Record<string, unknown>)?.name === 'session.json').length
      ;(dom as unknown as { __manoramaEmitEvent: (event: string, payload: unknown) => void })
        .__manoramaEmitEvent('manorama://deep-link', 'in.thecontrarian.manorama.desktop://auth/callback?handoff=reset-proof')
      await waitFor(() => container.querySelector('.m-sheet')?.textContent?.includes('Choose the new Library password'))
      expect(invokeCalls.filter((call) => call.command === 'write_private_file'
        && (call.args as Record<string, unknown>)?.name === 'session.json')).toHaveLength(storesBefore)
      const inputs = () => [...container.querySelectorAll<HTMLInputElement>('.m-sheet input[type="password"]')]
      expect(inputs()).toHaveLength(2)
      setInput(inputs()[0], 'a reset library password')
      setInput(inputs()[1], 'a reset library password')
      await settle()
      const generationBefore = lockMaterial!.passwordGeneration
      await submitSheetForm(container)
      await waitFor(() => lockMaterial!.passwordGeneration === generationBefore + 1)
      expect(invokeCalls.some((call) => call.command === 'library_lock_reset_password')).toBe(true)
      // Reset preserves grant state exactly — it never itself re-enables.
      expect(lockMaterial!.state).toBe('active')
      await waitFor(() => container.querySelector('.m-sheet') === null)
      expect(container.textContent).toContain('password was reset')
    } finally {
      globals.fetch = defaultFetch
    }
  })

  test('the gear opens the shared Settings with the web groups and the Mac device rows', async () => {
    const container = await mount(true)
    container.querySelector<HTMLButtonElement>('button[aria-label="Settings"]')!.click()
    await settle()
    const screen = container.querySelector<HTMLElement>('.web-settings')!
    expect(screen).not.toBeNull()
    expect(screen.getAttribute('data-screen')).toBe('settings')
    const groups = [...screen.querySelectorAll('.m-actiongroup-label')].map((el) => el.textContent)
    for (const label of ['Account', 'Sign-in methods', 'Allowance', 'Appearance', 'This Mac', 'About', 'Sign out and delete']) {
      expect(groups).toContain(label)
    }
    // The device group carries the real catalogue state.
    expect(screen.textContent).toContain('Sync now')
    expect(screen.textContent).toContain('title and photograph count')
    // The plan group names the tier and the three gallery counts; Temporary
    // galleries are a Free-tier concept and stay off a Visionary sheet.
    expect(screen.textContent).toContain('Visionary')
    expect(row(screen, 'Galleries')?.querySelector('.m-actionrow-value')?.textContent).toBe('2')
    expect(screen.textContent).toContain('Hidden galleries')
    expect(screen.textContent).not.toContain('Temporary galleries')
    // The byline is gone — the About group carries a plain copyright notice.
    expect(screen.textContent).toContain('© 2026 Mahesh Shantaram / thecontrarian.in')
    // Sync feedback appears while the sync runs and reports its outcome —
    // the PUT is held open so the syncing state can be observed at rest.
    const defaultFetch = globals.fetch
    let releaseSync = () => {}
    globals.fetch = (async (url: string, init?: { method?: string }) => {
      const path = String(url)
      if (init?.method === 'PUT' && path.includes('/api/device-galleries/')) {
        await new Promise<void>((resolve) => { releaseSync = resolve })
        return new Response('{}', { status: 200 })
      }
      return (defaultFetch as typeof fetch)(url, init)
    }) as unknown as typeof fetch
    expect(screen.querySelector('.desktop-sync-progress')).toBeNull()
    const syncButton = [...screen.querySelectorAll('button')].find((b) => b.textContent === 'Sync now')!
    syncButton.click()
    await settle()
    expect(screen.querySelector('.desktop-sync-progress')).not.toBeNull()
    releaseSync()
    await settle()
    globals.fetch = defaultFetch
    expect(screen.querySelector('.desktop-sync-progress')).toBeNull()
    expect(screen.textContent).toContain('Up to date')
    // Settings takes over the galleries column: the rail stays mounted and
    // the list is hidden, not replaced by a page or a floating sheet.
    expect(screen.classList.contains('web-settings--pane')).toBe(true)
    expect(screen.closest('.m-sheet')).toBeNull()
    const rail = container.querySelector<HTMLElement>('.admin-rail')!
    expect(rail).not.toBeNull()
    expect(rail.hasAttribute('hidden')).toBe(false)
    expect(container.querySelector('.gallery-list')!.hasAttribute('hidden')).toBe(true)
    // The pane's own back affordance returns to the Library — and the rail's
    // gear is a toggle now, expanded while Settings is up.
    expect(rail.querySelector('[aria-label="Settings"]')!.getAttribute('aria-expanded')).toBe('true')
    ;(screen.querySelector('[aria-label="Back to the library"]') as HTMLButtonElement).click()
    await settle()
    // The pane fades out before it leaves — still mounted, mid-exit, while
    // the list is already back beneath it so the handoff is a dissolve.
    expect(container.querySelector('.web-settings--pane.is-closing')).not.toBeNull()
    expect(container.querySelector('.gallery-list')!.hasAttribute('hidden')).toBe(false)
    await new Promise((resolve) => setTimeout(resolve, 300))
    await settle()
    expect(container.querySelector('.web-settings')).toBeNull()
    expect(container.querySelector('.gallery-list')!.hasAttribute('hidden')).toBe(false)
  })

  test('the next sign-in after sign-out waits for the native auth-sheet wipe', async () => {
    const container = await mount(true)
    const internals = (dom as unknown as {
      __TAURI_INTERNALS__: {
        invoke: (command: string, args?: Record<string, unknown> | Uint8Array, options?: { headers?: Record<string, string> }) => Promise<unknown>
      }
    }).__TAURI_INTERNALS__
    const originalInvoke = internals.invoke
    let releaseWipe: () => void = () => {}
    internals.invoke = (command, args, options) => {
      if (command === 'auth_forget_provider_session') {
        return new Promise((resolve) => { releaseWipe = () => resolve(null) })
      }
      return originalInvoke(command, args, options)
    }

    container.querySelector<HTMLButtonElement>('button[aria-label="Settings"]')!.click()
    await settle()
    invokeCalls = []
    byText(container, 'Sign out')!.click()
    await settle()
    expect(files['session.json']).toBeUndefined()
    expect(container.querySelector('.desktop-welcome')).not.toBeNull()

    const authUrls = () => invokeCalls
      .filter((call) => call.command === 'plugin:opener|open_url')
      .map((call) => String(call.args?.url))
    container.querySelector<HTMLButtonElement>('button[aria-label="Continue with Dropbox"]')!.click()
    await settle()
    expect(authUrls()).toEqual([])
    releaseWipe()
    await settle()
    expect(authUrls().some((url) => url.includes('/auth/dropbox'))).toBe(true)
  })

  test('sign out still completes where the shell has no auth-sheet wipe command', async () => {
    const container = await mount(true)
    const internals = (dom as unknown as {
      __TAURI_INTERNALS__: {
        invoke: (command: string, args?: Record<string, unknown> | Uint8Array, options?: { headers?: Record<string, string> }) => Promise<unknown>
      }
    }).__TAURI_INTERNALS__
    const originalInvoke = internals.invoke
    let attempted = false
    internals.invoke = (command, args, options) => {
      if (command === 'auth_forget_provider_session') {
        attempted = true
        return Promise.reject(new Error('command not found'))
      }
      return originalInvoke(command, args, options)
    }

    container.querySelector<HTMLButtonElement>('button[aria-label="Settings"]')!.click()
    await settle()
    byText(container, 'Sign out')!.click()
    await settle()
    expect(attempted).toBe(true)
    expect(files['session.json']).toBeUndefined()
    expect(container.querySelector('.desktop-welcome')).not.toBeNull()
  })

  test('an encrypted cloud gallery opens in-app — never on a locked browser page', async () => {
    const locked = {
      id: 'gallery-0000-0000-0000-000000000001',
      slug: 'locked-album',
      title: 'Vault album',
      sourceUrl: 'https://mega.nz/folder/AbC12345#kEY12345',
      caption: null,
      imageCount: 0,
      itemCount: 0,
      images: [],
      readOnly: false,
      pinnedAt: null,
      deviceLabel: null,
      layout: 'compact',
    }
    const defaultFetch = globals.fetch
    globals.fetch = (async (url: string) => {
      const path = String(url)
      if (path.endsWith('/api/galleries')) return new Response(JSON.stringify({ galleries: [locked] }), { status: 200 })
      if (path.endsWith('/api/device-galleries')) return new Response(JSON.stringify({ galleries: [] }), { status: 200 })
      if (path.endsWith('/api/account')) return new Response(JSON.stringify({ ownerSlug: 'thecontrarian' }), { status: 200 })
      if (path.includes('/api/gallery/')) {
        return new Response(JSON.stringify({
          manifest: { slug: 'locked-album', title: 'Vault album', caption: '', date: '', images: [] },
          settings: null,
        }), { status: 200 })
      }
      return new Response(JSON.stringify({}), { status: 404 })
    }) as unknown as typeof fetch
    try {
      const container = await mount(true)
      const title = [...container.querySelectorAll<HTMLElement>('.lib-card-title')].find((el) => el.textContent === 'Vault album')!
      expect(title).not.toBeUndefined()
      title.click()
      await settle()
      // The app mounted the shared encrypted surface — the system browser
      // was never asked to open the gallery.
      expect(invokeCalls.some((call) => call.command === 'plugin:opener|open_url')).toBe(false)
      expect(container.querySelector('.encrypted-locked')).not.toBeNull()
      expect(container.textContent).toContain('This gallery is locked on this device')
      expect(container.textContent).toContain('provider link')
    } finally {
      globals.fetch = defaultFetch
    }
  })

  const accountGallery = {
    slug: 'kashmir',
    title: 'kashmir, in winter',
    sourceUrl: 'https://www.dropbox.com/scl/fo/x',
    caption: '',
    imageCount: 0,
    itemCount: 0,
    images: [],
    readOnly: false,
    pinnedAt: null,
    id: 'gallery-0000-0000-0000-000000000009',
  }
  const withGallery = (calls: { url: string; method?: string; body?: string }[], gallery: unknown = accountGallery) => {
    const defaultFetch = globals.fetch
    globals.fetch = (async (url: string, init?: { method?: string; body?: string }) => {
      const path = String(url)
      calls.push({ url: path, method: init?.method, body: init?.body })
      if (path.endsWith('/api/galleries')) return new Response(JSON.stringify({ galleries: [gallery] }), { status: 200 })
      if (path.endsWith('/api/device-galleries')) return new Response(JSON.stringify({ galleries: [] }), { status: 200 })
      if (path.endsWith('/api/account')) return new Response(JSON.stringify({ ownerSlug: 'thecontrarian' }), { status: 200 })
      if (path.endsWith('/pin') || path.endsWith('/refresh')) return new Response(JSON.stringify({}), { status: 200 })
      if (init?.method === 'DELETE') return new Response(JSON.stringify({}), { status: 200 })
      return new Response(JSON.stringify({}), { status: 200 })
    }) as unknown as typeof fetch
    return () => { globals.fetch = defaultFetch }
  }

  test('the account menu pins, and removal runs inside Gallery settings', async () => {
    const calls: { url: string; method?: string; body?: string }[] = []
    const restore = withGallery(calls)
    try {
      const container = await mount(true)
      container.querySelector<HTMLButtonElement>('[aria-label="kashmir, in winter actions"]')!.click()
      await settle()
      menuItem(container, 'Pin gallery')!.click()
      await settle()
      const pin = calls.find((call) => call.url.endsWith('/api/galleries/kashmir/pin'))
      expect(pin?.method).toBe('PATCH')
      expect(pin?.body).toBe('{"pinned":true}')

      // Remove left the quick menu — it is the account card's Gallery
      // Settings panel's last row, behind its own inline confirm.
      container.querySelector<HTMLButtonElement>('[aria-label="kashmir, in winter actions"]')!.click()
      await settle()
      menuItem(container, 'More settings…')!.click()
      await settle()
      // Gallery Settings is final: the rest layer is mounted immediately.
      // It carries Reorder and Refresh in the shared row vocabulary; what it
      // never repeats are the card menu's own quick labels.
      for (const label of ['More Settings', 'Copy link', 'Reorder photos', 'Refresh gallery', 'Post to X']) {
        expect(row(container, label)).toBeUndefined()
      }
      const removeRow = [...container.querySelectorAll<HTMLElement>('.m-actionrow')]
        .find((el) => el.textContent?.includes('Remove from Library')) as HTMLElement
      expect(removeRow).toBeTruthy()
      removeRow.click()
      await settle()
      // The removal is a confirm step inside the panel — nothing is
      // deleted by the first tap alone.
      expect(calls.some((call) => call.method === 'DELETE')).toBe(false)
      const confirm = container.querySelector('.m-owner-confirm')
      expect(confirm).not.toBeNull()
      ;[...confirm!.querySelectorAll<HTMLButtonElement>('button')]
        .find((b) => b.textContent?.trim() === 'Remove')!.click()
      await settle()
      const del = calls.find((call) => call.method === 'DELETE' && call.url.endsWith('/api/galleries/kashmir'))
      expect(del).toBeDefined()
    } finally {
      restore()
    }
  })

  test('the account menu copies the gallery link, then opens gallery settings', async () => {
    const calls: { url: string; method?: string; body?: string }[] = []
    const restore = withGallery(calls)
    const written: string[] = []
    const previousNavigator = globals.navigator
    Object.defineProperty(globals, 'navigator', {
      configurable: true,
      writable: true,
      value: { clipboard: { writeText: (text: string) => { written.push(text); return Promise.resolve() } } },
    })
    try {
      const container = await mount(true)
      container.querySelector<HTMLButtonElement>('[aria-label="kashmir, in winter actions"]')!.click()
      await settle()
      // Copy link is a clipboard copy, nothing more — no sheet, no share UI.
      menuItem(container, 'Copy link')!.click()
      await settle()
      expect(written).toEqual(['https://manorama.xyz/thecontrarian/kashmir'])
      expect(container.querySelector('.desktop-toast-stack .admin-toast')?.textContent).toBe('Link copied — paste it anywhere')
      expect(container.querySelector('.m-share-address')).toBeNull()

      container.querySelector<HTMLButtonElement>('[aria-label="kashmir, in winter actions"]')!.click()
      await settle()
      menuItem(container, 'More settings…')!.click()
      await settle()
      // The final rest layer mounts directly, not a second quick-action menu.
      const panel = container.querySelector('.m-owner-panel')
      expect(panel).not.toBeNull()
      expect([...panel!.querySelectorAll('.m-actionrow-label')].map((el) => el.textContent)).toEqual([
        'Open gallery', 'View source', 'Name', 'Caption', 'Address', 'Reorder photographs',
        'Refresh gallery contents', 'Keep a copy on this Mac', 'Remove from Library',
      ])
      for (const label of ['More Settings', 'Copy link', 'Reorder photos', 'Refresh gallery', 'Post to X']) {
        expect(row(container, label)).toBeUndefined()
      }
    } finally {
      restore()
      Object.defineProperty(globals, 'navigator', { configurable: true, writable: true, value: previousNavigator })
    }
  })

  test('turning Keep a copy on starts the vault fill immediately', async () => {
    const calls: { url: string; method?: string; body?: string }[] = []
    const restore = withGallery(calls)
    try {
      const container = await mount(true)
      container.querySelector<HTMLButtonElement>('[aria-label="kashmir, in winter actions"]')!.click()
      await settle()
      menuItem(container, 'More settings…')!.click()
      await settle()
      const keep = container.querySelector<HTMLButtonElement>('.m-owner-panel [role="switch"]')!
      expect(keep.getAttribute('aria-checked')).toBe('false')
      keep.click()
      await settle()
      expect(keep.getAttribute('aria-checked')).toBe('true')
      // Keep is a save choice on the Mac too — the fill's manifest fetch
      // leaves the moment the switch lands, not the next time it opens.
      expect(calls.some((call) => call.url.endsWith('/api/gallery/thecontrarian/kashmir'))).toBe(true)
    } finally {
      restore()
    }
  })

  test('Gallery Settings shows a fill-only preview strip, never a scroller', async () => {
    const calls: { url: string; method?: string; body?: string }[] = []
    const gallery = {
      ...accountGallery,
      imageCount: 12,
      images: Array.from({ length: 12 }, (_, index) => ({
        id: `img-${index}`,
        filename: `photo-${index}.jpg`,
        src: `https://media.example/photo-${index}.jpg`,
        width: index % 3 === 0 ? 3000 : 4000,
        height: 3000,
        alt: '',
        hidden: false,
      })),
    }
    const restore = withGallery(calls, gallery)
    try {
      const container = await mount(true)
      container.querySelector<HTMLButtonElement>('[aria-label="kashmir, in winter actions"]')!.click()
      await settle()
      menuItem(container, 'More settings…')!.click()
      await settle()
      const rail = container.querySelector('.m-sheet .d-rail')!
      expect(rail).not.toBeNull()
      const frame = rail.querySelector<HTMLElement>('.admin-gallery-strip-frame')!
      expect(frame).not.toBeNull()
      const items = [...rail.querySelectorAll('.admin-gallery-strip-item')]
      // The frame cannot be measured under happy-dom, so the fallback mounts
      // its bounded window — the point is that it is never the whole gallery.
      expect(items.length).toBe(8)
      expect(items.length).toBeLessThan(gallery.images.length)
      // Each thumbnail still opens the gallery at its own index.
      expect(items[3]!.querySelector('a')!.getAttribute('aria-label')).toBe('kashmir, in winter, image 4 of 12')
      expect(items[3]!.querySelector('a')!.getAttribute('href')).toBe('https://manorama.xyz/thecontrarian/kashmir')
    } finally {
      restore()
    }
  })

  test('the account menu’s Post to X opens the photograph picker', async () => {
    const calls: { url: string; method?: string; body?: string }[] = []
    const restore = withGallery(calls)
    try {
      const container = await mount(true)
      container.querySelector<HTMLButtonElement>('[aria-label="kashmir, in winter actions"]')!.click()
      await settle()
      menuItem(container, 'Post to X')!.click()
      await settle()
      // The picker mounts over the Library and asks for the gallery's
      // manifest — the photographs it offers come from there.
      expect(container.querySelector('[data-post-to-x]')).not.toBeNull()
      expect(calls.some((call) => call.url.includes('/api/gallery/thecontrarian/kashmir'))).toBe(true)
    } finally {
      restore()
    }
  })

  test('the local card menu’s Post to X opens the picker straight off the disk', async () => {
    const container = await mount(true)
    container.querySelector<HTMLButtonElement>(`[aria-label="${TITLE} actions"]`)!.click()
    await settle()
    menuItem(container, 'Post to X')!.click()
    await settle()
    const picker = container.querySelector<HTMLElement>('[data-post-to-x]')
    expect(picker).not.toBeNull()
    // No manifest fetch — the catalogue record is the photo list.
    expect(picker!.getAttribute('aria-label')).toBe(`Post to X — ${TITLE}`)
    expect(picker!.querySelectorAll('.native-global-cell')).toHaveLength(2)
  })

  for (const state of ['unpublished', 'published'] as const) test(`the ${state} local card menu carries exactly the relevant verbs`, async () => {
    const defaultFetch = globals.fetch as typeof fetch
    globals.fetch = (async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/api/device-galleries') && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify({ galleries: state === 'published' ? [{
          id: GALLERY_ID, title: TITLE, sourceKind: 'folder', itemCount: 2,
          deviceId: DEVICE_ID, updatedAt: record.lastSeenAt, publicGallerySlug: 'italy-amore',
        }] : [] }), { status: 200 })
      }
      return defaultFetch(url, init)
    }) as unknown as typeof fetch
    try {
      const container = await mount(true)
      container.querySelector<HTMLButtonElement>(`[aria-label="${TITLE} actions"]`)!.click()
      await settle()
      // Common actions are all at Level0; publishing is offered only before
      // this Mac's synced row carries a public gallery address.
      const items = [...container.querySelectorAll<HTMLButtonElement>('.lib-menu button')].map((b) => b.textContent?.trim())
      expect(items).toEqual([
        'Pin gallery',
        'Hide this gallery',
        state === 'published' ? 'Copy link' : 'Publish this gallery',
        'Reorder photos',
        'Refresh gallery',
        'Post to X',
        'More settings…',
      ])
    } finally {
      globals.fetch = defaultFetch
    }
  })

  test('a local gallery’s guarded remove lives inside Gallery settings', async () => {
    const container = await mount(true)
    await openCardDetails(container)
    const removeRow = [...container.querySelectorAll<HTMLElement>('.m-actionrow')]
      .find((el) => el.textContent?.includes('Remove from Library')) as HTMLElement
    expect(removeRow).toBeTruthy()
    removeRow.click()
    await settle()
    expect(container.textContent).toContain('catalogue entry')
    expect(container.textContent).toContain('untouched')
    expect(container.querySelector(`[data-gallery-card="${GALLERY_ID}"]`)).not.toBeNull()
  })

  test('View source inside local settings asks the bridge to reveal the granted root', async () => {
    const container = await mount(true)
    await openCardDetails(container)
    const folderRow = [...container.querySelectorAll<HTMLElement>('.m-actionrow')]
      .find((el) => el.textContent?.includes('View source')) as HTMLElement
    expect(folderRow).toBeTruthy()
    folderRow.click()
    await settle()
    const call = invokeCalls.find((c) => c.command === 'reveal_gallery_root')
    expect(call?.args?.path).toBe(ROOT_PATH)
    expect(container.querySelector(`[data-gallery-card="${GALLERY_ID}"]`)).not.toBeNull()
  })

  test('Publish this gallery on a local card opens the shared publish sheet', async () => {
    const container = await mount(true)
    container.querySelector<HTMLButtonElement>(`[aria-label="${TITLE} actions"]`)!.click()
    await settle()
    menuItem(container, 'Publish this gallery')!.click()
    await settle()
    expect(container.querySelector('.desktop-share--sheet')).not.toBeNull()
  })

  test('Reorder photos on the local card menu opens the picker straight into Edit', async () => {
    const container = await mount(true)
    await openCardMenuAction(container, 'Reorder photos')
    expect(container.querySelector('[data-screen="local-details"]')).toBeNull()
    expect(container.querySelector('.viewer-picker-mode')?.textContent).toBe('Reorder Photos')
  })

  test('a local gallery pins a strip into Pinned galleries, keeps its Local card, and back', async () => {
    const calls: { url: string; method?: string }[] = []
    const defaultFetch = globals.fetch
    globals.fetch = (async (url: string, init?: { method?: string }) => {
      calls.push({ url: String(url), method: init?.method })
      if (String(url).endsWith('/api/account')) return new Response(JSON.stringify({ ownerSlug: 'thecontrarian' }), { status: 200 })
      return new Response(JSON.stringify({ galleries: [] }), { status: 200 })
    }) as unknown as typeof fetch
    try {
      const container = await mount(true)
      // Unpinned, the local is a compact cover card in its own section.
      expect(container.querySelector('#local-galleries-title')).not.toBeNull()
      const compact = container.querySelector(`[data-gallery-card="${GALLERY_ID}"]`)!
      expect(compact.classList.contains('lib-compact-card')).toBe(true)

      container.querySelector<HTMLButtonElement>(`[aria-label="${TITLE} actions"]`)!.click()
      await settle()
      menuItem(container, 'Pin gallery')!.click()
      await settle()

      // The pin lands in catalogue.json — the API is never asked; a local
      // record has no server row to PATCH.
      const saved = JSON.parse(files['catalogue.json']!) as { galleries: { pinnedAt?: string }[] }
      expect(saved.galleries[0]!.pinnedAt).toBeTruthy()
      expect(calls.some((call) => call.url.includes('/pin'))).toBe(false)

      // The pin adds a full strip in Pinned galleries — the card keeps its
      // compact cover back in Local. The section already says pinned, so
      // the title carries no redundant pin glyph.
      const pinnedSection = container.querySelector<HTMLElement>('[aria-labelledby="pinned-galleries-title"]')!
      const strip = pinnedSection.querySelector(`[data-gallery-card="${GALLERY_ID}"]`)!
      expect(strip.querySelector('.admin-gallery-strip')).not.toBeNull()
      expect(strip.querySelector('.lib-pin')).toBeNull()
      // The Local section stays — the same gallery still lists there as a
      // compact card alongside its new strip.
      const localSection = container.querySelector<HTMLElement>('[aria-labelledby="local-galleries-title"]')!
      const homeCard = localSection.querySelector(`[data-gallery-card="${GALLERY_ID}"]`)!
      expect(homeCard.classList.contains('lib-compact-card')).toBe(true)
      expect(homeCard.querySelector('.admin-gallery-strip')).toBeNull()

      strip.querySelector<HTMLButtonElement>(`[aria-label="${TITLE} actions"]`)!.click()
      await settle()
      menuItem(container, 'Unpin gallery')!.click()
      await settle()
      const unpinned = JSON.parse(files['catalogue.json']!) as { galleries: { pinnedAt?: string | null }[] }
      expect(unpinned.galleries[0]!.pinnedAt).toBeFalsy()
      const back = container.querySelector(`[data-gallery-card="${GALLERY_ID}"]`)!
      expect(back.classList.contains('lib-compact-card')).toBe(true)
    } finally {
      globals.fetch = defaultFetch
    }
  })

  test('a local gallery hides into the collapsed Hidden galleries section and back', async () => {
    const puts: { url: string; body: { hidden?: boolean } }[] = []
    const defaultFetch = globals.fetch
    globals.fetch = (async (url: string, init?: { method?: string; body?: string }) => {
      if (String(url).endsWith('/api/account')) return new Response(JSON.stringify({ ownerSlug: 'thecontrarian' }), { status: 200 })
      if (String(url).includes('/api/device-galleries') && init?.method === 'PUT') {
        puts.push({ url: String(url), body: JSON.parse(init.body ?? '{}') })
      }
      return new Response(JSON.stringify({ galleries: [] }), { status: 200 })
    }) as unknown as typeof fetch
    try {
      const container = await mount(true)
      const card = () => container.querySelector(`[data-gallery-card="${GALLERY_ID}"]`)
      const hiddenSection = () => container.querySelector<HTMLElement>('.lib-hidden-section')

      // Visible in the Local section; the Hidden section only exists once
      // something is hidden.
      expect(card()).not.toBeNull()
      expect(hiddenSection()).toBeNull()

      container.querySelector<HTMLButtonElement>(`[aria-label="${TITLE} actions"]`)!.click()
      await settle()
      menuItem(container, 'Hide this gallery')!.click()
      await settle()

      // Gone from the Local section, parked in collapsed "Hidden galleries",
      // and the flag lands on the record so the sync carries it to the
      // account's other devices.
      expect(container.querySelector('#local-galleries-title')).toBeNull()
      expect(hiddenSection()).not.toBeNull()
      expect(hiddenSection()!.querySelector('.lib-hidden-count')?.textContent).toBe('(1)')
      expect(hiddenSection()!.querySelector(`[data-gallery-card="${GALLERY_ID}"]`)).toBeNull()
      const saved = JSON.parse(files['catalogue.json']!) as { galleries: { hiddenAt?: string }[] }
      expect(saved.galleries[0]!.hiddenAt).toBeTruthy()
      expect(puts.some((put) => put.body.hidden === true)).toBe(true)

      // Expanding the section shows the card; its menu swaps to Unhide.
      hiddenSection()!.querySelector<HTMLButtonElement>('.lib-hidden-toggle')!.click()
      await settle()
      expect(hiddenSection()!.querySelector(`[data-gallery-card="${GALLERY_ID}"]`)).not.toBeNull()
      container.querySelector<HTMLButtonElement>(`[aria-label="${TITLE} actions"]`)!.click()
      await settle()
      menuItem(container, 'Unhide gallery')!.click()
      await settle()

      expect(hiddenSection()).toBeNull()
      expect(container.querySelector('#local-galleries-title')).not.toBeNull()
      expect(JSON.parse(files['catalogue.json']!).galleries[0].hiddenAt).toBeFalsy()
    } finally {
      globals.fetch = defaultFetch
    }
  })

  test('an account gallery hide PATCHes the server flag and the card drops out of Cloud galleries', async () => {
    const calls: { url: string; method?: string; body?: string }[] = []
    let kashmirHidden = false
    const defaultFetch = globals.fetch
    globals.fetch = (async (url: string, init?: { method?: string; body?: string }) => {
      calls.push({ url: String(url), method: init?.method, body: init?.body })
      if (String(url).endsWith('/api/account')) return new Response(JSON.stringify({ ownerSlug: 'thecontrarian' }), { status: 200 })
      if (String(url).includes('/api/galleries/kashmir/hide')) {
        kashmirHidden = JSON.parse(init?.body ?? '{}').hidden === true
      }
      if (String(url).endsWith('/api/galleries')) {
        return new Response(JSON.stringify({ galleries: [{
          id: 'g1', manifestVersion: 1, slug: 'kashmir', title: 'kashmir, in winter', caption: '', date: '',
          imageCount: 1, mediaCount: { stills: 1, videos: 0, hidden: 0 },
          sourceUrl: 'https://www.dropbox.com/scl/fo/x', createdAt: '2026-10-01T00:00:00.000Z',
          readOnly: false, pinnedAt: null, hiddenAt: kashmirHidden ? '2026-11-09T00:00:00.000Z' : null,
          images: [{ id: 'a', ref: undefined, filename: 'a.jpg', src: '/img/a.jpg', width: 4000, height: 3000, alt: '', placeholder: '', variants: [{ src: '/img/a-sm.jpg', width: 400, format: 'image/jpeg' }] }],
        }] }), { status: 200 })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    }) as unknown as typeof fetch
    try {
      sessionToken = validSessionToken()
      const lockPassword = 'correct library password'
      const lockSnapshot = await sealSnapshot(lockPassword, {
        account: 'account',
        device: DEVICE_ID,
        origin: 'https://manorama.xyz',
        passwordGeneration: 1,
        snapshotGeneration: 1,
      }, snapshotPayload([]))
      lockMaterial = await activeLockMaterial({ digest: lockSnapshot.digest, kdf: lockSnapshot.spec })
      lockVerifier = lockSnapshot.verifier
      const container = await mount(true, undefined, 'pro', {
        'offline-library.json': lockSnapshot.envelope,
        'library-prefs.json': JSON.stringify({ version: 2, hidden: [], lockRequired: true }),
      })
      byText(container, 'Open full Library online')!.click()
      await waitFor(() => container.querySelector<HTMLElement>('[aria-labelledby="lib-compact-title"]'))
      const accountSection = container.querySelector<HTMLElement>('[aria-labelledby="lib-compact-title"]')!
      expect(accountSection.querySelector(`[data-gallery-card="kashmir"]`)).not.toBeNull()

      accountSection.querySelector<HTMLButtonElement>(`[aria-label="kashmir, in winter actions"]`)!.click()
      await settle()
      menuItem(container, 'Hide this gallery')!.click()
      // The native block and refetch can outlive a fixed number of frames.
      await waitFor(() => kashmirHidden && container.querySelector('.lib-hidden-section'))

      // The PATCH went to the server; the refetch landed the flag and the
      // card moved to Hidden galleries.
      const hide = calls.find((call) => call.url.includes('/api/galleries/kashmir/hide'))
      expect(hide?.method).toBe('PATCH')
      expect(JSON.parse(hide?.body ?? '{}').hidden).toBe(true)
      const blockIndex = invokeCalls.findIndex((call) => call.command === 'library_lock_block')
      expect(blockIndex).toBeGreaterThanOrEqual(0)
      expect(invokeCalls[blockIndex]?.args?.idHash).toBe((await hexDigest('g1')).slice(0, 32))
      expect(invokeCalls[blockIndex]?.args?.idHash).not.toBe((await hexDigest('kashmir')).slice(0, 32))
      const hideIndex = calls.findIndex((call) => call.url.includes('/api/galleries/kashmir/hide'))
      expect(hideIndex).toBeGreaterThanOrEqual(0)
      expect(lockMaterial?.blocked).toEqual([invokeCalls[blockIndex]?.args?.idHash])
      const hiddenSection = container.querySelector<HTMLElement>('.lib-hidden-section')!
      expect(hiddenSection).not.toBeNull()
      hiddenSection.querySelector<HTMLButtonElement>('.lib-hidden-toggle')!.click()
      await settle()
      // Enrolled devices gate Hidden galleries behind the Library password.
      const gateField = container.querySelector<HTMLInputElement>('.m-sheet input[type="password"]')
      if (gateField) {
        setInput(gateField, lockPassword)
        await settle()
        sheetButton(container, 'Open')!.click()
        await settle()
      }
      expect(await waitFor(() => hiddenSection.querySelector(`[data-gallery-card="kashmir"]`))).not.toBeNull()
      expect(container.querySelector('[aria-labelledby="lib-compact-title"] [data-gallery-card="kashmir"]')).toBeNull()
    } finally {
      globals.fetch = defaultFetch
    }
  })

  test('hidden migration treats a missing account gallery as settled', async () => {
    const defaultFetch = globals.fetch
    globals.fetch = (async (url: string, init?: RequestInit) => {
      const path = String(url)
      const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      })
      if (init?.method === 'PATCH' && path.endsWith('/api/galleries/gone/hide')) return json({ error: 'not found' }, 404)
      if (path.endsWith('/api/account')) return json({ ownerSlug: 'thecontrarian', tier: 'pro' })
      if (path.endsWith('/api/galleries')) return json({ galleries: [] })
      if (path.endsWith('/api/device-galleries')) return json({ galleries: [] })
      if (path.endsWith('/api/devices')) return json({ devices: [selfDevice] })
      return json({})
    }) as unknown as typeof fetch
    try {
      await mount(true, undefined, 'pro', {
        'library-prefs.json': JSON.stringify({ version: 1, hidden: ['account:gone'] }),
      })
      await settle()
      // The missing row cannot become hidden, so the migration is complete:
      // the parked key is cleaned out rather than retried forever.
      expect(JSON.parse(files['library-prefs.json'])).toMatchObject({ hidden: [] })
    } finally {
      globals.fetch = defaultFetch
    }
  })

  test('a legacy Hidden galleries password preference no longer gates the section', async () => {
    const defaultFetch = globals.fetch
    globals.fetch = (async (url: string) => {
      if (String(url).endsWith('/api/account')) return new Response(JSON.stringify({ ownerSlug: 'thecontrarian' }), { status: 200 })
      return new Response(JSON.stringify({ galleries: [] }), { status: 200 })
    }) as unknown as typeof fetch
    try {
      const container = await mount(true, undefined, 'pro', {
        'library-prefs.json': JSON.stringify({
          version: 1,
          hidden: [`local:${GALLERY_ID}`],
          hiddenPassword: { salt: 'aa11', hash: await hashPassword('word', 'aa11') },
        }),
      })
      const toggle = () => container.querySelector<HTMLButtonElement>('.lib-hidden-toggle')!
      // Collapsed by default for screen privacy — but the signed-in owner is
      // the only user, so one deliberate expansion reveals directly. The
      // legacy hash still sitting in the preferences is inert.
      expect(container.querySelector(`[data-gallery-card="${GALLERY_ID}"]`)).toBeNull()
      toggle().click()
      await settle()
      expect(container.querySelector(`[data-gallery-card="${GALLERY_ID}"]`)).not.toBeNull()
      expect(container.querySelector('.m-sheet input[type="password"]')).toBeNull()
      // Collapsing conceals again; re-expanding reveals without asking.
      toggle().click()
      await settle()
      expect(container.querySelector(`[data-gallery-card="${GALLERY_ID}"]`)).toBeNull()
      toggle().click()
      await settle()
      expect(container.querySelector(`[data-gallery-card="${GALLERY_ID}"]`)).not.toBeNull()
      expect(container.querySelector('.m-sheet input[type="password"]')).toBeNull()
    } finally {
      globals.fetch = defaultFetch
    }
  })

  test('an enrolled device opens Hidden galleries online without a second proof', async () => {
    sessionToken = validSessionToken()
    const password = 'correct library password'
    const sealed = await sealSnapshot(password, {
      account: 'account',
      device: DEVICE_ID,
      origin: 'https://manorama.xyz',
      passwordGeneration: 1,
      snapshotGeneration: 1,
    }, snapshotPayload([]))
    lockMaterial = await activeLockMaterial({ digest: sealed.digest, kdf: sealed.spec })
    lockVerifier = sealed.verifier
    const defaultFetch = globals.fetch
    globals.fetch = (async (url: string) => {
      if (String(url).endsWith('/api/account')) return new Response(JSON.stringify({ ownerSlug: 'thecontrarian' }), { status: 200 })
      return new Response(JSON.stringify({ galleries: [] }), { status: 200 })
    }) as unknown as typeof fetch
    try {
      const container = await mount(true, undefined, 'pro', {
        'offline-library.json': sealed.envelope,
        'library-prefs.json': JSON.stringify({
          version: 2,
          lockRequired: true,
          hidden: [`local:${GALLERY_ID}`],
        }),
      })
      byText(container, 'Open full Library online')!.click()
      expect(await waitFor(() => container.querySelector('.admin-page'))).not.toBeNull()
      const toggle = () => container.querySelector<HTMLButtonElement>('.lib-hidden-toggle')!
      await waitFor(() => toggle())
      // Collapsed by default — expansion reveals directly, consuming no
      // native verification attempt because there is nothing left to verify.
      expect(container.querySelector(`[data-gallery-card="${GALLERY_ID}"]`)).toBeNull()
      toggle().click()
      await settle()
      expect(container.querySelector(`[data-gallery-card="${GALLERY_ID}"]`)).not.toBeNull()
      expect(container.querySelector('.m-sheet input[type="password"]')).toBeNull()
      expect(lockMaterial?.failedAttempts ?? 0).toBe(0)

      // Collapsing conceals again; re-expanding never asks.
      toggle().click()
      await settle()
      expect(container.querySelector(`[data-gallery-card="${GALLERY_ID}"]`)).toBeNull()
      toggle().click()
      await settle()
      expect(container.querySelector(`[data-gallery-card="${GALLERY_ID}"]`)).not.toBeNull()
      expect(container.querySelector('.m-sheet input[type="password"]')).toBeNull()
    } finally {
      globals.fetch = defaultFetch
    }
  })

  test('a Free account sees and syncs Local galleries with the folder choice enabled', async () => {
    const writes: string[] = []
    const defaultFetch = globals.fetch
    globals.fetch = (async (url: string, init?: { method?: string }) => {
      const path = String(url)
      if (path.includes('/api/device-galleries') && init?.method === 'PUT') writes.push(path)
      if (path.endsWith('/api/account')) return new Response(JSON.stringify({ ownerSlug: 'thecontrarian', tier: 'free' }), { status: 200 })
      if (path.endsWith('/api/galleries')) return new Response(JSON.stringify({ galleries: [] }), { status: 200 })
      if (path.endsWith('/api/device-galleries')) return new Response(JSON.stringify({ galleries: [] }), { status: 200 })
      return new Response(JSON.stringify({}), { status: 200 })
    }) as unknown as typeof fetch
    try {
      const container = await mount(true, undefined, 'free')
      await settle()
      // The catalogue still holds the gallery — the rule hides it, it is not deleted.
      expect(container.querySelector('#local-galleries-title')).not.toBeNull()
      expect(container.querySelector(`[data-gallery-card="${GALLERY_ID}"]`)).not.toBeNull()
      expect(container.querySelector('.admin-rail')?.textContent).toContain('Free User')
      // And nothing is synced upstream either — the rows are the device's own.
      expect(writes.length).toBeGreaterThan(0)

      byText(container, '+ Add Gallery')!.click()
      await settle()
      const folder = row(container, 'A folder on this Mac') as HTMLButtonElement
      expect(folder.disabled).toBe(false)
      expect(folder.textContent).not.toContain('Visionary')
      expect((row(container, 'A shared cloud link') as HTMLButtonElement).disabled).toBe(false)
    } finally {
      globals.fetch = defaultFetch
    }
  })

  test('a downgrade retains Local galleries while updating the stored account tier', async () => {
    const defaultFetch = globals.fetch
    globals.fetch = (async (url: string) => {
      const path = String(url)
      if (path.endsWith('/api/account')) return new Response(JSON.stringify({ ownerSlug: 'thecontrarian', tier: 'free' }), { status: 200 })
      if (path.endsWith('/api/galleries')) return new Response(JSON.stringify({ galleries: [] }), { status: 200 })
      if (path.endsWith('/api/device-galleries')) return new Response(JSON.stringify({ galleries: [] }), { status: 200 })
      return new Response(JSON.stringify({}), { status: 200 })
    }) as unknown as typeof fetch
    try {
      // The stored session still says Visionary — the account row says Free.
      const container = await mount(true, undefined, 'pro')
      await settle()
      expect(container.querySelector('#local-galleries-title')).not.toBeNull()
      expect(container.querySelector(`[data-gallery-card="${GALLERY_ID}"]`)).not.toBeNull()
      // The demotion is persisted, so the next launch stays honest.
      expect(JSON.parse(files['session.json']!).tier).toBe('free')
    } finally {
      globals.fetch = defaultFetch
    }
  })

  test('a stale sync preserves a newer lock without reviving editing', async () => {
    const defaultFetch = globals.fetch as typeof fetch
    const staleRead = deferred()
    let holdSyncRead = false
    let mirrorReadOnly = false
    const mirror = (readOnly: boolean) => ({
      id: GALLERY_ID, title: TITLE, sourceKind: 'folder', itemCount: 2,
      deviceId: DEVICE_ID, updatedAt: record.lastSeenAt, hidden: false, readOnly,
    })
    const json = (body: unknown) => new Response(JSON.stringify(body), {
      status: 200, headers: { 'content-type': 'application/json' },
    })
    globals.fetch = (async (url: string, init?: RequestInit) => {
      const path = String(url)
      if (path.endsWith('/api/device-galleries')) {
        // The sync read has no AbortSignal; the account effect's mirror read
        // does. Hold only the former so the newer refresh can land first.
        if (holdSyncRead && !init?.signal) await staleRead.promise
        return json({ galleries: [mirror(mirrorReadOnly)] })
      }
      if (init?.method === 'PUT' && path.includes('/api/device-galleries/')) {
        // This response belongs to the sync that began before the demotion.
        return json({ gallery: mirror(true) })
      }
      return defaultFetch(url, init)
    }) as unknown as typeof fetch
    try {
      const container = await mount(true, undefined, 'free')
      container.querySelector<HTMLButtonElement>('button[aria-label="Settings"]')!.click()
      await settle()
      const before = JSON.parse(files['catalogue.json']!) as { syncGeneration: number }
      holdSyncRead = true
      ;[...container.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === 'Sync now')!.click()
      await settle()
      expect(container.querySelector('.desktop-sync-progress')).not.toBeNull()

      mirrorReadOnly = false
      dom.document.dispatchEvent(new dom.Event('visibilitychange'))
      await settle()
      const refreshed = JSON.parse(files['catalogue.json']!) as {
        syncGeneration: number
        galleries: { readOnly?: boolean }[]
      }
      expect(refreshed.galleries[0]!.readOnly).toBe(false)
      expect(refreshed.syncGeneration).toBeGreaterThan(before.syncGeneration)

      mirrorReadOnly = true
      staleRead.resolve()
      holdSyncRead = false
      await settle()
      const afterStale = JSON.parse(files['catalogue.json']!) as {
        syncGeneration: number
        galleries: { readOnly?: boolean }[]
      }
      expect(afterStale.galleries[0]!.readOnly).toBe(true)
      // The terminal state may request the usual post-sync read; generations
      // only advance from there and never let the older result overwrite it.
      expect(afterStale.syncGeneration).toBeGreaterThanOrEqual(refreshed.syncGeneration)
      // The newer reconciliation owns a completed status, not an endless
      // spinner from the discarded older run.
      expect(container.querySelector('.desktop-sync-progress')).toBeNull()
      expect(container.textContent).toContain('Up to date')
    } finally {
      staleRead.resolve()
      globals.fetch = defaultFetch
    }
  })

  test('a fresh revival result still applies and reports Up to date', async () => {
    const defaultFetch = globals.fetch as typeof fetch
    let mirrorReadOnly = true
    const mirror = () => ({
      id: GALLERY_ID, title: TITLE, sourceKind: 'folder', itemCount: 2,
      deviceId: DEVICE_ID, updatedAt: record.lastSeenAt, hidden: false, readOnly: mirrorReadOnly,
    })
    const json = (body: unknown) => new Response(JSON.stringify(body), {
      status: 200, headers: { 'content-type': 'application/json' },
    })
    globals.fetch = (async (url: string, init?: RequestInit) => {
      const path = String(url)
      if (path.endsWith('/api/device-galleries')) return json({ galleries: [mirror()] })
      if (init?.method === 'PUT' && path.includes('/api/device-galleries/')) return json({ gallery: mirror() })
      return defaultFetch(url, init)
    }) as unknown as typeof fetch
    try {
      const container = await mount(true)
      expect(JSON.parse(files['catalogue.json']!).galleries[0].readOnly).toBe(true)
      container.querySelector<HTMLButtonElement>('button[aria-label="Settings"]')!.click()
      await settle()
      const before = JSON.parse(files['catalogue.json']!).syncGeneration as number

      mirrorReadOnly = false
      ;[...container.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === 'Sync now')!.click()
      await settle()

      const saved = JSON.parse(files['catalogue.json']!) as {
        syncGeneration: number
        galleries: { readOnly?: boolean }[]
      }
      expect(saved.galleries[0]!.readOnly).toBe(false)
      expect(saved.syncGeneration).toBeGreaterThan(before)
      expect(container.querySelector('.desktop-sync-progress')).toBeNull()
      expect(container.textContent).toContain('Up to date')
    } finally {
      globals.fetch = defaultFetch
    }
  })

  test('a deep-linked local gallery opens for a Free account', async () => {
    dom.window.history.replaceState(null, '', `http://localhost/?details=${GALLERY_ID}`)
    const container = await mount(true, undefined, 'free')
    expect(container.querySelector('[data-screen="local-details"]')).not.toBeNull()
    expect(container.querySelector('.admin-page')).not.toBeNull()
  })

  test('locking the Library disposes a saved-only gallery that finishes opening late', async () => {
    sessionToken = validSessionToken()
    const sealed = await emptyLockSnapshot()
    lockMaterial = await activeLockMaterial({ digest: sealed.digest, kdf: sealed.spec })
    lockVerifier = sealed.verifier
    const originalList = desktopOfflineStore.listGridGalleries
    const originalOpen = desktopOfflineStore.open
    const pending = deferred()
    let started = false
    let disposed = 0
    desktopOfflineStore.listGridGalleries = async () => [{
      owner: 'thecontrarian', slug: 'saved-only', galleryId: 'saved-only', title: 'Saved only', frames: [],
    }]
    desktopOfflineStore.open = async () => {
      started = true
      await pending.promise
      return { dispose() { disposed++ } } as NonNullable<Awaited<ReturnType<typeof originalOpen>>>
    }
    try {
      const container = await mount(true, undefined, 'pro', { 'offline-library.json': sealed.envelope })
      byText(container, 'Open full Library online')!.click()
      const cover = await waitFor(() => container.querySelector<HTMLAnchorElement>('[data-gallery-card="saved:saved-only"] .lib-compact-cover'))
      expect(cover).toBeTruthy()
      cover!.click()
      expect(started).toBe(true)
      byText(container, 'Lock Library')!.click()
      expect(await waitFor(() => container.querySelector('#library-password'))).toBeTruthy()
      pending.resolve()
      await settle()
      expect(disposed).toBe(1)
      expect(container.querySelector('.viewer-stage')).toBeNull()
      expect(container.querySelector('#library-password')).toBeTruthy()
    } finally {
      pending.resolve()
      desktopOfflineStore.open = originalOpen
      desktopOfflineStore.listGridGalleries = originalList
    }
  })

  test('a saved gallery opens from the vault — zero bytes over the wire', async () => {
    // Seed a complete saved copy through the real EncryptedVault: two image
    // entries plus the metadata entry that `open` verifies against. mount()
    // cannot be used — it reinstalls the seam and would wipe the seed — so
    // installTauri runs here and the render below repeats mount's tail.
    installTauri(true)
    const { desktopVault } = await import('../lib/vault')
    const { offlineGalleryId } = await import('../../native/lib/offline-gallery')
    const owner = 'thecontrarian'
    const slug = 'saved-album'
    const vaultGalleryId = await offlineGalleryId({ owner, slug })
    const still = (id: string) => ({
      id, filename: `${id}.jpg`, src: `https://media.example/${id}.jpg`,
      width: 4000, height: 3000, alt: id, c2pa: false,
      placeholder: 'data:image/svg+xml,%3Csvg/%3E',
    })
    const manifest = { slug, title: 'Saved Album', caption: '', date: '', images: [still('img-1'), still('img-2')] }
    const settings = {
      title: 'Saved Album', caption: '', date: '', curtainKicker: '', curtainPrompt: '',
      defaultMode: 'strip', defaultShowCaptions: false, defaultShowArrows: true,
      imageCaptions: {}, imageAlts: {},
    }
    await desktopVault.write(vaultGalleryId, 'thumb:img-1', new Uint8Array(64).fill(7))
    await desktopVault.write(vaultGalleryId, 'thumb:img-2', new Uint8Array(64).fill(9))
    await desktopVault.write(vaultGalleryId, 'offline-gallery:metadata:v1', new TextEncoder().encode(JSON.stringify({
      version: 1, owner, slug, manifest, settings,
      images: [
        { id: 'img-1', entryId: 'thumb:img-1', mimeType: 'image/jpeg' },
        { id: 'img-2', entryId: 'thumb:img-2', mimeType: 'image/jpeg' },
      ],
    })))
    // The lease materializes object URLs — happy-dom may not implement
    // createObjectURL, and the count is the proof bytes came out of the
    // vault, so a counting stand-in wraps whatever exists.
    let blobUrls = 0
    const priorCreateObjectURL = URL.createObjectURL
    URL.createObjectURL = ((...args: Parameters<typeof URL.createObjectURL>) => {
      blobUrls += 1
      return priorCreateObjectURL ? priorCreateObjectURL(...args) : `blob:vault-${blobUrls}`
    }) as typeof URL.createObjectURL
    if (typeof URL.revokeObjectURL !== 'function') URL.revokeObjectURL = () => {}

    const savedSummary = {
      id: 'gallery-0000-0000-0000-0000000000aa',
      slug, title: 'Saved Album', sourceUrl: null, caption: '',
      imageCount: 2, itemCount: 2,
      images: [{ id: 'img-1', src: 'https://media.example/img-1.jpg', width: 4000, height: 3000, hidden: false }],
      readOnly: false, pinnedAt: null, deviceLabel: null, layout: 'compact',
    }
    const calls: string[] = []
    const defaultFetch = globals.fetch
    globals.fetch = (async (url: string) => {
      calls.push(String(url))
      const path = String(url)
      if (path.endsWith('/api/galleries')) return new Response(JSON.stringify({ galleries: [savedSummary] }), { status: 200 })
      if (path.endsWith('/api/device-galleries')) return new Response(JSON.stringify({ galleries: [] }), { status: 200 })
      if (path.endsWith('/api/account')) return new Response(JSON.stringify({ ownerSlug: 'thecontrarian' }), { status: 200 })
      return new Response(JSON.stringify({}), { status: 200 })
    }) as unknown as typeof fetch
    try {
      const container = dom.document.createElement('div') as unknown as HTMLElement
      dom.document.body.appendChild(container as unknown as Parameters<typeof dom.document.body.appendChild>[0])
      mounts.mount(<Catalogue apiBase="https://manorama.xyz" />, container)
      // Vault reads are asynchronous; a fixed number of frames does not
      // establish that the account card has acquired its saved copy.
      const badge = await waitFor(() => container.querySelector('[data-gallery-card="saved-album"] .desktop-badge-saved'))
      expect(badge).not.toBeNull()
      const card = badge!.closest('[data-gallery-card]')

      calls.length = 0
      blobUrls = 0
      card!.querySelector<HTMLAnchorElement>('a.lib-compact-cover')!.click()

      // The viewer mounted, vault bytes were materialized as object URLs,
      // and not one API call — manifest or media — left the device.
      await waitFor(() => blobUrls > 0 && container.querySelector('.viewer-stage'))
      await settle()
      expect(container.querySelector('.viewer-stage')).not.toBeNull()
      expect(calls.filter((url) => url.includes('/api/'))).toEqual([])
      expect(blobUrls).toBeGreaterThan(0)
    } finally {
      globals.fetch = defaultFetch
      URL.createObjectURL = priorCreateObjectURL
    }
  }, 15000)

  test('a pinned account gallery renders its strip in Pinned galleries', async () => {
    const pinned = {
      id: 'gallery-0000-0000-0000-0000000000bb',
      slug: 'tcnwm', title: 'tech . city . night . work . m',
      sourceUrl: 'https://www.dropbox.com/scl/fo/o1sc4cp1sgfe4pnj7nf', caption: '',
      imageCount: 3, itemCount: 3,
      images: [
        { id: 'a1', filename: 'a1.jpg', src: '/api/dropbox/t/1', width: 4000, height: 3000, hidden: false },
        { id: 'a2', filename: 'a2.jpg', src: '/api/dropbox/t/2', width: 3000, height: 4000, hidden: false },
        { id: 'a3', filename: 'a3.jpg', src: '/api/dropbox/t/3', width: 4000, height: 3000, hidden: false },
      ],
      readOnly: false, pinnedAt: '2026-11-09T10:38:58.024Z', deviceLabel: null, layout: 'compact',
    }
    const defaultFetch = globals.fetch
    globals.fetch = (async (url: string) => {
      const path = String(url)
      if (path.endsWith('/api/galleries')) return new Response(JSON.stringify({ galleries: [pinned] }), { status: 200 })
      if (path.endsWith('/api/device-galleries')) return new Response(JSON.stringify({ galleries: [] }), { status: 200 })
      if (path.endsWith('/api/account')) return new Response(JSON.stringify({ ownerSlug: 'thecontrarian' }), { status: 200 })
      return new Response(JSON.stringify({}), { status: 200 })
    }) as unknown as typeof fetch
    try {
      const container = await mount(true)
      const section = container.querySelector('#pinned-galleries-title')?.closest('section')
      expect(section).not.toBeNull()
      const strip = section!.querySelector('.admin-gallery-strip')
      expect(strip?.querySelectorAll('.admin-gallery-strip-item').length).toBe(3)
      // …and the same gallery keeps its compact cover back in Cloud galleries.
      const cloud = container.querySelector('[aria-labelledby="lib-compact-title"]')
      const homeCard = cloud?.querySelector('[data-gallery-card="tcnwm"]')
      expect(homeCard?.classList.contains('lib-compact-card')).toBe(true)
      expect(homeCard?.querySelector('.admin-gallery-strip')).toBeNull()
    } finally {
      globals.fetch = defaultFetch
    }
  })

  test('a synced remote-device Local gallery row exposes ··· → Remove gallery and DELETEs /api/device-galleries/:id', async () => {
    const remoteRow = {
      id: 'dddddddd-1111-4222-8333-444444444444',
      title: 'manorama-boundary-disposable',
      sourceKind: 'folder',
      itemCount: 12,
      deviceId: DEVICE_ID,
      deviceLabel: 'Test Runner Mac',
      updatedAt: '2026-11-09T18:00:00.000Z',
    }
    const deleted: string[] = []
    const defaultFetch = globals.fetch
    globals.fetch = (async (url: string, init?: { method?: string }) => {
      const path = String(url)
      if (init?.method === 'DELETE' && path.includes('/api/device-galleries/')) {
        deleted.push(path)
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      if (path.endsWith('/api/device-galleries')) return new Response(JSON.stringify({ galleries: [remoteRow] }), { status: 200 })
      if (path.endsWith('/api/galleries')) return new Response(JSON.stringify({ galleries: [] }), { status: 200 })
      if (path.endsWith('/api/account')) return new Response(JSON.stringify({ ownerSlug: 'thecontrarian', tier: 'pro' }), { status: 200 })
      return new Response(JSON.stringify({}), { status: 200 })
    }) as unknown as typeof fetch
    try {
      const container = await mount(true)
      const card = container.querySelector<HTMLElement>(`[data-gallery-card="device:${remoteRow.id}"]`)
      expect(card).not.toBeNull()
      card!.querySelector<HTMLButtonElement>(`[aria-label="${remoteRow.title} actions"]`)!.click()
      await settle()
      menuItem(container, 'Remove gallery')!.click()
      await settle()
      menuItem(container, 'Remove gallery')!.click()
      await settle()
      expect(deleted).toEqual([`https://manorama.xyz/api/device-galleries/${remoteRow.id}`])
      expect(container.querySelector(`[data-gallery-card="device:${remoteRow.id}"]`)).toBeNull()
    } finally {
      globals.fetch = defaultFetch
    }
  })

  test('a synced row naming this Mac is a ghost — it says so, offers Link folder, and linking reuses the row id', async () => {
    // The row an earlier install synced before its catalogue was rebuilt:
    // this device's own deviceId, with no local record left to stand for it.
    const ghost = {
      id: 'eeeeeeee-1111-4222-8333-555555555555',
      title: 'UGANDA',
      sourceKind: 'folder',
      itemCount: 28,
      deviceId: DEVICE_ID,
      deviceLabel: 'This Mac',
      updatedAt: '2026-11-14T13:50:00.000Z',
    }
    const puts: string[] = []
    const defaultFetch = globals.fetch
    globals.fetch = (async (url: string, init?: { method?: string }) => {
      const path = String(url)
      if (init?.method === 'PUT' && path.includes('/api/device-galleries/')) {
        puts.push(path)
        return new Response(JSON.stringify({ gallery: ghost }), { status: 200 })
      }
      if (path.endsWith('/api/device-galleries')) return new Response(JSON.stringify({ galleries: [ghost] }), { status: 200 })
      if (path.endsWith('/api/galleries')) return new Response(JSON.stringify({ galleries: [] }), { status: 200 })
      if (path.endsWith('/api/account')) return new Response(JSON.stringify({ ownerSlug: 'thecontrarian', tier: 'pro' }), { status: 200 })
      return new Response(JSON.stringify({}), { status: 200 })
    }) as unknown as typeof fetch
    try {
      const container = await mount(true)
      const card = container.querySelector<HTMLElement>(`[data-gallery-card="device:${ghost.id}"]`)
      expect(card).not.toBeNull()
      // "Open it on that device" would send the owner looking for a machine
      // that does not exist — the ghost copy says what actually happened.
      expect(card!.textContent).toContain('on this Mac')
      expect(card!.textContent).not.toContain('open it on that device')
      const link = card!.querySelector<HTMLButtonElement>('.lib-card-action')
      expect(link).not.toBeNull()
      pickedFolder = '/Users/home/Pictures/uganda'
      dirs['/Users/home/Pictures/uganda'] = [
        { name: 'MS202201-uganda01.jpg', isDirectory: false, isFile: true },
        { name: 'MS202201-uganda02.jpg', isDirectory: false, isFile: true },
      ]
      link!.click()
      await settle()
      // The record reuses the row's id, so the routine sync PUTs over the
      // ghost rather than leaving a second stale mirror behind.
      const saved = JSON.parse(files['catalogue.json']!) as { galleries: { id: string; title: string; rootPath: string }[] }
      const linked = saved.galleries.find((gallery) => gallery.id === ghost.id)
      expect(linked?.rootPath).toBe('/Users/home/Pictures/uganda')
      expect(linked?.title).toBe('UGANDA')
      expect(puts).toContain(`https://manorama.xyz/api/device-galleries/${ghost.id}`)
      // And the ghost card is a real local card now.
      expect(container.querySelector(`[data-gallery-card="device:${ghost.id}"]`)).toBeNull()
      expect(container.querySelector(`.lib-compact-card[data-gallery-card="${ghost.id}"]`)).not.toBeNull()
    } finally {
      globals.fetch = defaultFetch
    }
  })
})

/** The account's second Mac — same kind, its own number and colour. */
const otherDevice = {
  id: '99999999-1111-4222-8333-444444444444',
  kind: 'mac',
  ordinal: 2,
  colour: 1,
  firstSeenAt: '2026-10-02T00:00:00.000Z',
  lastSeenAt: '2026-11-09T18:00:00.000Z',
}

const remoteRow = {
  id: 'dddddddd-1111-4222-8333-444444444444',
  title: 'manorama-boundary-disposable',
  sourceKind: 'folder' as const,
  itemCount: 12,
  deviceId: otherDevice.id,
  updatedAt: '2026-11-09T18:00:00.000Z',
}

/** A fetch stub that answers the device list, the mirrors, the account and
 *  the gallery feed — the four reads the Library makes. */
const accountFetch = (options: {
  devices?: unknown[]
  mirrors?: unknown[] | (() => unknown[])
  onPut?: (url: string, body: string) => void
  onDelete?: (url: string) => void
} = {}) => (async (url: string, init?: RequestInit) => {
  const path = String(url)
  const json = (body: unknown) => new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
  if (init?.method === 'PUT' && /\/api\/devices\/[^/]+$/.test(path)) {
    options.onPut?.(path, String(init.body ?? ''))
    return json({ device: selfDevice })
  }
  if (init?.method === 'DELETE' && /\/api\/devices\/[^/]+$/.test(path)) {
    options.onDelete?.(path)
    return json({ ok: true })
  }
  if (path.endsWith('/api/devices')) return json({ devices: options.devices ?? [selfDevice] })
  if (path.endsWith('/api/device-galleries')) {
    const mirrors = typeof options.mirrors === 'function' ? options.mirrors() : options.mirrors
    return json({ galleries: mirrors ?? [] })
  }
  if (path.endsWith('/api/account')) return json({ ownerSlug: 'thecontrarian', tier: 'pro' })
  if (path.endsWith('/api/galleries')) return json({ galleries: [] })
  return json({})
}) as unknown as typeof fetch

describe('desktop device legend', () => {
  test('the rail lists the account’s devices under the vault meter, one colour each', async () => {
    const defaultFetch = globals.fetch
    globals.fetch = accountFetch({ devices: [selfDevice, otherDevice] })
    try {
      const container = await mount(true)
      const rail = container.querySelector<HTMLElement>('.admin-rail')!
      const legend = rail.querySelector<HTMLElement>('.lib-devices-legend')!
      expect(legend).not.toBeNull()
      const html = container.innerHTML
      expect(html.indexOf('lib-vault-tracker')).toBeLessThan(html.indexOf('lib-devices-legend'))
      expect(html.indexOf('lib-devices-legend')).toBeLessThan(html.indexOf('admin-copyright'))
      // Two Macs, two colours — never the same pill twice.
      const colours = [...legend.querySelectorAll('.device-pill')].map((pill) => pill.getAttribute('data-colour'))
      expect(colours).toEqual(['0', '1'])
      expect(legend.textContent).toContain('Mac 1')
      expect(legend.textContent).toContain('Mac 2')
      expect(legend.textContent).toContain('this Mac')
      // Forget is offered for the other Mac only.
      expect(legend.querySelectorAll('.lib-devices-legend-forget')).toHaveLength(1)
    } finally {
      globals.fetch = defaultFetch
    }
  })

  test('Forget DELETEs the device and drops it from the legend', async () => {
    const deleted: string[] = []
    const defaultFetch = globals.fetch
    globals.fetch = accountFetch({ devices: [selfDevice, otherDevice], onDelete: (url) => deleted.push(url) })
    try {
      const container = await mount(true)
      container.querySelector<HTMLButtonElement>('.lib-devices-legend-forget')!.click()
      await settle()
      expect(deleted).toEqual([`https://manorama.xyz/api/devices/${otherDevice.id}`])
      const legend = container.querySelector<HTMLElement>('.lib-devices-legend')!
      expect(legend.textContent).not.toContain('Mac 2')
      expect(legend.textContent).toContain('this Mac')
    } finally {
      globals.fetch = defaultFetch
    }
  })

  test('legend Forget blocks the device’s mirrors before the network delete', async () => {
    sessionToken = validSessionToken()
    lockMaterial = await activeLockMaterial()
    lockInventory = 'absent'
    let blocksAtDelete = -1
    let deleteSeen = false
    const defaultFetch = globals.fetch
    globals.fetch = accountFetch({
      devices: [selfDevice, otherDevice],
      mirrors: [remoteRow],
      onDelete: () => {
        deleteSeen = true
        blocksAtDelete = invokeCalls.filter((call) => call.command === 'library_lock_block').length
      },
    })
    try {
      const container = await mount(true)
      invokeCalls = []
      container.querySelector<HTMLButtonElement>('.lib-devices-legend-forget')!.click()
      await settle()
      expect(deleteSeen).toBe(true)
      // The mutation protection for the device's one published row landed
      // before the DELETE reached the network.
      expect(blocksAtDelete).toBe(1)
      // The protected identity is the mirror row's stable gallery id, not
      // the device id the DELETE names.
      expect(lockMaterial?.blocked).toEqual([await libraryLockBlockedIdHash(remoteRow.id)])
    } finally {
      globals.fetch = defaultFetch
    }
  })

  test('legend Forget re-reads the mirror list instead of trusting an empty render cache', async () => {
    sessionToken = validSessionToken()
    lockMaterial = await activeLockMaterial()
    lockInventory = 'absent'
    let mirrorPublished = false
    let blocksAtDelete = -1
    let deleteSeen = false
    const defaultFetch = globals.fetch
    globals.fetch = accountFetch({
      devices: [selfDevice, otherDevice],
      // The feed the card grid rendered was genuinely empty. The row reaches
      // the account before Forget is pressed; the mutation must not use the
      // stale rendered cache as proof that there is nothing to protect.
      mirrors: () => mirrorPublished ? [remoteRow] : [],
      onDelete: () => {
        deleteSeen = true
        blocksAtDelete = invokeCalls.filter((call) => call.command === 'library_lock_block').length
      },
    })
    try {
      const container = await mount(true)
      mirrorPublished = true
      invokeCalls = []
      container.querySelector<HTMLButtonElement>('.lib-devices-legend-forget')!.click()
      await settle()
      expect(deleteSeen).toBe(true)
      expect(blocksAtDelete).toBe(1)
      expect(lockMaterial?.blocked).toEqual([await libraryLockBlockedIdHash(remoteRow.id)])
    } finally {
      globals.fetch = defaultFetch
    }
  })

  test('legend Forget never reaches the network when a block fails', async () => {
    sessionToken = validSessionToken()
    lockMaterial = await activeLockMaterial()
    lockInventory = 'absent'
    const deleted: string[] = []
    const defaultFetch = globals.fetch
    globals.fetch = accountFetch({
      devices: [selfDevice, otherDevice],
      mirrors: [remoteRow],
      onDelete: (url) => deleted.push(url),
    })
    try {
      const container = await mount(true)
      lockBlockFailure = true
      container.querySelector<HTMLButtonElement>('.lib-devices-legend-forget')!.click()
      await settle()
      expect(invokeCalls.some((call) => call.command === 'library_lock_block')).toBe(true)
      expect(deleted).toEqual([])
      // The device and its row stay on the list — nothing was forgotten.
      const legend = container.querySelector<HTMLElement>('.lib-devices-legend')!
      expect(legend.textContent).toContain('Mac 2')
      expect(container.querySelector('#lib-elsewhere-title')?.textContent).toContain('(1)')
    } finally {
      globals.fetch = defaultFetch
    }
  })

  test('launch registers this Mac with its kind and nothing else', async () => {
    const puts: { url: string; body: string }[] = []
    const defaultFetch = globals.fetch
    globals.fetch = accountFetch({ onPut: (url, body) => puts.push({ url, body }) })
    try {
      await mount(true)
      expect(puts).toHaveLength(1)
      expect(puts[0]!.url).toBe(`https://manorama.xyz/api/devices/${DEVICE_ID}`)
      expect(JSON.parse(puts[0]!.body)).toEqual({ kind: 'mac' })
    } finally {
      globals.fetch = defaultFetch
    }
  })

  const openIndex = async (container: HTMLElement) => {
    container.querySelector<HTMLButtonElement>('#lib-elsewhere-title')!.click()
    await settle()
    return container.querySelector<HTMLElement>('[data-other-devices]')!
  }

  test('a gallery on another device is a name in a folded index, with no action on it', async () => {
    const defaultFetch = globals.fetch
    globals.fetch = accountFetch({ devices: [selfDevice, otherDevice], mirrors: [{ ...remoteRow, readOnly: true }] })
    try {
      const container = await mount(true)
      expect(container.querySelector('#lib-elsewhere-title')?.textContent).toContain('On other devices (1)')
      expect(container.querySelector(`[data-gallery-card="device:${remoteRow.id}"]`)).toBeNull()
      // Local galleries names only what this Mac holds.
      expect(container.querySelector('#local-galleries-title')?.textContent).toContain('(1)')
      const section = await openIndex(container)
      const row = section.querySelector<HTMLElement>(`[data-gallery-card="device:${remoteRow.id}"]`)!
      expect(row.textContent).toContain('12 photographs')
      expect(row.textContent).toContain('Read-only')
      expect(section.querySelector('.lib-elsewhere-head')?.textContent).toContain('Mac 2')
      expect(section.querySelectorAll('.lib-elsewhere button, img')).toHaveLength(0)
    } finally {
      globals.fetch = defaultFetch
    }
  })

  test('a gallery hidden on its own device stays under Hidden galleries', async () => {
    const defaultFetch = globals.fetch
    globals.fetch = accountFetch({ devices: [selfDevice, otherDevice], mirrors: [{ ...remoteRow, hidden: true }] })
    try {
      const container = await mount(true)
      expect(container.querySelector('[data-other-devices]')).toBeNull()
      expect(container.textContent).not.toContain(remoteRow.title)
      container.querySelector<HTMLButtonElement>('#lib-hidden-title')!.click()
      await settle()
      expect(container.querySelector(`.lib-hidden-section [data-gallery-card="device:${remoteRow.id}"]`)?.textContent).toContain(remoteRow.title)
    } finally {
      globals.fetch = defaultFetch
    }
  })

  test('a device already gone from the list is forgotten from its heading, with everything it published', async () => {
    const orphanRow = { ...remoteRow, readOnly: true }
    const secondRow = { ...orphanRow, id: 'dddddddd-2222-4222-8333-444444444444', title: 'second folder' }
    const deleted: string[] = []
    const defaultFetch = globals.fetch
    globals.fetch = accountFetch({ devices: [selfDevice], mirrors: [orphanRow, secondRow], onDelete: (url) => deleted.push(url) })
    try {
      const container = await mount(true)
      const section = await openIndex(container)
      section.querySelector<HTMLButtonElement>('.lib-elsewhere-forget')!.click()
      await settle()
      expect(container.textContent).toContain('Forget that device?')
      expect(container.textContent).toContain('Its 2 Local galleries')
      expect(deleted).toEqual([])
      ;[...container.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === 'Forget device')!.click()
      await settle()
      expect(deleted).toEqual([`https://manorama.xyz/api/devices/${otherDevice.id}`])
      expect(container.querySelector('[data-other-devices]')).toBeNull()
    } finally {
      globals.fetch = defaultFetch
    }
  })
})

describe('the Library quiet view', () => {
  test('the rail toggle fades the gallery list and sinks the rail with it', async () => {
    const container = await mount(true)
    const toggle = container.querySelector<HTMLButtonElement>('.lib-quiet-toggle')!
    expect(toggle).not.toBeNull()
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    const list = container.querySelector<HTMLElement>('.gallery-list')!
    const rail = container.querySelector<HTMLElement>('.admin-rail')!
    expect(list.classList.contains('lib-quiet')).toBe(false)

    toggle.click()
    await settle()
    expect(list.classList.contains('lib-quiet')).toBe(true)
    expect(toggle.getAttribute('aria-pressed')).toBe('true')
    // The rail sinks as one piece — it is not quieted, and the way back
    // lifts back to half-dim on hover so it stays findable.
    expect(rail.classList.contains('lib-quiet-rail')).toBe(true)
    expect(rail.classList.contains('lib-quiet')).toBe(false)
    expect(rail.querySelector('.lib-quiet')).toBeNull()
    expect(rail.textContent).toContain('Library')

    toggle.click()
    await settle()
    expect(list.classList.contains('lib-quiet')).toBe(false)
    expect(rail.classList.contains('lib-quiet-rail')).toBe(false)
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
  })

  test('the stylesheet fades text and chrome to a whisper, sinks the rail to a whisper, but never a photograph', () => {
    const css = readFileSync(new URL('../../app/styles.css', import.meta.url), 'utf8')
    expect(css).toContain('.lib-quiet, .lib-quiet *')
    expect(css).toContain('-webkit-text-fill-color: currentColor')
    expect(css).toContain('-webkit-text-fill-color: rgba(var(--ink), .05) !important')
    expect(css).not.toMatch(/\n\s+color: rgba\(var\(--ink\), \.05\) !important/)
    expect(css).toContain('.lib-quiet :where(svg, .device-pill')
    // The fade animates as a curtain — the transition lives on the
    // un-quieted elements so it eases in both directions — and the
    // photographs step a touch brighter while the words sink.
    expect(css).toContain('transition: -webkit-text-fill-color .7s cubic-bezier(.4, 0, .2, 1)')
    expect(css).toContain('.lib-quiet img { filter: brightness(1.12); }')
    // No image dims; the rail recedes as one dimmed piece on the same
    // clock rather than quieting element by element.
    expect(css).not.toMatch(/\.lib-quiet[^{}]*img[^{}]*opacity/)
    expect(css).toContain('.admin-rail { min-width: 0; transition: opacity .7s cubic-bezier(.4, 0, .2, 1); }')
    expect(css).toContain('.lib-quiet-rail { opacity: .05; }')
    // Hover and keyboard focus both restore the rail — a tabbed-in user
    // must never aim at a nearly invisible surface.
    expect(css).toContain('.lib-quiet-rail:hover, .lib-quiet-rail:focus-within { opacity: .5; }')
    // The card under the pointer reads at full alpha — its words and its
    // chrome both — while the rest of the quiet view stays sunk.
    expect(css).toContain('.lib-quiet :is(.lib-card, .lib-compact-card):is(:hover, :focus-within) :not(img)')
    expect(css).toContain('.lib-quiet :is(.lib-card, .lib-compact-card):is(:hover, :focus-within) :where(svg, .device-pill')
    expect(css).toContain('.lib-quiet-toggle')
  })
})

describe('folder drop add', () => {
  const emitDrop = (event: string, payload: unknown) =>
    (dom as unknown as { __manoramaEmitEvent: (event: string, payload: unknown) => void }).__manoramaEmitEvent(event, payload)
  const emitFoldersDropped = (paths: string[], files = 0) =>
    emitDrop('manorama://folders-dropped', { paths, files })
  const calls = (command: string) => invokeCalls.filter((call) => call.command === command)
  const dropDirs = (entries: Record<string, DirEntry[]>) => {
    for (const [path, list] of Object.entries(entries)) dirs[path] = list
  }
  const jpg = (name: string, width = 4000, height = 3000): DirEntry => ({ name, isDirectory: false, isFile: true, width, height } as DirEntry)
  const toast = (container: HTMLElement) =>
    container.querySelector('.desktop-toast-stack .admin-toast')?.textContent ?? ''
  const galleryCount = () => (JSON.parse(files['catalogue.json']!) as { galleries: unknown[] }).galleries.length
  const dropSheet = (container: HTMLElement) =>
    [...container.querySelectorAll<HTMLElement>('.m-sheet')].find((el) => el.textContent?.includes('Add folders')) ?? null

  test('a single new folder adds immediately — no sheet, committed then persisted', async () => {
    const container = await mount(true)
    dropDirs({ '/drop/single': [jpg('a.jpg'), jpg('b.jpg')] })
    emitFoldersDropped(['/drop/single'])
    await settle()
    expect(dropSheet(container)).toBeNull()
    expect(toast(container)).toContain('single added.')
    expect(galleryCount()).toBe(2)
    const commit = calls('commit_dropped_roots')
    expect(commit).toHaveLength(1)
    expect((commit[0].args as { paths: string[] }).paths).toEqual(['/drop/single'])
    // Nothing left pending — the single-folder path has nothing to discard.
    expect(calls('discard_dropped_roots')).toHaveLength(0)
  })

  test('a single duplicate scrolls to its card and discards the pending grant', async () => {
    const container = await mount(true)
    // Trailing slash must normalise onto the recorded rootPath.
    emitFoldersDropped([`${ROOT_PATH}/`])
    await settle()
    expect(toast(container)).toContain('already in your library')
    expect(calls('commit_dropped_roots')).toHaveLength(0)
    expect(calls('discard_dropped_roots')).toHaveLength(1)
    expect(galleryCount()).toBe(1)
    expect(dropSheet(container)).toBeNull()
  })

  test('a single empty folder keeps the picker notice and discards', async () => {
    const container = await mount(true)
    dropDirs({ '/drop/empty': [] })
    emitFoldersDropped(['/drop/empty'])
    await settle()
    expect(toast(container)).toContain('no photos Manorama can display')
    expect(calls('commit_dropped_roots')).toHaveLength(0)
    expect(calls('discard_dropped_roots')).toHaveLength(1)
    expect(galleryCount()).toBe(1)
  })

  test('multiple folders open the review sheet; deselect then Add commits only the chosen', async () => {
    const container = await mount(true)
    dropDirs({
      '/drop/a': [jpg('a1.jpg')],
      '/drop/b': [jpg('b1.jpg'), jpg('b2.jpg')],
      '/drop/c': [jpg('c1.jpg')],
    })
    emitFoldersDropped(['/drop/a', '/drop/b', '/drop/c'])
    await settle()
    const sheet = dropSheet(container)
    expect(sheet).not.toBeNull()
    const rows = [...sheet!.querySelectorAll<HTMLElement>('.drop-folder-row')]
    expect(rows).toHaveLength(3)
    expect(rows.every((row) => row.dataset.state === 'new')).toBe(true)
    // Live subtitle counts the default selection.
    expect(sheet!.querySelector('.drop-folders-sub')?.textContent).toContain('3 of 3 selected')
    expect(sheet!.querySelector('.drop-folders-add')?.textContent).toContain('Add 3 galleries')
    // Deselect the middle row through its real checkbox.
    const checks = [...sheet!.querySelectorAll<HTMLInputElement>('.drop-folder-check')]
    checks[1].click()
    await settle()
    expect(sheet!.querySelector('.drop-folders-sub')?.textContent).toContain('2 of 3 selected')
    expect(sheet!.querySelector('.drop-folders-add')?.textContent).toContain('Add 2 galleries')
    ;[...sheet!.querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.textContent?.trim() === 'Add 2 galleries')!
      .click()
    await settle()
    expect(dropSheet(container)).toBeNull()
    const commit = calls('commit_dropped_roots')
    expect(commit).toHaveLength(1)
    expect((commit[0].args as { paths: string[] }).paths).toEqual(['/drop/a', '/drop/c'])
    // The whole pending set is released — selected paths were committed,
    // the deselected one goes back.
    expect(calls('discard_dropped_roots')).toHaveLength(1)
    expect(galleryCount()).toBe(3)
    expect(toast(container)).toContain('2 galleries added.')
    const saved = JSON.parse(files['catalogue.json']!) as { galleries: { title: string; rootPath: string }[] }
    expect(saved.galleries.map((g) => g.rootPath).sort()).toEqual(
      [ROOT_PATH, '/drop/a', '/drop/c'].sort())
  })

  test('Cancel discards every pending grant and persists nothing', async () => {
    const container = await mount(true)
    dropDirs({ '/drop/a': [jpg('a1.jpg')], '/drop/b': [jpg('b1.jpg')] })
    emitFoldersDropped(['/drop/a', '/drop/b'])
    await settle()
    expect(dropSheet(container)).not.toBeNull()
    ;[...dropSheet(container)!.querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.textContent?.trim() === 'Cancel')!
      .click()
    await settle()
    expect(dropSheet(container)).toBeNull()
    expect(calls('commit_dropped_roots')).toHaveLength(0)
    expect(calls('discard_dropped_roots')).toHaveLength(1)
    expect(galleryCount()).toBe(1)
  })

  test('Free folder drops require no quota preflight', async () => {
    const container = await mount(true, undefined, 'free')
    const original = globals.fetch
    globals.fetch = (async (url: string, init?: RequestInit) => String(url).endsWith('/api/galleries/creation-access')
      ? new Response(JSON.stringify({ code: 'GALLERY_LIMIT', error: 'All 9 gallery slots are in use' }), { status: 403 })
      : (original as typeof fetch)(url, init)) as typeof fetch
    try {
      dropDirs({ '/drop/a': [jpg('a1.jpg')] })
      emitFoldersDropped(['/drop/a'])
      await settle()
      expect(calls('commit_dropped_roots')).toHaveLength(1)
      expect(galleryCount()).toBe(2)
    } finally { globals.fetch = original }
  })

  test('a two-folder batch ignores legacy limits', async () => {
    const container = await mount(true, undefined, 'free')
    const original = globals.fetch
    const requests: unknown[] = []
    globals.fetch = (async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/api/account')) {
        return new Response(JSON.stringify({ ownerSlug: 'thecontrarian', tier: 'free', trialEndsAt: null, galleryCount: 8, galleryLimit: 9 }))
      }
      if (String(url).endsWith('/api/galleries/creation-access')) {
        requests.push(JSON.parse(String(init?.body)))
        return new Response(JSON.stringify({ code: 'GALLERY_LIMIT', error: 'Free accounts can have up to 9 galleries.' }), { status: 403 })
      }
      return (original as typeof fetch)(url, init)
    }) as typeof fetch
    try {
      dropDirs({ '/drop/a': [jpg('a1.jpg')], '/drop/b': [jpg('b1.jpg')] })
      emitFoldersDropped(['/drop/a', '/drop/b'])
      await settle()
      const sheet = dropSheet(container)
      expect(sheet).not.toBeNull()
      ;[...sheet!.querySelectorAll<HTMLButtonElement>('button')]
        .find((button) => button.textContent?.trim() === 'Add 2 galleries')!
        .click()
      await settle()
      expect(requests).toEqual([])
      expect(calls('commit_dropped_roots')).toHaveLength(1)
      expect(galleryCount()).toBe(3)
      expect(toast(container)).toContain('2 galleries added.')
    } finally { globals.fetch = original }
  })

  test('a drop over the open viewer is ignored and releases the pending set', async () => {
    const container = await mount(true)
    dropDirs({ '/drop/a': [jpg('a1.jpg')] })
    // Open the local gallery's viewer — drops belong to the Library alone.
    container.querySelector<HTMLElement>('.lib-card-title')!.click()
    await settle()
    expect(container.querySelector('.viewer-stage')).not.toBeNull()
    emitFoldersDropped(['/drop/a'])
    await settle()
    expect(calls('commit_dropped_roots')).toHaveLength(0)
    expect(calls('discard_dropped_roots')).toHaveLength(1)
    expect(dropSheet(container)).toBeNull()
    expect(galleryCount()).toBe(1)
  })

  test('an event viewer blocks the drop veil and never starts the add-gallery flow', async () => {
    const container = await mount(true, undefined, 'pro', undefined, true)
    byText(container, 'Camera Roll')!.click()
    await settle()
    expect(container.querySelector('.event-card-open')).not.toBeNull()
    container.querySelector<HTMLElement>('.event-card-open')!.click()
    await settle()
    expect(container.querySelector('.event-curation')).not.toBeNull()

    emitDrop('manorama://folder-drag-enter', { folders: 1, files: 0 })
    await settle()
    expect(container.querySelector('.desktop-drop-veil')).toBeNull()
    emitFoldersDropped(['/drop/a'])
    await settle()
    expect(calls('commit_dropped_roots')).toHaveLength(0)
    expect(calls('discard_dropped_roots')).toHaveLength(1)
    expect(dropSheet(container)).toBeNull()
    expect(galleryCount()).toBe(1)
  })

  test('the hover veil names the gesture and the folder count, and leaves cleanly', async () => {
    const container = await mount(true)
    emitDrop('manorama://folder-drag-enter', { folders: 3, files: 1 })
    await settle()
    const veil = container.querySelector('.desktop-drop-veil')
    expect(veil).not.toBeNull()
    expect(veil!.textContent).toContain('Drop folders to add them')
    expect(veil!.textContent).toContain('3 folders')
    emitDrop('manorama://folder-drag-leave', null)
    await settle()
    expect(container.querySelector('.desktop-drop-veil')).toBeNull()
  })

  test('a drop with no usable folders says so and discards', async () => {
    const container = await mount(true)
    emitFoldersDropped([], 4)
    await settle()
    expect(toast(container)).toContain("loose files aren't added")
    expect(calls('commit_dropped_roots')).toHaveLength(0)
    expect(calls('discard_dropped_roots')).toHaveLength(1)
  })

  test('a second drop mid-commit keeps its review; the stale commit only reconciles', async () => {
    const container = await mount(true)
    dropDirs({
      '/drop/a1': [jpg('a1.jpg')],
      '/drop/a2': [jpg('a2.jpg')],
      '/drop/b1': [jpg('b1.jpg')],
      '/drop/b2': [jpg('b2.jpg')],
    })
    emitFoldersDropped(['/drop/a1', '/drop/a2'])
    await settle()
    let sheet = dropSheet(container)
    expect(sheet).not.toBeNull()
    // Deselect a2 — A's commit will owe the pending set a named leftover.
    sheet!.querySelectorAll<HTMLInputElement>('.drop-folder-check')[1]!.click()
    await settle()
    expect(sheet!.querySelector('.drop-folders-add')?.textContent).toContain('Add 1 gallery')
    // Gate the native commit so a second drop lands while it is in flight.
    commitRootsGate = deferred()
    ;[...sheet!.querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.textContent?.trim() === 'Add 1 gallery')!
      .click()
    await settle()
    expect(calls('commit_dropped_roots')).toHaveLength(1)
    emitFoldersDropped(['/drop/b1', '/drop/b2'])
    await settle()
    sheet = dropSheet(container)
    expect(sheet).not.toBeNull()
    expect(sheet!.querySelector('.drop-folders-sub')?.textContent).toContain('2 of 2 selected')
    // A's commit resolves stale: it must not close B's review, clear B's
    // rows, or release the pending set the shell now holds for B.
    commitRootsGate!.resolve()
    await settle()
    sheet = dropSheet(container)
    expect(sheet).not.toBeNull()
    const rows = [...sheet!.querySelectorAll<HTMLElement>('.drop-folder-row')]
    expect(rows).toHaveLength(2)
    expect(rows.map((row) => row.querySelector('.drop-folder-title')?.textContent)).toEqual(['b1', 'b2'])
    expect(sheet!.querySelector('.drop-folders-add')?.textContent).toContain('Add 2 galleries')
    // Committed grants are durable — A's chosen root still reconciles
    // into the catalogue even though its review is gone.
    const saved = JSON.parse(files['catalogue.json']!) as { galleries: { rootPath: string }[] }
    expect(saved.galleries.map((g) => g.rootPath)).toContain('/drop/a1')
    expect(galleryCount()).toBe(2)
    // The stale completion never discards: the pending set belongs to B.
    expect(calls('discard_dropped_roots')).toHaveLength(0)
    // B's own commit still works — the flag the stale finally would have
    // cleared is intact.
    ;[...sheet!.querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.textContent?.trim() === 'Add 2 galleries')!
      .click()
    await settle()
    expect(dropSheet(container)).toBeNull()
    expect(galleryCount()).toBe(4)
    expect(toast(container)).toContain('2 galleries added.')
    // B's commit leaves nothing pending — no discard call at all.
    expect(calls('discard_dropped_roots')).toHaveLength(0)
  })

  test('a drop during catalogue load queues — grants kept, add lands once the catalogue does', async () => {
    catalogueGate = deferred()
    const container = await mount(true)
    dropDirs({ '/drop/late': [jpg('l1.jpg'), jpg('l2.jpg')] })
    // The Library is still loading: the drop must not be discarded (its
    // pending scopes are the only access it has) and must not be lost.
    emitFoldersDropped(['/drop/late'])
    await settle()
    expect(calls('commit_dropped_roots')).toHaveLength(0)
    expect(calls('discard_dropped_roots')).toHaveLength(0)
    expect(toast(container)).not.toContain('late added.')
    catalogueGate!.resolve()
    await settle()
    expect(toast(container)).toContain('late added.')
    expect(galleryCount()).toBe(2)
    const commit = calls('commit_dropped_roots')
    expect(commit).toHaveLength(1)
    expect((commit[0].args as { paths: string[] }).paths).toEqual(['/drop/late'])
  })
})
