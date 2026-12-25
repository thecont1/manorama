import { expect, test } from 'bun:test'
import type { GallerySummary } from '../../app/lib/gallery-repository'
import type { GalleryImage, GalleryManifest } from '../../packages/core/imagesource'
import { defaultGallerySettings, type GallerySettings } from '../../packages/core/gallery-settings'
import {
  offlineSourceDigest,
  type GallerySelection,
  type OfflineCopyInspection,
  type OfflineSourceAssociation,
} from '../../native/lib/offline-gallery'
import type { OfflineGalleryLease, OfflineGalleryStore } from '../../native/lib/offline-gallery'
import {
  buildCloudOwnershipSnapshot,
  evidenceForSavedRows,
  snapshotPayload,
  type CloudCopyInspector,
  type CloudOnlineGalleryLoader,
} from './offline-ownership'
import { openSavedSnapshot, type Attestation, type SavedRow } from './offline-library'
import { deriveLibraryKeys, sealSnapshot } from './offline-unlock'

const account = 'account-1'
const owner = 'owner-slug'

const image = (id: string, over: Partial<GalleryImage> = {}): GalleryImage => ({
  id,
  filename: `${id}.jpg`,
  src: `https://provider.invalid/${id}`,
  width: 1200,
  height: 800,
  alt: `${id} alt`,
  c2pa: false,
  placeholder: 'data:image/gif;base64,R0lGODlhAQABAAAAACw=',
  ...over,
})

// The manifest fixtures deliberately carry neither id nor sourceUrl — that
// is what the public/owner manifest endpoint actually returns for ordinary
// provider galleries. Ownership identity arrives only through the verified
// association, exactly as in production.
const manifest = (slug: string, over: Partial<GalleryManifest> = {}): GalleryManifest => ({
  slug,
  title: `Title ${slug}`,
  caption: `Caption ${slug}`,
  date: '2026-01-01',
  images: [image(`${slug}-one`), image(`${slug}-two`)],
  ...over,
})

// One settings object per manifest, shared by the copy and the online
// answer: the byte-exact settings comparison is then about the values,
// never about independently constructed key order.
const settingsFor = (m: GalleryManifest): GallerySettings => defaultGallerySettings(m)

const summary = (id: string | undefined, slug: string, over: Partial<GallerySummary> = {}): GallerySummary => ({
  id,
  manifestVersion: 1,
  slug,
  title: `Title ${slug}`,
  caption: `Caption ${slug}`,
  date: '2026-01-01',
  imageCount: 2,
  mediaCount: { stills: 2, videos: 0, hidden: 0 },
  sourceUrl: `https://dropbox.invalid/shared/${slug}`,
  createdAt: '2026-01-01T00:00:00.000Z',
  readOnly: false,
  pinnedAt: null,
  hiddenAt: null,
  keyRetiredAt: null,
  lastSourceCheckAt: null,
  position: null,
  images: [],
  ...over,
})

function makeInspector(entries: Record<string, OfflineCopyInspection | Error | (() => OfflineCopyInspection)>) {
  const calls: GallerySelection[] = []
  const inspector: CloudCopyInspector = {
    inspectCopy: async (selection: GallerySelection) => {
      calls.push({ owner: selection.owner, slug: selection.slug })
      const found = entries[`${selection.owner}/${selection.slug}`]
      if (found instanceof Error) throw found
      if (typeof found === 'function') return found()
      return found ?? { status: 'missing' as const }
    },
  }
  return { inspector, calls }
}

const completeCopy = (
  m: GalleryManifest,
  settings: GallerySettings,
  association: OfflineSourceAssociation,
  sourceDigest: string,
): Extract<OfflineCopyInspection, { status: 'complete' }> => ({
  status: 'complete',
  owner,
  slug: m.slug,
  galleryId: 'offline-gallery:v1:test',
  manifest: m,
  settings,
  association,
  sourceDigest,
})

/** Builds the consistent fixture set for one gallery: one bare manifest and
 *  one settings object shared everywhere, the verified association the vault
 *  metadata would carry, and the real digest of the two. */
const gallery = async (id: string, slug: string, over: Partial<GalleryManifest> = {}) => {
  const m = manifest(slug, over)
  const settings = settingsFor(m)
  const association: OfflineSourceAssociation = { id, sourceUrl: `https://dropbox.invalid/shared/${slug}` }
  const digest = await offlineSourceDigest(m, association)
  if (!digest) throw Error('fixture invariant: every test association is complete')
  return { manifest: m, settings, association, digest, copy: completeCopy(m, settings, association, digest) }
}

const onlineWith = (answers: Record<string, { manifest: GalleryManifest; settings: GallerySettings } | Error>) => {
  const calls: { owner: string; slug: string; id: string }[] = []
  const loadOnline: CloudOnlineGalleryLoader = async (request) => {
    calls.push({ owner: request.owner, slug: request.slug, id: request.id })
    const found = answers[request.slug]
    if (found instanceof Error) throw found
    if (!found) throw Error('unexpected online load')
    return found
  }
  return { loadOnline, calls }
}

