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

const removalOwed = (): boolean => {
  if (owedHere) return true
  try { return localStorage.getItem(REMOVAL_OWED) === '1' } catch { return false }
}

/** A new key has replaced the refused one, or the refused one is gone. */
const settleRemoval = (): void => {
  owedHere = false
  try { localStorage.removeItem(REMOVAL_OWED) } catch { /* storage unavailable */ }
}

const noteRemoval = (): void => {
  owedHere = true
  try { localStorage.setItem(REMOVAL_OWED, '1') } catch { /* storage unavailable */ }
}

/** The store's operations take turns, whoever asks. A removal retried by a
 *  read would otherwise land after a newer key was written, and take it. */
let turn: Promise<unknown> = Promise.resolve()
const inTurn = <T,>(run: () => Promise<T>): Promise<T> => {
  const next = turn.then(run)
  turn = next.catch(() => undefined)
  return next
}

type KeyStore = { read(): Promise<string | null>; write(value: string): Promise<unknown>; remove(): Promise<unknown> }

/** A secure store's vault-key slot, under the rule above. */
export const vaultKeyStore = (store: KeyStore) => {
  const remove = async () => { noteRemoval(); await store.remove(); settleRemoval() }
  return {
    read: () => inTurn(async () => {
      if (removalOwed()) await remove()
      return store.read()
    }),
    write: (value: string) => inTurn(async () => { await store.write(value); settleRemoval() }),
    clear: (): Promise<void> => {
      // Noted now, not when its turn comes: the app may close before then.
      noteRemoval()
      return inTurn(remove)
    },
  }
}
