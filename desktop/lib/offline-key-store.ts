import { invoke } from '@tauri-apps/api/core'

export type OfflineCredentialBackend = 'windows-native' | 'sync-secret-service' | 'macos-keychain'
// macOS evidence reviewed 2026-12-22: cold-process persistence for both the
// legacy file keychain (unsigned probe, the store direct builds use) and the
// data-protection keychain (Developer-ID-profiled signed probe, the store
// entitled builds use), plus reboot persistence of both stores across a real
// machine restart with the strict shared-store read answering. Windows and
// Linux stay excluded until their own cold-process and reboot evidence lands.
const qualified = new Set<OfflineCredentialBackend>(['macos-keychain'])

export const mayEnroll = async (expected: OfflineCredentialBackend): Promise<boolean> => {
  try {
    const result = await invoke<{ backend: OfflineCredentialBackend; durable: boolean; reason: string | null }>('vault_key_selftest')
    return result.backend === expected && result.durable === true && result.reason === null && qualified.has(expected)
  } catch { return false }
}