test('an ordinary provider copy becomes a row though its manifest carries neither id nor sourceUrl', async () => {
  const alpha = await gallery('id-alpha', 'alpha')
  const beta = await gallery('id-beta', 'beta')
  // The regression this design fixes: the committed manifests are exactly
  // what the endpoint serves — bare of any ownership fields — yet custody
  // is provable because the association rides in encrypted metadata.
  expect(alpha.manifest.id).toBeUndefined()
  expect(alpha.manifest.sourceUrl).toBeUndefined()
  const { inspector } = makeInspector({
    [`${owner}/alpha`]: alpha.copy,
    [`${owner}/beta`]: beta.copy,
  })
  const { loadOnline, calls: onlineCalls } = onlineWith({
    alpha: { manifest: alpha.manifest, settings: alpha.settings },
    beta: { manifest: beta.manifest, settings: beta.settings },
  })
  const result = await buildCloudOwnershipSnapshot({
    account, owner,
    summaries: [summary('id-alpha', 'alpha'), summary('id-beta', 'beta')],
    inspector, loadOnline,
  })
  expect(result.exclusions).toEqual([])
  expect(result.rows).toEqual([
    { account, hidden: false, id: 'id-alpha', kind: 'cloud', owner, slug: 'alpha', sourceDigest: alpha.digest, title: 'Title alpha' },
    { account, hidden: false, id: 'id-beta', kind: 'cloud', owner, slug: 'beta', sourceDigest: beta.digest, title: 'Title beta' },
  ])
  // The row keys serialize in exactly the canonical order the authenticated
  // envelope expects — the payload test below proves the bytes, this proves
  // the builder emits them directly.
  expect(Object.keys(result.rows[0])).toEqual(['account', 'hidden', 'id', 'kind', 'owner', 'slug', 'sourceDigest', 'title'])
  // The online verification named the gallery by its current locator and
  // immutable id — never by anything the copy claimed.
  expect(onlineCalls).toEqual([
    { owner, slug: 'alpha', id: 'id-alpha' },
    { owner, slug: 'beta', id: 'id-beta' },
  ])
})

test('keyed encrypted source urls canonicalize keylessly on both sides of the comparison', async () => {
  const alpha = await gallery('id-alpha', 'alpha')
  // The vault metadata holds only the keyless identity; the verified summary
  // may carry either the keyless form the server stores or — in a session
  // that still holds it — the keyed link. Both reduce to one association.
  const keylessCopy = {
    ...alpha.copy,
    association: { id: 'id-alpha', sourceUrl: 'https://mega.nz/folder/AbCdEfGh' },
  }
  keylessCopy.sourceDigest = (await offlineSourceDigest(alpha.manifest, keylessCopy.association))!
  const { inspector } = makeInspector({ [`${owner}/alpha`]: keylessCopy })
  const { loadOnline } = onlineWith({ alpha: { manifest: alpha.manifest, settings: alpha.settings } })
  for (const summaryUrl of [
    'https://mega.nz/folder/AbCdEfGh#the-secret-key',
    'https://mega.nz/folder/AbCdEfGh',
  ]) {
    const result = await buildCloudOwnershipSnapshot({
      account, owner,
      summaries: [summary('id-alpha', 'alpha', { sourceUrl: summaryUrl })],
      inspector, loadOnline,
    })
    expect(result.exclusions).toEqual([])
    expect(result.rows).toHaveLength(1)
    expect(result.rows[0].sourceDigest).toBe(keylessCopy.sourceDigest)
  }
})

test('hiddenAt converts to the row hidden boolean; display title comes from the verified summary', async () => {
  const alpha = await gallery('id-alpha', 'alpha')
  const { inspector } = makeInspector({ [`${owner}/alpha`]: alpha.copy })
  const { loadOnline } = onlineWith({ alpha: { manifest: alpha.manifest, settings: alpha.settings } })
  const hidden = await buildCloudOwnershipSnapshot({
    account, owner,
    summaries: [summary('id-alpha', 'alpha', { hiddenAt: '2026-02-01T00:00:00.000Z', title: 'Retitled on the server' })],
    inspector, loadOnline,
  })
  expect(hidden.rows[0].hidden).toBe(true)
  expect(hidden.rows[0].title).toBe('Retitled on the server')
  const visible = await buildCloudOwnershipSnapshot({
    account, owner, summaries: [summary('id-alpha', 'alpha')], inspector, loadOnline,
  })
  expect(visible.rows[0].hidden).toBe(false)
})

test('fifteen visible of twenty-six online items are the only committed presentation, with the gallery hidden flag preserved', async () => {
  const all = Array.from({ length: 26 }, (_, index) =>
    image(`mixed-${String(index).padStart(2, '0')}`, index >= 15 ? { hidden: true } : {}))
  const onlineManifest = manifest('mixed', { images: all })
  const committedManifest = { ...onlineManifest, images: all.slice(0, 15) }
  const settings = settingsFor(onlineManifest)
  const association: OfflineSourceAssociation = { id: 'id-mixed', sourceUrl: 'https://dropbox.invalid/shared/mixed' }
  const digest = (await offlineSourceDigest(committedManifest, association))!
  const copy = completeCopy(committedManifest, settings, association, digest)
  const { inspector } = makeInspector({ [`${owner}/mixed`]: copy })
  const { loadOnline } = onlineWith({ mixed: { manifest: onlineManifest, settings } })
  const result = await buildCloudOwnershipSnapshot({
    account, owner,
    summaries: [summary('id-mixed', 'mixed', { hiddenAt: '2026-02-01T00:00:00.000Z' })],
    inspector, loadOnline,
  })
  expect(result.exclusions).toEqual([])
  expect(result.rows).toHaveLength(1)
  expect(result.rows[0].hidden).toBe(true)
  expect(result.rows[0].sourceDigest).toBe(digest)
})

