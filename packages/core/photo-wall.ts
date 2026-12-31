/** Justified rows: the wall the Library and every photo picker hang on.
 *
 *  Every photograph keeps its own proportions and every complete row runs the full
 *  width of the pane, so photographs hang against each other with only a
 *  seam between them. Nothing is cropped to make a row fit: the row's height
 *  is the one unknown, solved from the aspect ratios in it.
 *
 *  Row breaks come from a shortest-path pass over the whole section, not a
 *  greedy fill, so one awkward cover cannot leave a stretched neighbour or a
 *  sliver behind it. Geometry depends only on aspect ratios, pane width and
 *  pixel ratio — never on decode, titles or text scale — so tiles do not move
 *  as covers arrive. Order is untouched: reading, DOM and focus order stay
 *  row-major. */

export type WallOptions = {
  /** Seam between neighbouring tiles, CSS px. */
  gap: number
  /** The row height the wall aims for, CSS px. */
  targetRowHeight: number
  /** A complete row never grows past this; beyond it covers would outrun the
   *  pixels the Vault holds for them. */
  maxRowHeight: number
  /** Narrower tiles cannot carry a legible title or a 44px control. */
  minTileWidth: number
  /** Wider tiles outrun the protected rendition's long edge. */
  maxTileWidth: number
  /** Device pixels per CSS px; edges snap to whole device pixels. */
  pixelRatio: number
  /** The shortest edge a tile may have. Defaults to the 44px a Library tile
   *  needs for its actions target. */
  minTileEdge?: number
  /** Most tiles one row may hold. Defaults to the Library's 12. */
  maxTilesPerRow?: number
}

export type WallBox = { x: number; y: number; width: number; height: number; row: number }
export type WallLayout = { boxes: WallBox[]; height: number; rows: number }

/** Covers more extreme than this keep an honest, usable tile and float
 *  inside it at their own proportions. */
export const WALL_MIN_ASPECT = 0.5
export const WALL_MAX_ASPECT = 4

/** The protected cover rendition every provider can supply fits a
 *  1024 × 768 box (Dropbox's smallest adequate size). Rows are planned so a
 *  cover that size is not asked to draw beyond its own pixels. */
const RENDITION_LONG_EDGE = 1024
const RENDITION_SHORT_EDGE = 768
const MAX_TILES_PER_ROW = 12
/** Every tile carries a 44px actions target, whatever the cover's shape. */
const MIN_TILE_EDGE = 44

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value))

export const wallAspect = (width: unknown, height: unknown): number => {
  const w = Number(width)
  const h = Number(height)
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return 1
  return clamp(w / h, WALL_MIN_ASPECT, WALL_MAX_ASPECT)
}

/** `paneHeight` is the visible height of a pane that scrolls on its own,
 *  such as the lower half of a fold in laptop pose. A short, wide pane hangs
 *  shorter rows so it still shows more than one of them. */
export const wallOptionsFor = (width: number, pixelRatio: number, paneHeight?: number): WallOptions => {
  const ratio = Number.isFinite(pixelRatio) && pixelRatio > 0 ? pixelRatio : 1
  const visible = paneHeight && Number.isFinite(paneHeight) && paneHeight > 0 ? paneHeight * 0.55 : Infinity
  return {
    gap: 2,
    targetRowHeight: clamp(Math.min(width * 0.46, visible), 132, 240),
    maxRowHeight: Math.min(width * 0.68, RENDITION_SHORT_EDGE / ratio),
    minTileWidth: 88,
    maxTileWidth: RENDITION_LONG_EDGE / ratio,
    pixelRatio: ratio,
  }
}

/** Rows for a photo picker. `targetRowHeight` is the viewport-relative size
 *  the picker asks for. A contact sheet is denser than the Library and its
 *  tiles carry no title, so rows may run shorter and hold more. */
export const pickerWallOptions = (width: number, targetRowHeight: number, pixelRatio: number): WallOptions => {
  const target = Math.max(48, Number.isFinite(targetRowHeight) ? targetRowHeight : 48)
  return {
    gap: 2,
    targetRowHeight: target,
    maxRowHeight: target * 1.4,
    minTileWidth: 44,
    maxTileWidth: Math.max(1, width),
    pixelRatio: Number.isFinite(pixelRatio) && pixelRatio > 0 ? pixelRatio : 1,
    minTileEdge: 32,
    maxTilesPerRow: Math.max(12, Math.ceil(width / (target * WALL_MIN_ASPECT)) + 1),
  }
}

type Row = { start: number; end: number; height: number; filled: boolean }

