import type { GallerySummary } from '../../app/lib/gallery-repository'
import { libraryIdentityFor } from './library-acquisition'
import { readLibraryRecord, writeLibraryRecord, type LibraryVault } from './library-record'
import { libraryLayout } from '../../packages/core/library-layout'
import type { OfflineCopyInspector } from './offline-gallery'

// Display only. Never hydrate owner actions, grant access to media or
// claim a complete download from the presence of a cover.
export function libraryCards(galleries: readonly GallerySummary[], ids: Record<string, string>) {
  const visible = galleries.filter(gallery => !gallery.hiddenAt)
  const bySlug = new Map(visible.map(gallery => [gallery.slug, gallery]))
  const layout = libraryLayout(visible, 'free')
  const order = new Map(layout.strips.map((slug, index) => [slug, index]))
  return layout.compact.flatMap(slug => {
    const gallery = bySlug.get(slug)!
    const cover = gallery.images.find(item => !item.hidden)
    const identity = cover && libraryIdentityFor(cover)
    if (!cover || !identity || !ids[slug]) return []
    const rank = order.get(slug)
    const pin = rank === undefined ? undefined : {
      rank, serverId: gallery.id,
      frames: gallery.images.filter(item => !item.hidden).map(item => [item.id, item.contentVersion ?? ''] as const),
    }
    return [{ slug, galleryId: ids[slug], title: gallery.title || slug, pin, image: {
      id: cover.id, width: cover.width, height: cover.height, libraryOnly: identity,
      encryptedCover: cover.media?.kind === 'encrypted' || cover.variants?.[0]?.media?.kind === 'encrypted',
      filename: '', alt: '', src: '',
    } }]
  })
}
export type LibraryCards = ReturnType<typeof libraryCards>

// A cover is not an offline copy. Recheck actual entry presence without
// decrypting every photograph, and never project a stale or concealed frame.
export async function savedStrips(cards: LibraryCards, owner: string, store: OfflineCopyInspector, signal: AbortSignal) {
  const strips = []
  for (const card of cards.filter(card => card.pin).sort((a, b) => a.pin!.rank - b.pin!.rank)) {
    if (signal.aborted) break
    const copy = await store.inspectCopy({ owner, slug: card.slug }).catch(() => undefined)
    if (signal.aborted) break
    if (copy?.status !== 'complete' || copy.owner !== owner || copy.slug !== card.slug ||
        copy.galleryId !== card.galleryId || (copy.association && copy.association.id !== card.pin!.serverId)) continue
    const frames = card.pin!.frames
    const images = copy.manifest.images
    if (!images.length || images.length !== frames.length || images.some((item, i) =>
      item.hidden || item.id !== frames[i][0] || (item.contentVersion ?? '') !== frames[i][1])) continue
    strips.push({ card, images: images.map(({ id, width, height, alt, filename }) =>
      ({ id, width, height, alt, filename, src: '', savedFrame: true })) })
  }
  return strips
}
// One index, many list answers: each save compares against what the one before
// it left, so a slow earlier list can never land on top of a later one. The
// epoch is taken on asking, not on its turn, so a purge refuses the queue.
let saving: Promise<void> = Promise.resolve()
export function saveCards(vault: LibraryVault, owner: string, visit: string, cards: LibraryCards): Promise<void> {
  const since = vault.epoch()
  const run = saving.then(() => writeCards(vault, owner, visit, cards, since))
  saving = run.catch(() => undefined)
  return run
}
async function writeCards(vault: LibraryVault, owner: string, visit: string, cards: LibraryCards, since: ReturnType<LibraryVault['epoch']>) {
  const identity = JSON.stringify([owner, visit])
  const json = JSON.stringify(cards)
  const prior = await readLibraryRecord(vault, 'mobile-index', identity)
  if (prior) {
    try { if (new TextDecoder().decode(prior) === json) return } finally { prior.fill(0) }
  }
  const bytes = new TextEncoder().encode(json)
  try { await writeLibraryRecord(vault, 'mobile-index', identity, bytes, since) } finally { bytes.fill(0) }
}
export async function restoreCards(vault: LibraryVault, owner: string, visit: string): Promise<LibraryCards> {
  const bytes = await readLibraryRecord(vault, 'mobile-index', JSON.stringify([owner, visit]))
  if (!bytes) return []
  try {
    const cards: LibraryCards = JSON.parse(new TextDecoder().decode(bytes))
    return cards.filter(card => card.image.libraryOnly && !card.image.src && card.galleryId)
  } finally { bytes.fill(0) }
}
