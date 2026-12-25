import { describe, expect, test } from 'bun:test'
import type { DeviceGallery } from '../../packages/core/device-gallery'
import type { LocalCatalogue, LocalGalleryRecord } from './catalogue'
import { buildLocalOwnershipSnapshot, evidenceForLocalSavedRows, verifyLocalSavedRow, type LocalOwnershipProbe, type LocalProbeReply } from './offline-local-ownership'

const ACCOUNT = 'aa68d9db-6a6c-46b1-b7db-a17f30383f2e'
const DEVICE = 'fd4152db-7d7f-462d-80d6-033e82e60049'
const OTHER_DEVICE = '0ed08e3a-ff79-4d90-9235-90378277352c'
const RECORD_ID = '1c470ee2-4f31-4e1d-94c7-37f8d7cf70cc'
const SECOND_RECORD_ID = '8b02a06e-4e25-499d-8a50-fbc488cc3cd0'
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

const probeReturning = (replies: ReadonlyMap<string, LocalProbeReply> | ((path: string) => LocalProbeReply | Error)): LocalOwnershipProbe => {
  return async (path) => {
    const found = typeof replies === 'function' ? replies(path) : replies.get(path) ?? new Error(`missing fixture for ${path}`)
    if (found instanceof Error) throw found
    return found
  }
}

