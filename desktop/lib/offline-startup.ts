import { invoke } from '@tauri-apps/api/core'
import {
  libraryLockErrorKind,
  readLibraryLockMaterial,
  recoverLibraryLock,
  type LibraryLockMaterial,
} from './library-lock-ipc'
import { LIBRARY_PREFS_FILE, requireLibraryPrefs } from './library-prefs'
import { enqueueOfflineLibraryWork } from './offline-queue'

/** The local facts startup may use before any network request. `enrolled`
 *  means the authenticated native record itself is present; it does not mean
 *  the grant is active or unexpired. `interrupted` is the one repairable
 *  state: native recovery has an authenticated pending transaction to finish. */
export type OfflineLaunchInspection =
  | { kind: 'unenrolled' }
  | { kind: 'enrolled'; material: LibraryLockMaterial }
  | { kind: 'interrupted' }
  | { kind: 'repair' }
  | { kind: 'unavailable' }

export type OfflineLaunchIO = {
  inventory(): Promise<unknown>
  preferences(): Promise<string | null>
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
      typeof io.readMaterial !== 'function') return repair()
  const [preferenceResult, inventoryResult] = await Promise.allSettled([io.preferences(), io.inventory()])
  if (preferenceResult.status !== 'fulfilled') return repair()
  let lockRequired = false
  try {
    lockRequired = requireLibraryPrefs(preferenceResult.value).lockRequired === true
  } catch {
    return repair()
  }
  if (inventoryResult.status !== 'fulfilled') return unavailable()
  const inventory = inventoryResult.value

  if (inventory === 'absent') return lockRequired ? repair() : { kind: 'unenrolled' }
  if (inventory === 'protected') {
    let material: LibraryLockMaterial | null
    try {
      material = await io.readMaterial()
    } catch (error) {
      return materialFailure(error)
    }
    return material ? { kind: 'enrolled', material } : repair()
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
  readMaterial: () => readLibraryLockMaterial(nativeInvoke),
}

export const inspectDesktopOfflineLaunch = (): Promise<OfflineLaunchInspection> =>
  inspectOfflineLaunch(desktopLaunchIO)

/** Recovery is a user-visible native mutation, so it shares the same
 *  renderer ordering point as revocation, rebinds, unlocks and password
 *  transitions. The post-recovery inspection is part of the same ordered
 *  work item: the UI never acts on a halfway answer. */
export const recoverDesktopOfflineLaunch = (): Promise<OfflineLaunchInspection> =>
  enqueueOfflineLibraryWork(async () => {
    await recoverLibraryLock(nativeInvoke)
    return inspectOfflineLaunch(desktopLaunchIO)
  })
