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
// them), no shared references. C2PA claims and assertions use a small,
// well-formed subset; anything outside it is exactly what the validator
// exists to refuse.

export type CborValue =
  | number
  | bigint
  | string
  | Uint8Array
  | CborValue[]
  | { [key: string]: CborValue }
  | CborTag
  | CborFloat
  | boolean
  | null
  | undefined

function invalid(message: string): never {
  throw new Error(`Invalid CBOR: ${message}`)
}

const MAX_DEPTH = 32
const MAX_ITEMS = 4096

// Tags decode into a dedicated class, never a plain object: a CBOR map may
// legitimately carry an own key spelled "tag", and duck-typing on that key
// misclassifies the map. instanceof cannot be impersonated by decoded data.
export class CborTag {
  constructor(
    readonly tag: number,
    readonly value: CborValue,
  ) {}
}

// Floats decode into a dedicated class for the same reason tags do: CBOR
// major type 7 floats are a distinct type from integers on the wire, and a
// plain JavaScript number cannot carry that distinction — float64 1.0 and
// integer 1 are the same number. A validator pinning integer-typed fields
// must refuse the float spelling, and the refusal is structural here:
// instanceof cannot be impersonated by decoded data, and the wrapper is
// not a number, so Number.isSafeInteger already fails on it.
export class CborFloat {
  constructor(readonly value: number) {}
}

export function decodeCbor(input: Uint8Array): CborValue {
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength)
  let items = 0

  // Shortest-form only. This is a stricter contract than CBOR
  // well-formedness, deliberately: multiple parsers handle these bytes
  // (the SDK, this validator, the verification engine), and non-canonical
  // widths are the classic parser-differential surface. The helper's own
  // output is shortest-form, so nothing the service should sign is refused.
  const readLength = (offset: number, info: number): { length: number; next: number } => {
    if (info < 24) return { length: info, next: offset }
    if (info === 24) {
      if (offset + 1 > input.length) invalid('truncated uint8 length')
      const value = input[offset]
      if (value < 24) invalid('non-canonical width: uint8 for a value below 24')
      return { length: value, next: offset + 1 }
    }
    if (info === 25) {
      if (offset + 2 > input.length) invalid('truncated uint16 length')
      const value = view.getUint16(offset)
      if (value < 0x100) invalid('non-canonical width: uint16 for a value below 256')
      return { length: value, next: offset + 2 }
    }
    if (info === 26) {
      if (offset + 4 > input.length) invalid('truncated uint32 length')
      const value = view.getUint32(offset)
      if (value < 0x10000) invalid('non-canonical width: uint32 for a value below 65536')
      return { length: value, next: offset + 4 }
    }
    if (info === 27) {
      if (offset + 8 > input.length) invalid('truncated uint64 length')
      const big = view.getBigUint64(offset)
      if (big < 0x100000000n) invalid('non-canonical width: uint64 for a value below 2^32')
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
        return { value: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(slice), next: next + length }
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
        // No inherited prototype: __proto__ must be storable as an own key
        // so the duplicate-key check and Object.keys validation can see it.
        const out: { [key: string]: CborValue } = Object.create(null)
        const fill = (count: number, cursor: number): number => {
          for (let i = 0; i < count; i += 1) {
            const key = read(cursor, depth + 1)
            // Text keys only. An integer key and the text of its digits are
            // distinct CBOR keys that one JS object cannot hold apart — the
            // collision would be a silent merge or a false duplicate, and
            // nothing in the signed subset is integer-keyed.
            if (typeof key.value !== 'string') {
              invalid('map key is not a text string')
            }
            const name = key.value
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
        return { value: new CborTag(tag, inner.value), next: inner.next }
      }
      case 7: {
        if (info === 20) return { value: false, next: body }
        if (info === 21) return { value: true, next: body }
        if (info === 22) return { value: null, next: body }
        if (info === 23) return { value: undefined, next: body }
        if (info === 25) {
          // Decoded to its numeric value — never exposed as the raw 16-bit
          // payload, which would read as an ordinary integer and re-encode
          // as one. Integer-valued floats are still outside the mutation
          // subset; cbor-encode.ts says so where it refuses them.
          if (body + 2 > input.length) invalid('truncated half float')
          const bits = view.getUint16(body)
          const sign = bits & 0x8000 ? -1 : 1
          const exponent = (bits >> 10) & 0x1f
          const fraction = bits & 0x3ff
          const value =
            exponent === 0
              ? sign * fraction * 2 ** -24
              : exponent === 31
                ? fraction === 0
                  ? sign * Infinity
                  : NaN
                : sign * (1 + fraction / 1024) * 2 ** (exponent - 15)
          return { value: new CborFloat(value), next: body + 2 }
        }
        if (info === 26) {
          if (body + 4 > input.length) invalid('truncated float')
          return { value: new CborFloat(view.getFloat32(body)), next: body + 4 }
        }
        if (info === 27) {
          if (body + 8 > input.length) invalid('truncated double')
          return { value: new CborFloat(view.getFloat64(body)), next: body + 8 }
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
