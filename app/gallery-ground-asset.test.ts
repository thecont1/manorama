import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import ground from './assets/gallery-ground'
import fieldNotes from './assets/gallery-ground-field-notes'
import source from '../assets/gallery-ground/approved.project.json'
import { motifs } from '../scripts/doodle-lab/motifs'
import { compose, placementTransform, wrappedOffsets, type Direction } from '../scripts/doodle-lab/layout'

/* The app ships geometry, not a generator. These checks bind the compact
   render assets to the studies the owner selected on 8 December 2026:
   woven is live, field-notes is retained as the alternate. */
const studies = [
  ['woven', ground, 'woven-photographic-field-v1', 700, 763],
  ['field-notes', fieldNotes, 'field-notes-photographic-field-v1', 468, 531],
] as const

describe('owner-selected photographic gallery grounds', () => {
  test('the superseded optical-marginalia source stays byte-identical as a historical record', () => {
    const bytes = readFileSync(new URL('../assets/gallery-ground/approved.project.json', import.meta.url))
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(
      '16c19ef3be3c830d7ef5a8f8d0fb27c670c1995a765d96667e4cbec9f072565d',
    )
    expect(source.engineVersion).toBe('0.1.0')
    expect(source.library.source).toBe('hand-authored')
    expect(source.modelRecords).toHaveLength(0)
  })

  for (const [direction, asset, artworkId, placements, groups] of studies) {
    test(`${direction} carries the selected recipe and the full drawing vocabulary`, () => {
      expect(asset.version).toBe(2)
      expect(asset.artworkId).toBe(artworkId)
      expect(asset.seed).toBe(81226)
      expect(asset.width).toBe(1024)
      expect(asset.height).toBe(1024)
      expect(asset.strokeWidth).toBe(1.25)
      expect(asset.motifCount).toBe(50)
      expect(asset.motifs).toEqual(motifs.map(({ id, paths }) => ({ id, paths })))
      expect(asset.placementCount).toBe(placements)
      expect(asset.groups).toHaveLength(groups)
      expect(new Set(asset.groups.map(group => group.placementId)).size).toBe(placements)
      expect(new Set(asset.groups.map(group => group.motifId)).size).toBe(50)
      expect(asset.groups.length).toBeGreaterThan(asset.placementCount)
    })

    test(`${direction} baked placements match the seeded generator, wrapped copies included`, async () => {
      /* The generator is in-repo and deterministic, so recomposing the study
         is the independent reference: any hand-edit of the baked transforms
         or any drift between bake and generator fails here. */
      const layout = await compose(direction as Direction)
      const expected = layout.placements.flatMap((placement, index) =>
        wrappedOffsets(placement).map(([dx, dy]) => ({
          motifId: placement.motifId,
          placementId: `p${index}`,
          transform: placementTransform(placement, dx, dy),
          strokeWidth: Number((1.25 / placement.scale).toFixed(4)),
        })))
      expect(asset.groups).toEqual(expected)
    }, 120000)

    test(`${direction} geometry digest is pinned against silent regeneration`, () => {
      const digest = createHash('sha256').update(JSON.stringify([asset.motifs, asset.groups])).digest('hex')
      expect(digest).toBe(direction === 'woven'
        ? '2132523e81d3f6c31557247a5e3c7026a17ffc2cc5067e816e4f41c6b9e61dda'
        : '6052bd42e922ebd91a18b9d3539f171053156d307174706910c9efaa3c30758e')
    })

    test(`${direction} contains only finite baked monoline commands, never active markup or media URLs`, () => {
      for (const motif of asset.motifs) for (const path of motif.paths) {
        expect(path).toMatch(/^M[MLCQZ0-9eE+\-.\s]+$/)
        expect(path).not.toMatch(/NaN|Infinity|script|https?:|data:/)
        for (const number of path.match(/[-+]?(?:\d*\.)?\d+(?:e[-+]?\d+)?/gi) ?? []) expect(Number.isFinite(Number(number))).toBe(true)
      }
      for (const group of asset.groups) {
        expect(group.transform).toMatch(/^translate\(-?\d+ -?\d+\) rotate\(-?\d+\) scale\(\d+(\.\d+)?\) translate\(-?\d+(\.\d+)? -?\d+(\.\d+)?\)$/)
        expect(group.strokeWidth).toBeGreaterThan(0)
        expect(Number.isFinite(group.strokeWidth)).toBe(true)
      }
    })
  }

  test('the two studies are distinct compositions, not one asset under two names', () => {
    expect(ground.groups).not.toEqual(fieldNotes.groups)
    expect(ground.artworkId).not.toBe(fieldNotes.artworkId)
  })
})
