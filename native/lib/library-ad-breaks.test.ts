import { describe, expect, test } from 'bun:test'
import {
  LIBRARY_AD_SLOT_HEIGHT,
  libraryAdBreaksFor,
} from './library-ad-breaks'

const input = (tileCount: number, rowsPlaced = Math.ceil(tileCount / 3), contentHeight = 10000) => ({
  tileCount,
  rowsPlaced,
  contentHeight,
})

describe('libraryAdBreaksFor', () => {
  test('an empty home grid carries no slot', () => {
    expect(libraryAdBreaksFor(input(0, 0, 0))).toEqual([])
  })

  test('a short library puts its one slot after the final tile', () => {
    expect(libraryAdBreaksFor(input(1))).toEqual([1])
    expect(libraryAdBreaksFor(input(5))).toEqual([5])
  })

  test('the first full slot follows two three-column rows', () => {
    expect(libraryAdBreaksFor(input(6))).toEqual([6])
    expect(libraryAdBreaksFor(input(7))).toEqual([6])
  })

  test('repeat slots wait ten rows and stop at two repeats', () => {
    expect(libraryAdBreaksFor(input(30))).toEqual([6])
    expect(libraryAdBreaksFor(input(36))).toEqual([6])
    expect(libraryAdBreaksFor(input(37))).toEqual([6, 36])
    expect(libraryAdBreaksFor(input(67))).toEqual([6, 36, 66])
    expect(libraryAdBreaksFor(input(120))).toEqual([6, 36, 66])
  })

  test('density drops later slots rather than shrinking them', () => {
    const twoAds = 2 * LIBRARY_AD_SLOT_HEIGHT
    const tightContentHeight = Math.ceil(twoAds / 0.3 - twoAds) + 1
    expect(libraryAdBreaksFor({
      tileCount: 67,
      rowsPlaced: 23,
      contentHeight: tightContentHeight,
    })).toEqual([6, 36])
    expect(libraryAdBreaksFor({
      tileCount: 67,
      rowsPlaced: 23,
      contentHeight: 1,
    })).toEqual([6])
  })

  test('bad measurements never invent repeat slots or non-finite positions', () => {
    expect(libraryAdBreaksFor({
      tileCount: Number.NaN,
      rowsPlaced: Number.NaN,
      contentHeight: Number.NaN,
    })).toEqual([])
    const breaks = libraryAdBreaksFor({
      tileCount: 80,
      rowsPlaced: Number.NaN,
      contentHeight: Number.NaN,
    })
    expect(breaks).toEqual([6])
    for (const position of breaks) expect(Number.isFinite(position)).toBe(true)
  })
})
