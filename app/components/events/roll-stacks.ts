export type StackIndex = ReadonlyMap<string, { key: string; rank: number; cover: boolean }>

export function indexStacks(stacks: readonly string[][] = [], covers: string[] = []): StackIndex {
  const index = new Map<string, { key: string; rank: number; cover: boolean }>()
  const pinned = new Set(covers)
  for (const stack of stacks) {
    if (stack.length > 1) stack.forEach((id, rank) => index.set(id, { key: stack[0], rank, cover: pinned.has(id) }))
  }
  return index
}

// Intersect with the wall before choosing a representative. A stack can
// straddle places or events; never pull in a frame from outside this view.
export function wallStacks(ids: readonly string[], index?: StackIndex) {
  const groups = new Map<string, string[]>()
  for (const id of ids) {
    const key = index?.get(id)?.key ?? id
    const group = groups.get(key)
    if (group) group.push(id)
    else groups.set(key, [id])
  }
  return [...groups.values()]
}

// EventClusterer.makeBurst chooses the later middle exposure. Native
// stacks arrive newest first, even when the wall is in collection order.
export function leadFrame(frames: string[], index?: StackIndex) {
  if (frames.length === 1 || !index) return frames[0]
  const cover = frames.find(id => index.get(id)?.cover)
  if (cover) return cover
  return [...frames].sort((a, b) => index.get(a)!.rank - index.get(b)!.rank)[Math.floor((frames.length - 1) / 2)]
}
