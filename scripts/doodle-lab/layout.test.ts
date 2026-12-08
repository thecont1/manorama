import { beforeAll, describe, expect, test } from 'bun:test'
import sharp from 'sharp'
import { motifs } from './motifs'
import { cellSize, compose, placementCells, tileSize, tileSvg, unfoldedSvg, wrappedOffsets, type Layout } from './layout'

let woven: Layout
let notes: Layout
beforeAll(async () => {
  woven = await compose('woven')
  notes = await compose('field-notes')
}, 120000)

describe('isolated photographic doodle experiment', () => {
  test('has distinct original subjects across all five families', () => {
    expect(motifs.length).toBeGreaterThanOrEqual(45)
    expect(new Set(motifs.map(motif => motif.id)).size).toBe(motifs.length)
    expect(new Set(motifs.map(motif => motif.family)).size).toBe(5)
    for (const motif of motifs) {
      expect(motif.width).toBeGreaterThan(0)
      expect(motif.height).toBeGreaterThan(0)
      expect(motif.id).toMatch(/^[a-z0-9-]+$/)
      for (const d of motif.paths) expect(d).toMatch(/^[MmLlHhVvCcSsQqTtAaZz0-9.,\s+\-]+$/)
    }
  })

  test('packing remains collision-free across opposite edges and corners', () => {
    for (const layout of [woven, notes]) {
      const occupied = new Uint8Array((tileSize / cellSize) ** 2)
      let collisions = 0
      for (const placement of layout.placements) {
        for (const cell of placementCells(placement)) {
          collisions += occupied[cell]
          occupied[cell] = 1
        }
      }
      expect(collisions).toBe(0)
    }
  })

  test('both layouts include the full drawing vocabulary and dense is measurably denser', () => {
    for (const layout of [woven, notes]) {
      expect(new Set(layout.placements.map(placement => placement.motifId)).size).toBe(motifs.length)
      expect(layout.placements.length).toBeGreaterThan(350)
    }
    expect(woven.placements.length).toBeGreaterThan(notes.placements.length)
    expect(woven.occupied).toBeGreaterThan(0.45)
  })

  test('the tile has edge crossings rather than a protected empty border', () => {
    for (const side of ['left', 'right', 'top', 'bottom']) {
      const crossing = woven.placements.filter(placement => side === 'left' ? placement.x < placement.radius
        : side === 'right' ? placement.x + placement.radius > tileSize
        : side === 'top' ? placement.y < placement.radius : placement.y + placement.radius > tileSize)
      expect(crossing.length).toBeGreaterThan(8)
      for (const placement of crossing) expect(wrappedOffsets(placement).length).toBeGreaterThan(1)
    }
    expect(woven.placements.some(placement => wrappedOffsets(placement).length === 4)).toBe(true)
  })

  test('the seed reproduces the exact same placements', async () => {
    const again = await compose('woven')
    expect(again).toEqual(woven)
  }, 120000)

  test('palettes change only color, never layout', () => {
    const normalize = (svg: string) => svg.replace(/#[a-f0-9]{6}/g, '#COLOR')
    expect(normalize(tileSvg(woven, 'dark'))).toBe(normalize(tileSvg(woven, 'light')))
    expect(tileSvg(woven, 'dark')).not.toMatch(/<image|<script|<filter|<foreignObject/)
  })

  test('four tiled rasters match the independently unfolded geometry at the joins', async () => {
    const tile = await sharp(Buffer.from(tileSvg(woven, 'dark'))).png().toBuffer()
    const tiled = await sharp({ create: { width: tileSize * 2, height: tileSize * 2, channels: 4, background: '#101312' } })
      .composite([0, 1].flatMap(y => [0, 1].map(x => ({ input: tile, left: x * tileSize, top: y * tileSize })))).raw().toBuffer()
    const unfolded = await sharp(Buffer.from(unfoldedSvg(woven, 'dark'))).ensureAlpha().raw().toBuffer()
    let different = 0
    let seamDifferent = 0
    let maximum = 0
    for (let i = 0; i < tiled.length; i += 4) {
      const difference = Math.max(...[0, 1, 2].map(channel => Math.abs(tiled[i + channel] - unfolded[i + channel])))
      maximum = Math.max(maximum, difference)
      if (difference <= 3) continue
      different++
      const pixel = i / 4
      const x = pixel % (tileSize * 2)
      const y = Math.floor(pixel / (tileSize * 2))
      if (Math.abs(x - tileSize) <= 3 || Math.abs(y - tileSize) <= 3) seamDifferent++
    }
    // Integer translations can shift libvips antialias rounding, but must never introduce a cut at a join.
    expect(seamDifferent).toBe(0)
    expect(maximum).toBeLessThanOrEqual(5)
    expect(different / (tileSize * 2) ** 2).toBeLessThan(0.0001)
  }, 30000)
})