test('a stale online reorder of the visible presentation excludes the row', async () => {
  const visible = [image('reorder-one'), image('reorder-two'), image('reorder-three')]
  const hidden = image('reorder-hidden', { hidden: true })
  const committedManifest = manifest('reorder', { images: visible })
  const settings = settingsFor(committedManifest)
  const association: OfflineSourceAssociation = { id: 'id-reorder', sourceUrl: 'https://dropbox.invalid/shared/reorder' }
  const digest = (await offlineSourceDigest(committedManifest, association))!
  const copy = completeCopy(committedManifest, settings, association, digest)
  const { inspector } = makeInspector({ [`${owner}/reorder`]: copy })
  const reordered = { ...committedManifest, images: [visible[1], visible[0], visible[2], hidden] }
  const { loadOnline } = onlineWith({ reorder: { manifest: reordered, settings } })
  const result = await buildCloudOwnershipSnapshot({
    account, owner, summaries: [summary('id-reorder', 'reorder')], inspector, loadOnline,
  })
  expect(result.rows).toEqual([])
  expect(result.exclusions).toEqual([{ reason: 'stale-copy', id: 'id-reorder', slug: 'reorder' }])
})

test('a committed copy carrying concealed items, an all-concealed online gallery and malformed flags fail closed', async () => {
  const alpha = await gallery('id-alpha', 'alpha')
  const nonvisibleCopy = {
    ...alpha.copy,
    manifest: { ...alpha.manifest, images: [...alpha.manifest.images, image('alpha-hidden', { hidden: true })] },
  }
  const beta = await gallery('id-beta', 'beta')
  const allHiddenOnline = {
    ...beta.manifest,
    images: beta.manifest.images.map((item) => ({ ...item, hidden: true as const })),
  }
  const { inspector } = makeInspector({
    [`${owner}/alpha`]: nonvisibleCopy,
    [`${owner}/beta`]: beta.copy,
  })
  const { loadOnline } = onlineWith({
    alpha: { manifest: alpha.manifest, settings: alpha.settings },
    beta: { manifest: allHiddenOnline, settings: beta.settings },
  })
  const result = await buildCloudOwnershipSnapshot({
    account, owner,
    summaries: [summary('id-alpha', 'alpha'), summary('id-beta', 'beta')],
    inspector, loadOnline,
  })
  expect(result.rows).toEqual([])
  expect(result.exclusions).toEqual([
    { reason: 'copy-nonvisible', id: 'id-alpha', slug: 'alpha' },
    { reason: 'all-concealed', id: 'id-beta', slug: 'beta' },
  ])

  const malformedCopy = {
    ...alpha.copy,
    manifest: { ...alpha.manifest, images: [{ ...alpha.manifest.images[0], hidden: 'yes' }, alpha.manifest.images[1]] },
  }
  const badInspector = makeInspector({ [`${owner}/alpha`]: malformedCopy as never })
  await expect(buildCloudOwnershipSnapshot({
    account, owner, summaries: [summary('id-alpha', 'alpha')],
    inspector: badInspector.inspector, loadOnline,
  })).rejects.toThrow('Invalid copy inspection')

  const malformedOnline = { ...alpha.manifest, images: [{ ...alpha.manifest.images[0], hidden: 1 }, alpha.manifest.images[1]] }
  const goodInspector = makeInspector({ [`${owner}/alpha`]: alpha.copy })
  const badOnline = onlineWith({ alpha: { manifest: malformedOnline as never, settings: alpha.settings } })
  await expect(buildCloudOwnershipSnapshot({
    account, owner, summaries: [summary('id-alpha', 'alpha')],
    inspector: goodInspector.inspector, loadOnline: badOnline.loadOnline,
  })).rejects.toThrow('Invalid online gallery')
})

test('drift in the online manifest or settings excludes the row as a stale copy', async () => {
  const alpha = await gallery('id-alpha', 'alpha')
  const beta = await gallery('id-beta', 'beta')
  const gamma = await gallery('id-gamma', 'gamma')
  const { inspector } = makeInspector({
    [`${owner}/alpha`]: alpha.copy,
    [`${owner}/beta`]: beta.copy,
    [`${owner}/gamma`]: gamma.copy,
  })
  const { loadOnline } = onlineWith({
    alpha: { manifest: alpha.manifest, settings: alpha.settings },
    // Text drift: the owner edited the title after the copy was committed.
    beta: { manifest: { ...beta.manifest, title: 'Edited online' }, settings: beta.settings },
    // Settings drift only: same manifest, different viewer settings.
    gamma: { manifest: gamma.manifest, settings: { ...gamma.settings, defaultShowCaptions: true } },
  })
  const result = await buildCloudOwnershipSnapshot({
    account, owner,
    summaries: [summary('id-alpha', 'alpha'), summary('id-beta', 'beta'), summary('id-gamma', 'gamma')],
    inspector, loadOnline,
  })
  expect(result.rows.map(row => row.id)).toEqual(['id-alpha'])
  expect(result.exclusions).toEqual([
    { reason: 'stale-copy', id: 'id-beta', slug: 'beta' },
    { reason: 'stale-copy', id: 'id-gamma', slug: 'gamma' },
  ])
})

test('duplicate stable ids or slugs exclude every ambiguous side before any probe', async () => {
  const entries: Record<string, OfflineCopyInspection> = {}
  const { inspector, calls } = makeInspector(entries)
  const { loadOnline, calls: onlineCalls } = onlineWith({})
  const result = await buildCloudOwnershipSnapshot({
    account, owner,
    summaries: [
      summary('same-id', 'alpha'),
      summary('same-id', 'beta'),
      summary('id-gamma', 'twin'),
      summary('id-delta', 'twin'),
    ],
    inspector, loadOnline,
  })
  expect(result.rows).toEqual([])
  expect(result.exclusions).toEqual([
    { reason: 'duplicate-stable-id', id: 'same-id', slug: 'alpha' },
    { reason: 'duplicate-stable-id', id: 'same-id', slug: 'beta' },
    { reason: 'duplicate-slug', id: 'id-gamma', slug: 'twin' },
    { reason: 'duplicate-slug', id: 'id-delta', slug: 'twin' },
  ])
  // Ambiguity is settled before custody or freshness work: no probe, no load.
  expect(calls).toEqual([])
  expect(onlineCalls).toEqual([])
})