export const layoutWall = (aspects: readonly number[], width: number, options: WallOptions): WallLayout | null => {
  const count = aspects.length
  const unit = 1 / options.pixelRatio
  const snap = (value: number) => Math.round(value / unit) * unit
  const paneWidth = Math.floor(width / unit + 1e-6) * unit
  if (!count || !(paneWidth > 0)) return null
  const ratios = aspects.map((aspect) => Number.isFinite(aspect) && aspect > 0 ? clamp(aspect, WALL_MIN_ASPECT, WALL_MAX_ASPECT) : 1)
  const sums = [0]
  for (const ratio of ratios) sums.push(sums[sums.length - 1] + ratio)
  const { gap, targetRowHeight: target, minTileWidth, maxTileWidth } = options
  const minTileEdge = options.minTileEdge ?? MIN_TILE_EDGE
  const maxTilesPerRow = options.maxTilesPerRow ?? MAX_TILES_PER_ROW
  const maxRowHeight = Math.max(options.maxRowHeight, target)
  // A shared row is never so short that its narrowest allowed cover drops
  // below the touch target.
  const minRowHeight = Math.max(target * 0.5, minTileEdge / WALL_MIN_ASPECT)

  const rowFor = (start: number, end: number): { row: Row; cost: number } | null => {
    const available = paneWidth - (end - start - 1) * gap
    if (available <= 0) return null
    const fill = available / (sums[end] - sums[start])
    const last = end === count
    let height = fill
    let filled = true
    let cost: number
    if (last && fill > target * 1.15) {
      // A short final row keeps the wall's scale and stops where it ends.
      height = Math.min(target, maxRowHeight)
      filled = false
      const used = (sums[end] - sums[start]) * height + (end - start - 1) * gap
      cost = 0.08 + 0.5 * (1 - used / paneWidth)
    } else if (fill > maxRowHeight) {
      // Too few covers to span the pane at an honest height. The tiles still
      // share the width; each cover floats inside its own at true proportions.
      height = maxRowHeight
      cost = 4 + Math.log(fill / maxRowHeight) ** 2
    } else {
      cost = Math.log(fill / target) ** 2
    }
    for (let index = start; index < end; index++) {
      const tileWidth = ratios[index] * height
      if (tileWidth < minTileWidth) cost += 2 * ((minTileWidth - tileWidth) / minTileWidth) ** 2
      if (tileWidth > maxTileWidth) cost += 24 * (tileWidth / maxTileWidth - 1) ** 2
    }
    // A lone panorama in a very narrow pane keeps a usable tile and floats
    // inside it.
    return { row: { start, end, height: Math.max(height, minTileEdge), filled }, cost }
  }

  const best = new Array<number>(count + 1).fill(Infinity)
  const chosen = new Array<Row | null>(count + 1).fill(null)
  best[0] = 0
  for (let end = 1; end <= count; end++) {
    for (let start = end - 1; start >= Math.max(0, end - maxTilesPerRow); start--) {
      const candidate = rowFor(start, end)
      if (!candidate) break
      // Adding covers only shortens the row further.
      if (end - start > 1 && candidate.row.height < minRowHeight) break
      const cost = best[start] + candidate.cost
      if (cost < best[end]) { best[end] = cost; chosen[end] = candidate.row }
    }
  }
  const rows: Row[] = []
  for (let end = count; end > 0;) {
    const row = chosen[end]
    if (!row) return null
    rows.unshift(row)
    end = row.start
  }

  const boxes: WallBox[] = []
  const tidy = (value: number) => Math.round(value * 1000) / 1000
  let y = 0
  rows.forEach((row, rowIndex) => {
    const height = snap(row.height)
    const span = sums[row.end] - sums[row.start]
    const available = paneWidth - (row.end - row.start - 1) * gap
    let position = 0
    for (let index = row.start; index < row.end; index++) {
      // A filled row always divides the whole pane; an unfilled final row
      // gives each cover exactly its own width.
      const tileWidth = row.filled ? available * ratios[index] / span : ratios[index] * row.height
      const left = snap(position)
      const right = row.filled && index === row.end - 1 ? paneWidth : snap(position + tileWidth)
      boxes.push({ x: tidy(left), y: tidy(y), width: tidy(right - left), height: tidy(height), row: rowIndex })
      position += tileWidth + gap
    }
    y += height + (rowIndex < rows.length - 1 ? gap : 0)
  })
  return { boxes, height: tidy(y), rows: rows.length }
}

export type WallRow<I> = { cells: { item: I; x: number; width: number }[]; top: number; height: number }

/** The same wall as whole rows, for a list that mounts only what is on
 *  screen. */
export const layoutWallRows = <I extends { width: number; height: number }>(
  items: readonly I[],
  width: number,
  options: WallOptions,
): { rows: WallRow<I>[]; height: number } => {
  const wall = layoutWall(items.map((item) => wallAspect(item.width, item.height)), width, options)
  const rows: WallRow<I>[] = []
  wall?.boxes.forEach((box, index) => {
    const row = rows[box.row] ??= { cells: [], top: box.y, height: box.height }
    row.cells.push({ item: items[index]!, x: box.x, width: box.width })
  })
  return { rows, height: wall?.height ?? 0 }
}

