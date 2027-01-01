// COSE signing-input reconstruction — the service side of the pause.
//
// share-minimal-v1 is explicit: the service rebuilds the to-be-signed
// structure from the pinned certificate chain and the approved claim; the
// client's envelope is a carrier for ingredients, never a source of signing
// bytes. This module is that rebuild. Its exactness is not asserted from
// the specification — it is proven cryptographically in reconstruct.test.ts
// against signer/fixtures/cose-oracle.json, material extracted from a real
// pause-loop signing: the signature in that fixture verifies over these
// exact reconstructed bytes, which is only possible if every byte matches
// what c2pa-rs built.

import { encodeCbor } from './cbor-encode'

function invalid(message: string): never {
  throw new Error(`Invalid reconstruction: ${message}`)
}

// CBOR head: major type in the high bits, definite shortest-form length.
function head(major: number, length: number): number[] {
  const base = major << 5
  if (length < 24) return [base | length]
  if (length < 0x100) return [base | 24, length]
  if (length < 0x10000) return [base | 25, (length >> 8) & 255, length & 255]
  if (length < 0x100000000) {
    return [base | 26, (length >> 24) & 255, (length >> 16) & 255, (length >> 8) & 255, length & 255]
  }
  invalid('length beyond uint32')
}

function bstr(bytes: Uint8Array): number[] {
  return [...head(2, bytes.length), ...bytes]
}

// The protected header c2pa-rs builds for an embedded v2 claim, mirrored
// from the vendored source (crypto/cose/sign.rs build_protected_header):
// a map of algorithm (key 1, ES256 = -7) and x5chain (key 33). One
// certificate is a bare byte string; a chain is an array of byte strings.
// Integer keys and negative values are outside the strict encoder's subset
// — this is written directly, and the oracle pins every byte.
export function buildProtectedHeader(chain: Uint8Array[]): Uint8Array {
  if (chain.length === 0) invalid('an empty chain signs nothing')
  const x5c =
    chain.length === 1
      ? bstr(chain[0])
      : [...head(4, chain.length), ...chain.flatMap((cert) => bstr(cert))]
  // map(2): 1 -> -7, 33 -> x5c. Key order is ascending — canonical, and
  // what coset emits.
  return Uint8Array.from([0xa2, 0x01, 0x26, 0x18, 0x21, ...x5c])
}

// The COSE Sig_structure c2pa-rs passes to the signer: array(4) of the
// context string, the protected header, an empty external aad and the
// payload — the claim — which the finished artifact stores detached. The
// strict encoder is exact here: definite lengths, shortest form, and the
// oracle in the fixture proves the output byte-identical to what the
// helper's callback was handed.
export function buildSigStructure(protectedHeader: Uint8Array, claim: Uint8Array): Uint8Array {
  if (protectedHeader.length === 0 || claim.length === 0) invalid('empty input')
  return encodeCbor(['Signature1', protectedHeader, new Uint8Array(0), claim])
}
