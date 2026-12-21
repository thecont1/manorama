import { invoke } from '@tauri-apps/api/core'
import { LIBRARY_PREFS_FILE, requireLibraryPrefs } from './library-prefs'

type Backend = 'windows-native' | 'sync-secret-service' | 'macos-keychain'
// Deliberately empty until cold-process and reboot evidence is reviewed.
const qualified = new Set<Backend>()

export const mayEnroll = async (expected: Backend): Promise<boolean> => {
  try {
    const result = await invoke<{ backend: Backend; durable: boolean; reason: string | null }>('vault_key_selftest')
    return result.backend === expected && result.durable === true && result.reason === null && qualified.has(expected)
  } catch { return false }
}

export type LaunchPolicy = 'online' | 'repair' | 'unavailable'

// A v1 writer can drop the marker. Do not infer absence from that file,
// from a bridge with no inventory command, or from a rejected promise.
export const launchPolicy = async (
  inventory = () => invoke<unknown>('library_lock_inventory'),
  preferences = () => invoke<string | null>('read_private_file', { name: LIBRARY_PREFS_FILE }),
): Promise<LaunchPolicy> => {
  const [native, file] = await Promise.allSettled([inventory(), preferences()])
  if (file.status !== 'fulfilled') return 'repair'
  try {
    const prefs = requireLibraryPrefs(file.value)
    if (prefs.lockRequired) return 'repair'
  } catch { return 'repair' }
  if (native.status !== 'fulfilled') return 'unavailable'
  if (native.value === 'absent') return 'online'
  if (native.value === 'repair' || native.value === 'protected') return 'repair'
  return 'unavailable'
}
