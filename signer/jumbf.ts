// Minimal ISO BMFF/JUMBF box walker for c2pa manifest stores.
//
// The signing service must parse the claim and assertion boxes completely;
// that parsing begins with the box structure itself. This walker is total —
// it rejects truncated, overlapping or trailing-garbage input rather than
// tolerating it — and deliberately understands nothing about the contents
// of any box. Box content interpretation is the semantic layer's job.

export type Box = {
  type: string
  start: number
  length: number
  headerLength: number
  children: Box[]
}

function invalid(message: string): never {
  throw new Error(`Invalid JUMBF structure: ${message}`)
}

function typeAt(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset],
    bytes[offset + 1],
    bytes[offset + 2],
    bytes[offset + 3],
  )
}

function lengthAt(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>>
    0
  )
}

// Superbox types whose payload is directly a sequence of child boxes.
// Everything else is treated as opaque content — this walker does not
// guess at content structure it has not been told about.
const SUPERBOX_TYPES = new Set(['jumb', 'c2pa', 'c2as'])

function parseBox(bytes: Uint8Array, start: number, end: number): Box {
  if (start + 8 > end) invalid(`truncated box header at ${start}`)
  const length = lengthAt(bytes, start)
  // Length 1 (extended) and 0 (to-end-of-file) forms are legal ISO BMFF
  // but never appear in c2pa stores; admitting them widens the parser
  // for no benefit, the same posture as the DER converter.
  if (length < 8) invalid(`unsupported or degenerate length ${length} at ${start}`)
  if (start + length > end) invalid(`box at ${start} overruns its parent`)
  const type = typeAt(bytes, start + 4)
  const headerLength = 8
  const children: Box[] = []
  if (SUPERBOX_TYPES.has(type)) {
    let child = start + headerLength
    // A jumb superbox begins with its jumd description box; a c2pa store's
    // children follow directly. Both are plain box sequences — the walker
    // treats them uniformly.
    const boxEnd = start + length
    while (child < boxEnd) {
      const parsed = parseBox(bytes, child, boxEnd)
      children.push(parsed)
      child += parsed.length
    }
    if (child !== boxEnd) invalid(`children do not exactly fill ${type} at ${start}`)
  }
  return { type, start, length, headerLength, children }
}

export function parseStore(bytes: Uint8Array): Box {
  if (bytes.length < 8) invalid('input shorter than one box header')
  const top = parseBox(bytes, 0, bytes.length)
  if (top.start + top.length !== bytes.length) invalid('trailing bytes after the top-level box')
  if (top.type !== 'jumb') invalid(`top-level box is ${top.type}, not jumb`)
  return top
}

export function describe(box: Box, indent = 0): string {
  const lines = [`${'  '.repeat(indent)}${box.type} len=${box.length}`]
  for (const child of box.children) lines.push(describe(child, indent + 1))
  return lines.join('\n')
}

// The content bytes of a box, for the semantic layer to interpret.
export function content(store: Uint8Array, box: Box): Uint8Array {
  return store.slice(box.start + box.headerLength, box.start + box.length)
}
