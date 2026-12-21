import { invoke } from '@tauri-apps/api/core'

export type OfflineCredentialBackend = 'windows-native' | 'sync-secret-service' | 'macos-keychain'
// Deliberately empty until cold-process and reboot evidence is reviewed.
const qualified = new Set<OfflineCredentialBackend>()

export const mayEnroll = async (expected: OfflineCredentialBackend): Promise<boolean> => {
  try {
    const result = await invoke<{ backend: OfflineCredentialBackend; durable: boolean; reason: string | null }>('vault_key_selftest')
    return result.backend === expected && result.durable === true && result.reason === null && qualified.has(expected)
  } catch { return false }
}
