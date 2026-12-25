import { invoke } from '@tauri-apps/api/core'
import {
  libraryLockErrorKind,
  readLibraryLockMaterial,
  recoverLibraryLock,
  type LibraryLockMaterial,
} from './library-lock-ipc'
import { LIBRARY_PREFS_FILE, requireLibraryPrefs, serializeLibraryPrefs } from './library-prefs'
import { enqueueOfflineLibraryWork } from './offline-queue'
import { selectOfflineSnapshot } from './offline-snapshot'

/** The local facts startup may use before any network request. `enrolled`
 *  means the authenticated native record itself is present; it does not mean
 *  the grant is active or unexpired, nor that its encrypted snapshot file is
 *  usable. `interrupted` is the one repairable state: native recovery has an
 *  authenticated pending transaction to finish. `markerRecovery` on a repair
 *  is the one conservative in-app route back: the native record is proven
 *  intact while the non-secret preference marker is unreadable, so rewriting
 *  exactly that marker is safe — the legacy Hidden-only hash it might once
 *  have carried was already migrated and stripped when enrollment completed.
 *
 *  The native digest proves exactly which encrypted snapshot bytes are
 *  current. `missing` and `mismatched` are both unusable, but they are not
 *  native-record corruption: the record and Hidden-password verifier remain
 *  intact, and an authenticated reset can rebuild the file from current
 *  online custody. */
export type OfflineSnapshotConsistency = 'consistent' | 'missing' | 'mismatched'

export type OfflineLaunchInspection =
  | { kind: 'unenrolled' }
  | { kind: 'enrolled'; material: LibraryLockMaterial; snapshot: OfflineSnapshotConsistency }
  | { kind: 'interrupted' }
  | { kind: 'repair'; markerRecovery?: boolean; enrollmentOffered?: boolean }
  | { kind: 'unavailable' }

export type OfflineLaunchIO = {
  inventory(): Promise<unknown>
  preferences(): Promise<string | null>
  snapshot(): Promise<string | null>
  readMaterial(): Promise<LibraryLockMaterial | null>
}

const repair = (): OfflineLaunchInspection => ({ kind: 'repair' })
const unavailable = (): OfflineLaunchInspection => ({ kind: 'unavailable' })

const materialFailure = (error: unknown): OfflineLaunchInspection => {
  const kind = libraryLockErrorKind(error)
  if (kind === 'pending') return { kind: 'interrupted' }
  if (kind === 'corrupt' || kind === 'repair') return repair()
  return unavailable()
}

/** Inspect protection state without minting device identity, rewriting
 *  preferences, probing folders or starting session verification. The native
 *  inventory is authoritative for absence; the marker file can only create a
 *  fail-closed inconsistency, never remove native enforcement. */
