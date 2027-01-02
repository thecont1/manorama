import { describe, expect, test } from 'bun:test'
import { content, describe as describeTree, parseStore } from './jumbf'

function box(type: string, payload: number[]): number[] {
  const length = payload.length + 8
  return [
    (length >> 24) & 255, (length >> 16) & 255, (length >> 8) & 255, length & 255,
    type.charCodeAt(0), type.charCodeAt(1), type.charCodeAt(2), type.charCodeAt(3),
    ...payload,
  ]
}

function superbox(type: string, children: number[][]): number[] {
  return box(type, children.flat())
}

// jumb(jumd-payload, c2pa(c2cl, c2as(cbor-content)))
const validStore = (): Uint8Array =>
  Uint8Array.from(
    superbox('jumb', [
      box('jumd', [1, 2, 3]),
      superbox('c2pa', [box('c2cl', [9, 9]), superbox('c2as', [box('cbor', [7])])]),
    ]),
  )

describe('parseStore', () => {
  test('walks a well-formed store into its tree', () => {
    const store = validStore()
    const top = parseStore(store)
    expect(top.type).toBe('jumb')
    expect(top.children.map((c) => c.type)).toEqual(['jumd', 'c2pa'])
    const c2pa = top.children[1]
    expect(c2pa.children.map((c) => c.type)).toEqual(['c2cl', 'c2as'])
    expect(c2pa.children[1].children[0].type).toBe('cbor')
  })

  test('content returns exactly the payload bytes', () => {
    const store = validStore()
    const top = parseStore(store)
    const cbor = top.children[1].children[1].children[0]
    expect(Array.from(content(store, cbor))).toEqual([7])
  })

  test('rejects a non-jumb top-level box', () => {
    expect(() => parseStore(Uint8Array.from(box('free', [1])))).toThrow('Invalid JUMBF')
  })

  test('rejects truncation, overrun and trailing garbage', () => {
    const good = validStore()
    expect(() => parseStore(good.slice(0, good.length - 1))).toThrow('Invalid JUMBF')
    const trailed = new Uint8Array(good.length + 1)
    trailed.set(good)
    expect(() => parseStore(trailed)).toThrow('Invalid JUMBF')
    expect(() => parseStore(Uint8Array.from([0, 0, 0, 4, 106, 117, 109, 98]))).toThrow(
      'Invalid JUMBF',
    )
  })

  test('rejects a child that overruns its parent', () => {
    // c2pa superbox declares length covering less than its child's claim.
    const evil = Uint8Array.from(
      superbox('jumb', [box('jumd', [0]), superbox('c2pa', [box('c2cl', [1])])]),
    )
    // Corrupt the c2cl length upward without adding bytes.
    const copy = new Uint8Array(evil)
    // Find 'c2cl' and inflate its length field.
    for (let i = 0; i < copy.length - 4; i += 1) {
      if (copy[i] === 99 && copy[i + 1] === 50 && copy[i + 2] === 99 && copy[i + 3] === 108) {
        copy[i - 1] = 0x40
      }
    }
    expect(() => parseStore(copy)).toThrow('Invalid JUMBF')
  })

  test('describe renders the tree for inspection output', () => {
    const text = describeTree(parseStore(validStore()))
    expect(text).toContain('jumb')
    expect(text).toContain('c2pa')
    expect(text).toContain('c2cl')
  })
})
