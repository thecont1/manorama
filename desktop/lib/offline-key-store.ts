import { invoke } from '@tauri-apps/api/core'

type Backend = 'windows-native' | 'sync-secret-service' | 'macos-keychain'
// Deliberately empty until cold-process and reboot evidence is reviewed.
const qualified = new Set<Backend>()

export const mayEnroll = async (expected: Backend): Promise<boolean> => {
  try {
    const result = await invoke<{ backend: Backend; durable: boolean; reason: string | null }>('vault_key_selftest')
    return result.backend === expected && result.durable === true && result.reason === null && qualified.has(expected)
  } catch { return false }
}
