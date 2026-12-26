import { describe, expect, test } from 'bun:test'
import { WALL_MAX_ASPECT, WALL_MIN_ASPECT, layoutWall, layoutWallRows, pickerWallOptions, visibleWallRows, wallAspect, wallOptionsFor, type WallBox } from './photo-wall'

const hang = (aspects: number[], width: number, pixelRatio = 3) => {
  const options = wallOptionsFor(width, pixelRatio)
  const wall = layoutWall(aspects, width, options)!
  const rows: WallBox[][] = []
  for (const box of wall.boxes) (rows[box.row] ??= []).push(box)
  return { wall, rows, options }
}
const landscape = 3 / 2
const portrait = 2 / 3
const mixed = [4 / 3, landscape, 4 / 3, 3 / 4, 3 / 4, 2.82, 2.01, 4 / 3, portrait, portrait, 4 / 3, 4 / 3, landscape, 4 / 3]

describe('layoutWall', () => {
  test('every complete row runs the full pane with only the seam between covers', () => {
    for (const [width, ratio] of [[320, 2], [390, 3], [408, 3], [678, 3], [834, 2], [1180, 2]] as const) {
      const { rows, options } = hang(mixed, width, ratio)
      for (const row of rows.slice(0, -1)) {
        expect(row[0].x).toBe(0)
        expect(Math.abs(row.at(-1)!.x + row.at(-1)!.width - width)).toBeLessThan(0.0005)
        for (let index = 1; index < row.length; index++) {
          expect(Math.abs(row[index].x - row[index - 1].x - row[index - 1].width - options.gap)).toBeLessThan(0.05)
        }
      }
    }
  })

  test('tiles keep their cover\'s proportions to within a device pixel', () => {
    const { wall } = hang(mixed, 408)
    for (const [index, box] of wall.boxes.entries()) {
      expect(Math.abs(box.width - mixed[index] * box.height)).toBeLessThanOrEqual(1 / 3 + 1e-6 + mixed[index] / 3)
    }
  })

  test('order is row-major and rows stack one seam apart without overlap', () => {
    const { rows, options, wall } = hang(mixed, 408)
    expect(wall.boxes.map(box => box.row)).toEqual([...wall.boxes.map(box => box.row)].sort((a, b) => a - b))
    for (let index = 1; index < rows.length; index++) {
      const above = rows[index - 1][0]
      expect(Math.abs(rows[index][0].y - (above.y + above.height + options.gap))).toBeLessThan(0.0005)
      expect(new Set(rows[index].map(box => box.height)).size).toBe(1)
    }
    const last = rows.at(-1)![0]
    expect(Math.abs(wall.height - (last.y + last.height))).toBeLessThan(0.0005)
  })

  test('edges land on whole device pixels', () => {
    const { wall } = hang(mixed, 408, 3)
    for (const box of wall.boxes) {
      for (const edge of [box.x, box.y, box.width, box.height]) expect(Math.abs(edge * 3 - Math.round(edge * 3))).toBeLessThan(0.01)
    }
  })

  test('a short final row keeps the wall\'s scale and is never stretched', () => {
    const { rows, options } = hang(Array(7).fill(landscape), 408)
    const last = rows.at(-1)!
    expect(last).toHaveLength(1)
    expect(Math.abs(last[0].height - options.targetRowHeight)).toBeLessThan(0.5)
    expect(Math.abs(last[0].width / last[0].height - landscape)).toBeLessThan(0.05)
    expect(last[0].x + last[0].width).toBeLessThan(408)
  })

  test('no tile is planned beyond the protected rendition when another break exists', () => {
    const { wall, options } = hang(mixed, 408)
    for (const box of wall.boxes) {
      expect(box.width).toBeLessThanOrEqual(options.maxTileWidth + 1)
      expect(box.height).toBeLessThanOrEqual(options.maxRowHeight + 1)
    }
  })

  test('a lone cover that cannot honestly span the pane floats in a capped tile', () => {
    const { rows, options } = hang([portrait, 3, 3], 408)
    // [portrait][pano][pano] would make the portrait 612px tall; the wall
    // keeps every tile within the height the Vault's pixels can honour.
    for (const row of rows) expect(row[0].height).toBeLessThanOrEqual(options.maxRowHeight + 1)
  })

  test('extreme proportions are clamped and every tile holds a touch target', () => {
    expect(wallAspect(100, 1000)).toBe(WALL_MIN_ASPECT)
    expect(wallAspect(10000, 100)).toBe(WALL_MAX_ASPECT)
    expect(wallAspect(undefined, undefined)).toBe(1)
    expect(wallAspect('0', '10')).toBe(1)
    for (const width of [150, 240, 320, 408]) {
      const { wall } = hang([0.1, 12, 0.5, 4, 1, 0.5, 0.5, 4], width)
      for (const box of wall.boxes) {
        expect(box.width).toBeGreaterThanOrEqual(44 - 0.5)
        expect(box.height).toBeGreaterThanOrEqual(44 - 0.5)
      }
    }
  })

  test('wider panes hold more covers per row at a larger scale', () => {
    const phone = hang(mixed, 390, 3)
    const tablet = hang(mixed, 1180, 2)
    expect(tablet.wall.rows).toBeLessThan(phone.wall.rows)
    expect(Math.max(...tablet.rows.map(row => row.length))).toBeGreaterThan(Math.max(...phone.rows.map(row => row.length)))
    expect(tablet.options.targetRowHeight).toBeGreaterThan(phone.options.targetRowHeight)
  })

  test('a short pane that scrolls on its own hangs shorter rows', () => {
    // The lower half of a fold in laptop pose: wide, and barely 335px tall.
    const laptop = wallOptionsFor(951, 3, 335)
    expect(laptop.targetRowHeight).toBeLessThan(wallOptionsFor(951, 3).targetRowHeight)
    expect(laptop.targetRowHeight).toBeLessThan(335 * 0.6)
    expect(laptop.targetRowHeight).toBeGreaterThanOrEqual(132)
    // A tall pane, or none reported, leaves the width in charge.
    expect(wallOptionsFor(408, 3, 2000)).toEqual(wallOptionsFor(408, 3))
    expect(wallOptionsFor(408, 3, 0)).toEqual(wallOptionsFor(408, 3))
  })

  test('the same input always hangs the same wall, and nothing hangs without a pane', () => {
    expect(hang(mixed, 408).wall).toEqual(hang(mixed, 408).wall)
    expect(layoutWall(mixed, 0, wallOptionsFor(0, 3))).toBeNull()
    expect(layoutWall([], 408, wallOptionsFor(408, 3))).toBeNull()
    expect(hang(Array.from({ length: 500 }, (_, index) => mixed[index % mixed.length]), 408).wall.boxes).toHaveLength(500)
  })
})

