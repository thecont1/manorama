export type SigningEnvelope = {
  policy: 'share-minimal-v1'
  challenge: Uint8Array
  certificateSha256: Uint8Array
  claim: Uint8Array
  assertions: Uint8Array[]
}

const FIXED_LENGTH = 4 + 32 + 32 + 1
const MAX_PAYLOAD = 4096
const MAX_LENGTH_PREFIXES = 12
const MAX_WIRE_LENGTH = FIXED_LENGTH + MAX_LENGTH_PREFIXES + MAX_PAYLOAD

function invalid(): never {
  throw new Error('Invalid signing envelope')
}

export function parseSigningEnvelope(input: Uint8Array): SigningEnvelope {
  if (input.length > MAX_WIRE_LENGTH) invalid()
  const wire = new Uint8Array(input)

  if (wire.length < FIXED_LENGTH + 2) invalid()
  if (wire[0] !== 77 || wire[1] !== 67 || wire[2] !== 83 || wire[3] !== 49) invalid()

  const challenge = wire.slice(4, 36)
  const certificateSha256 = wire.slice(36, 68)
  const assertionCount = wire[68]
  if (assertionCount !== 4 && assertionCount !== 5) invalid()

  let offset = FIXED_LENGTH
  let payloadBytes = 0
  const payloads: Uint8Array[] = []
  for (let index = 0; index <= assertionCount; index += 1) {
    if (offset + 2 > wire.length) invalid()
    const length = (wire[offset] << 8) | wire[offset + 1]
    offset += 2
    if (length === 0 || offset + length > wire.length) invalid()
    payloadBytes += length
    if (payloadBytes > MAX_PAYLOAD) invalid()
    payloads.push(wire.slice(offset, offset + length))
    offset += length
  }
  if (offset !== wire.length) invalid()

  return {
    policy: 'share-minimal-v1',
    challenge,
    certificateSha256,
    claim: payloads[0],
    assertions: payloads.slice(1),
  }
}
