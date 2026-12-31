// MCS1 envelope construction — the exact inverse of parseSigningEnvelope.
// Exists so test fixtures (and later the Mac-side integration tests) can
// build wire bytes from parts rather than hand-assembling them; the parser
// remains the single definition of what is acceptable, proven by the
// round-trip tests in contract.test.ts.

import type { SigningEnvelope } from './contract'

function invalid(): never {
  throw new Error('Invalid signing envelope')
}

export function buildSigningEnvelope(envelope: SigningEnvelope): Uint8Array {
  // The count byte is the number of assertions; the wire carries it plus
  // the claim, one length-prefixed payload each.
  const assertionCount = envelope.assertions.length
  if (assertionCount !== 4 && assertionCount !== 5) invalid()
  if (envelope.challenge.length !== 32) invalid()
  if (envelope.certificateSha256.length !== 32) invalid()

  const payloads = [envelope.claim, ...envelope.assertions]
  let payloadBytes = 0
  for (const payload of payloads) {
    if (payload.length === 0 || payload.length > 0xffff) invalid()
    payloadBytes += payload.length
  }
  if (payloadBytes > 4096) invalid()

  const total = 4 + 32 + 32 + 1 + payloads.length * 2 + payloadBytes
  const wire = new Uint8Array(total)
  wire.set([77, 67, 83, 49], 0)
  wire.set(envelope.challenge, 4)
  wire.set(envelope.certificateSha256, 36)
  wire[68] = assertionCount
  let offset = 69
  for (const payload of payloads) {
    wire[offset] = payload.length >> 8
    wire[offset + 1] = payload.length & 255
    wire.set(payload, offset + 2)
    offset += 2 + payload.length
  }
  return wire
}
