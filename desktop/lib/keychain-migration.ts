import { invoke } from '@tauri-apps/api/core'

/** The explicit, one-item-at-a-time migration of pre-access-group keychain
 *  copies into the shared store. Only counts cross the bridge — never
 *  account names, never values — and every step is its own command so the
 *  owner can stop between items. macOS-only: the Tauri shell has no shared
 *  keychain group to migrate into and does not implement these commands. */

export type VaultMigrationIO = {
  status(): Promise<{ remaining: number }>
  next(): Promise<{ migrated: boolean; remaining: number }>
}

const productionIO: VaultMigrationIO = {
  status: () => invoke('vault_migration_status'),
  next: () => invoke('vault_migrate_next'),
}

const validCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

/** The one count the Settings row needs before anything runs. A refusal —
 *  direct build, unavailable store — propagates so the row simply stays
 *  hidden rather than lying about zero. A bridge that answers with no
 *  usable count at all — a shell that does not implement the command and
 *  resolves null — is the same kind of refusal: never a destructurable
 *  invalid shape handed to callers. */
export const vaultMigrationStatus = async (
  io: Pick<VaultMigrationIO, 'status'> = productionIO,
): Promise<{ remaining: number }> => {
  const result = await io.status()
  if (!validCount(result?.remaining)) throw new Error('Keychain inventory unavailable')
  return result
}

export type VaultMigrationRun =
  | { status: 'completed' }
  | { status: 'stopped'; remaining: number }
  | { status: 'refused'; remaining: number | null }
  | { status: 'failed'; remaining: number | null }

/** A step error is the owner declining only when the store says so in so
 *  many words — a generic storage refusal is a failure, and calling it a
 *  decline would put words in the owner's mouth. */
const declined = (error: unknown): boolean =>
  error instanceof Error && /declin|denied|cancel/i.test(error.message)

/** One macrotask between steps: microtask-only loops never let the Stop
 *  press land, so the loop yields to the event queue before the next
 *  interactive step — the press is dispatched, the flag flips, and the
 *  loop reads it before writing anything else. */
const yieldToEvents = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

/** Migrate items one at a time until the inventory drains, the caller's
 *  `shouldContinue` says stop, or a step refuses. The stop check runs
 *  BETWEEN items — never mid-write — and a refusal ends the loop
 *  immediately with whatever count the inventory last reported; the same
 *  action resumes the rest later. A step that migrates nothing while the
 *  count does not move, a malformed count, or a store that cannot even
 *  answer the inventory are failures, never silent successes, and never
 *  mislabelled as the owner's decline. */
export const runVaultKeyMigration = async (
  shouldContinue: () => boolean,
  onProgress: (remaining: number) => void,
  io: VaultMigrationIO = productionIO,
): Promise<VaultMigrationRun> => {
  let initial: { remaining: number }
  try {
    initial = await io.status()
  } catch {
    return { status: 'failed', remaining: null }
  }
  if (!validCount(initial?.remaining)) return { status: 'failed', remaining: null }
  let remaining = initial.remaining
  onProgress(remaining)
  while (remaining > 0) {
    if (!shouldContinue()) return { status: 'stopped', remaining }
    let step: { migrated: boolean; remaining: number }
    try {
      step = await io.next()
    } catch (error) {
      return declined(error)
        ? { status: 'refused', remaining }
        : { status: 'failed', remaining }
    }
    if (!validCount(step?.remaining)) return { status: 'failed', remaining }
    // A step that leaves the count unmoved has made no progress — whether
    //  it claims a migration or not — and looping it would spin forever.
    if (step.remaining >= remaining) return { status: 'failed', remaining }
    remaining = step.remaining
    onProgress(remaining)
    await yieldToEvents()
  }
  return { status: 'completed' }
}
