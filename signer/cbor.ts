// Strict CBOR (RFC 8949) decoding for the signing service's full-parse
// obligations.
//
// The service may not trust anything it cannot parse completely, so this
// decoder is total: definite and indefinite lengths are both decoded, but
// truncation, trailing bytes, overlong integers, nested-depth bombs and
// duplicate map keys are all rejection. It returns plain JavaScript values
// with byte strings as Uint8Array — never interpreted, never lossy.
//
// Deliberate limits: no tags (they are flagged so the caller can reject
// them), no shared references, no half-precision float decoding beyond
// bit fidelity. C2PA claims and assertions use a small, well-formed subset;
// anything outside it is exactly what the validator exists to refuse.

export type CborValue =
  | number
  | bigint
  | string
  | Uint8Array
  | CborValue[]
  | { [key: string]: CborValue }
  | { tag: number; value: CborValue }
  | boolean
  | null
  | undefined

function invalid(message: string): never {
  throw new Error(`Invalid CBOR: ${message}`)
}

const MAX_DEPTH = 32
const MAX_ITEMS = 4096

export function decodeCbor(input: Uint8Array): CborValue {
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength)
  let items = 0

  const readLength = (offset: number, info: number): { length: number; next: number } => {
    if (info < 24) return { length: info, next: offset }
    if (info === 24) {
      if (offset + 1 > input.length) invalid('truncated uint8 length')
      return { length: input[offset], next: offset + 1 }
    }
    if (info === 25) {
      if (offset + 2 > input.length) invalid('truncated uint16 length')
      return { length: view.getUint16(offset), next: offset + 2 }
    }
    if (info === 26) {
      if (offset + 4 > input.length) invalid('truncated uint32 length')
      return { length: view.getUint32(offset), next: offset + 4 }
    }
    if (info === 27) {
      if (offset + 8 > input.length) invalid('truncated uint64 length')
      const big = view.getBigUint64(offset)
      if (big > BigInt(Number.MAX_SAFE_INTEGER)) invalid('length beyond safe integer')
      return { length: Number(big), next: offset + 8 }
    }
    invalid(`reserved additional information ${info}`)
  }

  const read = (offset: number, depth: number): { value: CborValue; next: number } => {
    if (depth > MAX_DEPTH) invalid('nesting too deep')
    if ((items += 1) > MAX_ITEMS) invalid('too many items')
    if (offset >= input.length) invalid('truncated item header')
    const initial = input[offset]
    const major = initial >> 5
    const info = initial & 31
    const body = offset + 1

    switch (major) {
      case 0:
      case 1: {
        const { length, next } = readLength(body, info)
        return { value: major === 0 ? length : -1 - length, next }
      }
      case 2:
      case 3: {
        if (info === 31) {
          // Indefinite-length: concatenate chunks of the same type.
          const chunks: (string | Uint8Array)[] = []
          let cursor = body
          while (true) {
            if (cursor >= input.length) invalid('unterminated indefinite length')
            if (input[cursor] === 0xff) {
              cursor += 1
              break
            }
            const chunkInitial = input[cursor]
            if (chunkInitial >> 5 !== major || (chunkInitial & 31) === 31) {
              invalid('indefinite-length chunk type mismatch')
            }
            const piece = read(cursor, depth + 1)
            chunks.push(piece.value as string | Uint8Array)
            cursor = piece.next
          }
          if (major === 3) return { value: (chunks as string[]).join(''), next: cursor }
          const total = (chunks as Uint8Array[]).reduce((sum, c) => sum + c.length, 0)
          const joined = new Uint8Array(total)
          let at = 0
          for (const c of chunks as Uint8Array[]) {
            joined.set(c, at)
            at += c.length
          }
          return { value: joined, next: cursor }
        }
        const { length, next } = readLength(body, info)
        if (next + length > input.length) invalid('truncated string content')
        const slice = input.slice(next, next + length)
        if (major === 2) return { value: slice, next: next + length }
        return { value: new TextDecoder('utf-8', { fatal: true }).decode(slice), next: next + length }
      }
      case 4: {
        const out: CborValue[] = []
        if (info === 31) {
          let cursor = body
          while (true) {
            if (cursor >= input.length) invalid('unterminated indefinite array')
            if (input[cursor] === 0xff) return { value: out, next: cursor + 1 }
            const item = read(cursor, depth + 1)
            out.push(item.value)
            cursor = item.next
          }
        }
        const { length, next } = readLength(body, info)
        let cursor = next
        for (let i = 0; i < length; i += 1) {
          const item = read(cursor, depth + 1)
          out.push(item.value)
          cursor = item.next
        }
        return { value: out, next: cursor }
      }
      case 5: {
        const out: { [key: string]: CborValue } = {}
        const fill = (count: number, cursor: number): number => {
          for (let i = 0; i < count; i += 1) {
            const key = read(cursor, depth + 1)
            if (typeof key.value !== 'string' && typeof key.value !== 'number') {
              invalid('map key is not a string or integer')
            }
            const name = String(key.value)
            if (Object.prototype.hasOwnProperty.call(out, name)) invalid(`duplicate map key ${name}`)
            const val = read(key.next, depth + 1)
            out[name] = val.value
            cursor = val.next
          }
          return cursor
        }
        if (info === 31) {
          let cursor = body
          while (true) {
            if (cursor >= input.length) invalid('unterminated indefinite map')
            if (input[cursor] === 0xff) return { value: out, next: cursor + 1 }
            cursor = fill(1, cursor)
          }
        }
        const { length, next } = readLength(body, info)
        return { value: out, next: fill(length, next) }
      }
      case 6: {
        const { length: tag, next } = readLength(body, info)
        const inner = read(next, depth + 1)
        return { value: { tag, value: inner.value }, next: inner.next }
      }
      case 7: {
        if (info === 20) return { value: false, next: body }
        if (info === 21) return { value: true, next: body }
        if (info === 22) return { value: null, next: body }
        if (info === 23) return { value: undefined, next: body }
        if (info === 25) {
          if (body + 2 > input.length) invalid('truncated half float')
          return { value: view.getUint16(body), next: body + 2 } // bit-faithful, undecoded
        }
        if (info === 26) {
          if (body + 4 > input.length) invalid('truncated float')
          return { value: view.getFloat32(body), next: body + 4 }
        }
        if (info === 27) {
          if (body + 8 > input.length) invalid('truncated double')
          return { value: view.getFloat64(body), next: body + 8 }
        }
        invalid(`simple or float additional information ${info}`)
      }
    }
    invalid('unreachable')
  }

  const result = read(0, 0)
  if (result.next !== input.length) invalid('trailing bytes after the top-level item')
  return result.value
}
