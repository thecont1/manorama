import { describe, expect, test } from 'bun:test'
import { buildProtectedHeader, buildSigStructure } from './reconstruct'

// The oracle fixture: material extracted from a real pause-loop signing —
// probe chain, throwaway key, nonexistent host. The embedded signature
// signs the Sig_structure c2pa-rs built at the pause. If reconstruction
// here is byte-exact, the signature verifies; one wrong byte and it does
// not. This is stronger than any structural assertion: it is cryptographic
// proof against reality.
const fixture = JSON.parse(await Bun.file(new URL('./fixtures/cose-oracle.json', import.meta.url)).text())
const b64 = (s: string) => new Uint8Array(Buffer.from(s, 'base64'))
const protectedBytes = b64(fixture.protected)
const claim = b64(fixture.claim)
const signature = b64(fixture.signature)
const leafDer = b64(fixture.leafDer)
const caDer = b64(fixture.caDer)
const publicKeyPoint = b64(fixture.leafPublicKeyP256)

describe('COSE signing-input reconstruction', () => {
  test('the builder reproduces the exact protected header bytes', () => {
    const built = buildProtectedHeader([leafDer, caDer])
    expect(Buffer.from(built).equals(Buffer.from(protectedBytes))).toBe(true)
  })

  test('a single-certificate chain is a bare byte string, not an array', () => {
    // The vendored source is explicit: certs.len() == 1 carries Value::Bytes.
    const single = buildProtectedHeader([leafDer])
    // a2 01 26 18 21 then a bstr head — never an array head (0x8*).
    expect(single[5]).not.toBe(0x82)
    expect(single[5] & 0xe0).toBe(0x40)
  })

  test('the oracle: the real signature verifies over the reconstruction', async () => {
    const tbs = buildSigStructure(protectedBytes, claim)
    const key = await crypto.subtle.importKey(
      'raw',
      publicKeyPoint,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify'],
    )
    const ok = await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      key,
      signature,
      tbs,
    )
    expect(ok).toBe(true)
  })

  test('the oracle fails loudly on a one-byte mutation', async () => {
    const tbs = buildSigStructure(protectedBytes, claim)
    const mutated = new Uint8Array(tbs)
    mutated[mutated.length - 1] ^= 1
    const key = await crypto.subtle.importKey(
      'raw',
      publicKeyPoint,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify'],
    )
    const ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, signature, mutated)
    expect(ok).toBe(false)
  })

  test('the structure opens exactly as the probes measured it', () => {
    const tbs = buildSigStructure(protectedBytes, claim)
    expect(tbs[0]).toBe(0x84) // array(4)
    expect(tbs[1]).toBe(0x6a) // text(10)
    expect(new TextDecoder().decode(tbs.slice(2, 12))).toBe('Signature1')
  })
})
