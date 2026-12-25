import { expect, test } from 'bun:test'
import { inspectOfflineLaunch, recoverOfflineLaunch, type OfflineLaunchIO } from './offline-startup'
import type { LibraryLockMaterial } from './library-lock-ipc'
import { digestSnapshotText } from './offline-unlock'

const material = (over: Partial<LibraryLockMaterial> = {}): LibraryLockMaterial => ({
  slot: `account-${'a'.repeat(64)}-${'1'.repeat(64)}`,
  account: 'account-1',
  backend: 'macos-keychain',
  device: 'device-1',
  origin: 'https://manorama.xyz',
  state: 'active',
  digest: btoa(String.fromCharCode(...Array(32).fill(1))),
  fingerprint: btoa(String.fromCharCode(...Array(32).fill(2))),
  iat: 100,
  highestIat: 100,
  exp: 1000,
  trustedAt: 100,
  observedAt: 100,
  failedAttempts: 0,
  nextAttemptAt: 0,
  passwordGeneration: 1,
  snapshotGeneration: 1,
  kdf: {
    alg: 'PBKDF2',
    dkLen: 32,
    hash: 'SHA-256',
    iterations: 600000,
    normalization: 'NFKC',
    salt: btoa(String.fromCharCode(...Array(16).fill(3))),
    version: 1,
  },
  ...over,
})

const io = (over: Partial<OfflineLaunchIO>): OfflineLaunchIO => ({
  inventory: async () => 'absent',
  preferences: async () => null,
  snapshot: async () => null,
  readMaterial: async () => null,
  ...over,
})

const pinnedSnapshot = async (record: LibraryLockMaterial, stored = 'pinned snapshot') => ({
  stored,
  record: { ...record, digest: await digestSnapshotText(stored) },
})

test('confirmed absence is unenrolled unless the migration marker expects a record', async () => {
  await expect(inspectOfflineLaunch(io({}))).resolves.toEqual({ kind: 'unenrolled' })
  await expect(inspectOfflineLaunch(io({
    preferences: async () => JSON.stringify({ version: 2, hidden: [], lockRequired: true }),
  }))).resolves.toEqual({ kind: 'repair' })
})

test('native protection is enrolled even when a downlevel writer dropped the marker', async () => {
  const { record, stored } = await pinnedSnapshot(material())
  await expect(inspectOfflineLaunch(io({
    inventory: async () => 'protected',
    readMaterial: async () => record,
    snapshot: async () => stored,
    preferences: async () => JSON.stringify({ version: 1, hidden: [] }),
  }))).resolves.toEqual({ kind: 'enrolled', material: record, snapshot: 'consistent' })
})

test('a protected record with a missing or mismatched snapshot stays enrolled but not unlockable', async () => {
  const record = material()
  await expect(inspectOfflineLaunch(io({
    inventory: async () => 'protected',
    readMaterial: async () => record,
    snapshot: async () => null,
    preferences: async () => JSON.stringify({ version: 2, hidden: [], lockRequired: true }),
  }))).resolves.toEqual({ kind: 'enrolled', material: record, snapshot: 'missing' })
  await expect(inspectOfflineLaunch(io({
    inventory: async () => 'protected',
    readMaterial: async () => record,
    snapshot: async () => 'bytes another generation wrote',
    preferences: async () => JSON.stringify({ version: 2, hidden: [], lockRequired: true }),
  }))).resolves.toEqual({ kind: 'enrolled', material: record, snapshot: 'mismatched' })
})

test('a snapshot read failure is ordinary repair, never proof that rebuild may overwrite it', async () => {
  await expect(inspectOfflineLaunch(io({
    inventory: async () => 'protected',
    readMaterial: async () => material(),
    snapshot: async () => { throw Error('read failed') },
    preferences: async () => JSON.stringify({ version: 2, hidden: [], lockRequired: true }),
  }))).resolves.toEqual({ kind: 'repair' })
})

test('a pending transaction is the distinct interrupted state; corruption is repair', async () => {
  await expect(inspectOfflineLaunch(io({
    inventory: async () => 'repair',
    readMaterial: async () => { throw Error('library-lock-pending') },
  }))).resolves.toEqual({ kind: 'interrupted' })
  await expect(inspectOfflineLaunch(io({
    inventory: async () => 'protected',
    readMaterial: async () => { throw Error('library-lock-corrupt') },
  }))).resolves.toEqual({ kind: 'repair' })
})

test('preference corruption and storage uncertainty stay distinct', async () => {
  await expect(inspectOfflineLaunch(io({
    preferences: async () => '{"version":2,',
    inventory: async () => 'absent',
  }))).resolves.toEqual({ kind: 'repair' })
  await expect(inspectOfflineLaunch(io({
    inventory: async () => { throw Error('missing command') },
  }))).resolves.toEqual({ kind: 'unavailable' })
  await expect(inspectOfflineLaunch(io({
    inventory: async () => 'unexpected',
  }))).resolves.toEqual({ kind: 'unavailable' })
})