describe('the photo picker wall', () => {
  const gallery = Array.from({ length: 240 }, (_, index) => mixed[index % mixed.length])

  test('fills every row but the last around the size the picker asks for', () => {
    for (const [width, target, ratio] of [[375, 97, 3], [408, 109, 3], [1440, 108, 2], [1440, 216, 2], [2560, 115, 1]] as const) {
      const wall = layoutWall(gallery, width, pickerWallOptions(width, target, ratio))!
      expect(wall.boxes).toHaveLength(gallery.length)
      for (let row = 0; row < wall.rows - 1; row++) {
        const boxes = wall.boxes.filter((box) => box.row === row)
        expect(Math.abs(boxes.at(-1)!.x + boxes.at(-1)!.width - width)).toBeLessThan(0.0005)
        expect(boxes[0].height).toBeGreaterThan(target / 1.5)
        expect(boxes[0].height).toBeLessThan(target * 1.4 + 1)
      }
    }
  })

  test('a gallery shorter than one row keeps the asked size', () => {
    const wall = layoutWall([1.5, 1.5], 1440, pickerWallOptions(1440, 108, 1))!
    expect(wall.boxes.map((box) => [box.width, box.height])).toEqual([[162, 108], [162, 108]])
  })

  test('mounts only the rows a scrolled pane shows, whatever their heights', () => {
    const items = gallery.map((aspect, id) => ({ id, width: aspect * 1000, height: 1000 }))
    const { rows, height } = layoutWallRows(items, 408, pickerWallOptions(408, 109, 3))
    expect(rows.flatMap((row) => row.cells.map((cell) => cell.item.id))).toEqual(items.map((item) => item.id))
    for (const top of [0, 500, height / 2, height - 700]) {
      const { start, end } = visibleWallRows(rows, top, 700)
      for (const [index, row] of rows.entries()) {
        if (row.top < top + 700 && row.top + row.height > top) {
          expect(index).toBeGreaterThanOrEqual(start)
          expect(index).toBeLessThanOrEqual(end)
        }
      }
      expect(end - start).toBeLessThan(16)
    }
    expect(visibleWallRows([], 0, 700)).toEqual({ start: 0, end: -1 })
  })
})
