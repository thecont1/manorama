import { invoke } from '@tauri-apps/api/core'
import { clearKeySync } from '../../native/lib/key-sync'
import { configureKeyVault } from '../../app/lib/key-vault'

/**
 * The owner's key vault on the desktop.
 *
 * The shared unlock form already knows the sync passphrase: it unwraps a
 * gallery key another device synced and shares the keys this one holds.
 * What it lacked here was a way to reach the account — the shell's origin
 * is not the server's, and the session is a bearer token — and somewhere
 * for the vault key to rest between launches. It rests in the Keychain,
 * through the same bridge and beside the gallery keys it can unwrap, so the
 * passphrase is asked once per machine. Sign-out removes it.
 */

const VAULT_KEY_NAME = 'manorama.vault-key.v1'
const REMOVAL_OWED = 'manorama.vault-key-removal-owed.v1'

// A sign-out the Keychain refused still ends the key's use: the note outlives
// the launch, the stored key is never read while it stands, and every read
// tries the removal again. It holds no key material.
const removalOwed = (): boolean => {
  try { return localStorage.getItem(REMOVAL_OWED) === '1' } catch { return false }
}
const noteRemoval = (owed: boolean): void => {
  try {
    if (owed) localStorage.setItem(REMOVAL_OWED, '1')
    else localStorage.removeItem(REMOVAL_OWED)
  } catch { /* storage unavailable */ }
}
const removeStoredKey = async (): Promise<void> => {
  noteRemoval(true)
  await invoke('vault_key_remove', { name: VAULT_KEY_NAME })
  noteRemoval(false)
}

export const installDesktopKeyVault = (apiBase: string, token: () => string | undefined): void => {
  const base = apiBase.replace(/\/+$/, '')
  configureKeyVault({
    slot: {
      // An unreachable bridge (a plain browser, a test without a stub) or a
      // Keychain that refused the write degrades to the web's session-only
      // custody, never to nothing.
      read: async () => {
        try {
          if (removalOwed()) await removeStoredKey()
          const stored = await invoke<string | null>('vault_key_get', { name: VAULT_KEY_NAME })
          if (stored) return stored
        } catch { /* the session copy, if there is one */ }
        return sessionStorage.getItem(VAULT_KEY_NAME)
      },
      write: async (value) => {
        try {
          await invoke('vault_key_set', { name: VAULT_KEY_NAME, value })
          noteRemoval(false)
          sessionStorage.removeItem(VAULT_KEY_NAME)
        } catch {
          sessionStorage.setItem(VAULT_KEY_NAME, value)
        }
      },
      clear: async () => {
        sessionStorage.removeItem(VAULT_KEY_NAME)
        await removeStoredKey()
      },
    },
    request: (path, init) => {
      const bearer = token()
      return fetch(`${base}${path}`, {
        ...init,
        headers: { ...(init?.headers as Record<string, string> | undefined), ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
      })
    },
  })
}

/** Sign-out: the vault key belongs to the account that entered it. A removal
 *  the Keychain refuses is owed and retried, so it never holds sign-out up. */
export const clearDesktopKeySync = (): Promise<void> => clearKeySync().catch(() => undefined)
