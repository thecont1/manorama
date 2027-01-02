import { describe, expect, test } from 'bun:test'
import { parseDescription } from './jumd'
import { content } from './jumbf'
import type { Box } from './jumbf'

function jumdBox(payload: number[]): { store: Uint8Array; box: Box } {
  const length = payload.length + 8
  const bytes = [
    (length >> 24) & 255, (length >> 16) & 255, (length >> 8) & 255, length & 255,
    0x6a, 0x75, 0x6d, 0x64,
    ...payload,
  ]
  return {
    store: Uint8Array.from(bytes),
    box: { type: 'jumd', start: 0, length, headerLength: 8, children: [] },
  }
}

// type 'c2pa' as ascii-padded uuid, toggles 0x02 (label present), label 'c2pa\0'
const simple = (): { store: Uint8Array; box: Box } =>
  jumdBox([
    0x63, 0x32, 0x70, 0x61, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    0x02,
    0x63, 0x32, 0x70, 0x61, 0,
  ])

describe('parseDescription', () => {
  test('reads type and label exactly', () => {
    const { store, box } = simple()
    const desc = parseDescription(store, box)
    expect(desc.type).toBe('c2pa')
    expect(desc.label).toBe('c2pa')
    expect(desc.id).toBeNull()
    expect(desc.privateBox).toBeNull()
  })

  test('reads id and private box when the toggles say so', () => {
    const base = [
      0x63, 0x32, 0x70, 0x61, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
      0x02 | 0x04 | 0x10,
      0x6c, 0x61, 0x62, 0, // 'lab\0'
      0, 0, 0, 7, // id 7
      // the private field is a real box — LBox 13, TBox c2sh, 5 salt bytes,
      // the framing real stores carry (verified against helper output)
      0, 0, 0, 13, 0x63, 0x32, 0x73, 0x68, 1, 2, 3, 4, 5,
    ]
    const { store, box } = jumdBox(base)
    const desc = parseDescription(store, box)
    expect(desc.label).toBe('lab')
    expect(desc.id).toBe(7)
    expect(desc.privateBox?.type).toBe('c2sh')
    expect(desc.privateBox?.length).toBe(13)
    // content() slices past the box header: exactly the salt bytes
    expect(Array.from(content(store, desc.privateBox!))).toEqual([1, 2, 3, 4, 5])
  })

  test('a truncated private box header is rejected', () => {
    const base = [
      0x63, 0x32, 0x70, 0x61, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
      0x02 | 0x10,
      0x6c, 0x61, 0x62, 0,
      0, 0, 0, // three bytes of a header that needs eight
    ]
    const { store, box } = jumdBox(base)
    expect(() => parseDescription(store, box)).toThrow('truncated private box header')
  })

  test('a private box that does not end at the description boundary is rejected', () => {
    const base = [
      0x63, 0x32, 0x70, 0x61, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
      0x02 | 0x10,
      0x6c, 0x61, 0x62, 0,
      // LBox claims 9 but the description ends one byte later than that —
      // misaligned framing is never a box to read leniently
      0, 0, 0, 9, 0x63, 0x32, 0x73, 0x68, 1, 99,
    ]
    const { store, box } = jumdBox(base)
    expect(() => parseDescription(store, box)).toThrow('does not end at the description boundary')
  })

  test('rejects a label that is not valid UTF-8', () => {
    // 0xff 0xfe is not decodable UTF-8 — lenient decoding would silently
    // produce replacement characters and a label that never was.
    const base = [
      0x63, 0x32, 0x70, 0x61, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
      0x02,
      0xff, 0xfe, 0,
    ]
    const { store, box } = jumdBox(base)
    expect(() => parseDescription(store, box)).toThrow('Invalid jumd')
  })

  test('rejects trailing bytes and truncated forms', () => {
    const good = simple()
    const grown = new Uint8Array(good.store.length + 1)
    grown.set(good.store)
    const stretchedBox = { ...good.box, length: good.box.length + 1 }
    expect(() => parseDescription(grown, stretchedBox)).toThrow('Invalid jumd')
    const truncated = { ...good.box, length: good.box.length - 2 }
    expect(() => parseDescription(good.store, truncated)).toThrow('Invalid jumd')
  })

  test('rejects an unterminated label', () => {
    const { box } = simple()
    // Header + type + toggles, but no NUL terminator anywhere.
    const payload = [
      0x63, 0x32, 0x70, 0x61, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
      0x02,
      0x61, 0x61,
    ]
    const bad = jumdBox(payload)
    expect(() => parseDescription(bad.store, bad.box)).toThrow('Invalid jumd')
    expect(box.type).toBe('jumd')
  })
})
