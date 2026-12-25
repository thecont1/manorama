import { expect, test } from 'bun:test'
import { reconcileOfflineLibrary } from './offline-reconciliation'
import { offlineSnapshotIndex } from './offline-snapshot'
import { digestSnapshotText } from './offline-unlock'
import type { SavedCloudRow, SavedMirrorRow, SavedRow } from './offline-library'
import type { GallerySummary } from '../../app/lib/gallery-repository'
import type { LibraryLockMaterial } from './library-lock-ipc'
import { offlineSourceDigest, type OfflineCopyInspection } from '../../native/lib/offline-gallery'

const row = (over: Partial<SavedCloudRow> = {}): SavedCloudRow => ({
  account: 'account-1', kind: 'cloud', id: 'gallery-1', sourceDigest: '',
  hidden: false, owner: 'owner', slug: 'gallery-one', title: 'Gallery One', ...over,
})
const mirrorRow = (over: Partial<SavedMirrorRow> = {}): SavedMirrorRow => ({
  account: 'account-1', kind: 'mirror', id: '1c470ee2-4f31-4e1d-94c7-37f8d7cf70cc', sourceDigest: 'a'.repeat(64),
  hidden: false, title: 'Local One', ...over,
} as SavedMirrorRow)
const summary = (over: Partial<GallerySummary> = {}): GallerySummary => ({
  id: 'gallery-1', slug: 'gallery-one', title: 'Gallery One', sourceUrl: 'https://source.example/one',
  images: 1, bytes: 1, createdAt: '2026-01-01T00:00:00.000Z', ...over,
} as GallerySummary)
const manifestFor = (slug: string) => ({ slug, title: 'Copy', caption: '', date: '', images: [{ id: 'image', filename: 'image.jpg', src: 'src', width: 1, height: 1, alt: '', c2pa: false, placeholder: '' }] }) as never
const settings = { title: 'Copy', caption: '', date: '', curtainKicker: '', curtainPrompt: '', defaultMode: 'strip', defaultShowCaptions: false, defaultShowArrows: true, imageCaptions: {}, imageAlts: {} } as never

const fixture = async (options: {
  rows?: SavedRow[]
  summaries?: GallerySummary[]
  copies?: Record<string, OfflineCopyInspection | Error>
  indexed?: boolean
  state?: 'active' | 'revoked'
  account?: string
}) => {
  const sourceRows = options.rows ?? [row()]
  const copies = options.copies ?? {}
  const rows: SavedRow[] = []
  for (const source of sourceRows) {
    if (source.kind !== 'cloud') { rows.push(source); continue }
    const evidence = (options.summaries ?? [summary()]).find((candidate) => candidate.id === source.id) ?? summary({ id: source.id, slug: source.slug })
    const association = { id: source.id, sourceUrl: evidence.sourceUrl as string }
    const copy = copies[source.slug]
    const manifest = copy && !(copy instanceof Error) && copy.status === 'complete' ? copy.manifest : manifestFor(source.slug)
    const digest = source.sourceDigest || await offlineSourceDigest(manifest, association) as string
    rows.push({ ...source, sourceDigest: digest })
    if (!copies[source.slug]) {
      copies[source.slug] = {
        status: 'complete' as const, owner: 'owner', slug: source.slug, galleryId: source.id,
        manifest, settings, sourceDigest: digest, association,
      } as unknown as OfflineCopyInspection
    }
  }
  const cloudRows = rows.filter((entry) => entry.kind === 'cloud')
  const index = options.indexed === false ? undefined : await offlineSnapshotIndex(rows)
  const envelope = index
    ? JSON.stringify({ version: 3, rowCount: rows.length, index, envelope: 'encrypted-inner' })
    : 'legacy-raw-envelope'
  const digest = await digestSnapshotText(envelope)
  const material: LibraryLockMaterial = {
    slot: 'slot-1', account: options.account ?? 'account-1', backend: 'macos-keychain', device: 'device-1', origin: 'https://manorama.xyz',
    state: options.state ?? 'active', digest, fingerprint: 'a'.repeat(44), iat: 100, highestIat: 100,
    exp: 2_592_100, trustedAt: 100, observedAt: 100, failedAttempts: 0, nextAttemptAt: 0,
    passwordGeneration: 1, snapshotGeneration: 1,
    kdf: { alg: 'PBKDF2', dkLen: 32, hash: 'SHA-256', iterations: 600000, normalization: 'NFKC', salt: 'a'.repeat(24), version: 1 },
  }
  const blocked: string[] = []
  return {
    blocked,
    material,
    cloudRows,
    io: {
      documents: { read: async () => envelope },
      readNativeMaterial: async () => ({ ...material, ...(blocked.length ? { blocked: [...blocked] } : {}) }),
      inspector: {
        inspectCopy: async ({ slug }: { owner: string; slug: string }) => {
          const copy = copies[slug]
          if (copy instanceof Error) throw copy
          return copy ?? { status: 'missing' }
        },
      },
      blockHash: async (hash: string) => { if (!blocked.includes(hash)) blocked.push(hash) },
    },
  }
}

