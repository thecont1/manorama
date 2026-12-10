/**
 * Display names for galleries whose title is missing. The raw slug
 * ("inlet-opal-coral") is an address, not a name an owner chose, so surfaces
 * show it humanised — words spaced and capitalised, the way
 * scripts/migrate-galleries.ts titles legacy galleries. A slug with no
 * words at all reads plainly as untitled.
 */
export const humanizedSlugTitle = (slug: string): string => {
  const words = slug.replace(/[-_]+/g, ' ').trim().replace(/\b\w/g, (letter) => letter.toUpperCase())
  return words || 'Untitled gallery'
}

/** The name a gallery calls itself by wherever a surface speaks about it. */
export const galleryDisplayName = (gallery: { title?: string | null; slug: string }): string =>
  gallery.title?.trim() || humanizedSlugTitle(gallery.slug)
