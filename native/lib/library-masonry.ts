/**
 * Phone Library masonry placement.
 *
 * The feed stays in DOM order; placement only chooses which fixed-width
 * column each already-ordered tile occupies. CSS multi-column layout would
 * fill downward and scramble newest-first reading order, so the grid writes
 * explicit row/column positions instead. Heights arrive already measured in
 * CSS px; the grid's rows are LIBRARY_MASONRY_ROW_UNIT px each and each
 * tile's vertical gap rides inside its span.
 */

export const LIBRARY_MASONRY_ROW_UNIT = 4
export const LIBRARY_PHONE_GRID_MAX_WIDTH = 560
export const LIBRARY_MASONRY_COLUMNS = 3
export const LIBRARY_MASONRY_GAP = 2
export const LIBRARY_PANORAMA_ASPECT = 2.2

export type LibraryMasonryInput = {
  /** Total tile height in CSS px, including whatever chrome the card shows. */
  height: number
  /** Cover width / height. At or past LIBRARY_PANORAMA_ASPECT the tile spans
   *  every column; below it the tile takes one column no matter how short. */
  aspect?: number
  /** Non-photo feed breaks occupy the same full-width lane a panorama does,
   *  without pretending to have a photographic aspect ratio. */
  fullSpan?: boolean
}

export type LibraryMasonryPlacement = {
  /** 1-based grid column. A spanning tile always reports column 1. */
  column: number
  /** Number of grid columns occupied. */
  columnSpan: number
  /** 1-based grid row line where the tile starts. */
  rowStart: number
  /** Height in LIBRARY_MASONRY_ROW_UNIT rows, including the following gap. */
  span: number
}

const usableHeight = (height: number): number =>
  Number.isFinite(height) && height > 0 ? height : 1

/**
 * Places each tile in the column whose next free grid line is smallest.
 * Panoramas are the one break in that rule: a tile at or past the panorama
 * threshold spans every column and waits for the tallest column's bottom,
 * because a 2.2:1-or-wider cover would otherwise become a sliver. Gaps the
 * span leaves above it are deliberate — they cost less than cropping or
 * stretching the photograph.
 */
export function placeLibraryMasonry(
  tiles: readonly LibraryMasonryInput[],
  columns: number = LIBRARY_MASONRY_COLUMNS,
  gap: number = LIBRARY_MASONRY_GAP,
): LibraryMasonryPlacement[] {
  const cols = Math.max(1, Math.floor(Number.isFinite(columns) ? columns : 1))
  const unitGap = Number.isFinite(gap) && gap >= 0 ? gap : 0
  const nextRow = new Array<number>(cols).fill(1)
  return tiles.map((tile) => {
    const span = Math.max(1, Math.ceil((usableHeight(tile.height) + unitGap) / LIBRARY_MASONRY_ROW_UNIT))
    const panoramic = tile.fullSpan === true || (cols > 1 && Number.isFinite(tile.aspect) && tile.aspect! >= LIBRARY_PANORAMA_ASPECT)
    if (panoramic) {
      const rowStart = Math.max(...nextRow)
      const placement = { column: 1, columnSpan: cols, rowStart, span }
      nextRow.fill(rowStart + span)
      return placement
    }
    let column = 0
    for (let candidate = 1; candidate < cols; candidate += 1) {
      if (nextRow[candidate]! < nextRow[column]!) column = candidate
    }
    const placement = { column: column + 1, columnSpan: 1, rowStart: nextRow[column]!, span }
    nextRow[column] += span
    return placement
  })
}
