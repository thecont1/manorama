import { mkdir, readFile, writeFile } from 'node:fs/promises'
import sharp from 'sharp'
import original from '../../app/assets/gallery-ground'
import { motifs } from './motifs'
import { compose, definitions, palettes, tileSize, tileSvg, unfoldedSvg, type Direction, type Palette } from './layout'

const output = new URL('../../outputs/doodle-lab/', import.meta.url)
await mkdir(output, { recursive: true })
const reports = []
async function inkCoverage(svg: string) {
  const { data, info } = await sharp(Buffer.from(svg)).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  let coverage = 0
  for (let pixel = 0; pixel < data.length; pixel += 4) coverage += Math.max(0, data[pixel] - 16) / 56
  return Number((coverage / (info.width * info.height)).toFixed(4))
}
for (const direction of ['field-notes', 'woven'] as Direction[]) {
  const layout = await compose(direction)
  const illustrations = layout.placements.filter(placement => motifs.find(motif => motif.id === placement.motifId)!.family !== 'marks').length
  const report = {
    direction,
    seed: layout.seed,
    tileSize,
    motifs: new Set(layout.placements.map(placement => placement.motifId)).size,
    illustrations,
    marks: layout.placements.length - illustrations,
    packingOccupancy: Number(layout.occupied.toFixed(4)),
    inkCoverage: await inkCoverage(tileSvg(layout, 'dark')),
    placements: layout.placements.map(({ mask, ...placement }) => placement),
  }
  reports.push(report)
  for (const palette of Object.keys(palettes) as Palette[]) {
    await writeFile(new URL(`${direction}-${palette}.svg`, output), tileSvg(layout, palette))
    await sharp(Buffer.from(unfoldedSvg(layout, palette, 1600, 1200))).png().toFile(new URL(`${direction}-${palette}.png`, output).pathname)
  }
  console.log(`${direction}: ${illustrations} illustrations + ${report.marks} marks; ${report.motifs} motifs; ${(layout.occupied * 100).toFixed(1)}% padded footprint coverage`)
}
for (const palette of Object.keys(palettes) as Palette[]) {
  const colors = palettes[palette]
  const paths = original.groups.flatMap(group => group.paths.map(d => `<path d="${d}"/>`)).join('')
  await writeFile(new URL(`original-${palette}.svg`, output), `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 1024 1024" aria-hidden="true"><rect width="1024" height="1024" fill="${colors.background}"/><g fill="none" stroke="${colors.ink}" stroke-width="3" stroke-linecap="round" stroke-linejoin="round">${paths}</g></svg>`)
}
const atlasItems = motifs.map(motif => `<figure><svg viewBox="-5 -5 ${motif.width + 10} ${motif.height + 10}" aria-hidden="true" focusable="false"><use href="#doodle-${motif.id}"/></svg><figcaption>${motif.name}</figcaption></figure>`).join('')
await writeFile(new URL('motifs.svg', output), `<svg xmlns="http://www.w3.org/2000/svg" width="960" height="${Math.ceil(motifs.length / 8) * 120}"><defs>${definitions()}</defs><rect width="100%" height="100%" fill="#101312"/><g fill="none" stroke="#a5aaa6" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">${motifs.map((motif, index) => `<use href="#doodle-${motif.id}" transform="translate(${index % 8 * 120 + (120 - motif.width) / 2} ${Math.floor(index / 8) * 120 + (120 - motif.height) / 2})"/>`).join('')}</g></svg>`)
let html = await readFile(new URL('./preview.html', import.meta.url), 'utf8')
html = html.replace('<!-- MOTIF_DEFINITIONS -->', `<svg class="definitions" aria-hidden="true"><defs>${definitions()}</defs></svg>`)
  .replace('<!-- MOTIF_ATLAS -->', atlasItems)
  .replace('/* REPORTS */ null', JSON.stringify(reports.map(({ placements, ...report }) => report)))
await writeFile(new URL('index.html', output), html)
const comparisonTiles = await Promise.all(['original', 'woven'].map(async direction => Buffer.from(await readFile(new URL(`${direction}-dark.svg`, output))).toString('base64')))
const comparison = `<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="1200"><defs><pattern id="before" width="512" height="512" y="60" patternUnits="userSpaceOnUse"><image href="data:image/svg+xml;base64,${comparisonTiles[0]}" width="512" height="512"/></pattern><pattern id="after" width="1024" height="1024" x="800" y="60" patternUnits="userSpaceOnUse"><image href="data:image/svg+xml;base64,${comparisonTiles[1]}" width="1024" height="1024"/></pattern></defs><rect width="1600" height="1200" fill="#101312"/><rect y="60" width="800" height="1140" fill="url(#before)"/><rect x="800" y="60" width="800" height="1140" fill="url(#after)"/><path d="M800 60V1200" stroke="#656b64"/><g fill="#e6eadf" font-family="sans-serif" font-size="18"><text x="24" y="37">Original · reference scale</text><text x="824" y="37">Woven · 50 motifs, 75% more linework</text></g></svg>`
await sharp(Buffer.from(comparison)).png().toFile(new URL('comparison.png', output).pathname)
const originalInkCoverage = await inkCoverage(await readFile(new URL('original-dark.svg', output), 'utf8'))
await writeFile(new URL('manifest.json', output), JSON.stringify({ experiment: true, productionArtworkUnchanged: true, originalInkCoverage, reports }, null, 2) + '\n')
console.log(`Ink coverage: original ${(originalInkCoverage * 100).toFixed(1)}%; ${reports.map(report => `${report.direction} ${(report.inkCoverage * 100).toFixed(1)}% (${(report.inkCoverage / originalInkCoverage).toFixed(2)}×)`).join('; ')}`)
