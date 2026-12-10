import { describe, expect, test } from 'bun:test'
import {
  composePlate,
  HOUSE_AD_CREATIVES,
  HOUSE_AD_FRAME,
  houseAdCreativeFor,
  houseAdFrameFor,
  PLATE_CADENCE,
  plateMediaPositionsFor,
  platePositionsFor,
  singlePlatePositionsFor,
  type AdFrame,
} from './adframe'
import { BundledSource, isVideoItem, type GalleryImage, type GalleryMediaItem, type VideoItem } from './imagesource'

const photo = (id: string): GalleryImage => ({
  id, filename: `${id}.jpg`, src: `https://example.test/${id}.jpg`, width: 1000,
  height: 700, alt: id, c2pa: false, placeholder: '',
})

const plate: AdFrame = {
  id: 'plate', advertiser: 'Example', badge: 'Ad', provider: 'admob-banner',
}

const photos = (count: number) => Array.from({ length: count }, (_, index) => photo(String(index)))

const video = (id: string): VideoItem => ({
  type: 'video', id, filename: `${id}.mp4`, src: `https://example.test/${id}.mp4`,
  mimeType: 'video/mp4', width: 1920, height: 1080,
  poster: { src: `https://example.test/${id}-poster.jpg`, width: 640, height: 360 },
  alt: id, c2pa: false, placeholder: '',
})

/** Interleave `videoCount` videos through `photoCount` photographs. */
const mixedStrip = (photoCount: number, videoCount: number): GalleryMediaItem[] => {
  const items: GalleryMediaItem[] = []
  const videosPerPhoto = photoCount > 0 ? videoCount / photoCount : 0
  let videosPlaced = 0
  for (let i = 0; i < photoCount; i += 1) {
    items.push(photo(`p${i}`))
    while (videosPlaced < Math.round((i + 1) * videosPerPhoto)) {
      items.push(video(`v${videosPlaced}`))
      videosPlaced += 1
    }
  }
  while (videosPlaced < videoCount) {
    items.push(video(`v${videosPlaced}`))
    videosPlaced += 1
  }
  return items
}

const photoIndexesOf = (items: readonly GalleryMediaItem[]): number[] =>
  items.flatMap((item, index) => (isVideoItem(item) ? [] : [index]))

