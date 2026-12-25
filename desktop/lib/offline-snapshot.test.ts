import { expect, test } from 'bun:test'
import {
  decryptOfflineSnapshot,
  offlineSnapshotIndex,
  offlineSnapshotTransitionContainer,
  sealOfflineSnapshot,
  selectOfflineSnapshot,
} from './offline-snapshot'
import { digestSnapshotText, sealSnapshot } from './offline-unlock'
import { snapshotPayload } from './offline-ownership'
import type { SavedRow } from './offline-library'

const binding = {
  account: 'account-1', device: 'device-1', origin: 'https://manorama.xyz',
  passwordGeneration: 1, snapshotGeneration: 1,
}
const row = (over: Partial<SavedRow> = {}): SavedRow => ({
  account: 'account-1', kind: 'cloud', id: 'gallery-1', sourceDigest: 'a'.repeat(64),
  hidden: false, owner: 'owner', slug: 'gallery-one', title: 'A secret title', ...over,
})

test('the v3 snapshot wrapper carries a canonical non-title index pinned by its own digest', async () => {
  const rows = [
    row({ id: 'gallery-z', slug: 'z', title: 'Secret z title' }),
    row({ id: 'gallery-a', slug: 'a', title: 'Secret a title', hidden: true }),
  ]
  const sealed = await sealOfflineSnapshot('correct horse', binding, snapshotPayload(rows), { rows })
  expect(sealed.envelope).not.toContain('Secret z title')
  expect(sealed.envelope).not.toContain('Secret a title')
  expect(sealed.envelope).not.toContain('gallery-one')
  const outer = JSON.parse(sealed.envelope) as { version: number; index: unknown[]; envelope: string }
  expect(outer.version).toBe(3)
  expect(outer.index).toHaveLength(2)
  expect(JSON.stringify(outer.index)).not.toContain('Secret')
  expect(JSON.stringify(outer.index)).not.toContain('gallery-z')
  expect(sealed.digest).toBe(await digestSnapshotText(sealed.envelope))

  const keys = await import('./offline-unlock').then(({ deriveLibraryKeys }) => deriveLibraryKeys('correct horse', sealed.spec))
  const opened = await decryptOfflineSnapshot(keys.key, binding, sealed.envelope, sealed.digest)
  expect(opened.plaintext).toBe(snapshotPayload(rows))
  expect(opened.index).toEqual(await offlineSnapshotIndex(rows))

  const tampered = JSON.stringify({ ...outer, index: [...outer.index].reverse() })
  await expect(decryptOfflineSnapshot(keys.key, binding, tampered, await digestSnapshotText(tampered))).rejects.toThrow('Invalid snapshot')
}, 30000)

test('raw legacy envelopes remain readable and v2 selects exactly the native-matching candidate', async () => {
  const plaintext = snapshotPayload([row()])
  const legacy = await sealSnapshot('correct horse', binding, plaintext)
  expect(await digestSnapshotText(legacy.envelope)).toBe(legacy.digest)
  expect((await selectOfflineSnapshot(legacy.envelope, legacy.digest)).payload).toBe(legacy.envelope)

  const replacement = await sealSnapshot('correct horse', { ...binding, snapshotGeneration: 2 }, plaintext)
  const container = offlineSnapshotTransitionContainer(replacement.envelope, legacy.envelope)
  expect((await selectOfflineSnapshot(container, legacy.digest)).payload).toBe(legacy.envelope)
  expect((await selectOfflineSnapshot(container, replacement.digest)).payload).toBe(replacement.envelope)
  await expect(selectOfflineSnapshot(container, 'x'.repeat(44))).rejects.toThrow('Invalid snapshot')
  const same = JSON.stringify({ version: 2, current: legacy.envelope, previous: legacy.envelope })
  await expect(selectOfflineSnapshot(same, legacy.digest)).rejects.toThrow('Invalid snapshot')
  const nested = JSON.stringify({ version: 2, current: container, previous: legacy.envelope })
  await expect(selectOfflineSnapshot(nested, legacy.digest)).rejects.toThrow('Invalid snapshot')
}, 30000)