test('corrupt preferences with an intact native record offer the marker recovery — and recovery rewrites only the marker', async () => {
  const { record, stored } = await pinnedSnapshot(material())
  const files: Record<string, string | null> = { 'library-prefs.json': '{"version":2,' }
  const harness = io({
    inventory: async () => 'protected',
    readMaterial: async () => record,
    snapshot: async () => stored,
    preferences: async () => files['library-prefs.json'],
  })
  await expect(inspectOfflineLaunch(harness)).resolves.toEqual({ kind: 'repair', markerRecovery: true })

  let nativeRecoveries = 0
  const writes: string[] = []
  const after = await recoverOfflineLaunch(
    harness,
    async () => { nativeRecoveries += 1 },
    async (contents) => { writes.push(contents); files['library-prefs.json'] = contents },
  )
  // Exactly one write, exactly the non-secret marker: version 2, lockRequired,
  // no hiddenPassword, nothing reconstructed from the corrupt file.
  expect(writes).toHaveLength(1)
  const written = JSON.parse(writes[0]!)
  expect(written.version).toBe(2)
  expect(written.lockRequired).toBe(true)
  expect('hiddenPassword' in written).toBe(false)
  expect(nativeRecoveries).toBe(0)
  // Re-inspection proceeds to the normal enrolled path.
  expect(after).toEqual({ kind: 'enrolled', material: record, snapshot: 'consistent' })
})

test('corrupt preferences without a native record stay honest repair — nothing is rewritten', async () => {
  const harness = io({
    inventory: async () => 'absent',
    preferences: async () => '{"version":2,',
  })
  await expect(inspectOfflineLaunch(harness)).resolves.toEqual({ kind: 'repair' })

  let nativeRecoveries = 0
  const writes: string[] = []
  await recoverOfflineLaunch(
    harness,
    async () => { nativeRecoveries += 1 },
    async (contents) => { writes.push(contents) },
  )
  // The marker recovery never fires: the corrupt file may be the only
  // remnant of a legacy Hidden-only password hash. Native recovery — which
  // does not touch preferences — is the only attempt made.
  expect(writes).toEqual([])
  expect(nativeRecoveries).toBe(1)
})

test('an unreadable preferences read with an intact native record is the same marker recovery', async () => {
  const record = material()
  await expect(inspectOfflineLaunch(io({
    inventory: async () => 'protected',
    readMaterial: async () => record,
    preferences: async () => { throw Error('read failed') },
  }))).resolves.toEqual({ kind: 'repair', markerRecovery: true })
  // Native doubt is never a rewrite: a corrupt material read stays plain repair.
  await expect(inspectOfflineLaunch(io({
    inventory: async () => 'protected',
    readMaterial: async () => { throw Error('library-lock-corrupt') },
    preferences: async () => '{"version":2,',
  }))).resolves.toEqual({ kind: 'repair' })
})

test('the key-only remnant is repair with a setup route when preferences would let enrollment pass', async () => {
  // No record, no pending transaction — only the minted key. Nothing
  // protects anything, so this is never corruption: the repair surface can
  // offer setup, which native enrollment accepts exactly like absence.
  await expect(inspectOfflineLaunch(io({
    inventory: async () => 'key-only',
    preferences: async () => null,
  }))).resolves.toEqual({ kind: 'repair', enrollmentOffered: true })
  await expect(inspectOfflineLaunch(io({
    inventory: async () => 'key-only',
    preferences: async () => JSON.stringify({ version: 1, hidden: [] }),
  }))).resolves.toEqual({ kind: 'repair', enrollmentOffered: true })
})

test('the key-only remnant with a preferences state enrollment itself refuses stays plain repair', async () => {
  // A version-2 marker claims a protection no record backs — enrollment
  // refuses this preferences state, so offering setup would be a lie.
  await expect(inspectOfflineLaunch(io({
    inventory: async () => 'key-only',
    preferences: async () => JSON.stringify({ version: 2, hidden: [], lockRequired: true }),
  }))).resolves.toEqual({ kind: 'repair' })
  // Corrupt preferences are the same: enrollment's own gate throws on them.
  await expect(inspectOfflineLaunch(io({
    inventory: async () => 'key-only',
    preferences: async () => '{"version":1,',
  }))).resolves.toEqual({ kind: 'repair' })
  // Genuine corruption — a record pointer without a key, a pending leftover
  // under any other shape — never earns the setup route.
  await expect(inspectOfflineLaunch(io({
    inventory: async () => 'repair',
    readMaterial: async () => { throw Error('library-lock-corrupt') },
    preferences: async () => null,
  }))).resolves.toEqual({ kind: 'repair' })
})
