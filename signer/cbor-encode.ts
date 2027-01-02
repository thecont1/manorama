// Strict CBOR encoding — the inverse of cbor.ts, for fixture mutation.
// Definite lengths only, shortest-form integers, insertion-ordered maps.
// The encoder exists so surgical mutations can be made on decoded
// structures and re-encoded as well-formed CBOR: byte-splicing CBOR
// produces corruption, not mutations, and corruption proves nothing.

import { CborFloat, CborTag, type CborValue } from './cbor'

function invalid(message: string): never {
  throw new Error(`Cannot encode CBOR: ${message}`)
}

function head(major: number, length: number): number[] {
  const base = major << 5
  if (length < 24) return [base | length]
  if (length < 0x100) return [base | 24, length]
  if (length < 0x10000) return [base | 25, (length >> 8) & 255, length & 255]
  if (length < 0x100000000) {
    return [base | 26, (length >> 24) & 255, (length >> 16) & 255, (length >> 8) & 255, length & 255]
  }
  invalid('length beyond uint32 — no fixture needs it')
}

export function encodeCbor(value: CborValue): Uint8Array {
  const out: number[] = []
  const write = (v: CborValue): void => {
    if (typeof v === 'number') {
      if (Number.isInteger(v)) {
        if (v >= 0) out.push(...head(0, v))
        else out.push(...head(1, -1 - v))
        return
      }
      // Non-integers — fractional values, NaN, infinities — are float64.
      // The validator must reject them in integer positions, and a fixture
      // that cannot carry them cannot prove the rejection.
      const buf = new ArrayBuffer(8)
      new DataView(buf).setFloat64(0, v)
      out.push(0xfb, ...new Uint8Array(buf))
      return
    }
    // The decoder's float wrapper round-trips as float64: the distinction
    // between float and integer is exactly what the wrapper exists to
    // preserve through a decode/mutate/re-encode chain.
    if (v instanceof CborFloat) {
      const buf = new ArrayBuffer(8)
      new DataView(buf).setFloat64(0, v.value)
      out.push(0xfb, ...new Uint8Array(buf))
      return
    }
    if (typeof v === 'string') {
      const bytes = new TextEncoder().encode(v)
      out.push(...head(3, bytes.length), ...bytes)
      return
    }
    if (v instanceof Uint8Array) {
      out.push(...head(2, v.length), ...v)
      return
    }
    if (Array.isArray(v)) {
      out.push(...head(4, v.length))
      for (const item of v) write(item)
      return
    }
    if (typeof v === 'boolean') {
      out.push(v ? 0xf5 : 0xf4)
      return
    }
    if (v === null) {
      out.push(0xf6)
      return
    }
    if (v === undefined) {
      out.push(0xf7)
      return
    }
    if (typeof v === 'object') {
      if (v instanceof CborTag) invalid('tags are outside the fixture subset')
      const entries = Object.entries(v)
      out.push(...head(5, entries.length))
      for (const [key, val] of entries) {
        write(key)
        write(val)
      }
      return
    }
    invalid(`unsupported value type ${typeof v}`)
  }
  write(value)
  return Uint8Array.from(out)
}