describe('seeded plate cadence', () => {
  test('lands around every 25th photograph with seeded jitter', () => {
    const positions = platePositionsFor(100, 'gallery:2026-09-24')
    expect(positions.length).toBe(3)
    for (const pos of positions) {
      expect(pos).toBeGreaterThanOrEqual(PLATE_CADENCE - 4)
      expect(pos).toBeLessThan(99)
    }
    positions.forEach((pos, index) => {
      if (index === 0) return
      const gap = pos - positions[index - 1]
      expect(gap).toBeGreaterThanOrEqual(PLATE_CADENCE - 4)
      expect(gap).toBeLessThanOrEqual(PLATE_CADENCE + 4)
    })
  })

  test('is deterministic for a seed and varies across seeds', () => {
    const dayOne = platePositionsFor(120, 'gallery:2026-09-24')
    expect(platePositionsFor(120, 'gallery:2026-09-24')).toEqual(dayOne)
    const dayTwo = platePositionsFor(120, 'gallery:2026-09-25')
    const galleryTwo = platePositionsFor(120, 'other:2026-09-24')
    expect(dayTwo).not.toEqual(dayOne)
    expect(galleryTwo).not.toEqual(dayOne)
  })

  test('never places first, last, or adjacent plates — and short galleries carry one plate (amended invariant 3)', () => {
    for (const seed of ['a:1', 'b:2', 'c:3', 'd:4', 'e:5']) {
      const positions = platePositionsFor(60, seed)
      expect(positions[0]).toBeGreaterThan(0)
      expect(positions.at(-1) ?? 0).toBeLessThan(59)
      positions.forEach((pos, index) => {
        if (index === 0) return
        expect(pos - positions[index - 1]).toBeGreaterThan(1)
      })
    }
    // Amended 2026-12-10: a 20-photograph gallery is too short for the
    // cadence, so it carries exactly one seeded plate after the first
    // third — in [max(1, ceil(20/3)), 18] = [7, 18] — not none.
    const short = platePositionsFor(20, 'anything')
    expect(short).toHaveLength(1)
    expect(short[0]).toBeGreaterThanOrEqual(7)
    expect(short[0]).toBeLessThanOrEqual(18)
  })

  test('counts photographs, not media items: videos never move the cadence (invariant 3)', () => {
    // All-still identity: photo indexes 0..n-1 map straight through.
    const identity = Array.from({ length: 60 }, (_, i) => i)
    expect(plateMediaPositionsFor(identity, 'x:1')).toEqual(platePositionsFor(60, 'x:1'))

    // 20 photographs + 5 videos is a SHORT gallery (one plate), even
    // though the media count (25) would trip the cadence threshold.
    const short = mixedStrip(20, 5)
    const shortPositions = plateMediaPositionsFor(photoIndexesOf(short), 'mix:1')
    expect(shortPositions).toHaveLength(1)
    expect(shortPositions).toEqual([photoIndexesOf(short)[platePositionsFor(20, 'mix:1')[0]]])
    // The plate sits before a photograph, never before a video.
    expect(isVideoItem(short[shortPositions[0]])).toBe(false)

    // Four photographs among videos still carry exactly one plate.
    const fourPhotos = mixedStrip(4, 3)
    const fourPositions = plateMediaPositionsFor(photoIndexesOf(fourPhotos), 'mix:2')
    expect(fourPositions).toHaveLength(1)
    expect(isVideoItem(fourPhotos[fourPositions[0]])).toBe(false)

    // Three photographs among many videos: no plate at all.
    const threePhotos = mixedStrip(3, 10)
    expect(plateMediaPositionsFor(photoIndexesOf(threePhotos), 'mix:3')).toEqual([])

    // Long mixed gallery: cadence over photographs, mapped to media indexes.
    const long = mixedStrip(60, 12)
    const longPositions = plateMediaPositionsFor(photoIndexesOf(long), 'mix:4')
    expect(longPositions).toEqual(platePositionsFor(60, 'mix:4').map((pos) => photoIndexesOf(long)[pos]))
    expect(longPositions.length).toBeGreaterThan(1)
    for (const pos of longPositions) expect(isVideoItem(long[pos])).toBe(false)
  })

  test('BundledSource.listWithPlate composes by photograph count end to end', () => {
    const items = mixedStrip(20, 5)
    const source = new BundledSource({ slug: 'mix', title: 'Mix', caption: '', date: '', images: items })
    const composed = source.listWithPlate(plate, 'mix:1')
    const plates = composed.filter((item) => 'provider' in item)
    expect(plates).toHaveLength(1)
    const plateAt = composed.indexOf(plate)
    expect(plateAt).toBeGreaterThan(0)
    expect(plateAt).toBeLessThan(composed.length - 1)
    const after = composed[plateAt + 1]
    expect('provider' in after).toBe(false)
    expect(isVideoItem(after as GalleryMediaItem)).toBe(false)
  })

  test('composePlate inserts one frame at each seeded position without mutating input', () => {
    const items = photos(60)
    const positions = platePositionsFor(60, 'gallery:2026-09-24')
    const composed = composePlate(items, plate, positions)
    expect(composed).toHaveLength(60 + positions.length)
    expect(composed.filter((item) => 'provider' in item)).toHaveLength(positions.length)
    positions.forEach((pos, plateIndex) => {
      // Each earlier plate shifts the runtime index by one.
      expect(composed[pos + plateIndex]).toBe(plate)
      expect(composed[pos + plateIndex + 1]).toBe(items[pos])
    })
    expect(composed[0]).toBe(items[0])
    expect(composed.at(-1)).toBe(items.at(-1))
    expect(items).toHaveLength(60)
  })

  test('returns the photo list untouched without a frame or positions', () => {
    const items = photos(60)
    expect(composePlate(items, null, [25])).toBe(items)
    expect(composePlate(items, plate, [])).toBe(items)
  })

  test('the amended policy: one after-third plate when short, cadence when long, none under four', () => {
    // Short galleries (4..20): exactly one plate in
    // [max(1, ceil(n/3)), n-2], seeded per gallery-day.
    for (const seed of ['a:1', 'b:2', 'c:3', 'd:4', 'e:5']) {
      for (let n = 4; n < 21; n++) {
        const positions = singlePlatePositionsFor(n, seed)
        expect(positions).toHaveLength(1)
        expect(positions[0]).toBeGreaterThanOrEqual(Math.max(1, Math.ceil(n / 3)))
        expect(positions[0]).toBeLessThanOrEqual(n - 2)
        expect(positions).toEqual(platePositionsFor(n, seed))
      }
    }
    // Long galleries follow the cadence through the same seam — the old
    // exactly-one interim rule no longer caps them at one plate.
    for (const seed of ['a:1', 'b:2', 'c:3', 'd:4', 'e:5']) {
      const positions = singlePlatePositionsFor(60, seed)
      expect(positions).toEqual(platePositionsFor(60, seed))
      expect(positions.length).toBeGreaterThan(1)
      expect(positions[0]).toBeGreaterThan(1)
      expect(positions.at(-1) ?? 0).toBeLessThan(59)
    }
    // The cadence edge: from the 21st photograph the first draw still
    // guarantees at least one plate, never last. In the 21–23 boundary
    // band an overflowing draw (21–29 past the last interior slot n−2)
    // falls back to the seeded short-gallery range instead of clamping
    // every seed to n−2 — 'x:1' lands at 12, not the old constant 19.
    expect(singlePlatePositionsFor(21, 'x:1')).toEqual([12])
    expect(singlePlatePositionsFor(60, 'x:1')).toEqual(singlePlatePositionsFor(60, 'x:1'))
    // Under four photographs there is no honest slot: clean.
    expect(singlePlatePositionsFor(3, 'x:1')).toEqual([])
    expect(singlePlatePositionsFor(4, 'x:1')).toEqual([2])
    expect(singlePlatePositionsFor(2, 'x:1')).toEqual([])
    expect(singlePlatePositionsFor(0, 'x:1')).toEqual([])
  })

  test('the 21–23 boundary band keeps seeded variation instead of pinning to n-2', () => {
    // Regression: draws in 21–29 always clamp to n−2 for n = 21..23, so
    // every gallery-day placed the plate identically. The overflow now
    // falls back to the seeded short-gallery range
    // [max(1, ceil(n/3)), n−2]: exactly one plate, interior, rerolling
    // per seed (gallery × UTC day) instead of a constant.
    const seeds = ['a:1', 'b:2', 'c:3', 'd:4', 'e:5', 'x:1', 'y:2', 'z:3', 'q:9', 'w:8']
    for (const n of [21, 22, 23]) {
      const seen = new Set<number>()
      for (const seed of seeds) {
        const positions = platePositionsFor(n, seed)
        expect(positions).toHaveLength(1)
        expect(positions[0]).toBeGreaterThanOrEqual(Math.max(1, Math.ceil(n / 3)))
        expect(positions[0]).toBeLessThanOrEqual(n - 2)
        seen.add(positions[0])
      }
      expect(seen.size).toBeGreaterThan(1)
    }
  })

  test('every gallery of 4+ photographs carries a plate, never first/last/adjacent (sweep)', () => {
    for (let n = 0; n <= 300; n++) {
      for (const seed of ['a:1', 'b:2', 'ads-fixture:2026-12-10']) {
        const positions = platePositionsFor(n, seed)
        if (n < 4) expect(positions).toEqual([])
        else expect(positions.length).toBeGreaterThan(0)
        if (n >= 4 && n < 21) expect(positions).toHaveLength(1)
        positions.forEach((pos, index) => {
          expect(pos).toBeGreaterThan(0)
          expect(pos).toBeLessThan(n - 1)
          if (index > 0) expect(pos - positions[index - 1]).toBeGreaterThan(1)
        })
      }
    }
  })

  test('keeps the stored BundledSource sequence photo-only', () => {
    const items = photos(60)
    const source = new BundledSource({ slug: 'test', title: 'Test', caption: '', date: '', images: items })
    const before = JSON.stringify(source.list())
    const runtime = source.listWithPlate(plate, 'test:2026-09-24')
    expect(runtime.filter((item) => 'provider' in item)).toHaveLength(platePositionsFor(60, 'test:2026-09-24').length)
    expect(JSON.stringify(source.list())).toBe(before)
    expect(source.list()).toHaveLength(60)
  })
})