const input = (summaries: GallerySummary[], account = 'account-1') => ({ owner: 'owner', account, summaries, nowSeconds: 200 })

test('unchanged visible and hidden rows are not continually blocked', async () => {
  const hidden = row({ id: 'gallery-hidden', slug: 'hidden', hidden: true })
  const visible = row({ id: 'gallery-visible', slug: 'visible', hidden: false })
  const f = await fixture({
    rows: [hidden, visible],
    summaries: [
      summary({ id: hidden.id, slug: hidden.slug, hiddenAt: '2026-01-02T00:00:00.000Z' }),
      summary({ id: visible.id, slug: visible.slug }),
    ],
  })
  const result = await reconcileOfflineLibrary(input([
    summary({ id: hidden.id, slug: hidden.slug, hiddenAt: '2026-01-02T00:00:00.000Z' }),
    summary({ id: visible.id, slug: visible.slug }),
  ]), f.io)
  expect(result).toMatchObject({ status: 'reconciled', blocked: 0 })
  if (result.status === 'reconciled') expect(result.notice.pendingKeeps).toBe(0)
  expect(f.blocked).toEqual([])
})

test('mirror and local rows are outside the cloud-only index and are never condemned as missing', async () => {
  const cloud = row({ id: 'gallery-cloud', slug: 'cloud' })
  const mirror = mirrorRow()
  const f = await fixture({
    rows: [cloud, mirror],
    summaries: [summary({ id: cloud.id, slug: cloud.slug })],
  })
  // The mixed snapshot indexes only the cloud row — the mirror id never
  // appears in it, so its absence from account summaries is meaningless.
  const index = await offlineSnapshotIndex([
    { ...cloud, sourceDigest: 'b'.repeat(64) },
    mirror,
  ])
  expect(index).toHaveLength(1)
  const result = await reconcileOfflineLibrary(input([summary({ id: cloud.id, slug: cloud.slug })]), f.io)
  expect(result).toMatchObject({ status: 'reconciled', blocked: 0 })
  expect(f.blocked).toEqual([])
})

test('hidden-state sync drift, deletion, relink and missing copies block only mismatching rows', async () => {
  const drifted = row({ id: 'gallery-drifted', slug: 'drifted', hidden: false })
  const deleted = row({ id: 'gallery-deleted', slug: 'deleted', hidden: false })
  const f = await fixture({
    rows: [drifted, deleted],
    summaries: [summary({ id: drifted.id, slug: drifted.slug, hiddenAt: '2026-01-02T00:00:00.000Z' })],
  })
  const summaries = [summary({ id: drifted.id, slug: drifted.slug, hiddenAt: '2026-01-02T00:00:00.000Z' })]
  const result = await reconcileOfflineLibrary(input(summaries), f.io)
  expect(result.status).toBe('reconciled')
  expect(f.blocked).toHaveLength(2)
})

