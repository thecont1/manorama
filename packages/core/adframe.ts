import type { GalleryMediaItem } from './imagesource'

export type AdFrame = {
  id: string
  advertiser: string
  headline?: string
  image?: { src: string; width: number; height: number }
  cta?: { label: string; url: string }
  badge: 'Ad' | 'Advertisement' | 'Sponsored'
  provider: 'admob-banner' | 'admob-native' | 'manorama-house' | 'web-network'
}

export type RuntimeGalleryItem = GalleryMediaItem | AdFrame

export const isAdFrame = (item: RuntimeGalleryItem): item is AdFrame =>
  'provider' in item && (
    item.provider === 'admob-banner' ||
    item.provider === 'admob-native' ||
    item.provider === 'manorama-house' ||
    item.provider === 'web-network'
  )

export const PLATE_CADENCE = 25
const PLATE_JITTER = 4

/** Plate placement policy (invariant 3 as amended 2026-12-10, interim
 *  house-creative period):
 *
 *  - Under 4 photographs: no plate — there is no interior slot that is
 *    neither first nor last (and after the first third).
 *  - Too short for the cadence (below the first cadence window, around the
 *    21st photograph): exactly **one** plate, seeded per gallery per UTC
 *    day, at an insertion index in `[max(1, ceil(n/3)), n-2]` — after the
 *    first third of the strip, never first, never last.
 *  - Long galleries: the seeded ~25±4 cadence, always. The first draw is
 *    clamped to `n-2` so the cadence yields at least one plate from the
 *    21st photograph on; for large galleries the clamp never engages and
 *    the draw is exactly the historical one. Boundary band (21–23): most
 *    cadence draws (21–29) overshoot the last interior slot `n-2`, and
 *    clamping would pin every seed to `n-2` — no reroll at all. When the
 *    first draw overflows in this band, placement falls back to the
 *    seeded short-gallery range above, so the plate still rerolls per
 *    gallery-day inside the invariant's interior bounds.
 *
 *  Positions are 0-based insertion indexes (the plate sits before the
 *  photograph at that index, per `composePlate`). The same seed key always
 *  resolves to the same layout — re-rolls happen per key (gallery × UTC
 *  day), not per render. */
export const platePositionsFor = (photoCount: number, seedKey: string): readonly number[] => {
  if (photoCount < 4) return []
  const random = mulberry32(hashSeedKey(seedKey))
  const drawStep = () => PLATE_CADENCE - PLATE_JITTER + Math.floor(random() * (PLATE_JITTER * 2 + 1))
  const cadenceStart = PLATE_CADENCE - PLATE_JITTER
  if (photoCount < cadenceStart) {
    const lo = Math.max(1, Math.ceil(photoCount / 3))
    const hi = photoCount - 2
    return [lo + Math.floor(random() * (hi - lo + 1))]
  }
  const first = drawStep()
  if (photoCount <= cadenceStart + 2 && first > photoCount - 2) {
    // 21–23 boundary band overflow (see policy comment): seeded fallback
    // in the short-gallery interior range instead of a constant clamp.
    const lo = Math.max(1, Math.ceil(photoCount / 3))
    const hi = photoCount - 2
    return [lo + Math.floor(random() * (hi - lo + 1))]
  }
  const positions: number[] = []
  let pos = Math.min(first, photoCount - 2)
  while (pos < photoCount - 1) {
    positions.push(pos)
    pos += drawStep()
  }
  return positions
}

/** Inserts plates at the given photo indices without mutating the stored
 *  image sequence — a plate sits before the photograph at each position,
 *  never first, never last. */
export const composePlate = (
  images: readonly GalleryMediaItem[],
  adFrame: AdFrame | null | undefined,
  positions: readonly number[] = [],
): readonly RuntimeGalleryItem[] => {
  if (!adFrame || positions.length === 0) return images
  const composed: RuntimeGalleryItem[] = []
  const plateAt = new Set(positions.filter((pos) => pos > 0 && pos < images.length - 1))
  for (let index = 0; index < images.length; index += 1) {
    if (plateAt.has(index)) composed.push(adFrame)
    composed.push(images[index])
  }
  return composed
}

const hashSeedKey = (key: string): number => {
  let hash = 0x811c9dc5
  for (let index = 0; index < key.length; index += 1) {
    hash ^= key.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return hash >>> 0
}

const mulberry32 = (seed: number) => {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296
  }
}

export const AD_BANNER_WIDTH = 300
export const AD_BANNER_HEIGHT = 250

/** The Viewer's placement entry point. Historically the interim rule was
 *  exactly one plate per gallery at a seeded interior position; under the
 *  amended invariant 3 (2026-12-10) the policy is `platePositionsFor`:
 *  one seeded plate after the first third in galleries too short for the
 *  cadence, the seeded ~25±4 cadence in long ones, none under 4
 *  photographs. The name is retained so the Viewer, the render tests and
 *  the ads browser suite keep one seam — placement policy changes in this
 *  one place. */
export const singlePlatePositionsFor = (photoCount: number, seedKey: string): readonly number[] =>
  platePositionsFor(photoCount, seedKey)

/** The same policy over a mixed-media strip. Invariant 3 counts
 *  *photographs* — videos are not photographs — so the cadence thresholds
 *  and the first-third window apply to the photograph indexes, and the
 *  selected photograph positions map back to media indexes (the index of
 *  the photograph the plate sits before) for `composePlate`. For an
 *  all-still gallery the photo indexes are 0..n-1 and the result is
 *  exactly `platePositionsFor`. Callers derive `photoIndexes` with
 *  `isVideoItem`; this function stays free of item types. */
export const plateMediaPositionsFor = (
  photoIndexes: readonly number[],
  seedKey: string,
): readonly number[] =>
  platePositionsFor(photoIndexes.length, seedKey).flatMap((pos) => {
    const mediaIndex = photoIndexes[pos]
    return mediaIndex === undefined ? [] : [mediaIndex]
  })

export type AdCreative = { src: string; width: number; height: number }

/** Owner-supplied stand-in creatives, served from /ads on every surface
 *  (web bundle, Capacitor webDir, desktop publicDir share the one folder).
 *  All verticals — the plate is a portrait slot. */
export const HOUSE_AD_CREATIVES: readonly AdCreative[] = [
  { src: '/ads/house-1.jpg', width: 329, height: 512 },
  { src: '/ads/house-2.jpg', width: 411, height: 512 },
  { src: '/ads/house-3.jpg', width: 335, height: 512 },
  { src: '/ads/house-4.jpg', width: 317, height: 512 },
]

export const houseAdCreativeFor = (seedKey: string): AdCreative =>
  HOUSE_AD_CREATIVES[Math.floor(mulberry32(hashSeedKey(seedKey))() * HOUSE_AD_CREATIVES.length)]

export const HOUSE_AD_FRAME: AdFrame = {
  id: 'manorama-house-plate',
  advertiser: 'manorama',
  headline: 'More photographs, quietly shared.',
  image: HOUSE_AD_CREATIVES[0],
  cta: { label: 'Explore manorama', url: 'https://manorama.xyz' },
  badge: 'Advertisement',
  provider: 'manorama-house',
}

/** The house frame carrying a seeded creative. `scope` is the surface the
 *  plate belongs to (gallery slug, 'library'); the UTC day is folded in so
 *  the creative re-rolls on the same boundary as the placement. */
export const houseAdFrameFor = (
  scope: string,
  day = new Date().toISOString().slice(0, 10),
): AdFrame => ({
  ...HOUSE_AD_FRAME,
  image: houseAdCreativeFor(`${scope}:${day}`),
})
