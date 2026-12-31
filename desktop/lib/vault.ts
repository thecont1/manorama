import { invoke, type InvokeArgs, type InvokeOptions } from '@tauri-apps/api/core'
import { EncryptedVault, webCryptoProvider, type VaultFileStat, type VaultKeyProvider, type VaultStorageProvider } from '../../native/lib/vault'
import { hasCameraRollStudio } from './shell'

export type DesktopVaultInvoke = <T>(
  command: string,
  args?: InvokeArgs,
  options?: InvokeOptions,
) => Promise<T>

/** Ciphertext files live under the app's own Application Support directory.
 *  Rust resolves and validates every logical path — nothing the webview
 *  supplies can escape the vault root, and the fs capability keeps its
 *  read-only posture for everything else. Binary payloads travel as raw IPC
 *  bytes; nothing is re-encoded on the way. */
const tauriVaultStorage = (invokeNative: DesktopVaultInvoke): VaultStorageProvider => ({
  async read(path) {
    // The Rust side answers raw IPC bytes — an empty body (or a test
    // double's null) means absent.
    const buffer = await invokeNative<ArrayBuffer | null>('vault_read', { path })
    return !buffer || buffer.byteLength === 0 ? null : new Uint8Array(buffer)
  },
  // Multi-megabyte records travel as the raw request body — a JSON number
  // array would carry each byte four times over. The path rides as request
  // metadata so the body stays pure ciphertext.
  write: (path, bytes) => invokeNative<void>('vault_write', bytes, { headers: { 'x-vault-path': path } }),
  move: (from, to) => invokeNative<void>('vault_move', { from, to }),
  remove: (path) => invokeNative<void>('vault_remove', { path }),
  list: async () => (await invokeNative<VaultFileStat[] | null>('vault_list')) ?? [],
})

/** Per-gallery AES-256 keys live in the Keychain — the data-protection
 *  store under a shared team access group on profiled builds, the
 *  file-based login Keychain on direct builds — written and read only
 *  through the native shell, so ciphertext without them is dead bytes,
 *  which is what keeps the vault viewable solely inside this app. */
const keychainVaultKeys = (invokeNative: DesktopVaultInvoke): VaultKeyProvider => ({
  getStrict: (name) => invokeNative<string | null>('vault_key_get_strict', { name }),
  // `?? null` keeps the `string | null` contract when a shell answers a
  // missing key by omitting the reply value: `undefined` must read as
  // "absent", never as a surviving key.
  get: async (name) => (await invokeNative<string | null>('vault_key_get', { name })) ?? null,
  set: (name, value) => invokeNative<void>('vault_key_set', { name, value }),
  remove: (name) => invokeNative<void>('vault_key_remove', { name }),
})

/** Diagnostics are strictly opt-in: the debug file records gallery and entry
 *  identities, so it exists only while a user (or support) has it enabled to
 *  chase a failing sync — and a vault clear sweeps it with the records. */
const VAULT_DIAGNOSTICS_KEY = 'manorama.vault.diagnostics'
/** Whether vault diagnostics are on — read per event so toggling the flag
 *  in the webview's storage takes effect without a reload. */
const diagnosticsEnabled = (): boolean => {
  try { return localStorage.getItem(VAULT_DIAGNOSTICS_KEY) === '1' } catch { return false }
}

/** Create the desktop vault against one native invoke seam. Production uses
 *  the shared singleton below; tests inject a captured seam so concurrent
 *  DOM fixtures cannot route encrypted bytes into each other's stores. The
 *  record format, key names and native command contract are unchanged. */
export const createDesktopVault = (invokeNative: DesktopVaultInvoke = invoke): EncryptedVault => new EncryptedVault({
  storage: tauriVaultStorage(invokeNative),
  keys: keychainVaultKeys(invokeNative),
  crypto: webCryptoProvider,
  // Evaluated at clear time, not import time: the shell that hosts this
  // bundle decides whether a Camera Roll import exists to retire, and off
  // the Mac the retirement is a no-op by never being requested.
  beforeClear: async () => {
    if (hasCameraRollStudio()) await invokeNative<void>('roll_lab_retire_import')
  },
  // Diagnostics ride the debug file, not the JS console — the renderer's
  // serialized internals report which leg of a read/write actually failed.
  diagnose: (event, detail) => {
    if (!diagnosticsEnabled()) return
    void invokeNative<void>('vault_log', { line: `${event}${detail ? ` ${detail}` : ''}` }).catch(() => {})
  },
})

/** The desktop's encrypted media vault — same record format and crypto as
 *  the iOS one, so the behaviours (LRU cap, crypto-erasure, verified purge)
 *  are shared, not re-implemented. */
export const desktopVault = createDesktopVault()
