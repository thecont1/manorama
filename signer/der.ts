// DER-encoded ECDSA signature to fixed-length r||s conversion.
//
// AWS KMS and most key services return ECDSA signatures in DER form:
//   SEQUENCE { r INTEGER, s INTEGER }
// where each INTEGER is minimal-length big-endian with a leading zero
// byte prepended whenever the high bit of the first content byte would
// otherwise read as negative. COSE (and the C2PA signing format built on
// it) require the raw concatenation of r and s, each padded left to the
// curve's fixed width — 32 bytes for P-256.
//
// The conversion is a correctness boundary, not a formality: a mangled
// conversion produces signatures that verify nowhere, or worse, verify
// intermittently depending on which verifier's integer handling is lax.
// The parser is deliberately total — it rejects anything it cannot
// consume completely, including trailing garbage.

function invalid(): never {
  throw new Error('Invalid DER signature')
}

export function derToFixed(der: Uint8Array, width = 32): Uint8Array {
  // Structure ceiling for a P-256 signature: 2 + 1 + (1+33) + 1 + (1+33).
  // Anything longer is not a signature this policy accepts.
  if (der.length < 8 || der.length > 2 * (width + 1) + 6) invalid()
  if (der[0] !== 0x30) invalid()

  // Short-form lengths only: a conforming ECDSA signature never needs the
  // long form, and admitting it widens the parser for no benefit.
  const sequenceLength = der[1]
  if (sequenceLength & 0x80) invalid()
  if (sequenceLength + 2 !== der.length) invalid()

  const readInteger = (offset: number): { value: Uint8Array; next: number } => {
    if (offset + 2 > der.length) invalid()
    if (der[offset] !== 0x02) invalid()
    const length = der[offset + 1]
    if (length === 0 || length & 0x80) invalid()
    const start = offset + 2
    const end = start + length
    if (end > der.length) invalid()
    let bytes = der.slice(start, end)
    // Minimal encoding is mandatory: a leading zero is legal only when the
    // next byte's high bit is set, and never more than one.
    let signProtected = false
    if (bytes[0] === 0x00) {
      if (bytes.length === 1 || (bytes[1] & 0x80) === 0) invalid()
      bytes = bytes.slice(1)
      signProtected = true
    }
    // Without the sign-protection byte, a leading high bit means the DER
    // integer is negative — and ECDSA scalars never are.
    if (!signProtected && (bytes[0] & 0x80) !== 0) invalid()
    // An integer wider than the curve width — after the legal sign pad is
    // stripped — is not a P-256 scalar.
    if (bytes.length > width) invalid()
    return { value: bytes, next: end }
  }

  const r = readInteger(2)
  const s = readInteger(r.next)
  if (s.next !== der.length) invalid()

  const out = new Uint8Array(width * 2)
  out.set(r.value, width - r.value.length)
  out.set(s.value, width * 2 - s.value.length)
  return out
}

export function fixedToDer(fixed: Uint8Array): Uint8Array {
  if (fixed.length !== 64) invalid()
  const encodeInteger = (bytes: Uint8Array): number[] => {
    let start = 0
    while (start < bytes.length - 1 && bytes[start] === 0) start += 1
    let content = Array.from(bytes.slice(start))
    if (content[0] & 0x80) content = [0x00, ...content]
    return [0x02, content.length, ...content]
  }
  const r = encodeInteger(fixed.slice(0, 32))
  const s = encodeInteger(fixed.slice(32, 64))
  const body = [...r, ...s]
  return Uint8Array.from([0x30, body.length, ...body])
}
