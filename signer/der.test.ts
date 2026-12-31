import { describe, expect, test } from 'bun:test'
import { createSign, createVerify, generateKeyPairSync } from 'node:crypto'
import { derToFixed, fixedToDer } from './der'

// Build a DER signature from raw r/s byte arrays, correctly minimal.
function derEncode(r: number[], s: number[]): Uint8Array {
  const integer = (bytes: number[]): number[] => {
    let content = [...bytes]
    if (content[0] & 0x80) content = [0, ...content]
    return [0x02, content.length, ...content]
  }
  const body = [...integer(r), ...integer(s)]
  return Uint8Array.from([0x30, body.length, ...body])
}

const full = (seed: number): number[] =>
  Array.from({ length: 32 }, (_, i) => (seed + i * 7) % 251)

describe('derToFixed', () => {
  test('converts full-width integers without padding', () => {
    const r = full(10)
    const s = full(90)
    const out = derToFixed(derEncode(r, s))
    expect(out.length).toBe(64)
    expect(Array.from(out.slice(0, 32))).toEqual(r)
    expect(Array.from(out.slice(32))).toEqual(s)
  })

  test('left-pads short integers — the small-signature case', () => {
    // r and s each a single byte: the shortest legal ECDSA encoding.
    const out = derToFixed(derEncode([5], [7]))
    expect(out[31]).toBe(5)
    expect(out[63]).toBe(7)
    expect(out.slice(0, 31).every((b) => b === 0)).toBe(true)
    expect(out.slice(32, 63).every((b) => b === 0)).toBe(true)
  })

  test('strips the sign-protection zero from high-bit integers', () => {
    // High bit set: DER prepends 0x00, which must not survive conversion.
    const r = [0x80, ...full(3).slice(1)]
    const s = [0xff, ...full(40).slice(1)]
    const out = derToFixed(derEncode(r, s))
    expect(Array.from(out.slice(0, 32))).toEqual(r)
    expect(Array.from(out.slice(32))).toEqual(s)
  })

  test('handles a high-bit integer that is also short', () => {
    const out = derToFixed(derEncode([0x9c], [0x01]))
    expect(out[31]).toBe(0x9c)
    expect(out[63]).toBe(0x01)
  })

  test('round-trips through fixedToDer', () => {
    const fixed = new Uint8Array(64)
    fixed[31] = 9
    fixed[32] = 0x80
    fixed[63] = 33
    expect(Array.from(derToFixed(fixedToDer(fixed)))).toEqual(Array.from(fixed))
  })

  test('rejects trailing garbage', () => {
    const good = derEncode([1], [1])
    const trailed = new Uint8Array(good.length + 1)
    trailed.set(good)
    expect(() => derToFixed(trailed)).toThrow('Invalid DER signature')
  })

  test('rejects non-minimal integers with redundant leading zeros', () => {
    // Hand-build: r = 0x00 0x05 — leading zero where no high bit needs it.
    const body = [0x02, 2, 0, 5, 0x02, 1, 1]
    expect(() => derToFixed(Uint8Array.from([0x30, body.length, ...body]))).toThrow(
      'Invalid DER signature',
    )
  })

  test('rejects an integer wider than the curve', () => {
    // 33 content bytes with no sign-padding justification.
    const wide = Array.from({ length: 33 }, () => 0x11)
    const body = [0x02, 33, ...wide, 0x02, 1, 1]
    expect(() => derToFixed(Uint8Array.from([0x30, body.length, ...body]))).toThrow(
      'Invalid DER signature',
    )
  })

  test('rejects long-form lengths', () => {
    // 0x81 long-form length marker on the sequence.
    const body = [0x02, 1, 1, 0x02, 1, 1]
    const der = Uint8Array.from([0x30, 0x81, body.length, ...body])
    expect(() => derToFixed(der)).toThrow('Invalid DER signature')
  })

  test('matches real P-256 signatures across hundreds of random messages', () => {
    // Differential proof against the platform: node emits the same signature
    // in both encodings. Hundreds of iterations make short-integer and
    // high-bit-integer cases statistically certain — roughly a quarter of
    // random signatures have at least one of the two integers short a byte.
    // ECDSA signing is randomised, so a same-message pair of signatures
    // proves nothing. The real differential test: sign once in DER, convert,
    // and verify the converted fixed-length signature cryptographically.
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    let sawShortOrPaddedInteger = 0
    for (let i = 0; i < 400; i += 1) {
      const message = new Uint8Array([i & 255, (i * 37) & 255, 0x5a])
      const signer = createSign('sha256')
      signer.update(message)
      const der = new Uint8Array(signer.sign({ key: privateKey, dsaEncoding: 'der' }))
      const fixed = derToFixed(der)
      const verifier = createVerify('sha256')
      verifier.update(message)
      expect(
        verifier.verify({ key: publicKey, dsaEncoding: 'ieee-p1363' }, fixed),
      ).toBe(true)
      // Full-width signatures are 72 bytes in DER before any sign padding;
      // shorter means at least one integer was missing leading zero bytes —
      // the exact case this conversion exists for.
      if (der.length < 72) sawShortOrPaddedInteger += 1
    }
    expect(sawShortOrPaddedInteger).toBeGreaterThan(0)
  })

  test('rejects wrong sequence tag, empty input and truncated integers', () => {
    expect(() => derToFixed(Uint8Array.from([]))).toThrow('Invalid DER signature')
    expect(() => derToFixed(Uint8Array.from([0x31, 6, 2, 1, 1, 2, 1, 1]))).toThrow(
      'Invalid DER signature',
    )
    expect(() => derToFixed(Uint8Array.from([0x30, 6, 2, 5, 1]))).toThrow(
      'Invalid DER signature',
    )
  })
})
