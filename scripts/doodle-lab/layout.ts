import sharp from 'sharp'
import { motifs, type Motif } from './motifs'

export const tileSize = 1024
export const cellSize = 2
export const palettes = {
  dark: { background: '#101312', ink: '#484c49' },
  light: { background: '#e9e5dc', ink: '#aaa59b' },
} as const
export type Palette = keyof typeof palettes
export type Direction = 'field-notes' | 'woven'
export type Placement = {
  motifId: string
  x: number
  y: number
  angle: number
  scale: number
  radius: number
  mask: number[]
}
export type Layout = { direction: Direction; seed: number; placements: Placement[]; occupied: number }
const gridSize = tileSize / cellSize
const maskCache = new Map<string, Promise<{ cells: number[]; radius: number }>>()

export function randomSequence(seed: number) {
  return () => {
    seed |= 0
    seed = seed + 0x6d2b79f5 | 0
    let value = Math.imul(seed ^ seed >>> 15, 1 | seed)
    value = value + Math.imul(value ^ value >>> 7, 61 | value) ^ value
    return ((value ^ value >>> 14) >>> 0) / 4294967296
  }
}

export function wrap(value: number, size = gridSize) {
  return (value % size + size) % size
}

function footprint(motif: Motif, angle: number, scale: number, gap: number) {
  const key = `${motif.id}:${angle}:${scale}:${gap}`
  let pending = maskCache.get(key)
  if (!pending) {
    pending = (async () => {
      const radius = Math.ceil((Math.hypot(motif.width, motif.height) * scale / 2 + gap + 3) / cellSize) * cellSize
      const size = radius * 2
      const paths = motif.paths.map(d => `<path d="${d}"/>`).join('')
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}"><g transform="translate(${radius} ${radius}) rotate(${angle}) scale(${scale}) translate(${-motif.width / 2} ${-motif.height / 2})" fill="black" stroke="black" stroke-width="${(gap + 1.4) / scale}" stroke-linecap="round" stroke-linejoin="round">${paths}</g></svg>`
      const { data, info } = await sharp(Buffer.from(svg)).resize(size / cellSize, size / cellSize).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
      const cells: number[] = []
      const middle = info.width / 2
      for (let y = 0; y < info.height; y++) for (let x = 0; x < info.width; x++) {
        if (data[(y * info.width + x) * 4 + 3] > 12) cells.push(x - middle, y - middle)
      }
      return { cells, radius }
    })()
    maskCache.set(key, pending)
  }
  return pending
}

export function placementCells(placement: Placement) {
  const cells: number[] = []
  for (let i = 0; i < placement.mask.length; i += 2) {
    const x = wrap(placement.x / cellSize + placement.mask[i])
    const y = wrap(placement.y / cellSize + placement.mask[i + 1])
    cells.push(y * gridSize + x)
  }
  return cells
}

export async function compose(direction: Direction, seed = 81226): Promise<Layout> {
  const random = randomSequence(seed)
  const occupancy = new Uint8Array(gridSize * gridSize)
  const placements: Placement[] = []
  const illustrations = motifs.filter(motif => motif.family !== 'marks')
  const marks = motifs.filter(motif => motif.family === 'marks')
  const angles = [-38, -27, -17, -8, 6, 15, 26, 37]
  const dense = direction === 'woven'
  const shuffle = <T>(items: T[]) => {
    const shuffled = [...items]
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1))
      ;[shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]]
    }
    return shuffled
  }
  const place = async (motif: Motif, scale: number, attempts: number) => {
    const angle = angles[Math.floor(random() * angles.length)]
    const { cells: mask, radius } = await footprint(motif, angle, scale, dense ? 2.2 : 4.6)
    for (let attempt = 0; attempt < attempts; attempt++) {
      const x = Math.floor(random() * gridSize)
      const y = Math.floor(random() * gridSize)
      let collides = false
      for (let i = 0; i < mask.length; i += 2) {
        if (occupancy[wrap(y + mask[i + 1]) * gridSize + wrap(x + mask[i])]) {
          collides = true
          break
        }
      }
      if (collides) continue
      const placement = { motifId: motif.id, x: x * cellSize, y: y * cellSize, angle, scale, radius, mask }
      placementCells(placement).forEach(cell => { occupancy[cell] = 1 })
      placements.push(placement)
      return true
    }
    return false
  }
  for (const scale of [1.05, 0.94, 0.85, 0.77, 0.70, 0.64, 0.59, 0.55]) {
    for (const motif of shuffle(illustrations)) await place(motif, scale, dense ? 650 : 220)
  }
  for (let round = 0; round < (dense ? 38 : 16); round++) {
    for (const motif of shuffle(marks)) await place(motif, round < 8 ? 1 : round < 18 ? 0.82 : 0.68, 130)
  }
  return { direction, seed, placements, occupied: occupancy.reduce((sum, value) => sum + value, 0) / occupancy.length }
}

export function wrappedOffsets(placement: Placement) {
  const xs = [0]
  const ys = [0]
  if (placement.x - placement.radius < 0) xs.push(tileSize)
  if (placement.x + placement.radius > tileSize) xs.push(-tileSize)
  if (placement.y - placement.radius < 0) ys.push(tileSize)
  if (placement.y + placement.radius > tileSize) ys.push(-tileSize)
  return xs.flatMap(x => ys.map(y => [x, y] as const))
}

export function definitions() {
  return motifs.map(motif => `<g id="doodle-${motif.id}">${motif.paths.map(d => `<path d="${d}"/>`).join('')}</g>`).join('')
}

export function placementTransform(placement: Placement, dx = 0, dy = 0) {
  const motif = motifs.find(item => item.id === placement.motifId)!
  return `translate(${placement.x + dx} ${placement.y + dy}) rotate(${placement.angle}) scale(${placement.scale}) translate(${-motif.width / 2} ${-motif.height / 2})`
}

export function placementSvg(placement: Placement, dx = 0, dy = 0) {
  return `<use href="#doodle-${placement.motifId}" transform="${placementTransform(placement, dx, dy)}" stroke-width="${(1.25 / placement.scale).toFixed(4)}"/>`
}

export function tileSvg(layout: Layout, palette: Palette) {
  const colors = palettes[palette]
  const groups = layout.placements.flatMap(placement => wrappedOffsets(placement).map(([x, y]) => placementSvg(placement, x, y))).join('')
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${tileSize}" height="${tileSize}" viewBox="0 0 ${tileSize} ${tileSize}" aria-hidden="true"><defs>${definitions()}</defs><rect width="100%" height="100%" fill="${colors.background}"/><g fill="none" stroke="${colors.ink}" stroke-linecap="round" stroke-linejoin="round">${groups}</g></svg>\n`
}

export function unfoldedSvg(layout: Layout, palette: Palette, width = tileSize * 2, height = tileSize * 2) {
  const colors = palettes[palette]
  const groups: string[] = []
  for (let y = -1; y <= Math.ceil(height / tileSize); y++) for (let x = -1; x <= Math.ceil(width / tileSize); x++) {
    for (const placement of layout.placements) groups.push(placementSvg(placement, x * tileSize, y * tileSize))
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><defs>${definitions()}</defs><rect width="100%" height="100%" fill="${colors.background}"/><g fill="none" stroke="${colors.ink}" stroke-linecap="round" stroke-linejoin="round">${groups.join('')}</g></svg>`
}