test('missing stable ids, missing sources and invalid metadata exclude without probing', async () => {
  const { inspector, calls } = makeInspector({})
  const { loadOnline } = onlineWith({})
  const result = await buildCloudOwnershipSnapshot({
    account, owner,
    summaries: [
      summary(undefined, 'alpha'),
      summary('', 'beta'),
      summary('id-gamma', ''),
      summary('id-delta', 'delta', { title: '' }),
      // The verified summary cannot vouch a source: nothing to compare the
      // copy's association against, so exclusion rather than a guess.
      summary('id-epsilon', 'epsilon', { sourceUrl: undefined }),
      summary('id-zeta', 'zeta', { sourceUrl: '   ' }),
    ],
    inspector, loadOnline,
  })
  expect(result.rows).toEqual([])
  expect(result.exclusions).toEqual([
    { reason: 'missing-stable-id', slug: 'alpha' },
    { reason: 'missing-stable-id', slug: 'beta' },
    { reason: 'invalid-metadata', id: 'id-gamma' },
    { reason: 'invalid-metadata', id: 'id-delta', slug: 'delta' },
    { reason: 'summary-source-missing', id: 'id-epsilon', slug: 'epsilon' },
    { reason: 'summary-source-missing', id: 'id-zeta', slug: 'zeta' },
  ])
  expect(calls).toEqual([])
})

test('missing, incomplete and corrupt copies are typed ordinary absences, never throws', async () => {
  const { inspector } = makeInspector({
    [`${owner}/incomplete`]: { status: 'incomplete' },
    [`${owner}/corrupt`]: { status: 'corrupt' },
    // 'missing' is the default for any locator without an entry.
  })
  const { loadOnline, calls: onlineCalls } = onlineWith({})
  const result = await buildCloudOwnershipSnapshot({
    account, owner,
    summaries: [
      summary('id-missing', 'missing'),
      summary('id-incomplete', 'incomplete'),
      summary('id-corrupt', 'corrupt'),
    ],
    inspector, loadOnline,
  })
  expect(result.rows).toEqual([])
  expect(result.exclusions).toEqual([
    { reason: 'copy-missing', id: 'id-missing', slug: 'missing' },
    { reason: 'copy-incomplete', id: 'id-incomplete', slug: 'incomplete' },
    { reason: 'copy-corrupt', id: 'id-corrupt', slug: 'corrupt' },
  ])
  // No copy means nothing to compare: the network is never asked.
  expect(onlineCalls).toEqual([])
})

test('a copy of another gallery, a relinked source or an unassociated copy cannot prove custody', async () => {
  const alpha = await gallery('id-alpha', 'alpha')
  const foreign = await gallery('id-other', 'beta')
  // Slug reuse: the copy under beta's locator belongs to the gallery that
  // used the slug before deletion and re-creation.
  const foreignCopy = { ...foreign.copy, slug: 'beta', manifest: { ...foreign.manifest, slug: 'beta' } }
  // Relinked source: right gallery id, but the copy is the old source's bytes.
  const relinked = await gallery('id-gamma', 'gamma')
  const relinkedCopy = {
    ...relinked.copy,
    association: { id: 'id-gamma', sourceUrl: 'https://dropbox.invalid/shared/old-source' },
  }
  relinkedCopy.sourceDigest = (await offlineSourceDigest(relinked.manifest, relinkedCopy.association))!
  // The fallback trap: the committed manifest itself claims matching
  // id/sourceUrl fields, but the metadata carries no association — the copy
  // is under-associated and no manifest field may rescue it.
  const claiming = manifest('delta', { id: 'id-delta', sourceUrl: 'https://dropbox.invalid/shared/delta' })
  const claimingCopy = {
    status: 'complete' as const,
    owner,
    slug: 'delta',
    galleryId: 'offline-gallery:v1:test',
    manifest: claiming,
    settings: settingsFor(claiming),
  }
  const { inspector } = makeInspector({
    [`${owner}/alpha`]: alpha.copy,
    [`${owner}/beta`]: foreignCopy,
    [`${owner}/gamma`]: relinkedCopy,
    [`${owner}/delta`]: claimingCopy,
  })
  const { loadOnline } = onlineWith({ alpha: { manifest: alpha.manifest, settings: alpha.settings } })
  const result = await buildCloudOwnershipSnapshot({
    account, owner,
    summaries: [
      summary('id-alpha', 'alpha'),
      summary('id-beta', 'beta'),
      summary('id-gamma', 'gamma'),
      summary('id-delta', 'delta'),
    ],
    inspector, loadOnline,
  })
  expect(result.rows.map(row => row.id)).toEqual(['id-alpha'])
  expect(result.exclusions).toEqual([
    { reason: 'copy-identity-mismatch', id: 'id-beta', slug: 'beta' },
    { reason: 'source-association-mismatch', id: 'id-gamma', slug: 'gamma' },
    { reason: 'copy-association-missing', id: 'id-delta', slug: 'delta' },
  ])
})