const digestFixture = async (current: LocalGalleryRecord, probe: LocalProbeReply, device = DEVICE) => {
  const hidden = [...(current.hidden ?? [])].sort()
  const concealed = new Set(hidden)
  const bytes = new TextEncoder().encode(JSON.stringify([
    'manorama.local-source.v1',
    device,
    current.id,
    current.rootPath,
    [probe.root.device, probe.root.inode],
    current.items.map((entry, index) => {
      const proof = probe.items[index]
      return [entry.id, proof.device, proof.inode, concealed.has(entry.id)]
    }),
    hidden,
  ]))
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

describe('buildLocalOwnershipSnapshot', () => {
  test('binds an unchanged mirrored folder by account, stable id, scan metadata and filesystem identity', async () => {
    const current = record()
    const probe = replyFor(current)
    const seen: Array<{ path: string; ids: readonly string[] }> = []
    const result = await buildLocalOwnershipSnapshot({
      account: ACCOUNT,
      catalogue: catalogue([current]),
      nativeDeviceId: DEVICE,
      mirrors: [mirror()],
      probe: async (path, ids) => {
        seen.push({ path, ids: [...ids] })
        return probe
      },
    })

    expect(result.exclusions).toEqual([])
    expect(result.confirmations).toEqual([])
    expect(result.rows).toHaveLength(1)
    const row = result.rows[0]
    expect(row).toEqual({
      account: ACCOUNT,
      hidden: false,
      id: RECORD_ID,
      kind: 'mirror',
      sourceDigest: await digestFixture(current, probe),
      title: 'Trip',
    })
    expect(Object.keys(row)).toEqual(['account', 'hidden', 'id', 'kind', 'sourceDigest', 'title'])
    expect(seen).toEqual([{ path: ROOT, ids: ['zeta.jpg', 'alpha.png'] }])
  })

  test('excludes an all-concealed local row before probing it', async () => {
    const current = record({ hidden: ['zeta.jpg', 'alpha.png'] })
    let probes = 0
    const result = await buildLocalOwnershipSnapshot({
      account: ACCOUNT,
      catalogue: catalogue([current]),
      nativeDeviceId: DEVICE,
      mirrors: [mirror({ hidden: false })],
      probe: async (path, ids) => {
        probes += 1
        return replyFor(current)
      },
    })
    expect(result.rows).toEqual([])
    expect(result.confirmations).toEqual([])
    expect(result.exclusions).toEqual([{ recordId: RECORD_ID, reason: 'all-concealed' }])
    expect(probes).toBe(0)
  })

  test('requests confirmation for an eligible unmirrored folder and binds it only after complete confirmation', async () => {
    const current = record()
    const probe = probeReturning(new Map([[ROOT, replyFor(current)]]))
    const first = await buildLocalOwnershipSnapshot({
      account: ACCOUNT,
      catalogue: catalogue([current]),
      nativeDeviceId: DEVICE,
      mirrors: [],
      probe,
    })

    expect(first.rows).toEqual([])
    expect(first.exclusions).toEqual([])
    expect(first.confirmations).toEqual([{
      id: RECORD_ID,
      title: 'Trip',
      sourceKind: 'folder',
      itemCount: 2,
      hidden: false,
      reason: 'mirror-absent',
    }])

    const second = await buildLocalOwnershipSnapshot({
      account: ACCOUNT,
      catalogue: catalogue([current]),
      nativeDeviceId: DEVICE,
      mirrors: [],
      probe,
      confirmation: { confirmedIds: [RECORD_ID], complete: true },
    })
    expect(second.confirmations).toEqual([])
    expect(second.exclusions).toEqual([])
    expect(second.rows).toHaveLength(1)
    expect(second.rows[0].kind).toBe('local')
    expect(second.rows[0].sourceDigest).toBe(await digestFixture(current, replyFor(current)))
  })

  test('a confirmation from an earlier pass survives the mirror catching up exactly', async () => {
    const current = record()
    const probe = probeReturning(new Map([[ROOT, replyFor(current)]]))
    // Pass one: the mirror is absent, so the folder asks for confirmation.
    const first = await buildLocalOwnershipSnapshot({
      account: ACCOUNT,
      catalogue: catalogue([current]),
      nativeDeviceId: DEVICE,
      mirrors: [],
      probe,
    })
    expect(first.rows).toEqual([])
    expect(first.confirmations).toHaveLength(1)
    expect(first.confirmations[0].reason).toBe('mirror-absent')
    // Pass two: the account's sync has since written the exact mirror, and
    // the owner's confirmation arrives in the same build. The row already
    // binds as a mirror on its own evidence — the carried confirmation must
    // neither invalidate the build nor downgrade the row to kind 'local'.
    const second = await buildLocalOwnershipSnapshot({
      account: ACCOUNT,
      catalogue: catalogue([current]),
      nativeDeviceId: DEVICE,
      mirrors: [mirror()],
      probe,
      confirmation: { confirmedIds: [RECORD_ID], complete: true },
    })
    expect(second.exclusions).toEqual([])
    expect(second.confirmations).toEqual([])
    expect(second.rows).toHaveLength(1)
    expect(second.rows[0].kind).toBe('mirror')
  })

  test('a confirmation naming an unknown id still invalidates the build', async () => {
    await expect(buildLocalOwnershipSnapshot({
      account: ACCOUNT,
      catalogue: catalogue([record()]),
      nativeDeviceId: DEVICE,
      mirrors: [mirror()],
      probe: probeReturning(new Map([[ROOT, replyFor(record())]])),
      confirmation: { confirmedIds: [SECOND_RECORD_ID], complete: true },
    })).rejects.toThrow()
  })

  test('does not bind an unmirrored folder merely because its id was preselected before confirmation completed', async () => {
    const result = await buildLocalOwnershipSnapshot({
      account: ACCOUNT,
      catalogue: catalogue(),
      nativeDeviceId: DEVICE,
      mirrors: [],
      probe: probeReturning(new Map([[ROOT, replyFor(record())]])),
      confirmation: { confirmedIds: [RECORD_ID], complete: false },
    })
    expect(result.rows).toEqual([])
    expect(result.confirmations.map((entry) => entry.id)).toEqual([RECORD_ID])
  })

  test('excludes a confirmation-declined eligible folder without treating it as a probe failure', async () => {
    const result = await buildLocalOwnershipSnapshot({
      account: ACCOUNT,
      catalogue: catalogue(),
      nativeDeviceId: DEVICE,
      mirrors: [],
      probe: probeReturning(new Map([[ROOT, replyFor(record())]])),
      confirmation: { confirmedIds: [], complete: true },
    })
    expect(result.rows).toEqual([])
    expect(result.confirmations).toEqual([])
    expect(result.exclusions).toEqual([{ recordId: RECORD_ID, reason: 'owner-unconfirmed' }])
  })

  const mismatchFixtures: Array<[string, Partial<DeviceGallery>, 'mirror-mismatch' | 'mirror-foreign-device']> = [
    ['title', { title: 'Renamed' }, 'mirror-mismatch'],
    ['source kind', { sourceKind: 'card' }, 'mirror-mismatch'],
    ['item count', { itemCount: 3 }, 'mirror-mismatch'],
    ['device id', { deviceId: OTHER_DEVICE }, 'mirror-foreign-device'],
    ['hidden flag', { hidden: true }, 'mirror-mismatch'],
  ]
  for (const [label, overrides, reason] of mismatchFixtures) {
    test(`requires confirmation when the server mirror differs by ${label}`, async () => {
      const current = record()
      const result = await buildLocalOwnershipSnapshot({
        account: ACCOUNT,
        catalogue: catalogue([current]),
        nativeDeviceId: DEVICE,
        mirrors: [mirror(overrides)],
        probe: probeReturning(new Map([[ROOT, replyFor(current)]])),
      })
      expect(result.rows).toEqual([])
      expect(result.confirmations).toHaveLength(1)
      expect(result.confirmations[0].id).toBe(RECORD_ID)
      expect(result.confirmations[0].reason).toBe(reason)
    })
  }


  test('ignores non-comparison mirror fields when deciding whether the mirror is exact', async () => {
    const current = record()
    const result = await buildLocalOwnershipSnapshot({
      account: ACCOUNT,
      catalogue: catalogue([current]),
      nativeDeviceId: DEVICE,
      mirrors: [mirror({ publicGallerySlug: 'published-copy', readOnly: true, updatedAt: '2026-12-21T00:00:00.000Z' })],
      probe: probeReturning(new Map([[ROOT, replyFor(current)]])),
    })
    expect(result.rows).toHaveLength(1)
    expect(result.rows[0].kind).toBe('mirror')
  })

  test('treats duplicate and foreign-device mirrors as unproven rather than silently rebinding them', async () => {
    const foreign = record({ id: SECOND_RECORD_ID, rootPath: '/photos/foreign', items: [item('zeta.jpg', 0), item('alpha.png', 1)].map((entry) => ({ ...entry, path: `/photos/foreign/${entry.id}` })) })
    const result = await buildLocalOwnershipSnapshot({
      account: ACCOUNT,
      catalogue: catalogue([record(), foreign]),
      nativeDeviceId: DEVICE,
      mirrors: [
        mirror(),
        { ...mirror(), id: SECOND_RECORD_ID, deviceId: OTHER_DEVICE },
        mirror(),
      ],
      probe: probeReturning((path) => path === ROOT ? replyFor(record()) : { ...replyFor(foreign), items: replyFor(foreign).items }),
    })
    expect(result.rows).toEqual([])
    expect(result.confirmations).toHaveLength(2)
    expect(result.confirmations[0].id).toBe(RECORD_ID)
    expect(result.confirmations[0].reason).toBe('mirror-duplicate')
    expect(result.confirmations[1].id).toBe(SECOND_RECORD_ID)
    expect(result.confirmations[1].reason).toBe('mirror-foreign-device')
  })

  test('normalizes a trailing root separator before probing and digesting', async () => {
    const current = record({ rootPath: `${ROOT}/`, items: record().items })
    const probe = replyFor(current)
    const seen: string[] = []
    const result = await buildLocalOwnershipSnapshot({
      account: ACCOUNT,
      catalogue: catalogue([current]),
      nativeDeviceId: DEVICE,
      mirrors: [mirror()],
      probe: async (path) => {
        seen.push(path)
        return probe
      },
    })
    expect(seen).toEqual([ROOT])
    expect(result.rows[0].sourceDigest).toBe(await digestFixture({ ...current, rootPath: ROOT }, probe))
  })

  test('sorting hidden ids does not change the built digest, while persisted item order does', async () => {
    // Three items with two hidden, so the rows are neither all-concealed nor
    // order-trivial — and the comparison runs through the builder itself,
    // so the normalization being pinned is the production one.
    const base = {
      itemCount: 3,
      items: [item('zeta.jpg', 0), item('alpha.png', 1), item('beta.jpg', 2)],
    }
    const first = record({ ...base, hidden: ['zeta.jpg', 'alpha.png'] })
    const second = record({ ...base, hidden: ['alpha.png', 'zeta.jpg'] })
    const build = async (current: LocalGalleryRecord, probeReply = replyFor(current)) => {
      const result = await buildLocalOwnershipSnapshot({
        account: ACCOUNT,
        catalogue: catalogue([current]),
        nativeDeviceId: DEVICE,
        mirrors: [mirror({ itemCount: 3 })],
        probe: probeReturning(new Map([[ROOT, probeReply]])),
      })
      expect(result.rows).toHaveLength(1)
      return result.rows[0].sourceDigest
    }
    const digest = await build(first)
    expect(digest).toBe(await build(second))
    const reversed = record({ ...base, hidden: first.hidden, items: [...base.items].reverse() })
    // Reversing the probe rows must reverse the same id/inode pairs. Deriving
    // a fresh positional reply would silently re-pair every id with a
    // different inode and prove identity drift rather than order sensitivity.
    const originalReply = replyFor(first)
    const reversedReply = { ...originalReply, items: [...originalReply.items].reverse() }
    expect(digest).not.toBe(await build(reversed, reversedReply))
  })

  test('caps the mirrored count at the scanner limit without admitting extra scanned items', async () => {
    const many = Array.from({ length: 1000 }, (_, index) => item(`photo-${String(index).padStart(4, '0')}.jpg`, index))
    const current = record({ itemCount: 1001, items: many })
    const probe = replyFor(current)
    const result = await buildLocalOwnershipSnapshot({
      account: ACCOUNT,
      catalogue: catalogue([current]),
      nativeDeviceId: DEVICE,
      mirrors: [mirror({ itemCount: 1000 })],
      probe: probeReturning(new Map([[ROOT, probe]])),
    })
    expect(result.rows).toHaveLength(1)
    expect(result.rows[0].sourceDigest).toBe(await digestFixture(current, probe))
  })

  test('more scanned items than the scanner limit are scanner-inconsistent and are excluded', async () => {
    const many = Array.from({ length: 1001 }, (_, index) => item(`photo-${String(index).padStart(4, '0')}.jpg`, index))
    const current = record({ itemCount: 1001, items: many })
    let calls = 0
    const result = await buildLocalOwnershipSnapshot({
      account: ACCOUNT,
      catalogue: catalogue([current]),
      nativeDeviceId: DEVICE,
      mirrors: [],
      probe: async () => {
        calls += 1
        return replyFor(current)
      },
    })
    expect(calls).toBe(0)
    expect(result.rows).toEqual([])
    expect(result.exclusions).toEqual([{ recordId: RECORD_ID, reason: 'scanner-inconsistent' }])
  })

  const preProbeFixtures: Array<[
    string,
    { record?: LocalGalleryRecord; catalogue?: LocalCatalogue },
    'foreign-device-catalogue' | 'scan-referenced' | 'scanner-inconsistent',
  ]> = [
    ['foreign catalogue device', { catalogue: { ...catalogue(), deviceId: OTHER_DEVICE } }, 'foreign-device-catalogue'],
    ['scan-referenced record', { record: record({ reference: { kind: 'event-scan' } }) }, 'scan-referenced'],
    ['item id and filename divergence', { record: record({ items: [{ ...item('zeta.jpg', 0), name: 'other.jpg' }, item('alpha.png', 1)] }) }, 'scanner-inconsistent'],
    ['hidden id outside the scan', { record: record({ hidden: ['missing.jpg'] }) }, 'scanner-inconsistent'],
    ['duplicate item ids', { record: record({ itemCount: 2, items: [item('zeta.jpg', 0), { ...item('zeta.jpg', 1), path: `${ROOT}/zeta.jpg` }] }) }, 'scanner-inconsistent'],
    ['item count parity failure', { record: record({ itemCount: 3 }) }, 'scanner-inconsistent'],
    ['wrong item path', { record: record({ items: [{ ...item('zeta.jpg', 0), path: `${ROOT}/other.jpg` }, item('alpha.png', 1)] }) }, 'scanner-inconsistent'],
    ['blank trimmed title', { record: record({ title: '   ' }) }, 'scanner-inconsistent'],
    ['malformed hiddenAt', { record: record({ hiddenAt: 1 as never }) }, 'scanner-inconsistent'],
    ['duplicate hidden ids', { record: record({ hidden: ['zeta.jpg', 'zeta.jpg'] }) }, 'scanner-inconsistent'],
    ['non-finite dimensions', { record: record({ items: [{ ...item('zeta.jpg', 0), width: Number.POSITIVE_INFINITY }, item('alpha.png', 1)] }) }, 'scanner-inconsistent'],
    ['an overlong UTF-8 member name', { record: record({ itemCount: 2, items: [{ ...item(`${'é'.repeat(513)}.jpg`, 0), path: `${ROOT}/${'é'.repeat(513)}.jpg` }, item('alpha.png', 1)] }) }, 'scanner-inconsistent'],
  ]
  for (const [label, fixture, reason] of preProbeFixtures) {
    test(`excludes ${label} before any filesystem probe`, async () => {
      const current = fixture.record ?? record()
      const localCatalogue = fixture.catalogue ?? catalogue([current])
      let calls = 0
      const result = await buildLocalOwnershipSnapshot({
        account: ACCOUNT,
        catalogue: localCatalogue,
        nativeDeviceId: DEVICE,
        mirrors: [],
        probe: async () => {
          calls += 1
          return replyFor(current)
        },
      })
      expect(calls).toBe(0)
      expect(result.rows).toEqual([])
      expect(result.exclusions).toEqual([{ recordId: current.id, reason }])
    })
  }


  test('a failed or missing probe excludes only that folder', async () => {
    const good = record()
    const bad = record({ id: SECOND_RECORD_ID, rootPath: '/photos/missing', items: good.items.map((entry) => ({ ...entry, path: `/photos/missing/${entry.id}` })) })
    const result = await buildLocalOwnershipSnapshot({
      account: ACCOUNT,
      catalogue: catalogue([good, bad]),
      nativeDeviceId: DEVICE,
      mirrors: [mirror()],
      probe: probeReturning((path) => path === ROOT ? replyFor(good) : new Error('missing')),
    })
    expect(result.rows).toHaveLength(1)
    expect(result.exclusions).toEqual([{ recordId: SECOND_RECORD_ID, reason: 'probe-unavailable' }])
  })

  test('a malformed probe reply invalidates the evidence builder rather than silently dropping every folder', async () => {
    await expect(buildLocalOwnershipSnapshot({
      account: ACCOUNT,
      catalogue: catalogue(),
      nativeDeviceId: DEVICE,
      mirrors: [],
      probe: async () => ({ root: { device: '17', inode: '1000' }, items: [{ id: 'zeta.jpg', device: '17' }] }) as never,
    })).rejects.toThrow('Invalid local probe')
  })

  test('malformed mirror metadata invalidates the builder', async () => {
    await expect(buildLocalOwnershipSnapshot({
      account: ACCOUNT,
      catalogue: catalogue(),
      nativeDeviceId: DEVICE,
      mirrors: [{ ...mirror(), creationSource: 'camera-roll' } as never],
      probe: probeReturning(new Map([[ROOT, replyFor(record())]])),
    })).rejects.toThrow('Invalid local ownership input')
  })

  test('confirmation for an id that was never unproven is invalid input', async () => {
    await expect(buildLocalOwnershipSnapshot({
      account: ACCOUNT,
      catalogue: catalogue(),
      nativeDeviceId: DEVICE,
      mirrors: [],
      probe: probeReturning(new Map([[ROOT, replyFor(record())]])),
      confirmation: { confirmedIds: [SECOND_RECORD_ID], complete: true },
    })).rejects.toThrow('Invalid local ownership input')
  })
})


describe('offline folder row re-proof', () => {
  const mirroredRow = async (current = record()) => {
    const proof = replyFor(current)
    const built = await buildLocalOwnershipSnapshot({
      account: ACCOUNT,
      catalogue: catalogue([current]),
      nativeDeviceId: DEVICE,
      mirrors: [mirror()],
      probe: async () => proof,
    })
    const row = built.rows[0]
    if (!row || row.kind !== 'mirror') throw Error('fixture did not build a mirror row')
    return { row, proof }
  }

  test('an unchanged live folder produces exactly one matching attestation', async () => {
    const current = record()
    const { row, proof } = await mirroredRow(current)
    const seen: Array<{ path: string; ids: readonly string[] }> = []
    const evidence = await evidenceForLocalSavedRows([row], {
      catalogue: catalogue([current]),
      nativeDeviceId: DEVICE,
      probe: async (path, ids) => {
        seen.push({ path, ids: [...ids] })
        return proof
      },
    })

    expect(evidence).toEqual([{
      kind: 'mirror',
      account: ACCOUNT,
      id: RECORD_ID,
      sourceDigest: row.sourceDigest,
      hidden: false,
      complete: true,
      confirmed: true,
    }])
    expect(seen).toEqual([{ path: ROOT, ids: ['zeta.jpg', 'alpha.png'] }])
  })

  test('membership, identity, ordering or concealed-set drift removes the evidence', async () => {
    const enrolled = record()
    const { row, proof } = await mirroredRow(enrolled)
    const reordered = record({ items: [...enrolled.items].reverse() })
    const driftedCases: Array<[string, LocalGalleryRecord, LocalProbeReply]> = [
      ['member inode drift', enrolled, { ...proof, items: [proof.items[0], { ...proof.items[1], inode: '9999' }] }],
      ['persisted order drift', reordered, { ...proof, items: [...proof.items].reverse() }],
      ['concealed-set drift', record({ hidden: ['alpha.png'] }), proof],
    ]
    for (const [label, current, currentProof] of driftedCases) {
      const verified = await verifyLocalSavedRow(row, {
        catalogue: catalogue([current]),
        nativeDeviceId: DEVICE,
        probe: async () => currentProof,
      })
      expect(verified).toBeNull()
      expect(await evidenceForLocalSavedRows([row], {
        catalogue: catalogue([current]),
        nativeDeviceId: DEVICE,
        probe: async () => currentProof,
      })).toEqual([])
    }
  })

  test('hidden-state, duplicate, foreign-device, scan-reference and missing-folder states prove nothing', async () => {
    const enrolled = record()
    const { row, proof } = await mirroredRow(enrolled)
    const catalogues: Array<[string, unknown]> = [
      ['gallery hidden-state drift', catalogue([record({ hiddenAt: '2026-12-21T00:00:00.000Z' })])],
      ['duplicate catalogue id', catalogue([record(), record()])],
      ['foreign-device catalogue', { ...catalogue([record()]), deviceId: OTHER_DEVICE }],
      ['scan-referenced record', catalogue([record({ reference: { kind: 'event-scan' } })])],
      ['malformed catalogue', { version: 1, deviceId: DEVICE }],
      ['absent catalogue', null],
    ]
    for (const [label, currentCatalogue] of catalogues) {
      expect(await verifyLocalSavedRow(row, {
        catalogue: currentCatalogue,
        nativeDeviceId: DEVICE,
        probe: async () => proof,
      })).toBeNull()
    }

    expect(await verifyLocalSavedRow(row, {
      catalogue: catalogue([enrolled]),
      nativeDeviceId: DEVICE,
      probe: async () => { throw Error('folder missing') },
    })).toBeNull()
  })

  test('a malformed probe remains exceptional evidence machinery', async () => {
    const { row } = await mirroredRow()
    await expect(verifyLocalSavedRow(row, {
      catalogue: catalogue(),
      nativeDeviceId: DEVICE,
      probe: async () => ({ root: { device: '17' }, items: [] }) as never,
    })).rejects.toThrow('Invalid local probe')
  })
})