test('a copy whose association no longer matches the current source is blocked', async () => {
  const source = row()
  const f = await fixture({ rows: [source], summaries: [summary()] })
  const copy = {
    status: 'complete' as const, owner: 'owner', slug: source.slug, galleryId: source.id,
    manifest: manifestFor(source.slug), settings, sourceDigest: '0'.repeat(64),
    association: { id: source.id, sourceUrl: 'https://source.example/old' },
  }
  copy.sourceDigest = await offlineSourceDigest(copy.manifest, copy.association) as string
  const copies = { [source.slug]: copy }
  const indexed = await fixture({ rows: [source], summaries: [summary()], copies })
  const result = await reconcileOfflineLibrary(input([summary()]), indexed.io)
  expect(result.status).toBe('reconciled')
  expect(indexed.blocked).toHaveLength(1)
  expect(f.blocked).toEqual([])
})

test('a copy exposing concealment tightened elsewhere is invalidated, never blocked', async () => {
  // The photograph was hidden on another device after this copy cached it:
  // the copy's own manifest still paints it visible. The additive-only
  // native block is the wrong cure for something a refresh can fix — the
  // copy dies and re-caches from live on the next online open instead.
  const source = row()
  const f = await fixture({ rows: [source], summaries: [summary()] })
  const invalidated: string[] = []
  const io = {
    ...f.io,
    invalidateCopy: async (selection: { owner: string; slug: string }) => { invalidated.push(selection.slug) },
  }
  const concealed = summary({ id: source.id, slug: source.slug, mediaCount: { stills: 0, videos: 0, hidden: 1 } } as never)
  const result = await reconcileOfflineLibrary(input([concealed]), io)
  expect(result.status).toBe('reconciled')
  expect(invalidated).toEqual([source.slug])
  expect(f.blocked).toEqual([])
  expect(result.status === 'reconciled' && result.notice.updateNeeded).toBe(true)
})

test('a copy hiding MORE than the live gallery is conservative, never condemned', async () => {
  const source = row()
  const baseManifest = manifestFor(source.slug) as { slug: string; title: string; caption: string; date: string; images: { id: string; hidden?: boolean }[] }
  const hiddenCopy = {
    status: 'complete' as const, owner: 'owner', slug: source.slug, galleryId: source.id,
    manifest: { ...baseManifest, images: [{ ...baseManifest.images[0], hidden: true }] },
    settings, sourceDigest: '', association: { id: source.id, sourceUrl: 'https://source.example/one' },
  }
  hiddenCopy.sourceDigest = await offlineSourceDigest(hiddenCopy.manifest as never, hiddenCopy.association) as string
  const copies = { [source.slug]: hiddenCopy as unknown as OfflineCopyInspection }
  const f = await fixture({ rows: [source], summaries: [summary()], copies })
  const result = await reconcileOfflineLibrary(input([summary()]), f.io)
  expect(result.status).toBe('reconciled')
  expect(f.blocked).toEqual([])
})

test('a summary carrying the id without a sourceUrl is presence, never deletion evidence', async () => {
  const source = row()
  const f = await fixture({ rows: [source], summaries: [summary()] })
  const sourceless = { ...summary(), sourceUrl: undefined } as unknown as GallerySummary
  const result = await reconcileOfflineLibrary(input([sourceless]), f.io)
  // The gallery plainly exists — an incomplete evidence shape must not read
  // as "absent from the account" and condemn the row.
  expect(f.blocked).toEqual([])
  expect(result.status).not.toBe('unavailable')
})

test('complete new Keeps count as pending additions without blocking them', async () => {
  const existing = row({ id: 'gallery-existing', slug: 'existing' })
  const freshSummary = summary({ id: 'gallery-new', slug: 'new', sourceUrl: 'https://source.example/new' })
  const f = await fixture({ rows: [existing], summaries: [summary({ id: existing.id, slug: existing.slug })] })
  const association = { id: freshSummary.id as string, sourceUrl: freshSummary.sourceUrl as string }
  const digest = await offlineSourceDigest(manifestFor('new'), association) as string
  const inspector = f.io.inspector
  const original = inspector.inspectCopy.bind(inspector)
  inspector.inspectCopy = async (selection: { owner: string; slug: string }) => {
    if (selection.slug === 'new') {
      return { status: 'complete', owner: 'owner', slug: 'new', galleryId: freshSummary.id, manifest: manifestFor('new'), settings, sourceDigest: digest, association } as unknown as OfflineCopyInspection
    }
    return original(selection)
  }
  const result = await reconcileOfflineLibrary(
    input([summary({ id: existing.id, slug: existing.slug }), freshSummary]), f.io)
  expect(result).toMatchObject({ status: 'reconciled', blocked: 0 })
  if (result.status === 'reconciled') expect(result.notice.pendingKeeps).toBe(1)
})