describe('interim house creatives', () => {
  test('the seeded pick is deterministic per scope and day and always in pool', () => {
    const picked = houseAdCreativeFor('gallery:2026-10-31')
    expect(HOUSE_AD_CREATIVES).toContain(picked)
    expect(houseAdCreativeFor('gallery:2026-10-31')).toBe(picked)
    // Every creative is a vertical asset served from the shared /ads folder.
    for (const creative of HOUSE_AD_CREATIVES) {
      expect(creative.src).toMatch(/^\/ads\//)
      expect(creative.height).toBeGreaterThan(creative.width)
    }
  })

  test('houseAdFrameFor varies the image by scope and day but keeps the frame', () => {
    const frame = houseAdFrameFor('gallery', '2026-10-31')
    expect(frame.id).toBe(HOUSE_AD_FRAME.id)
    expect(frame.provider).toBe('manorama-house')
    expect(frame.badge).toBe('Advertisement')
    expect(HOUSE_AD_CREATIVES).toContain(frame.image)
    expect(frame).not.toBe(HOUSE_AD_FRAME)
    // Same scope, same day: same creative. Different day may re-roll.
    expect(houseAdFrameFor('gallery', '2026-10-31').image).toEqual(frame.image)
    const days = ['2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04', '2026-10-05']
    const seen = new Set(days.map((day) => houseAdFrameFor('gallery', day).image?.src))
    expect(seen.size).toBeGreaterThan(1)
  })
})
