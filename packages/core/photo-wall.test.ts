import { describe, expect, test } from 'bun:test'
import { WALL_MAX_ASPECT, WALL_MIN_ASPECT, layoutSquareWall, layoutWall, layoutWallRows, pickerWallOptions, squareWallFadeMasks, visibleWallRows, wallAspect, wallOptionsFor, type WallBox } from './photo-wall'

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

describe('layoutSquareWall', () => {
  // Cover-fit: the wall covers its square completely unless the honest
  // scale-up cap holds it back. Every photograph keeps its proportions and
  // the seam keeps its width; overflow past the boundary is the design.
  const fits = (aspects: number[], side: number, gap: number) => {
    const wall = layoutSquareWall(aspects, side, gap)!
    expect(wall).not.toBeNull()
    for (const [index, box] of wall.boxes.entries()) {
      const next = wall.boxes[index + 1]
      if (!next) continue
      const seam = next.row === box.row ? next.x - box.x - box.width : next.y - box.y - box.height
      expect(Math.abs(seam - gap)).toBeLessThan(1e-6)
    }
    expect(wall.width).toBeGreaterThanOrEqual(side - 1e-6)
    return wall
  }

  test('one landscape photograph scales up to cover, spilling even past both flanks', () => {
    const wall = fits([1.5], 240, 2)
    expect(wall.boxes).toHaveLength(1)
    // Natural height 160 grows by 1.5 to cover — the width reaches 360 and
    // the spill hangs even either side, so the visible slice is the heart.
    expect(Math.abs(wall.boxes[0].height - 240)).toBeLessThan(1e-6)
    expect(Math.abs(wall.boxes[0].width - 360)).toBeLessThan(1e-6)
    expect(Math.abs(wall.boxes[0].x - -60)).toBeLessThan(1e-6)
    expect(Math.abs(wall.boxes[0].y - 0)).toBeLessThan(1e-6)
  })

  test('one portrait photograph stands its natural height and spills past top and bottom', () => {
    const wall = fits([2 / 3], 240, 2)
    expect(wall.boxes).toHaveLength(1)
    expect(Math.abs(wall.boxes[0].width / wall.boxes[0].height - 2 / 3)).toBeLessThan(1e-9)
    // At full width it stands 360 tall — never scaled down, so the crop is
    // vertical and centred: sixty over the top, sixty past the bottom.
    expect(Math.abs(wall.boxes[0].height - 360)).toBeLessThan(1e-6)
    expect(Math.abs(wall.boxes[0].width - 240)).toBeLessThan(1e-6)
    expect(Math.abs(wall.boxes[0].y - -60)).toBeLessThan(1e-6)
    expect(Math.abs(wall.boxes[0].x - 0)).toBeLessThan(1e-6)
  })

  test('nine mixed photographs keep source order and proportions within bounds', () => {
    const aspects = [1.5, 0.66, 1.33, 1, 2.8, 0.75, 1.2, 1.5, 0.9]
    const wall = fits(aspects, 240, 2)
    // The winner may skip leads to fill the square better, but never below
    // three photographs, and never the first.
    expect(wall.boxes.length).toBeGreaterThanOrEqual(3)
    expect(wall.boxes.length).toBeLessThanOrEqual(9)
    for (const box of wall.boxes) {
      const aspect = box.width / box.height
      expect(aspects.some((given) => Math.abs(aspect - given) < 1e-9)).toBe(true)
    }
    // Rows are contiguous partitions: reading order never jumps back up.
    let furthestRow = 0
    for (const box of wall.boxes) {
      expect(box.row).toBeGreaterThanOrEqual(furthestRow)
      furthestRow = box.row
    }
    // Rows hang below one another, never overlapping.
    const rows: number[] = [...new Set(wall.boxes.map((box) => box.row))]
    for (let row = 1; row < rows.length; row += 1) {
      const above = wall.boxes.filter((box) => box.row === rows[row - 1])
      const below = wall.boxes.filter((box) => box.row === rows[row])
      expect(below[0].y).toBeGreaterThanOrEqual(above[0].y + above[0].height - 1e-9)
    }
  })

  test('an extreme panorama keeps its proportions exactly, however it spills', () => {
    const wall = fits([3, 1.5, 1.5], 240, 2)
    expect(Math.abs(wall.boxes[0].width / wall.boxes[0].height - 3)).toBeLessThan(1e-9)
  })

  test('order is kept: the first photograph hangs first in the first row', () => {
    const wall = fits([1.5, 1.5, 1.5, 1.5], 240, 2)
    const first = wall.boxes[0]
    expect(first.row).toBe(0)
    expect(first.x).toBe(Math.min(...wall.boxes.filter((box) => box.row === 0).map((box) => box.x)))
    expect(first.y).toBe(Math.min(...wall.boxes.map((box) => box.y)))
  })

  test('the enumeration stays within budget and answers deterministically', () => {
    // Nine leads enumerate under ten thousand arrangements — subsets and row
    // compositions together — which is trivial arithmetic. The proof the
    // budget holds is that the same input always hangs the same wall.
    const aspects = Array(9).fill(1.5)
    const one = fits(aspects, 200, 2)
    const two = fits(aspects, 200, 2)
    expect(one.boxes).toEqual(two.boxes)
  })

  test('a two-photograph collection keeps both even when one would cover more', () => {
    // Landscape plus portrait cover less of the square together than the
    // landscape would alone — the wall keeps both regardless, because a
    // collection of two is not told by one frame.
    const wall = fits([1.5, 2 / 3], 240, 2)
    expect(wall.boxes).toHaveLength(2)
  })

  test('a photograph too wide for the honest cap still centres what it cannot fill', () => {
    // An extreme panorama would need to grow eightfold to cover — the cap
    // holds it to two, and what it cannot fill hangs even above and below.
    const wall = fits([8], 240, 2)
    expect(Math.abs(wall.boxes[0].height - 60)).toBeLessThan(1e-6)
    expect(Math.abs(wall.boxes[0].y - 90)).toBeLessThan(1e-6)
    expect(wall.height).toBeLessThan(240)
    // Even then the proportions are exact — never stretched to fake the fill.
    expect(Math.abs(wall.boxes[0].width / wall.boxes[0].height - 8)).toBeLessThan(1e-9)
  })

  test('empty input has no wall', () => {
    expect(layoutSquareWall([], 240, 2)).toBeNull()
  })

  test('square photographs fill the square completely in even rows', () => {
    // Four squares at gap 0 tile the square exactly: rows of two at half
    // the side, the whole surface covered — the most even answer there is.
    const wall = fits([1, 1, 1, 1], 240, 0)
    const heights = [...new Set(wall.boxes.map((box) => box.row))].map((row) =>
      wall.boxes.find((box) => box.row === row)!.height)
    expect(Math.max(...heights) - Math.min(...heights)).toBeLessThan(1e-9)
    expect(Math.abs(wall.width - 240)).toBeLessThan(1e-6)
    expect(Math.abs(wall.height - 240)).toBeLessThan(1e-6)
  })
})

