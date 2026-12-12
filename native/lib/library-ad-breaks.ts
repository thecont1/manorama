import { LIBRARY_MASONRY_COLUMNS } from './library-masonry'

export const LIBRARY_AD_FIRST_ROWS = 2
export const LIBRARY_AD_REPEAT_ROW_GAP = 10
export const LIBRARY_AD_REPEAT_TILE_THRESHOLD = 30
export const LIBRARY_AD_MAX_BREAKS = 3
export const LIBRARY_AD_DENSITY_LIMIT = 0.3
export const LIBRARY_AD_BREAK_CLEARANCE = 24
/** Conservative reserve for badge, portrait frame, copy, padding and the
 *  24px separation on both sides. The renderer measures the real node; this
 *  number exists so density can be decided before the creative decodes. */
export const LIBRARY_AD_SLOT_HEIGHT = 500

export type LibraryAdBreaksInput = {
  /** Gallery tiles in the first home grid. Pinned strips are not tiles. */
  tileCount: number
  /** Feed rows available to that grid, counting one row as one full set of
   *  columns. The caller owns the measurement because masonry rows are a
   *  packing detail; the placement contract itself is expressed in rows. */
  rowsPlaced: number
  /** Main-column content height in CSS px with every ad break excluded. */
  contentHeight: number
  columns?: number
  slotHeight?: number
}

/** In-feed break positions as counts of tiles before the break. The first
 *  break is owner-specified even in a short library: after two full rows
 *  when they exist, otherwise after the final tile. Density then decides
 *  whether the later candidates may join it — a library too short for the
 *  ratio loses those repeat slots rather than shrinking the creative. */
export const libraryAdBreaksFor = ({
  tileCount,
  rowsPlaced,
  contentHeight,
  columns = LIBRARY_MASONRY_COLUMNS,
  slotHeight = LIBRARY_AD_SLOT_HEIGHT,
}: LibraryAdBreaksInput): number[] => {
  const tiles = Math.max(0, Math.floor(Number.isFinite(tileCount) ? tileCount : 0))
  if (tiles === 0) return []
  const cols = Math.max(1, Math.floor(Number.isFinite(columns) ? columns : 1))
  const rows = Math.max(1, Math.floor(Number.isFinite(rowsPlaced) ? rowsPlaced : 1))
  const first = Math.min(tiles, LIBRARY_AD_FIRST_ROWS * cols)
  const candidates = [first]

  if (tiles > LIBRARY_AD_REPEAT_TILE_THRESHOLD) {
    for (
      let row = LIBRARY_AD_FIRST_ROWS + LIBRARY_AD_REPEAT_ROW_GAP;
      row <= rows && candidates.length < LIBRARY_AD_MAX_BREAKS;
      row += LIBRARY_AD_REPEAT_ROW_GAP
    ) {
      const after = row * cols
      // A repeat at the very end is not an in-feed break; the first slot is
      // the only one allowed to double as the short-library tail slot.
      if (after < tiles) candidates.push(after)
    }
  }

  const densityAllows = (count: number): boolean => {
    if (!(Number.isFinite(contentHeight) && contentHeight > 0)) return false
    if (!(Number.isFinite(slotHeight) && slotHeight > 0)) return false
    const adHeight = count * slotHeight
    return adHeight / (contentHeight + adHeight) <= LIBRARY_AD_DENSITY_LIMIT
  }

  const breaks = [candidates[0]!]
  for (const candidate of candidates.slice(1)) {
    if (!densityAllows(breaks.length + 1)) break
    breaks.push(candidate)
  }
  return breaks
}
