/**
 * A vault key a secure store refused to give up.
 *
 * Sign-out cannot wait on a Keychain or Keystore that says no, but the key
 * must stop working all the same: the next person to sign in on this device
 * must not be handed the last one's. So the refusal is noted before the
 * attempt, the note outlives the launch, the stored key is never read while
 * it stands, and every read tries the removal again. It holds no key material.
 */
const REMOVAL_OWED = 'manorama.vault-key-removal-owed.v1'

// Beside the stored note, in case this device refuses that too.
let owedHere = false

export const vaultKeyRemovalOwed = (): boolean => {
  if (owedHere) return true
  try { return localStorage.getItem(REMOVAL_OWED) === '1' } catch { return false }
}

/** A new key has replaced the refused one, or the refused one is gone. */
export const settleVaultKeyRemoval = (): void => {
  owedHere = false
  try { localStorage.removeItem(REMOVAL_OWED) } catch { /* storage unavailable */ }
}

export const removeVaultKey = async (remove: () => Promise<unknown>): Promise<void> => {
  owedHere = true
  try { localStorage.setItem(REMOVAL_OWED, '1') } catch { /* storage unavailable */ }
  await remove()
  settleVaultKeyRemoval()
}
