import { describe, expect, test } from 'bun:test'
import { parseSigningEnvelope } from './contract'
import { buildSigningEnvelope } from './envelope'

function bytes(length: number, start = 0): Uint8Array {
  return Uint8Array.from({ length }, (_, index) => (start + index) % 251)
}

function lengthPrefixed(payload: Uint8Array): Uint8Array {
  const framed = new Uint8Array(payload.length + 2)
  framed[0] = payload.length >> 8
  framed[1] = payload.length & 255
  framed.set(payload, 2)
  return framed
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

function fixture(options: {
  assertionCount?: 4 | 5
  claim?: Uint8Array
  assertions?: Uint8Array[]
  challenge?: Uint8Array
  certificateSha256?: Uint8Array
} = {}): Uint8Array {
  const assertionCount = options.assertionCount ?? 4
  const claim = options.claim ?? bytes(17, 3)
  const assertions = options.assertions ?? Array.from({ length: assertionCount }, (_, index) => bytes(9 + index, 20 + index))
  const challenge = options.challenge ?? bytes(32, 90)
  const certificateSha256 = options.certificateSha256 ?? bytes(32, 140)
  return concat([
    Uint8Array.from([77, 67, 83, 49]),
    challenge,
    certificateSha256,
    Uint8Array.from([assertionCount]),
    lengthPrefixed(claim),
    ...assertions.map(lengthPrefixed),
  ])
}

function expectInvalid(input: Uint8Array) {
  expect(() => parseSigningEnvelope(input)).toThrow('Invalid signing envelope')
}

describe('parseSigningEnvelope', () => {
  test('parses four assertion boxes with exact fields', () => {
    const wire = fixture()
    const parsed = parseSigningEnvelope(wire)
    expect(parsed.policy).toBe('share-minimal-v1')
    expect(Array.from(parsed.challenge)).toEqual(Array.from(bytes(32, 90)))
    expect(Array.from(parsed.certificateSha256)).toEqual(Array.from(bytes(32, 140)))
    expect(Array.from(parsed.claim)).toEqual(Array.from(bytes(17, 3)))
    expect(parsed.assertions).toHaveLength(4)
    expect(Array.from(parsed.assertions[0])).toEqual(Array.from(bytes(9, 20)))
    expect(Array.from(parsed.assertions[3])).toEqual(Array.from(bytes(12, 23)))
  })

  test('parses five assertion boxes', () => {
    const parsed = parseSigningEnvelope(fixture({ assertionCount: 5 }))
    expect(parsed.assertions).toHaveLength(5)
    expect(Array.from(parsed.assertions[4])).toEqual(Array.from(bytes(13, 24)))
  })

  test('accepts exactly 4096 combined payload bytes', () => {
    const wire = fixture({ claim: bytes(4092), assertions: [bytes(1), bytes(1), bytes(1), bytes(1)] })
    const parsed = parseSigningEnvelope(wire)
    expect(parsed.claim.length + parsed.assertions.reduce((sum, item) => sum + item.length, 0)).toBe(4096)
  })

  test('rejects 4097 combined payload bytes', () => {
    expectInvalid(fixture({ claim: bytes(4093), assertions: [bytes(1), bytes(1), bytes(1), bytes(1)] }))
  })

  test('copies a subarray before parsing and ignores later input mutation', () => {
    const wire = fixture()
    const backing = new Uint8Array(wire.length + 20)
    backing.set(wire, 10)
    const input = backing.subarray(10, 10 + wire.length)
    const before = parseSigningEnvelope(input)
    const challenge = Array.from(before.challenge)
    backing.fill(0)
    expect(Array.from(before.challenge)).toEqual(challenge)
    expect(Array.from(before.claim)).toEqual(Array.from(bytes(17, 3)))
  })

  test('rejects a zero-length claim', () => {
    expectInvalid(fixture({ claim: new Uint8Array() }))
  })

  test('rejects a zero-length assertion', () => {
    expectInvalid(fixture({ assertions: [bytes(3), new Uint8Array(), bytes(3), bytes(3)] }))
  })

  test('rejects truncation at every offset', () => {
    const wire = fixture()
    for (let end = 0; end < wire.length; end += 1) {
      expectInvalid(wire.slice(0, end))
    }
  })

  test('rejects bad magic and version', () => {
    for (const replacement of [0, 77 + 1, 50]) {
      const wire = fixture()
      wire[0] = replacement
      expectInvalid(wire)
    }
    const wrongVersion = fixture()
    wrongVersion[3] = 50
    expectInvalid(wrongVersion)
  })

  test('rejects unknown assertion counts', () => {
    for (const count of [0, 3, 6, 255]) {
      const wire = fixture()
      wire[68] = count
      expectInvalid(wire)
    }
  })

  test('rejects trailing bytes', () => {
    expectInvalid(concat([fixture(), Uint8Array.from([0])]))
  })

  test('rejects input above the overall wire cap before parsing', () => {
    const input = new Uint8Array(69 + 12 + 4096 + 1)
    input.set([77, 67, 83, 49], 0)
    input[68] = 5
    expectInvalid(input)
  })
})

describe('buildSigningEnvelope round-trip', () => {
  test('parses back to identical parts for four and five assertions', () => {
    for (const count of [4, 5] as const) {
      const parsed = parseSigningEnvelope(fixture({ assertionCount: count }))
      const rebuilt = buildSigningEnvelope(parsed)
      expect(Array.from(rebuilt)).toEqual(Array.from(fixture({ assertionCount: count })))
      const reparsed = parseSigningEnvelope(rebuilt)
      expect(Array.from(reparsed.claim)).toEqual(Array.from(parsed.claim))
      expect(reparsed.assertions.map((a) => Array.from(a))).toEqual(
        parsed.assertions.map((a) => Array.from(a)),
      )
    }
  })

  test('refuses out-of-shape parts rather than emitting them', () => {
    const parsed = parseSigningEnvelope(fixture())
    expect(() =>
      buildSigningEnvelope({ ...parsed, challenge: bytes(31, 1) }),
    ).toThrow('Invalid signing envelope')
    expect(() =>
      buildSigningEnvelope({ ...parsed, assertions: parsed.assertions.slice(0, 2) }),
    ).toThrow('Invalid signing envelope')
    expect(() => buildSigningEnvelope({ ...parsed, claim: new Uint8Array(0) })).toThrow(
      'Invalid signing envelope',
    )
  })
})
