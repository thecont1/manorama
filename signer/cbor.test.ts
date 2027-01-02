import { describe, expect, test } from 'bun:test'
import { CborFloat, CborTag, decodeCbor } from './cbor'
import { encodeCbor } from './cbor-encode'

describe('strict CBOR decoding', () => {
  test('__proto__ is an own key: visible, duplicable-checked, validatable', () => {
    // {"__proto__": 1} encoded manually: map(1), text(9) __proto__, uint 1
    const bytes = Uint8Array.from([0xa1, 0x69, ...new TextEncoder().encode('__proto__'), 0x01])
    const decoded = decodeCbor(bytes) as Record<string, unknown>
    expect(Object.keys(decoded)).toEqual(['__proto__'])
    expect(decoded['__proto__']).toBe(1)

    // repeated __proto__ keys are duplicates and must throw
    const dup = Uint8Array.from([
      0xa2, 0x69, ...new TextEncoder().encode('__proto__'), 0x01,
      0x69, ...new TextEncoder().encode('__proto__'), 0x02,
    ])
    expect(() => decodeCbor(dup)).toThrow('duplicate map key')
  })

  test('non-canonical integer widths are rejection', () => {
    // uint8 encoding of 23 — must have been direct
    expect(() => decodeCbor(Uint8Array.from([0x18, 23]))).toThrow('non-canonical')
    // uint16 encoding of 255 — must have been uint8
    expect(() => decodeCbor(Uint8Array.from([0x19, 0, 255]))).toThrow('non-canonical')
    // uint32 encoding of 65535 — must have been uint16
    expect(() => decodeCbor(Uint8Array.from([0x1a, 0, 0, 0xff, 0xff]))).toThrow('non-canonical')
    // canonical forms at each width pass
    expect(decodeCbor(Uint8Array.from([0x18, 24]))).toBe(24)
    expect(decodeCbor(Uint8Array.from([0x19, 1, 0]))).toBe(256)
    expect(decodeCbor(Uint8Array.from([0x1a, 0, 1, 0, 0]))).toBe(65536)
    // lengths inside containers obey the same rule: 1-byte array with a
    // uint8 length byte is non-canonical
    expect(() => decodeCbor(Uint8Array.from([0x98, 1, 0x01]))).toThrow('non-canonical')
  })

  test('half floats decode to their numeric value inside the float wrapper', () => {
    // 0x3c00 is half-precision 1.0 — the raw payload 15360 must never appear
    const one = decodeCbor(Uint8Array.from([0xf9, 0x3c, 0x00]))
    expect(one instanceof CborFloat).toBe(true)
    expect((one as CborFloat).value).toBe(1)
    // 0xc000 is -2.0
    expect((decodeCbor(Uint8Array.from([0xf9, 0xc0, 0x00])) as CborFloat).value).toBe(-2)
    // subnormal: smallest positive is 2^-24
    expect((decodeCbor(Uint8Array.from([0xf9, 0x00, 0x01])) as CborFloat).value).toBe(2 ** -24)
  })

  test('an integer-valued float is never an integer', () => {
    // Float64 1.0 is a distinct type on the wire from integer 1 — the whole
    // point of the wrapper. If it ever decodes to a plain number again,
    // Number.isSafeInteger passes and the validator's exclusion bounds
    // accept a spelling the contract refuses.
    const decoded = decodeCbor(Uint8Array.from([0xfb, 0x3f, 0xf0, 0, 0, 0, 0, 0, 0]))
    expect(typeof decoded).not.toBe('number')
    expect(decoded instanceof CborFloat).toBe(true)
    expect((decoded as CborFloat).value).toBe(1)
    expect(Number.isSafeInteger(decoded as unknown)).toBe(false)
    // float32 and float16 agree
    expect(decodeCbor(Uint8Array.from([0xfa, 0x3f, 0x80, 0, 0])) instanceof CborFloat).toBe(true)
    // integer 1 is untouched
    expect(decodeCbor(Uint8Array.from([0x01]))).toBe(1)
  })

  test('a leading BOM is preserved as content, not stripped', () => {
    const bom = Uint8Array.from([0x67, 0xef, 0xbb, 0xbf, 0x61, 0x62, 0x63, 0x64]) // text(7) — wait, wrong length deliberately corrected below
    // text string of 4+3 bytes: EF BB BF + "abcd" is 7 bytes total
    const decoded = decodeCbor(bom)
    expect(decoded).toBe('﻿abcd')
  })

  test('encode/decode round-trip preserves strict values', () => {
    const value = { a: [1, 2, 3], b: 'x', c: new Uint8Array([0, 255]), d: -1000 }
    const decoded = decodeCbor(encodeCbor(value)) as Record<string, unknown>
    expect((decoded.a as number[])[2]).toBe(3)
    expect(decoded.d).toBe(-1000)
    expect((decoded.c as Uint8Array)[1]).toBe(255)
  })
  test('a map with an own key spelled "tag" is a map, not a tag', () => {
    // Duck-typing on the tag key misclassified this: the key is ordinary
    // string data and the value must round-trip as the map it is.
    const value = { tag: 1, other: 'x' }
    const decoded = decodeCbor(encodeCbor(value)) as Record<string, unknown>
    expect(decoded.tag).toBe(1)
    expect(decoded.other).toBe('x')
    expect(decoded instanceof CborTag).toBe(false)
  })

  test('a genuine CBOR tag decodes as a marker that is not a map', () => {
    // Tag 55799 (self-described CBOR) wrapping integer 1: c6 99 d9 d9f7 01...
    // hand-encode: major type 6 small value — tag 1 (epoch date) over int 0.
    const tagged = decodeCbor(Uint8Array.from([0xc1, 0x00]))
    expect(tagged instanceof CborTag).toBe(true)
    expect((tagged as CborTag).tag).toBe(1)
    expect((tagged as CborTag).value).toBe(0)
    // and the encoder refuses the marker rather than silently re-typing it
    expect(() => encodeCbor(tagged as never)).toThrow('tags are outside the fixture subset')
  })
  test('an integer-keyed map is rejected, not collided with its digit text', () => {
    // a1 01 02 — map(1) of int key 1 -> 2. Integer keys and the text of
    // their digits are distinct CBOR keys no JS object can hold apart.
    expect(() => decodeCbor(Uint8Array.from([0xa1, 0x01, 0x02]))).toThrow('map key is not a text string')
  })
})