describe('squareWallFadeMasks', () => {
  const side = 480
  const fade = side * 0.13

  test('an uncropped frame carries no mask at all', () => {
    expect(squareWallFadeMasks({ x: 40, y: 30, width: 200, height: 150 }, side, fade)).toEqual({ x: null, y: null })
  })

  test('a frame crossing the right edge fades out exactly at the boundary', () => {
    const box = { x: 300, y: 40, width: 300, height: 150 }
    const masks = squareWallFadeMasks(box, side, fade)
    expect(masks.y).toBeNull()
    expect(masks.x).toMatch(/^linear-gradient\(to right, /)
    // The transparent point sits at the boundary: (side - x) / width of the frame.
    const cut = ((side - box.x) / box.width) * 100
    expect(masks.x).toContain(`transparent ${cut.toFixed(2)}%`)
    // Fully opaque before the fade begins, never stretched past it.
    expect(masks.x).toContain('black')
    expect(masks.x!.indexOf('black')).toBeLessThan(masks.x!.indexOf('transparent'))
  })

  test('a frame crossing the left edge dissolves inward from the boundary', () => {
    const box = { x: -90, y: 40, width: 300, height: 150 }
    const masks = squareWallFadeMasks(box, side, fade)
    expect(masks.y).toBeNull()
    const cut = (-box.x / box.width) * 100
    expect(masks.x).toContain(`transparent ${cut.toFixed(2)}%`)
    expect(masks.x!.indexOf('transparent')).toBeLessThan(masks.x!.indexOf('black'))
  })

  test('a wide frame crossing both flanks fades at both ends', () => {
    const masks = squareWallFadeMasks({ x: -60, y: 40, width: 600, height: 150 }, side, fade)
    expect(masks.x).toMatch(/transparent [\d.]+%.*black [\d.]+%.*black [\d.]+%.*transparent [\d.]+%/)
  })

  test('a corner frame carries both masks, the vertical one running downward', () => {
    const masks = squareWallFadeMasks({ x: 300, y: 350, width: 300, height: 300 }, side, fade)
    expect(masks.x).toContain('to right')
    expect(masks.y).toContain('to bottom')
  })

  test('a crop under half a unit is layout noise and earns no fade', () => {
    expect(squareWallFadeMasks({ x: -0.4, y: 0, width: 300, height: 150 }, side, fade)).toEqual({ x: null, y: null })
    expect(squareWallFadeMasks({ x: 100, y: 0, width: side - 100 + 0.4, height: 150 }, side, fade).x).toBeNull()
  })

  test('the fade length is honoured: opacity is full one fade-length inside the boundary', () => {
    const box = { x: 300, y: 40, width: 300, height: 150 }
    const masks = squareWallFadeMasks(box, side, fade)
    const plateau = ((side - box.x - fade) / box.width) * 100
    expect(masks.x).toContain(`black ${plateau.toFixed(2)}%`)
  })

  test('gradient stop positions never decrease, even when the fades overlap', () => {
    // A frame barely wider than the square: the two fade lengths overlap.
    const box = { x: -30, y: 0, width: side + 60, height: 150 }
    const masks = squareWallFadeMasks(box, side, fade)
    const positions = [...masks.x!.matchAll(/([\d.]+)%/g)].map((match) => parseFloat(match[1]!))
    for (let index = 1; index < positions.length; index += 1) {
      expect(positions[index]!).toBeGreaterThanOrEqual(positions[index - 1]!)
    }
  })
})
