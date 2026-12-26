/** Platform-free Reorder session. Media ids stay stable; orderKeys are the
 * provider identities persisted by the Worker (ref ?? filename ?? id). */
export type ReorderItem = {
  id: string
  orderKey: string
  width: number
  height: number
}

export type ReorderState<I extends ReorderItem> = {
  items: I[]
  savedKeys: string[]
  heldId: string | null
}

export const createReorderSession = <I extends ReorderItem>(items: readonly I[]): ReorderState<I> => ({
  items: [...items],
  savedKeys: items.map((item) => item.orderKey),
  heldId: null,
})

export const reorderIsDirty = <I extends ReorderItem>(state: ReorderState<I>): boolean =>
  state.items.length !== state.savedKeys.length || state.items.some((item, index) => item.orderKey !== state.savedKeys[index])

export const moveItem = <I extends ReorderItem>(state: ReorderState<I>, from: number, to: number): ReorderState<I> => {
  if (from === to || from < 0 || to < 0 || from >= state.items.length || to >= state.items.length) return state
  const items = [...state.items]
  const [moved] = items.splice(from, 1)
  if (!moved) return state
  items.splice(to, 0, moved)
  return { ...state, items }
}

export const pickUpItem = <I extends ReorderItem>(state: ReorderState<I>, id: string): ReorderState<I> =>
  state.items.some((item) => item.id === id) ? { ...state, heldId: id } : state

export const putDownItem = <I extends ReorderItem>(state: ReorderState<I>, targetId: string): ReorderState<I> => {
  if (!state.heldId) return state
  if (state.heldId === targetId) return { ...state, heldId: null }
  const from = state.items.findIndex((item) => item.id === state.heldId)
  const to = state.items.findIndex((item) => item.id === targetId)
  if (from < 0 || to < 0) return state
  return { ...moveItem(state, from, to), heldId: null }
}

export const moveHeldItem = <I extends ReorderItem>(state: ReorderState<I>, to: number): ReorderState<I> => {
  if (!state.heldId) return state
  const from = state.items.findIndex((item) => item.id === state.heldId)
  const bounded = Math.max(0, Math.min(state.items.length - 1, to))
  return moveItem(state, from, bounded)
}

/** The target index a vertical arrow should land on in the matrix: the
 *  cell in the row above/below whose horizontal position is closest to
 *  the current cell's. Rows are cells sharing a top edge; unknown rows
 *  keep the current index. */
export const rowStepIndex = (
  cells: readonly { top: number; left: number }[],
  current: number,
  direction: -1 | 1,
): number => {
  const here = cells[current]
  if (!here) return current
  const tops = [...new Set(cells.map((cell) => cell.top))].sort((a, b) => a - b)
  const rowIndex = tops.findIndex((top) => Math.abs(top - here.top) < 1)
  if (rowIndex < 0) return current
  const targetRow = rowIndex + direction
  if (targetRow < 0 || targetRow >= tops.length) return current
  let best = current
  let bestDistance = Infinity
  cells.forEach((cell, index) => {
    if (Math.abs(cell.top - tops[targetRow]) >= 1) return
    const distance = Math.abs(cell.left - here.left)
    if (distance < bestDistance) {
      bestDistance = distance
      best = index
    }
  })
  return best
}

/** The matrix cell a pointer is over — a point-in-rect hit test for drag
 *  reordering. Returns -1 between cells or beyond the matrix, so a drop
 *  over nothing keeps the last position the draft already moved to. */
export const pointerTargetIndex = (
  cells: readonly { top: number; left: number; right: number; bottom: number }[],
  x: number,
  y: number,
): number => cells.findIndex((cell) => x >= cell.left && x < cell.right && y >= cell.top && y < cell.bottom)

export const discardReorder = <I extends ReorderItem>(state: ReorderState<I>): ReorderState<I> => {
  const byKey = new Map(state.items.map((item) => [item.orderKey, item]))
  const seen = new Set<string>()
  const items: I[] = []
  for (const key of state.savedKeys) {
    const item = byKey.get(key)
    if (item && !seen.has(key)) {
      items.push(item)
      seen.add(key)
    }
  }
  for (const item of state.items) if (!seen.has(item.orderKey)) items.push(item)
  return { ...state, items, heldId: null }
}
