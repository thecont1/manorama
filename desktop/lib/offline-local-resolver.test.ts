import { describe, expect, test } from 'bun:test'
import type { DeviceGallery } from '../../packages/core/device-gallery'
import type { LocalCatalogue, LocalGalleryRecord } from './catalogue'
import { buildLocalOwnershipSnapshot, type LocalProbeReply } from './offline-local-ownership'
import { openLocalSavedRow } from './offline-local-resolver'
import type { SavedMirrorRow } from './offline-library'

const ACCOUNT = 'aa68d9db-6a6c-46b1-b7db-a17f30383f2e'
const DEVICE = 'fd4152db-7d7f-462d-80d6-033e82e60049'
const OTHER_DEVICE = '0ed08e3a-ff79-4d90-9235-90378277352c'
const RECORD_ID = '1c470ee2-4f31-4e1d-94c7-37f8d7cf70cc'
const ROOT = '/photos/trip'

const item = (id: string, index: number) => ({
  id,
  name: id,
  path: `${ROOT}/${id}`,
  width: 100 + index,
  height: 200 + index,
})

const record = (overrides: Partial<LocalGalleryRecord> = {}): LocalGalleryRecord => ({
  id: RECORD_ID,
  rootPath: ROOT,
  title: 'Trip',
  sourceKind: 'folder',
  itemCount: 2,
  items: [item('zeta.jpg', 0), item('alpha.png', 1)],
  hidden: [],
  addedAt: '2026-12-20T00:00:00.000Z',
  lastSeenAt: '2026-12-20T00:00:00.000Z',
  ...overrides,
})

const catalogue = (records: readonly LocalGalleryRecord[] = [record()]): LocalCatalogue => ({
  version: 1,
  deviceId: DEVICE,
  deviceLabel: 'Studio Mac',
  galleries: [...records],
})

const mirror = (overrides: Partial<DeviceGallery> = {}): DeviceGallery => ({
  id: RECORD_ID,
  title: 'Trip',
  sourceKind: 'folder',
  itemCount: 2,
  deviceId: DEVICE,
  hidden: false,
  updatedAt: '2026-12-20T00:00:00.000Z',
  createdAt: '2026-12-20T00:00:00.000Z',
  readOnly: false,
  ...overrides,
})

const replyFor = (current: LocalGalleryRecord): LocalProbeReply => ({
  root: { device: '17', inode: '1000' },
  items: current.items.map((entry, index) => ({ id: entry.id, device: '17', inode: String(2000 + index) })),
})

const enrolledRow = async (current = record()): Promise<{ row: SavedMirrorRow; proof: LocalProbeReply }> => {
  const proof = replyFor(current)
  const built = await buildLocalOwnershipSnapshot({
    account: ACCOUNT,
    catalogue: catalogue([current]),
    nativeDeviceId: DEVICE,
    mirrors: [mirror({ hidden: Boolean(current.hiddenAt) })],
    probe: async () => proof,
  })
  const row = built.rows[0]
  if (!row || row.kind !== 'mirror') throw Error('fixture did not build a mirror row')
  return { row, proof }
}

const openWith = async (
  row: SavedMirrorRow,
  current: LocalGalleryRecord,
  proof: LocalProbeReply,
  device = DEVICE,
) => openLocalSavedRow(row, {
  catalogue: catalogue([current]),
  nativeDeviceId: device,
  probe: async () => proof,
  srcFor: (path) => `asset:${path}`,
})

describe('openLocalSavedRow', () => {
  test('opens a re-proved folder as originals, using the authenticated title and excluding concealed members', async () => {
    const enrolled = record({ hidden: ['alpha.png'] })
    const { row, proof } = await enrolledRow(enrolled)
    const renamedOnlyInCatalogue = record({ hidden: ['alpha.png'], title: 'A local edit after enrollment' })
    const lease = await openWith(row, renamedOnlyInCatalogue, proof)
    expect(lease).toBeDefined()
    expect(lease?.source).toBe('offline')
    expect(lease?.manifest.id).toBe(RECORD_ID)
    expect(lease?.manifest.title).toBe('Trip')
    expect(lease?.manifest.images.map((image) => [image.id, image.src])).toEqual([
      ['zeta.jpg', `asset:${ROOT}/zeta.jpg`],
    ])
    expect(lease?.manifest.images[0].width).toBe(100)
    expect(lease?.manifest.images[0].height).toBe(200)
    expect(lease?.committedManifest).toBe(lease?.manifest)
    lease?.dispose()
  })

  test('persisted order is significant: a reordered live scan does not open under the old row', async () => {
    const enrolled = record()
    const { row } = await enrolledRow(enrolled)
    const reordered = record({ items: [...enrolled.items].reverse() })
    const reorderedProof = replyFor(reordered)
    expect(await openWith(row, reordered, reorderedProof)).toBeUndefined()
  })

  test('filesystem identity drift, foreign-device catalogues and missing folders do not open', async () => {
    const enrolled = record()
    const { row, proof } = await enrolledRow(enrolled)
    const inodeDrift = { ...proof, items: [proof.items[0], { ...proof.items[1], inode: '9999' }] }
    expect(await openWith(row, enrolled, inodeDrift)).toBeUndefined()
    expect(await openWith(row, enrolled, proof, OTHER_DEVICE)).toBeUndefined()
    expect(await openLocalSavedRow(row, {
      catalogue: catalogue([enrolled]),
      nativeDeviceId: DEVICE,
      probe: async () => { throw Error('missing') },
      srcFor: (path) => path,
    })).toBeUndefined()
  })

  test('a gallery whose committed members are all concealed has no read-only viewing lease', async () => {
    // Pre-fix snapshots could contain such a row before enrollment learned to
    // exclude it. Reproduce its authenticated digest explicitly; the resolver
    // must still refuse to manufacture a viewing lease from zero visible items.
    const enrolled = record({ hidden: ['alpha.png', 'zeta.jpg'] })
    const proof = replyFor(enrolled)
    const digestBytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([
      'manorama.local-source.v1',
      DEVICE,
      RECORD_ID,
      ROOT,
      [proof.root.device, proof.root.inode],
      enrolled.items.map((entry, index) => {
        const member = proof.items[index]
        return [entry.id, member.device, member.inode, true]
      }),
      ['alpha.png', 'zeta.jpg'],
    ])))
    const sourceDigest = [...new Uint8Array(digestBytes)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
    const legacyRow: SavedMirrorRow = {
      account: ACCOUNT,
      hidden: false,
      id: RECORD_ID,
      kind: 'mirror',
      sourceDigest,
      title: 'Trip',
    }
    expect(await openWith(legacyRow, enrolled, proof)).toBeUndefined()
  })
})