test('an online verification failure excludes only its own row', async () => {
  const alpha = await gallery('id-alpha', 'alpha')
  const beta = await gallery('id-beta', 'beta')
  const { inspector } = makeInspector({
    [`${owner}/alpha`]: alpha.copy,
    [`${owner}/beta`]: beta.copy,
  })
  const { loadOnline } = onlineWith({
    alpha: Error('offline'),
    beta: { manifest: beta.manifest, settings: beta.settings },
  })
  const result = await buildCloudOwnershipSnapshot({
    account, owner,
    summaries: [summary('id-alpha', 'alpha'), summary('id-beta', 'beta')],
    inspector, loadOnline,
  })
  expect(result.rows.map(row => row.id)).toEqual(['id-beta'])
  expect(result.exclusions).toEqual([{ reason: 'online-unavailable', id: 'id-alpha', slug: 'alpha' }])
})

test('an online answer for another slug is an identity mismatch; the answer carries no stable id at all', async () => {
  const alpha = await gallery('id-alpha', 'alpha')
  const beta = await gallery('id-beta', 'beta')
  const { inspector } = makeInspector({
    [`${owner}/alpha`]: alpha.copy,
    [`${owner}/beta`]: beta.copy,
  })
  const { loadOnline } = onlineWith({
    // Same bytes, wrong slug: the loader answered for a different gallery.
    alpha: { manifest: { ...alpha.manifest, slug: 'not-alpha' }, settings: alpha.settings },
    // Right slug, no id — the shape the endpoint actually serves. The
    // verified summary remains the sole identity source, and this is fine.
    beta: { manifest: beta.manifest, settings: beta.settings },
  })
  const result = await buildCloudOwnershipSnapshot({
    account, owner,
    summaries: [summary('id-alpha', 'alpha'), summary('id-beta', 'beta')],
    inspector, loadOnline,
  })
  expect(result.rows.map(row => row.id)).toEqual(['id-beta'])
  expect(result.exclusions).toEqual([
    { reason: 'online-identity-mismatch', id: 'id-alpha', slug: 'alpha' },
  ])
})

test('an internally inconsistent inspector answer fails the build rather than guessing', async () => {
  const alpha = await gallery('id-alpha', 'alpha')
  const lying = { ...alpha.copy, sourceDigest: 'f'.repeat(64) }
  const { inspector } = makeInspector({ [`${owner}/alpha`]: lying })
  const { loadOnline } = onlineWith({ alpha: { manifest: alpha.manifest, settings: alpha.settings } })
  await expect(buildCloudOwnershipSnapshot({
    account, owner, summaries: [summary('id-alpha', 'alpha')], inspector, loadOnline,
  })).rejects.toThrow('Invalid copy inspection')
})

test('inspector failures propagate and structurally invalid input throws', async () => {
  const alpha = await gallery('id-alpha', 'alpha')
  const broken = makeInspector({ [`${owner}/alpha`]: Error('vault keychain locked') })
  const { loadOnline } = onlineWith({ alpha: { manifest: alpha.manifest, settings: alpha.settings } })
  await expect(buildCloudOwnershipSnapshot({
    account, owner, summaries: [summary('id-alpha', 'alpha')], inspector: broken.inspector, loadOnline,
  })).rejects.toThrow('vault keychain locked')

  const good = makeInspector({})
  await expect(buildCloudOwnershipSnapshot({
    account: ' ', owner, summaries: [], inspector: good.inspector, loadOnline,
  })).rejects.toThrow('Invalid ownership input')
  await expect(buildCloudOwnershipSnapshot({
    account, owner: '', summaries: [], inspector: good.inspector, loadOnline,
  })).rejects.toThrow('Invalid ownership input')
  await expect(buildCloudOwnershipSnapshot({
    account, owner, summaries: 'nope' as never, inspector: good.inspector, loadOnline,
  })).rejects.toThrow('Invalid ownership input')
  await expect(buildCloudOwnershipSnapshot({
    account, owner, summaries: [summary(42 as never, 'alpha')], inspector: good.inspector, loadOnline,
  })).rejects.toThrow('Invalid ownership input')
})

test('snapshotPayload serializes canonical plaintext in exact key order', async () => {
  const alpha = await gallery('id-alpha', 'alpha')
  const rows: SavedRow[] = [{
    account, hidden: true, id: 'id-alpha', kind: 'cloud', owner, slug: 'alpha', sourceDigest: alpha.digest, title: 'Title alpha',
  }]
  const payload = snapshotPayload(rows)
  expect(payload).toBe(
    `{"version":1,"rows":[{"account":"${account}","hidden":true,"id":"id-alpha","kind":"cloud","owner":"${owner}","slug":"alpha","sourceDigest":"${alpha.digest}","title":"Title alpha"}]}`,
  )
  expect(snapshotPayload([])).toBe('{"version":1,"rows":[]}')
  // Input key order is irrelevant: a row built in any order canonicalizes
  // to the same bytes.
  const shuffled = {
    title: 'Title alpha', slug: 'alpha', owner, kind: 'cloud' as const, id: 'id-alpha',
    hidden: true, sourceDigest: alpha.digest, account,
  }
  expect(snapshotPayload([shuffled])).toBe(payload)
})

test('snapshotPayload serializes the cloud, mirror and local discriminated rows without paths', async () => {
  const alpha = await gallery('id-alpha', 'alpha')
  const cloud: SavedRow = {
    account, hidden: false, id: 'id-alpha', kind: 'cloud', owner, slug: 'alpha', sourceDigest: alpha.digest, title: 'Title alpha',
  }
  const mirror: SavedRow = {
    account, hidden: false, id: '0b9f3188-e636-4ab4-b2fb-f73f933ce810', kind: 'mirror', sourceDigest: 'b'.repeat(64), title: 'Mirrored folder',
  }
  const local: SavedRow = {
    account, hidden: true, id: '76b92c66-48a4-4f4c-9a9d-1dc1e2981f29', kind: 'local', sourceDigest: 'c'.repeat(64), title: 'Confirmed folder',
  }
  expect(snapshotPayload([cloud, mirror, local])).toBe(
    `{"version":1,"rows":[` +
    `{"account":"${account}","hidden":false,"id":"id-alpha","kind":"cloud","owner":"${owner}","slug":"alpha","sourceDigest":"${alpha.digest}","title":"Title alpha"},` +
    `{"account":"${account}","hidden":false,"id":"0b9f3188-e636-4ab4-b2fb-f73f933ce810","kind":"mirror","sourceDigest":"${'b'.repeat(64)}","title":"Mirrored folder"},` +
    `{"account":"${account}","hidden":true,"id":"76b92c66-48a4-4f4c-9a9d-1dc1e2981f29","kind":"local","sourceDigest":"${'c'.repeat(64)}","title":"Confirmed folder"}]}`,
  )
})

