import { expect, test } from 'bun:test'
import { inspectOfflineLaunch, type OfflineLaunchIO } from './offline-startup'
import type { LibraryLockMaterial } from './library-lock-ipc'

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
  readMaterial: async () => null,
  ...over,
})

test('confirmed absence is unenrolled unless the migration marker expects a record', async () => {
  await expect(inspectOfflineLaunch(io({}))).resolves.toEqual({ kind: 'unenrolled' })
  await expect(inspectOfflineLaunch(io({
    preferences: async () => JSON.stringify({ version: 2, hidden: [], lockRequired: true }),
  }))).resolves.toEqual({ kind: 'repair' })
})

test('native protection is enrolled even when a downlevel writer dropped the marker', async () => {
  const record = material()
  await expect(inspectOfflineLaunch(io({
    inventory: async () => 'protected',
    readMaterial: async () => record,
    preferences: async () => JSON.stringify({ version: 1, hidden: [] }),
  }))).resolves.toEqual({ kind: 'enrolled', material: record })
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
