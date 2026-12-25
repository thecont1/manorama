import { describe, expect, test } from 'bun:test'
import { runVaultKeyMigration, vaultMigrationStatus, type VaultMigrationIO } from './keychain-migration'

/** Synthetic migration lane: the renderer loop must move one item per
 *  explicit step, stop between items the moment it is asked, end on the
 *  first refusal without pretending completion, and resume cleanly. */
const lane = (remaining: number, options: { refuseAt?: number; stall?: boolean } = {}) => {
  const calls: string[] = []
  let pending = remaining
  let steps = 0
  const io: VaultMigrationIO = {
    status: async () => { calls.push('status'); return { remaining: pending } },
    next: async () => {
      calls.push('next')
      steps += 1
      if (options.refuseAt !== undefined && steps >= options.refuseAt) throw new Error('user declined')
      if (!options.stall) pending -= 1
      return { migrated: !options.stall, remaining: pending }
    },
  }
  return { io, calls, steps: () => steps, pending: () => pending }
}

describe('vaultMigrationStatus', () => {
  test('a null bridge answer rejects as unavailable rather than surfacing an invalid shape', async () => {
    const io: Pick<VaultMigrationIO, 'status'> = {
      // A shell without the command resolves null — destructurable by
      // nobody — and the caller must see the refusal path instead.
      status: async () => null as unknown as { remaining: number },
    }
    await expect(vaultMigrationStatus(io)).rejects.toThrow('Keychain inventory unavailable')
  })

  test('malformed counts reject rather than lying about the inventory', async () => {
    for (const remaining of [Number.NaN, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      const io: Pick<VaultMigrationIO, 'status'> = { status: async () => ({ remaining }) }
      await expect(vaultMigrationStatus(io)).rejects.toThrow('Keychain inventory unavailable')
    }
  })

  test('a well-formed count passes through unchanged', async () => {
    const io: Pick<VaultMigrationIO, 'status'> = { status: async () => ({ remaining: 3 }) }
    await expect(vaultMigrationStatus(io)).resolves.toEqual({ remaining: 3 })
  })
})

describe('runVaultKeyMigration', () => {
  test('drains the inventory one explicit step at a time with progress after each', async () => {
    const { io, calls } = lane(3)
    const progress: number[] = []
    const result = await runVaultKeyMigration(() => true, (remaining) => progress.push(remaining), io)
    expect(result).toEqual({ status: 'completed' })
    expect(progress).toEqual([3, 2, 1, 0])
    expect(calls).toEqual(['status', 'next', 'next', 'next'])
  })

  test('nothing pending completes without a single interactive step', async () => {
    const { io, calls } = lane(0)
    const result = await runVaultKeyMigration(() => true, () => {}, io)
    expect(result).toEqual({ status: 'completed' })
    expect(calls).toEqual(['status'])
  })

  test('stop is honoured between items — never mid-write — and reports the honest remainder', async () => {
    const { io } = lane(3)
    const progress: number[] = []
    let steps = 0
    const result = await runVaultKeyMigration(
      () => { steps += 1; return steps <= 2 },
      (remaining) => progress.push(remaining),
      io,
    )
    // Two continuations allow exactly one step: the first check opens the
    // loop, the second still permits, the third stops before the next write.
    expect(result.status).toBe('stopped')
    if (result.status === 'stopped') expect(result.remaining).toBeGreaterThanOrEqual(1)
  })

  test('the first refusal ends the run immediately — no further steps, no success claim', async () => {
    const { io, calls } = lane(3, { refuseAt: 2 })
    const result = await runVaultKeyMigration(() => true, () => {}, io)
    expect(result).toEqual({ status: 'refused', remaining: 2 })
    expect(calls).toEqual(['status', 'next', 'next'])
  })

  test('a step that migrates nothing without moving the count fails rather than spinning', async () => {
    const { io, calls } = lane(2, { stall: true })
    const result = await runVaultKeyMigration(() => true, () => {}, io)
    expect(result.status).toBe('failed')
    expect(calls).toEqual(['status', 'next'])
  })

  test('a refused initial inventory fails cleanly before any interactive step', async () => {
    const io: VaultMigrationIO = {
      status: async () => { throw new Error('store unavailable') },
      next: async () => { throw new Error('must never be called') },
    }
    const result = await runVaultKeyMigration(() => true, () => {}, io)
    expect(result).toEqual({ status: 'failed', remaining: null })
  })

  test('a generic storage failure mid-run is a failure — never mislabelled as the owner declining', async () => {
    const calls: string[] = []
    let pending = 2
    const io: VaultMigrationIO = {
      status: async () => ({ remaining: pending }),
      next: async () => {
        calls.push('next')
        if (calls.length === 2) throw new Error('the keychain refused the write')
        pending -= 1
        return { migrated: true, remaining: pending }
      },
    }
    const result = await runVaultKeyMigration(() => true, () => {}, io)
    expect(result).toEqual({ status: 'failed', remaining: 1 })
  })

  test('malformed counts fail rather than looping or lying', async () => {
    const io: VaultMigrationIO = {
      status: async () => ({ remaining: Number.NaN }),
      next: async () => { throw new Error('must never be called') },
    }
    const result = await runVaultKeyMigration(() => true, () => {}, io)
    expect(result.status).toBe('failed')
  })

  test('the loop yields to the event queue between steps so a Stop press can land', async () => {
    let pending = 3
    const io: VaultMigrationIO = {
      status: async () => ({ remaining: pending }),
      next: async () => { pending -= 1; return { migrated: true, remaining: pending } },
    }
    let stop = false
    // The press is queued after the first step's progress: without a real
    // yield the loop would drain the inventory before the flag ever flips.
    const progresses: number[] = []
    const resultPromise = runVaultKeyMigration(
      () => !stop,
      (remaining) => {
        progresses.push(remaining)
        if (remaining === 2) setTimeout(() => { stop = true }, 0)
      },
      io,
    )
    const result = await resultPromise
    expect(result.status).toBe('stopped')
  })
})
