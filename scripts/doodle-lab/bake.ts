import { writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { compose, placementTransform, wrappedOffsets, type Direction } from './layout'
import { motifs } from './motifs'

/* Run with bun scripts/doodle-lab/bake.ts. Writes the two owner-selected
   studies as static app assets: woven is the live gallery ground,
   field-notes is retained as the alternate. The generator never ships. */
const studies = [
  ['woven', 'gallery-ground', 'woven-photographic-field-v1'],
  ['field-notes', 'gallery-ground-field-notes', 'field-notes-photographic-field-v1'],
] as const satisfies readonly (readonly [Direction, string, string])[]

for (const [direction, file, artworkId] of studies) {
  const layout = await compose(direction)
  const groups = layout.placements.flatMap((placement, index) =>
    wrappedOffsets(placement).map(([dx, dy]) => ({
      motifId: placement.motifId,
      placementId: `p${index}`,
      transform: placementTransform(placement, dx, dy),
      strokeWidth: Number((1.25 / placement.scale).toFixed(4)),
    })))
  const asset = {
    version: 2,
    artworkId,
    seed: layout.seed,
    width: 1024,
    height: 1024,
    strokeWidth: 1.25,
    motifCount: motifs.length,
    placementCount: layout.placements.length,
    motifs: motifs.map(({ id, paths }) => ({ id, paths })),
    groups,
  }
  const header = `/* Baked geometry from scripts/doodle-lab/bake.ts, seed ${layout.seed}.\n   Owner-selected ${direction} study, 8 December 2026. Regenerate, never hand-edit. */\n`
  await writeFile(new URL(`../../app/assets/${file}.ts`, import.meta.url), header + `export default ${JSON.stringify(asset, null, 2)}\n`)
  const digest = createHash('sha256').update(JSON.stringify([asset.motifs, asset.groups])).digest('hex')
  console.log(`${direction}: ${asset.placementCount} placements, ${groups.length} wrapped groups, digest ${digest}`)
}
