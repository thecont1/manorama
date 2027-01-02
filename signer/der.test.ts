import { describe, expect, test } from 'bun:test'
import { createPublicKey, createSign, createVerify, generateKeyPairSync } from 'node:crypto'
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

  // Coverage measured properly: each INTEGER's scalar width is its content
  // length excluding the sign-protection byte. A scalar narrower than 32
  // bytes is the short-integer case; a 33-byte content starting 0x00 is the
  // padded high-bit case.
  const integerWidths = (der: Uint8Array): { width: number; padded: boolean }[] => {
    const widths: { width: number; padded: boolean }[] = []
    let offset = 2
    while (offset < der.length) {
      const length = der[offset + 1]
      let content = der.slice(offset + 2, offset + 2 + length)
      const padded = content[0] === 0x00
      if (padded) content = content.slice(1)
      widths.push({ width: content.length, padded })
      offset += 2 + length
    }
    return widths
  }

  // Captured real signatures, ground once and pinned: statistical coverage is
  // not evidence. A short scalar appears in about one random integer in 256,
  // so any loop asserting it fails some percent of runs — the fixtures below
  // exercise both width cases deterministically and verify cryptographically.
  const fixtureKey = createPublicKey({
    key: Buffer.from(
      '3059301306072a8648ce3d020106082a8648ce3d0301070342000471e498e0ac10ba96142e1e8fa3f49fc345' +
        '0b88c69c7b998d87d5a1ee727f7357b3325ee576b104df632788a291b64a865cc0e0071b8229b3283844768' +
        '481e46e',
      'hex',
    ),
    format: 'der',
    type: 'spki',
  })
  const captured = [
    {
      name: 'short scalar — 31-byte s, sign-protected',
      message: '0b005a',
      der: '304402201ef0a25a29ef7133c2c5ff309cf5e76f28601b7a0a924ec8847a623bf378b7cc' +
        '022000fe3e40be5d1e2ed4a818354dee0da82caed81470091b7ee60b5ecb79f96fa9',
      short: true,
      padded: true,
    },
    {
      name: 'padded scalar — high-bit s with sign protection',
      message: '00005a',
      der: '304502202a3db37eb6c196fdda9cf1a3963978bfffb7070f4249bb3f676dc5d63006fa26' +
        '022100fce57f5b8dfd29d8d24cd9ec4562957db9310ba1f1cfda237549bd61fc29ceaf',
      short: false,
      padded: true,
    },
  ]
  for (const fixture of captured) {
    test(`converts a captured real signature: ${fixture.name}`, () => {
      const der = Uint8Array.from(Buffer.from(fixture.der, 'hex'))
      const widths = integerWidths(der)
      // Self-checking fixture: the bytes must actually carry the case they
      // are pinned for, or the coverage claim is theatre.
      expect(widths.some((w) => w.width < 32)).toBe(fixture.short)
      expect(widths.some((w) => w.padded)).toBe(fixture.padded)
      const fixed = derToFixed(der)
      expect(fixed.length).toBe(64)
      const verifier = createVerify('sha256')
      verifier.update(Uint8Array.from(Buffer.from(fixture.message, 'hex')))
      expect(verifier.verify({ key: fixtureKey, dsaEncoding: 'ieee-p1363' }, fixed)).toBe(true)
    })
  }

  test('matches real P-256 signatures across hundreds of random messages', () => {
    // Differential proof against the platform: sign in DER, convert, verify
    // the fixed-length form cryptographically. Every iteration is an exact
    // assertion — nothing here depends on which widths chance produces; the
    // pinned fixtures above own width coverage.
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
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
    }
  })

  test('rejects negative integers — high-bit content without sign protection', () => {
    // r content begins 0x80 with no leading zero: that is a negative DER
    // integer, and ECDSA scalars never are. Must reject, not strip-interpret.
    expect(() =>
      derToFixed(Uint8Array.from([0x30, 8, 2, 2, 0x80, 1, 2, 2, 1, 1])),
    ).toThrow('Invalid DER signature')
    // The same high bit WITH a legal sign-protection byte must still pass:
    expect(() =>
      derToFixed(Uint8Array.from([0x30, 9, 2, 3, 0x00, 0x80, 1, 2, 2, 1, 1])),
    ).not.toThrow()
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