test('snapshotPayload rejects malformed rows instead of writing unopenable plaintext', async () => {
  const alpha = await gallery('id-alpha', 'alpha')
  const valid: SavedRow = {
    account, hidden: false, id: 'id-alpha', kind: 'cloud', owner, slug: 'alpha', sourceDigest: alpha.digest, title: 'Title alpha',
  }
  expect(() => snapshotPayload([valid, valid])).toThrow('Invalid snapshot')
  expect(() => snapshotPayload([{ ...valid, account: 'other' }, valid])).toThrow('Invalid snapshot')
  expect(() => snapshotPayload([{ ...valid, sourceDigest: 'xyz' }])).toThrow('Invalid snapshot')
  expect(() => snapshotPayload([{ ...valid, kind: 'mirror' as never }])).toThrow('Invalid snapshot')
  expect(() => snapshotPayload([{ ...valid, hidden: 1 as never }])).toThrow('Invalid snapshot')
  expect(() => snapshotPayload([{ ...valid, title: ' ' }])).toThrow('Invalid snapshot')
  expect(() => snapshotPayload([{ ...valid, sourceUrl: 'https://evil.invalid' } as never])).toThrow('Invalid snapshot')
  const missingKey = { ...valid } as Record<string, unknown>
  delete missingKey.title
  expect(() => snapshotPayload([missingKey as never])).toThrow('Invalid snapshot')
  const mirror: SavedRow = {
    account, hidden: false, id: '0b9f3188-e636-4ab4-b2fb-f73f933ce810', kind: 'mirror', sourceDigest: 'b'.repeat(64), title: 'Mirrored folder',
  }
  // Folder rows are deliberately narrower than cloud rows. A Vault locator,
  // a root path or an item name is never an optional extra on them.
  expect(() => snapshotPayload([{ ...mirror, owner } as never])).toThrow('Invalid snapshot')
  expect(() => snapshotPayload([{ ...mirror, slug: 'folder' } as never])).toThrow('Invalid snapshot')
  expect(() => snapshotPayload([{ ...mirror, rootPath: '/photos' } as never])).toThrow('Invalid snapshot')
  expect(() => snapshotPayload([{ ...mirror, items: [] } as never])).toThrow('Invalid snapshot')
  expect(() => snapshotPayload([{ ...mirror, id: 'mirror-id' }])).toThrow('Invalid snapshot')
  expect(() => snapshotPayload([{ ...mirror, title: ' ' }])).toThrow('Invalid snapshot')
  expect(() => snapshotPayload([valid, { ...mirror, id: valid.id }])).toThrow('Invalid snapshot')
})

const rowFrom = async (id: string, slug: string, over: Partial<SavedRow> = {}): Promise<SavedRow> => {
  const g = await gallery(id, slug)
  return { account, hidden: false, id, kind: 'cloud', owner, slug, sourceDigest: g.digest, title: `Title ${slug}`, ...over }
}

test('evidence re-inspects every row and copies the association fields from the row', async () => {
  const alpha = await gallery('id-alpha', 'alpha')
  const beta = await gallery('id-beta', 'beta')
  const rowAlpha = await rowFrom('id-alpha', 'alpha', { hidden: true })
  const rowBeta = await rowFrom('id-beta', 'beta')
  const { inspector, calls } = makeInspector({
    [`${owner}/alpha`]: alpha.copy,
    [`${owner}/beta`]: beta.copy,
  })
  const evidence = await evidenceForSavedRows([rowAlpha, rowBeta], inspector)
  expect(evidence).toEqual([
    { kind: 'cloud', account, id: 'id-alpha', sourceDigest: alpha.digest, hidden: true, complete: true, confirmed: true },
    { kind: 'cloud', account, id: 'id-beta', sourceDigest: beta.digest, hidden: false, complete: true, confirmed: true },
  ])
  // Reinspection keyed on the row's locator — never on copy-reported data.
  expect(calls).toEqual([{ owner, slug: 'alpha' }, { owner, slug: 'beta' }])
})

