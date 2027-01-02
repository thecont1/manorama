// jumd description box parsing — the label layer of a JUMBF store.
// Exact-parse only: any toggle combination or trailing byte the parser
// does not consume completely is rejection, matching the posture of the
// walker beneath it.

import type { Box } from './jumbf'
import { content } from './jumbf'

export type Description = {
  type: string
  // The complete 16-byte content-type UUID — the first four bytes are the
  // ASCII kind, but the remaining twelve are part of the type identity and
  // callers validating a specific kind must compare all sixteen.
  uuid: Uint8Array
  label: string | null
  id: number | null
  hasSignature: boolean
  privateBox: Box | null
}

function invalid(message: string): never {
  throw new Error(`Invalid jumd: ${message}`)
}

export function parseDescription(store: Uint8Array, box: Box): Description {
  if (box.type !== 'jumd') invalid(`box is ${box.type}, not jumd`)
  const bytes = content(store, box)
  if (bytes.length < 17) invalid('shorter than type uuid + toggles')
  const uuid = bytes.slice(0, 16)
  const type = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3])
  const toggles = bytes[16]
  let offset = 17

  let label: string | null = null
  if (toggles & 0x02) {
    let end = offset
    while (end < bytes.length && bytes[end] !== 0) end += 1
    if (end >= bytes.length) invalid('unterminated label')
    try {
      label = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.slice(offset, end))
    } catch {
      invalid('label is not valid UTF-8')
    }
    offset = end + 1
  }

  let id: number | null = null
  if (toggles & 0x04) {
    if (offset + 4 > bytes.length) invalid('truncated id')
    id = ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0
    offset += 4
  }

  const hasSignature = (toggles & 0x08) !== 0
  if (hasSignature) {
    if (offset + 32 > bytes.length) invalid('truncated signature')
    offset += 32
  }

  // A private box, when present, is a genuine box: four-byte LBox,
  // four-byte TBox, payload — the salt boxes in a real store are framed
  // exactly so (verified against helper output: length 24, type c2sh,
  // sixteen salt bytes). It is the description's last field, so it must end
  // exactly at the description boundary: anything else is a truncated or
  // overlong framing, never a box to read leniently.
  let privateBox: Box | null = null
  if (toggles & 0x10) {
    if (offset + 8 > bytes.length) invalid('truncated private box header')
    const length =
      ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0
    if (length < 8) invalid('private box length under the header size')
    if (offset + length !== bytes.length) {
      invalid('private box does not end at the description boundary')
    }
    privateBox = {
      type: String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7]),
      // Store-absolute, like every Box the walker returns: bytes is the
      // description content slice, so the box's own origin must be added
      // back for content() in jumbf.ts to slice correctly.
      start: box.start + box.headerLength + offset,
      length,
      headerLength: 8,
      children: [],
    }
    offset = bytes.length
  }

  if (offset !== bytes.length) invalid(`${bytes.length - offset} unconsumed bytes`)
  return { type, uuid, label, id, hasSignature, privateBox }
}
