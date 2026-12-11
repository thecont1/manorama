import { describe, expect, test } from 'bun:test'
import {
  LIBRARY_MASONRY_COLUMNS,
  LIBRARY_MASONRY_GAP,
  LIBRARY_PANORAMA_ASPECT,
  placeLibraryMasonry,
} from './library-masonry'

describe('placeLibraryMasonry', () => {
  test('is pure and deterministic for the same feed', () => {
    const input = Object.freeze([
      Object.freeze({ height: 100, aspect: 1.5 }),
      Object.freeze({ height: 50, aspect: 0.75 }),
      Object.freeze({ height: 20, aspect: 1 }),
      Object.freeze({ height: 10, aspect: 1.2 }),
    ])
    const first = placeLibraryMasonry(input, LIBRARY_MASONRY_COLUMNS, LIBRARY_MASONRY_GAP)
    const second = placeLibraryMasonry(input, LIBRARY_MASONRY_COLUMNS, LIBRARY_MASONRY_GAP)
    expect(first).toEqual(second)
    expect(first).not.toBe(second)
    expect(input).toEqual([
      { height: 100, aspect: 1.5 },
      { height: 50, aspect: 0.75 },
      { height: 20, aspect: 1 },
      { height: 10, aspect: 1.2 },
    ])
  })

  test('fills the shortest column in feed order, tie-breaking left to right', () => {
    expect(placeLibraryMasonry([
      { height: 100, aspect: 1.5 },
      { height: 50, aspect: 0.75 },
      { height: 20, aspect: 1 },
      { height: 10, aspect: 1.2 },
    ], 3, 2)).toEqual([
      { column: 1, columnSpan: 1, rowStart: 1, span: 26 },
      { column: 2, columnSpan: 1, rowStart: 1, span: 13 },
      { column: 3, columnSpan: 1, rowStart: 1, span: 6 },
      { column: 3, columnSpan: 1, rowStart: 7, span: 3 },
    ])
  })

  test('a panorama spans every column at the tallest column bottom, then feed order resumes below it', () => {
    const placements = placeLibraryMasonry([
      { height: 100, aspect: 1.5 },
      { height: 50, aspect: 0.75 },
      { height: 20, aspect: 1 },
      { height: 40, aspect: LIBRARY_PANORAMA_ASPECT },
      { height: 10, aspect: 1 },
    ], 3, 2)
    expect(placements[3]).toEqual({ column: 1, columnSpan: 3, rowStart: 27, span: 11 })
    expect(placements[4]).toEqual({ column: 1, columnSpan: 1, rowStart: 38, span: 3 })
  })

  test('only the panorama threshold spans; ordinary landscape tiles keep one column', () => {
    const placements = placeLibraryMasonry([
      { height: 20, aspect: LIBRARY_PANORAMA_ASPECT - 0.01 },
      { height: 20, aspect: LIBRARY_PANORAMA_ASPECT },
    ], 3, 2)
    expect(placements[0]?.columnSpan).toBe(1)
    expect(placements[1]?.columnSpan).toBe(3)
  })

  test('an explicit full-span feed break crosses every column without an image aspect', () => {
    const placements = placeLibraryMasonry([
      { height: 100, aspect: 1.5 },
      { height: 50, aspect: 0.75 },
      { height: 20, aspect: 1 },
      { height: 300, fullSpan: true },
      { height: 10, aspect: 1 },
    ], 3, 2)
    expect(placements[3]).toEqual({ column: 1, columnSpan: 3, rowStart: 27, span: 76 })
    expect(placements[4]).toEqual({ column: 1, columnSpan: 1, rowStart: 103, span: 3 })
  })

  test('bad measurements never produce a zero-height or NaN placement', () => {
    const placements = placeLibraryMasonry([
      { height: 0, aspect: 1 },
      { height: Number.NaN, aspect: 1 },
      { height: -20, aspect: 1 },
    ], 3, 2)
    for (const placement of placements) {
      expect(placement.span).toBeGreaterThanOrEqual(1)
      expect(Number.isFinite(placement.rowStart)).toBe(true)
    }
  })
})