test('evidence omits missing, incomplete, corrupt, identity- or digest-drifted and unassociated copies', async () => {
  const alpha = await gallery('id-alpha', 'alpha')
  const other = await gallery('id-other', 'beta')
  const rows = [
    await rowFrom('id-missing', 'missing'),
    await rowFrom('id-incomplete', 'incomplete'),
    await rowFrom('id-corrupt', 'corrupt'),
    await rowFrom('id-beta', 'beta'),
    await rowFrom('id-alpha', 'alpha'),
    await rowFrom('id-drifted', 'drifted'),
    await rowFrom('id-legacy', 'legacy'),
  ]
  // The drifted row pins a wellformed digest that is not the copy's:
  // custody of different bytes proves nothing for this row.
  const drifted = rows[5]
  const driftedGallery = await gallery('id-drifted', 'drifted')
  const mismatchedRow = { ...drifted, sourceDigest: alpha.digest }
  // The legacy copy's manifest claims the very id/sourceUrl the row wants —
  // without a metadata association none of it counts.
  const legacyManifest = manifest('legacy', { id: 'id-legacy', sourceUrl: 'https://dropbox.invalid/shared/legacy' })
  const legacyCopy = {
    status: 'complete' as const,
    owner,
    slug: 'legacy',
    galleryId: 'offline-gallery:v1:test',
    manifest: legacyManifest,
    settings: settingsFor(legacyManifest),
  }
  const { inspector } = makeInspector({
    [`${owner}/incomplete`]: { status: 'incomplete' },
    [`${owner}/corrupt`]: { status: 'corrupt' },
    // beta's copy carries a different stable id than the row claims.
    [`${owner}/beta`]: { ...other.copy, slug: 'beta', manifest: { ...other.manifest, slug: 'beta' } },
    [`${owner}/alpha`]: alpha.copy,
    [`${owner}/drifted`]: driftedGallery.copy,
    [`${owner}/legacy`]: legacyCopy,
  })
  const evidence = await evidenceForSavedRows([...rows.slice(0, 5), mismatchedRow, rows[6]], inspector)
  expect(evidence).toEqual([
    { kind: 'cloud', account, id: 'id-alpha', sourceDigest: alpha.digest, hidden: false, complete: true, confirmed: true },
  ])
})

test('evidence throws when the inspector fails or answers malformed data', async () => {
  const alpha = await gallery('id-alpha', 'alpha')
  const rowAlpha = await rowFrom('id-alpha', 'alpha')
  const failure = makeInspector({ [`${owner}/alpha`]: Error('revoked') })
  await expect(evidenceForSavedRows([rowAlpha], failure.inspector)).rejects.toThrow('revoked')

  for (const malformed of [
    null,
    { status: 'unknown' },
    { status: 'complete' },
    { ...alpha.copy, sourceDigest: 'not-hex' },
    { ...alpha.copy, sourceDigest: 'f'.repeat(64) },
    { ...alpha.copy, owner: 'someone-else' },
    { ...alpha.copy, association: { id: 'id-alpha' } },
    { ...alpha.copy, association: { id: '', sourceUrl: 'x' } },
    { ...alpha.copy, association: { id: 'id-alpha', sourceUrl: 'x', extra: 1 } },
  ] as const) {
    const bad = makeInspector({ [`${owner}/alpha`]: () => malformed as never })
    await expect(evidenceForSavedRows([rowAlpha], bad.inspector)).rejects.toThrow('Invalid copy inspection')
  }
})

// --- Authenticated-envelope integration: real PBKDF2/AES-GCM through
// sealSnapshot, paid once and shared. The rows are not fixtures — they are
// built by the real ownership builder out of a fake vault/loader pair, so
// the test proves the whole chain composes. ---
const binding = { account, device: 'device', origin: 'https://manorama.xyz', passwordGeneration: 1, snapshotGeneration: 1 }
const password = 'correct horse battery staple'
const grant = { iat: 90, highestIat: 90, trustedAt: 95, observedAt: 100, exp: 110 }

const listeners = () => {
  const map = new Map<string, Set<() => void>>()
  return {
    map,
    addEventListener: (type: string, fn: () => void) => {
      let set = map.get(type)
      if (!set) map.set(type, set = new Set())
      set.add(fn)
    },
    removeEventListener: (type: string, fn: () => void) => { map.get(type)?.delete(fn) },
  }
}

const environment = () => ({
  wall: () => 100_000,
  elapsed: () => 0,
  setTimeout: () => ({}),
  clearTimeout: () => undefined,
  window: listeners(),
  document: { visibilityState: 'visible', ...listeners() },
})

const lease = (id: string) => {
  const l = { manifest: { id }, committedManifest: { id }, dispose() { /* nothing to release */ } }
  return l as unknown as OfflineGalleryLease
}

function makeStore() {
  const calls: { locator: { owner: string; slug: string }; options: { readOnly?: boolean; expectedSourceDigest?: string } | undefined }[] = []
  const store: Pick<OfflineGalleryStore, 'open' | 'readThumbnail'> = {
    open: async (locator, options) => {
      calls.push({ locator: { owner: locator.owner, slug: locator.slug }, options })
      return lease(locator.slug === 'beta' ? 'id-beta' : 'id-alpha')
    },
    readThumbnail: async () => undefined,
  }
  return { store, calls }
}

const fixture = (async () => {
  const alpha = await gallery('id-alpha', 'alpha')
  const beta = await gallery('id-beta', 'beta')
  const copies: Record<string, OfflineCopyInspection> = {
    [`${owner}/alpha`]: alpha.copy,
    [`${owner}/beta`]: beta.copy,
  }
  const { inspector } = makeInspector(copies)
  const { loadOnline } = onlineWith({
    alpha: { manifest: alpha.manifest, settings: alpha.settings },
    beta: { manifest: beta.manifest, settings: beta.settings },
  })
  const built = await buildCloudOwnershipSnapshot({
    account, owner,
    summaries: [
      summary('id-alpha', 'alpha'),
      summary('id-beta', 'beta', { hiddenAt: '2026-02-01T00:00:00.000Z' }),
    ],
    inspector, loadOnline,
  })
  if (built.rows.length !== 2) throw Error('fixture invariant: both galleries must build')
  const payload = snapshotPayload(built.rows)
  const sealed = await sealSnapshot(password, binding, payload)
  const { key } = await deriveLibraryKeys(password, sealed.spec)
  const evidenceInspector = makeInspector(copies)
  return { built, payload, sealed, key, evidenceInspector }
})()