/** The rows a scrolled viewport shows, with `overscan` rows either side. */
export const visibleWallRows = (
  rows: readonly { top: number; height: number }[],
  scrollTop: number,
  viewportHeight: number,
  overscan = 1,
): { start: number; end: number } => {
  if (!rows.length) return { start: 0, end: -1 }
  const top = Math.max(0, scrollTop)
  const found = rows.findIndex((row) => row.top + row.height > top)
  const first = found < 0 ? rows.length - 1 : found
  let last = first
  while (last + 1 < rows.length && rows[last + 1]!.top <= top + viewportHeight) last += 1
  return { start: Math.max(0, first - overscan), end: Math.min(rows.length - 1, last + overscan) }
}

export type SquareWallLayout = { boxes: WallBox[]; width: number; height: number; order: number[] }

/** A square wall: the wall a collection hangs in the library, as justified
 *  rows covering a square of `side`. The photographs are a few of the
 *  collection's leads in source order — the enumeration may skip leads when
 *  the rest fill the square better for it, because the wall is the
 *  collection's face, not its inventory. Row breaks are contiguous
 *  partitions of the kept order, every row justified to the full width, so
 *  photographs keep their proportions exactly and nothing is ever stretched.
 *  The wall covers the square completely (owner amendment, 2026-12-31):
 *  rows standing taller than the square spill past its top and bottom
 *  instead of narrowing, and rows standing shorter are scaled up together —
 *  never past `maxScale`, so a bitmap is never asked for more than its
 *  honest pixels — spilling past the flanks instead. What crosses the
 *  boundary is presented clipped, and the render layer fades a photograph
 *  out at the edge the boundary actually cuts — the ellipsis answering the
 *  crop and nothing else. Small collections keep
 *  every photograph; larger ones never drop below three, and the first lead
 *  is never dropped. Layouts whose smallest photograph would stand shorter
 *  than a sixth of the square lose to any layout that keeps every
 *  photograph legible. Among the rest the winner crops the least — the
 *  ratio of wall height to square side, whichever way around it exceeds
 *  one — and close calls favour showing more of the collection; ties break
 *  toward the most even row heights. The wall hangs centred, so the visible
 *  slice is the heart of each photograph. */