test('a failed inspection never drops independent deletion evidence and never speculatively blocks visible rows', async () => {
  const deleted = row({ id: 'gallery-deleted', slug: 'deleted', hidden: false })
  const uncertain = row({ id: 'gallery-uncertain', slug: 'uncertain', hidden: false })
  const f = await fixture({
    rows: [deleted, uncertain],
    summaries: [summary({ id: uncertain.id, slug: uncertain.slug })],
    copies: { uncertain: Error('inspection failed') },
  })
  const result = await reconcileOfflineLibrary(
    input([summary({ id: uncertain.id, slug: uncertain.slug })]), f.io)
  // The deletion is independent of the inspector and lands; the visible row
  // whose coverage is uncertain is left exactly as it is.
  expect(result.status).toBe('reconciled')
  expect(f.blocked).toHaveLength(1)
})

test('uncertain coverage still fails closed for currently hidden rows', async () => {
  const hidden = row({ id: 'gallery-hidden', slug: 'hidden', hidden: true })
  const f = await fixture({
    rows: [hidden],
    summaries: [summary({ id: hidden.id, slug: hidden.slug, hiddenAt: '2026-01-02T00:00:00.000Z' })],
    copies: { hidden: Error('inspection failed') },
  })
  const result = await reconcileOfflineLibrary(
    input([summary({ id: hidden.id, slug: hidden.slug, hiddenAt: '2026-01-02T00:00:00.000Z' })]), f.io)
  expect(result.status).toBe('reconciled')
  expect(f.blocked).toHaveLength(1)
})

test('a missing or mismatched snapshot is the precise rebuildable inconsistency', async () => {
  const f = await fixture({})
  await expect(reconcileOfflineLibrary(input([summary()]), {
    ...f.io,
    documents: { read: async () => null },
  })).rejects.toMatchObject({ kind: 'snapshot-inconsistent' })
  await expect(reconcileOfflineLibrary(input([summary()]), {
    ...f.io,
    documents: { read: async () => 'bytes another generation wrote' },
  })).rejects.toMatchObject({ kind: 'snapshot-inconsistent' })
  expect(f.blocked).toEqual([])
})

test('a malformed or incomplete summary list signals no deletion', async () => {
  const deleted = row({ id: 'gallery-deleted', slug: 'deleted', hidden: false })
  const f = await fixture({ rows: [deleted], summaries: [] })
  const malformed = [{ slug: 'broken' }] as unknown as GallerySummary[]
  const result = await reconcileOfflineLibrary(input(malformed), f.io)
  expect(result.status).toBe('unavailable')
  expect(f.blocked).toEqual([])
})

test('legacy unindexed snapshots mark update needed and conservatively block currently hidden ids', async () => {
  const f = await fixture({ indexed: false })
  const result = await reconcileOfflineLibrary(
    input([summary({ hiddenAt: '2026-01-02T00:00:00.000Z' })]), f.io)
  expect(result.status).toBe('reconciled')
  if (result.status === 'reconciled') expect(result.notice.updateNeeded).toBe(true)
  expect(f.blocked).toHaveLength(1)
})

test('revoked records reconcile for the same account without touching state', async () => {
  const deleted = row({ id: 'gallery-deleted', slug: 'deleted', hidden: false })
  const f = await fixture({ rows: [deleted], summaries: [], state: 'revoked' })
  const result = await reconcileOfflineLibrary(input([]), f.io)
  expect(result.status).toBe('reconciled')
  expect(f.blocked).toHaveLength(1)
  expect(f.material.state).toBe('revoked')
})

test('records enrolled for another account are none of this sync', async () => {
  const f = await fixture({ account: 'account-other' })
  const result = await reconcileOfflineLibrary(input([summary()]), f.io)
  expect(result.status).toBe('skipped')
  expect(f.blocked).toEqual([])
})