test('saved cloud cards honour home ordering without leaking strip ranks or reordering Hidden', async () => {
  const names = ['alpha', 'beta', 'gamma', 'delta']
  const items = await Promise.all(names.map(name => gallery('id-' + name, name)))
  const { inspector } = makeInspector(Object.fromEntries(items.map((item, i) => [owner + '/' + names[i], item.copy])))
  const { loadOnline } = onlineWith(Object.fromEntries(items.map((item, i) => [names[i]!, item])))
  const built = await buildCloudOwnershipSnapshot({
    account, owner, inspector, loadOnline,
    summaries: [
      summary('id-alpha', 'alpha', { pinnedAt: '2026-12-01', position: 0 }),
      summary('id-beta', 'beta', { hiddenAt: '2026-12-01' }),
      summary('id-gamma', 'gamma', { position: 2 }),
      summary('id-delta', 'delta', { position: 1 }),
    ],
  })
  expect(built.rows.map(item => item.slug)).toEqual(['delta', 'beta', 'gamma', 'alpha'])
  expect(built.rows[1]?.hidden).toBe(true)
  expect(snapshotPayload(built.rows)).not.toContain('position')
})

test('rows sealed by snapshotPayload open through the real authenticated envelope', async () => {
  const { built, payload, sealed, key, evidenceInspector } = await fixture
  // The builder output is exactly the plaintext the envelope protects.
  expect(payload).toBe(snapshotPayload(built.rows))
  expect(JSON.parse(payload).rows).toHaveLength(2)

  const evidenceCalls: (readonly Attestation[])[] = []
  const input = {
    grant,
    evidence: async () => {
      const current = await evidenceForSavedRows(built.rows, evidenceInspector.inspector)
      evidenceCalls.push(current)
      return current
    },
    authorized: () => true,
    onLock: () => undefined,
  }
  const { store, calls } = makeStore()
  const scope = await openSavedSnapshot(input, binding, key, sealed.envelope, sealed.digest, store, environment())
  expect(scope).toBeDefined()
  // alpha is visible; beta carries hiddenAt in its summary, so its row is
  // hidden and the default scope listing keeps it concealed.
  expect(await scope!.list()).toEqual({ rows: [{ id: 'id-alpha', title: 'Title alpha', section: 'cloud' }], hiddenCount: 1 })

  const opened = await scope!.open('id-alpha')
  expect(opened).toBeDefined()
  expect(calls[0]).toEqual({
    locator: { owner, slug: 'alpha' },
    options: { readOnly: true, expectedSourceDigest: built.rows[0].sourceDigest },
  })
  // The evidence the scope consumed was real re-inspection, exactly one
  // attestation per copy, its fields copied from the snapshot rows.
  const seen = evidenceCalls[evidenceCalls.length - 1]
  expect(seen).toEqual(built.rows.map(row => ({
    kind: 'cloud', account, id: row.id, sourceDigest: row.sourceDigest,
    hidden: row.hidden, complete: true, confirmed: true,
  })))
  scope!.lock()
}, 30000)

test('the authenticated envelope accepts folder rows even before a folder opener exists', async () => {
  const rows: SavedRow[] = [
    { account, hidden: false, id: '0b9f3188-e636-4ab4-b2fb-f73f933ce810', kind: 'mirror', sourceDigest: 'b'.repeat(64), title: 'Mirrored folder' },
    { account, hidden: false, id: '76b92c66-48a4-4f4c-9a9d-1dc1e2981f29', kind: 'local', sourceDigest: 'c'.repeat(64), title: 'Confirmed folder' },
  ]
  const payload = snapshotPayload(rows)
  const sealed = await sealSnapshot(password, binding, payload)
  const { key } = await deriveLibraryKeys(password, sealed.spec)
  const input = {
    grant,
    // The cloud-copy evidence seam does not attest folder rows. They are
    // therefore inert in this boundary until the scoped local resolver lane
    // supplies live-folder evidence and an opener for them.
    evidence: async () => [] as readonly Attestation[],
    authorized: () => true,
    onLock: () => undefined,
  }
  const { store, calls } = makeStore()
  const scope = await openSavedSnapshot(input, binding, key, sealed.envelope, sealed.digest, store, environment())
  expect(scope).toBeDefined()
  expect(await scope!.list()).toEqual({ rows: [], hiddenCount: 0 })
  expect(await scope!.open('0b9f3188-e636-4ab4-b2fb-f73f933ce810')).toBeUndefined()
  expect(calls).toEqual([])
  scope!.lock()
}, 30000)

test('the sealed envelope refuses tampering and a resealed foreign payload', async () => {
  const { sealed, key, payload } = await fixture
  const input = {
    grant,
    evidence: async () => [] as readonly Attestation[],
    authorized: () => true,
    onLock: () => undefined,
  }
  const { store } = makeStore()
  const attempt = (envelope: string, digest: string) =>
    openSavedSnapshot(input, binding, key, envelope, digest, store, environment())
  const tampered = sealed.envelope.slice(0, 20) + (sealed.envelope[20] === 'A' ? 'B' : 'A') + sealed.envelope.slice(21)
  await expect(attempt(sealed.envelope, '0'.repeat(64))).rejects.toThrow()
  await expect(attempt(tampered, sealed.digest)).rejects.toThrow()
  // Canonical serialization is not cosmetic here: pretty-printed bytes of
  // the same rows are a different plaintext and must not open.
  const pretty = await sealSnapshot(password, binding, JSON.stringify(JSON.parse(payload), null, 2), sealed.spec)
  await expect(attempt(pretty.envelope, pretty.digest)).rejects.toThrow('Invalid snapshot')
}, 30000)