export const inspectOfflineLaunch = async (io: OfflineLaunchIO): Promise<OfflineLaunchInspection> => {
  if (!io || typeof io.inventory !== 'function' || typeof io.preferences !== 'function' ||
      typeof io.readMaterial !== 'function' || typeof io.snapshot !== 'function') return repair()
  const [preferenceResult, inventoryResult] = await Promise.allSettled([io.preferences(), io.inventory()])
  let lockRequired = false
  let prefsVersion = 0
  let prefsReadable = false
  if (preferenceResult.status === 'fulfilled') {
    try {
      const parsed = requireLibraryPrefs(preferenceResult.value)
      lockRequired = parsed.lockRequired === true
      prefsVersion = parsed.version
      prefsReadable = true
    } catch { /* Corrupt content is judged with the native answer below. */ }
  }
  if (!prefsReadable) {
    // Unreadable or corrupt preferences with an intact native record are
    // the one state with a honest route back: the record — not the
    // marker — is the enforcement on an enrolled device, so rewriting the
    // marker alone loses nothing secret. Without that record the corrupt
    // file may be the only remnant of a legacy Hidden-only password hash,
    // and no rewrite may pretend otherwise.
    if (inventoryResult.status === 'fulfilled' && inventoryResult.value === 'protected') {
      try {
        if (await io.readMaterial()) return { kind: 'repair', markerRecovery: true }
      } catch { /* Native doubt is ordinary repair, never a rewrite. */ }
    }
    return repair()
  }
  if (inventoryResult.status !== 'fulfilled') return unavailable()
  const inventory = inventoryResult.value

  if (inventory === 'absent') return lockRequired ? repair() : { kind: 'unenrolled' }
  if (inventory === 'key-only') {
    // The remnant of an enrollment that failed before its intent write:
    // nothing protects anything — there is no record — so this is not
    // corruption, and native enrollment accepts the state exactly as it
    // accepts absence. The route back is setup, offered from the repair
    // surface. It is only honest when enrollment's own preferences gate
    // would pass: a version-2 marker or a legacy-locked inconsistency
    // enrollment itself refuses stays ordinary repair.
    return prefsVersion === 1 && !lockRequired
      ? { kind: 'repair', enrollmentOffered: true }
      : repair()
  }
  if (inventory === 'protected') {
    let material: LibraryLockMaterial | null
    try {
      material = await io.readMaterial()
    } catch (error) {
      return materialFailure(error)
    }
    if (!material) return repair()
    let stored: string | null
    try {
      stored = await io.snapshot()
    } catch {
      // A read failure is uncertainty, not proof that recovery may overwrite
      // the file. Only confirmed absence or confirmed mismatched bytes take
      // the rebuild route.
      return repair()
    }
    if (typeof stored !== 'string' || !stored) return { kind: 'enrolled', material, snapshot: 'missing' }
    try {
      await selectOfflineSnapshot(stored, material.digest)
      return { kind: 'enrolled', material, snapshot: 'consistent' }
    } catch {
      return { kind: 'enrolled', material, snapshot: 'mismatched' }
    }
  }
  if (inventory === 'repair') {
    try {
      await io.readMaterial()
    } catch (error) {
      return materialFailure(error)
    }
    return repair()
  }
  return unavailable()
}

const nativeInvoke = async <T>(command: string, args?: Record<string, unknown>): Promise<T> =>
  invoke<T>(command, args)

const desktopLaunchIO: OfflineLaunchIO = {
  inventory: () => nativeInvoke('library_lock_inventory'),
  preferences: () => nativeInvoke<string | null>('read_private_file', { name: LIBRARY_PREFS_FILE }),
  snapshot: () => nativeInvoke<string | null>('read_private_file', { name: 'offline-library.json' }),
  readMaterial: () => readLibraryLockMaterial(nativeInvoke),
}

export const inspectDesktopOfflineLaunch = (): Promise<OfflineLaunchInspection> =>
  inspectOfflineLaunch(desktopLaunchIO)

/** Recovery is a user-visible native mutation, so it shares the same
 *  renderer ordering point as revocation, rebinds, unlocks and password
 *  transitions. The post-recovery inspection is part of the same ordered
 *  work item: the UI never acts on a halfway answer. */
/** The ordered recovery transition, io-injected so the decision is testable
 *  without a native shell. The marker-only recovery is decided at the moment
 *  of recovery: only the proven state — intact native record, unreadable
 *  preferences — is rewritten, and only with the non-secret marker; every
 *  other repair state follows the native recovery path exactly as before. */
export const recoverOfflineLaunch = async (
  io: OfflineLaunchIO,
  recoverNative: () => Promise<void>,
  writePreferences: (contents: string) => Promise<void>,
): Promise<OfflineLaunchInspection> => {
  const current = await inspectOfflineLaunch(io)
  if (current.kind === 'repair' && current.markerRecovery) {
    await writePreferences(serializeLibraryPrefs({ version: 2, lockRequired: true, hidden: [] }))
    return inspectOfflineLaunch(io)
  }
  await recoverNative()
  return inspectOfflineLaunch(io)
}

export const recoverDesktopOfflineLaunch = (): Promise<OfflineLaunchInspection> =>
  // The decision and the write share one ordered slot: the inspection the UI
  // acted on cannot be raced by a sign-in or revocation landing in between.
  enqueueOfflineLibraryWork(() =>
    recoverOfflineLaunch(
      desktopLaunchIO,
      () => recoverLibraryLock(nativeInvoke),
      (contents) => nativeInvoke('write_private_file', { name: LIBRARY_PREFS_FILE, contents }),
    ))
