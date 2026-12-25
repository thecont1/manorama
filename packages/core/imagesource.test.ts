import { describe, expect, test } from 'bun:test'
import { BundledSource, formatMediaCount, mediaCountOf, summaryMediaCount, type GalleryMediaItem } from './imagesource'

test('BundledSource preserves every mixed-media position and the stored manifest', () => {
  const images = Array.from({ length: 60 }, (_, index): GalleryMediaItem => {
    const id = String(index)
    const base = { id, alt: id, width: 900, height: 600, c2pa: false, placeholder: '' } as const
    return index === 24
      ? { ...base, type: 'video', filename: 'clip.mp4', src: '/clip.mp4', mimeType: 'video/mp4',
          poster: { src: '/poster.jpg', width: 900, height: 600 } }
      : { ...base, filename: id + '.jpg', src: '/' + id + '.jpg', caption: 'Photo ' + id }
  })
  const manifest = { slug: 'mixed', title: 'Mixed', caption: '', date: '', images }
  const before = JSON.stringify(manifest)
  const source = new BundledSource(manifest)
  expect(source.list().map(item => item.id)).toEqual(Array.from({ length: 60 }, (_, i) => String(i)))
  expect(mediaCountOf(source.list())).toEqual({ stills: 59, videos: 1 })
  expect(source.url('24')).toBe('/clip.mp4')
  expect(source.list()).toEqual(JSON.parse(before).images)
  expect(JSON.stringify(manifest)).toBe(before)
})

describe('mediaCountOf', () => {
  test('counts only type:"video" entries, treating a bare type as a still', () => {
    expect(mediaCountOf([{}, {}, { type: 'video' }, { type: 'image' }])).toEqual({ stills: 3, videos: 1 })
    expect(mediaCountOf([])).toEqual({ stills: 0, videos: 0 })
  })
})

describe('formatMediaCount', () => {
  test('stills only', () => {
    expect(formatMediaCount({ stills: 24, videos: 0 })).toBe('24 photographs')
    expect(formatMediaCount({ stills: 1, videos: 0 })).toBe('1 photograph')
  })
  test('videos only', () => {
    expect(formatMediaCount({ stills: 0, videos: 2 })).toBe('2 videos')
    expect(formatMediaCount({ stills: 0, videos: 1 })).toBe('1 video')
  })
  test('stills and videos join with the middle dot', () => {
    expect(formatMediaCount({ stills: 24, videos: 1 })).toBe('24 photographs · 1 video')
  })
  test('hidden trails the visible counts and only appears when nonzero', () => {
    expect(formatMediaCount({ stills: 24, videos: 1, hidden: 2 })).toBe('24 photographs · 1 video · 2 hidden')
    expect(formatMediaCount({ stills: 3, videos: 0, hidden: 0 })).toBe('3 photographs')
  })
  test('an empty gallery reads 0 photographs, plus any hidden count', () => {
    expect(formatMediaCount({ stills: 0, videos: 0 })).toBe('0 photographs')
    expect(formatMediaCount({ stills: 0, videos: 0, hidden: 3 })).toBe('0 photographs · 3 hidden')
  })
})

describe('summaryMediaCount', () => {
  test('passes a present mediaCount through with hidden defaulted', () => {
    expect(summaryMediaCount({ imageCount: 30, mediaCount: { stills: 24, videos: 1, hidden: 5 } })).toEqual({ stills: 24, videos: 1, hidden: 5 })
    expect(summaryMediaCount({ imageCount: 30, mediaCount: { stills: 24, videos: 1 } })).toEqual({ stills: 24, videos: 1, hidden: 0 })
  })
  test('older payloads without mediaCount degrade to all-stills', () => {
    expect(summaryMediaCount({ imageCount: 25 })).toEqual({ stills: 25, videos: 0, hidden: 0 })
  })
})
