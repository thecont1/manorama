import type { GallerySummary } from '../../app/lib/gallery-repository'
import { libraryIdentityFor } from './library-acquisition'
import { readLibraryRecord, writeLibraryRecord, type LibraryVault } from './library-record'
import { libraryLayout } from '../../packages/core/library-layout'

// Display only. Never hydrate owner actions, grant access to media or
// claim a complete download from the presence of a cover.
export function libraryCards(galleries: readonly GallerySummary[], ids: Record<string, string>) {
  const visible = galleries.filter(gallery => !gallery.hiddenAt)
  const bySlug = new Map(visible.map(gallery => [gallery.slug, gallery]))
  return libraryLayout(visible, 'free').compact.flatMap(slug => {
    const gallery = bySlug.get(slug)!
    const cover = gallery.images.find(item => !item.hidden)
    const identity = cover && libraryIdentityFor(cover)
    if (!cover || !identity || !ids[slug]) return []
    return [{ slug, galleryId: ids[slug], title: gallery.title || slug, image: {
      id: cover.id, width: cover.width, height: cover.height, libraryOnly: identity,
      encryptedCover: cover.media?.kind === 'encrypted' || cover.variants?.[0]?.media?.kind === 'encrypted',
      filename: '', alt: '', src: '',
    } }]
  })
}
export type LibraryCards = ReturnType<typeof libraryCards>
export async function saveCards(vault: LibraryVault, owner: string, visit: string, cards: LibraryCards) {
  const since = vault.epoch()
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