export const layoutSquareWall = (
  aspects: readonly number[],
  side: number,
  gap: number,
  maxScale = 2,
): SquareWallLayout | null => {
  const count = aspects.length
  if (!count || !(side > 0) || !(gap >= 0) || !(maxScale >= 1)) return null
  const ratios = aspects.map((aspect) => Number.isFinite(aspect) && aspect > 0 ? aspect : 1)

  type Row = { start: number; end: number; sum: number; height: number }
  type Candidate = { rows: Row[]; order: number[]; cost: number; spread: number; kept: number; shortest: number; total: number }
  const candidates: Candidate[] = []
  // Every subset of the leads in source order, every composition of the
  // subset into rows: nine leads enumerate at most 3⁹ ÷ 2 arrangements —
  // under ten thousand — which is trivial arithmetic and still capped.
  const budget = 12000
  let enumerated = 0
  const inclusions = 1 << count
  // The first lead is the collection's face and is never dropped, so only
  // odd inclusion masks — the ones carrying it — are worth enumerating.
  for (let inclusion = 1; inclusion < inclusions && enumerated < budget; inclusion += 2) {
    const kept: number[] = []
    for (let index = 0; index < count; index += 1) if (inclusion & (1 << index)) kept.push(index)
    const compositions = 1 << (kept.length - 1)
    for (let mask = 0; mask < compositions && enumerated < budget; mask += 1) {
      enumerated += 1
      const rows: Row[] = []
      let start = 0
      let valid = true
      for (let index = 0; index < kept.length && valid; index += 1) {
        const last = index === kept.length - 1
        const breakHere = last || (mask & (1 << index)) !== 0
        if (!breakHere) continue
        const end = index + 1
        const width = side - (end - start - 1) * gap
        if (width <= 0) { valid = false; break }
        let sum = 0
        for (let at = start; at < end; at += 1) sum += ratios[kept[at]!]!
        rows.push({ start, end, sum, height: width / sum })
        start = end
      }
      if (!valid || !rows.length) continue
      const total = rows.reduce((sum, row) => sum + row.height, (rows.length - 1) * gap)
      // The crop ratio: how far the wall's height stands from the square's,
      // either way around. One is a perfect fit; the cap only enters at the
      // render, so a wall too short to scale into the square costs its
      // uncapped ratio and never wins by accident.
      const cost = Math.max(total / side, side / total)
      const scale = Math.min(maxScale, Math.max(1, side / total))
      const heights = rows.map((row) => row.height * scale)
      candidates.push({
        rows,
        order: kept,
        cost,
        spread: Math.max(...heights) - Math.min(...heights),
        kept: kept.length,
        shortest: Math.min(...heights),
        total,
      })
    }
  }
  if (!candidates.length) return null

  // Representation first: a collection of one or two photographs shows
  // them all; a larger one never drops below three, because the wall is the
  // collection's face — a single frame is no idea of a collection. Then
  // legibility: a layout that shrinks any photograph under a sixth of the
  // square only wins when no layout keeps every photograph taller.
  const want = Math.min(count, 3)
  const representative = candidates.filter((candidate) => candidate.kept >= want)
  const enough = representative.length ? representative : candidates
  const floor = side / 6
  const legible = enough.filter((candidate) => candidate.shortest >= floor - 1e-9)
  const pool = legible.length ? legible : enough
  // The least cropping wins, but within a hair of the best a layout showing
  // more of the collection wins — the wall is meant to say what the
  // collection is about, and one frame less than covers that.
  const leastCrop = Math.min(...pool.map((candidate) => candidate.cost))
  const ample = pool.filter((candidate) => candidate.cost <= leastCrop + 0.02)
  const richest = Math.max(...ample.map((candidate) => candidate.kept))
  const rich = ample.filter((candidate) => candidate.kept === richest)
  let best = rich[0]!
  for (const candidate of rich) {
    if (candidate.cost < best.cost - 1e-9
      || (Math.abs(candidate.cost - best.cost) <= 1e-9 && candidate.spread < best.spread - 1e-9)) {
      best = candidate
    }
  }

  const scale = Math.min(maxScale, Math.max(1, side / best.total))
  // The scale grows the photographs; the seam keeps its own width throughout.
  const boxes: WallBox[] = []
  let y = 0
  for (const [rowIndex, row] of best.rows.entries()) {
    let x = 0
    const height = row.height * scale
    for (let at = row.start; at < row.end; at += 1) {
      const width = height * ratios[best.order[at]!]!
      boxes.push({ x, y, width, height, row: rowIndex })
      x += width + gap
    }
    y += height + gap
  }
  let width = 0
  for (const box of boxes) width = Math.max(width, box.x + box.width)
  const height = y - gap
  // Centre the wall on the square: what spills past the boundary spills
  // even on both flanks, so the visible slice is the heart of each frame.
  const across = (side - width) / 2
  const down = (side - height) / 2
  if (across || down) for (const box of boxes) { box.x += across; box.y += down }
  return { boxes, width, height, order: best.order }
}

/** Where a square wall's frame crosses the square's boundary, the
 *  photograph fades out at the edge it crosses — the image version of the
 *  ellipsis (owner refinement, 2026-12-31): the dissolve answers the crop
 *  and nothing else, so an uncropped frame carries no mask at all. The
 *  transparent point sits exactly at the boundary — not at the frame's own
 *  edge — so the fade reads as the picture trailing off where it is cut,
 *  however far it spills past. `fade` is the length of the dissolve in the
 *  square's own units, so the treatment keeps its weight at any render
 *  size. Returns the horizontal and vertical mask-image gradients for the
 *  frame; either is null when that axis is uncropped. A crop under half a
 *  unit is layout noise and earns no fade. */
export const squareWallFadeMasks = (
  box: { x: number; y: number; width: number; height: number },
  side: number,
  fade: number,
): { x: string | null; y: string | null } => {
  const axis = (start: number, length: number, horizontal: boolean): string | null => {
    if (!(length > 0)) return null
    const lo = -start
    const hi = side - start
    const cropLo = lo > 0.5
    const cropHi = hi < length - 0.5
    if (!cropLo && !cropHi) return null
    // Opacity keyframes along the frame, sorted into position order: the
    // near crop falls to transparent at the near boundary, the far crop at
    // the far one, and the plateau between them is the uncropped heart.
    // When the fade lengths overlap the plateau narrows but the ordering
    // still holds, so even a sliver of a frame dissolves gracefully.
    const keys: [number, number][] = cropLo ? [[lo, 0], [lo + fade, 1]] : [[0, 1]]
    if (cropHi) keys.push([hi - fade, 1], [hi, 0])
    else keys.push([length, 1])
    keys.sort((a, b) => a[0] - b[0])
    const stops: string[] = []
    for (const [at, alpha] of keys) {
      const pct = (at / length) * 100
      const colour = alpha ? 'black' : 'transparent'
      const stop = `${colour} ${pct.toFixed(2)}%`
      if (stops.at(-1) !== stop) stops.push(stop)
    }
    return `linear-gradient(${horizontal ? 'to right' : 'to bottom'}, ${stops.join(', ')})`
  }
  return {
    x: axis(box.x, box.width, true),
    y: axis(box.y, box.height, false),
  }
}
