import { describe, expect, test } from 'bun:test'
import { buildSigningEnvelope } from './envelope'
import { parseSigningEnvelope } from './contract'
import { validateServiceInput, parseAssertionPayload } from './validate'
import { dissect, rebuildAssertion, repairReferences, decodeCbor, encodeCbor } from './mutate'
import { CborFloat } from './cbor'

const envelopeBytes = new Uint8Array(await Bun.file(`${import.meta.dir}/fixtures/accept-mcs1.bin`).arrayBuffer())
const parsed = parseSigningEnvelope(envelopeBytes)

async function validateParts(claim: Uint8Array, assertions: Uint8Array[]) {
  return validateServiceInput(claim, assertions)
}

// Rebuild an envelope after mutations. Assertions arrive in envelope order;
// the withdrawal may be absent for the count-4 case.
function rebuildEnvelope(claim: Uint8Array, assertions: Uint8Array[]): Uint8Array {
  return buildSigningEnvelope({
    policy: 'share-minimal-v1',
    challenge: parsed.challenge,
    certificateSha256: parsed.certificateSha256,
    claim,
    assertions,
  })
}

const parts = parsed.assertions.map(dissect)
const byLabel = new Map(parts.map((p) => [p.label, p]))
const claimDecoded = decodeCbor(parsed.claim)
const ENVELOPE_ORDER = [
  'c2pa.ingredient.v3', 'c2pa.soft-binding', 'im.creds.withdrawal', 'c2pa.actions.v2', 'c2pa.hash.data',
]

async function mutateAssertion(
  label: string,
  mutate: (decoded: any) => void,
): Promise<{ claim: Uint8Array; assertions: Map<string, Uint8Array> }> {
  const target = byLabel.get(label)!
  const decoded = structuredClone(target.decoded)
  mutate(decoded)
  const mutatedBytes = rebuildAssertion(target, decoded)
  const repair = await repairReferences(claimDecoded, byLabel.get('c2pa.actions.v2')!, label, mutatedBytes)
  const assertions = new Map<string, Uint8Array>()
  for (const p of parts) {
    if (p.label === label) assertions.set(p.label, mutatedBytes)
    else if (p.label === 'c2pa.actions.v2') assertions.set(p.label, repair.actionsBytes)
    else assertions.set(p.label, p.bytes)
  }
  return { claim: encodeCbor(repair.claim), assertions }
}

function envelopeFrom(assertions: Map<string, Uint8Array>, claim: Uint8Array, skip?: string): Uint8Array {
  const ordered = ENVELOPE_ORDER.filter((l) => l !== skip).map((l) => assertions.get(l)!)
  return rebuildEnvelope(claim, ordered)
}

describe('service semantic validation — accept fixture', () => {
  test('the real helper output validates clean', async () => {
    const result = await validateParts(parsed.claim, parsed.assertions)
    expect(result.violations).toEqual([])
    expect(result.ok).toBe(true)
  })
})

describe('service-only rejections — the S battery', () => {
  test('S1: registry-valid title vocabulary member is refused — service pins constants', async () => {
    const claim = structuredClone(claimDecoded) as any
    claim['dc:title'] = 'image.jpeg'
    const mutated = encodeCbor(claim)
    const env = envelopeFrom(new Map(parts.map((p) => [p.label, p.bytes])), mutated)
    const reparsed = parseSigningEnvelope(env)
    const result = await validateParts(reparsed.claim, reparsed.assertions)
    expect(result.ok).toBe(false)
    expect(result.violations.some((v) => v.includes('dc:title'))).toBe(true)
    // And nothing else may be wrong — the mutation is surgical.
    expect(result.violations.filter((v) => !v.includes('dc:title'))).toEqual([])
  })

  test('S2: schema-2 soft binding is refused — service pins schema 1', async () => {
    const { claim, assertions } = await mutateAssertion('c2pa.soft-binding', (decoded) => {
      const bits = String.fromCharCode(...(decoded.blocks[0].value as Uint8Array))
      const extended = '2*' + bits.slice(2) + '0101010' // 68 bits total
      decoded.blocks[0].value = new Uint8Array([...extended].map((c) => c.charCodeAt(0)))
    })
    const env = envelopeFrom(assertions, claim)
    const reparsed = parseSigningEnvelope(env)
    const result = await validateParts(reparsed.claim, reparsed.assertions)
    expect(result.ok).toBe(false)
    expect(result.violations.some((v) => v.includes('schema 1'))).toBe(true)
    expect(result.violations.filter((v) => !v.includes('schema 1'))).toEqual([])
  })

  test('S3: a missing withdrawal assertion is refused — the service requires it', async () => {
    // Remove the withdrawal payload and its claim reference.
    const claim = structuredClone(claimDecoded) as any
    claim.gathered_assertions = claim.gathered_assertions.filter(
      (ref: any) => ref.url !== 'self#jumbf=c2pa.assertions/im.creds.withdrawal',
    )
    const mutated = encodeCbor(claim)
    const env = envelopeFrom(new Map(parts.map((p) => [p.label, p.bytes])), mutated, 'im.creds.withdrawal')
    const reparsed = parseSigningEnvelope(env)
    const result = await validateParts(reparsed.claim, reparsed.assertions)
    expect(result.ok).toBe(false)
    // The complete list, nothing more: the claim no longer references the
    // withdrawal, and no withdrawal is in the envelope.
    expect([...result.violations].sort()).toEqual([
      'claim.gathered_assertions: must reference exactly [c2pa.soft-binding, im.creds.withdrawal]',
      'missing required assertion im.creds.withdrawal',
    ])
  })

  test('S4: a fourth valid C2PA action is refused — the service signs exactly three', async () => {
    const { claim, assertions } = await mutateAssertion('c2pa.actions.v2', (decoded) => {
      decoded.actions.push({ action: 'c2pa.resized' })
    })
    const env = envelopeFrom(assertions, claim)
    const reparsed = parseSigningEnvelope(env)
    const result = await validateParts(reparsed.claim, reparsed.assertions)
    expect(result.ok).toBe(false)
    expect(result.violations).toEqual([
      'actions: must be exactly [c2pa.opened, c2pa.transcoded, c2pa.watermarked.bound], found [c2pa.opened, c2pa.transcoded, c2pa.watermarked.bound, c2pa.resized]',
    ])
  })
})

describe('shared-layer rejections — proof the full-parse machinery fires', () => {
  test('a corrupted reference hash is caught by recomputation, not trust', async () => {
    // Corrupt the soft-binding hash inside the bound action without
    // repairing anything — the recompute obligation must notice.
    const target = byLabel.get('c2pa.actions.v2')!
    const decoded = structuredClone(target.decoded) as any
    const bound = decoded.actions.find((a: any) => a.action === 'c2pa.watermarked.bound')
    bound.parameters.relatedAssertions[0].hash = new Uint8Array(32) // zeros
    const mutatedBytes = rebuildAssertion(target, decoded)
    const assertions = new Map(parts.map((p) => [p.label, p.label === 'c2pa.actions.v2' ? mutatedBytes : p.bytes]))
    // Deliberately no reference repair — but the claim's actions hash must
    // still be fixed, or the failure compounds. Fix only that one.
    const claim = structuredClone(claimDecoded) as any
    const actionsHash = new Uint8Array(await crypto.subtle.digest('SHA-256', mutatedBytes as BufferSource))
    for (const ref of claim.created_assertions) {
      if (ref.url === 'self#jumbf=c2pa.assertions/c2pa.actions.v2') ref.hash = actionsHash
    }
    const env = envelopeFrom(assertions, encodeCbor(claim))
    const reparsed = parseSigningEnvelope(env)
    const result = await validateParts(reparsed.claim, reparsed.assertions)
    expect(result.ok).toBe(false)
    expect(result.violations.some((v) => v.includes('does not recompute'))).toBe(true)
  })

  test('withdrawal carrying an extra field is refused', async () => {
    const { claim, assertions } = await mutateAssertion('im.creds.withdrawal', (decoded) => {
      decoded.hint = 'a leak vector'
    })
    const env = envelopeFrom(assertions, claim)
    const reparsed = parseSigningEnvelope(env)
    const result = await validateParts(reparsed.claim, reparsed.assertions)
    expect(result.ok).toBe(false)
    expect(result.violations.some((v) => v.includes('withdrawal'))).toBe(true)
  })

  test('a non-empty soft-binding scope is refused — whole-image only', async () => {
    const { claim, assertions } = await mutateAssertion('c2pa.soft-binding', (decoded) => {
      decoded.blocks[0].scope = { region: 'top-left' }
    })
    const env = envelopeFrom(assertions, claim)
    const reparsed = parseSigningEnvelope(env)
    const result = await validateParts(reparsed.claim, reparsed.assertions)
    expect(result.ok).toBe(false)
    expect(result.violations.some((v) => v.includes('whole-image'))).toBe(true)
  })

  test('wrong bit count is refused', async () => {
    const { claim, assertions } = await mutateAssertion('c2pa.soft-binding', (decoded) => {
      const bits = String.fromCharCode(...(decoded.blocks[0].value as Uint8Array))
      decoded.blocks[0].value = new Uint8Array([...(bits.slice(0, -5))].map((c) => c.charCodeAt(0)))
    })
    const env = envelopeFrom(assertions, claim)
    const reparsed = parseSigningEnvelope(env)
    const result = await validateParts(reparsed.claim, reparsed.assertions)
    expect(result.ok).toBe(false)
    expect(result.violations.some((v) => v.includes('61 bits'))).toBe(true)
  })

  test('an unknown assertion replacing a required one is refused', async () => {
    // Relabel withdrawal as a vendor extension — the label set must notice.
    const target = byLabel.get('im.creds.withdrawal')!
    const bytes = new Uint8Array(target.bytes)
    // Flip the final character of the label inside the assertion's own
    // description box: 'withdrawal' becomes 'withdrawax' — present, but unknown.
    const text = new TextEncoder().encode('withdrawal')
    let pos = -1
    for (let i = 0; i + text.length <= bytes.length; i += 1) {
      if (text.every((b, j) => bytes[i + j] === b)) { pos = i; break }
    }
    expect(pos).toBeGreaterThan(0)
    bytes[pos + text.length - 1] = 'x'.charCodeAt(0)
    const assertions = new Map(parts.map((p) => [p.label, p.bytes]))
    assertions.set('im.creds.withdrawal', bytes)
    // The claim reference repair is impossible — the label no longer exists;
    // drop it from gathered so the mutation stays single-layered.
    const claim = structuredClone(claimDecoded) as any
    claim.gathered_assertions = claim.gathered_assertions.filter(
      (ref: any) => !ref.url.includes('withdrawal'),
    )
    // No skip: the relabelled assertion travels in the envelope, so the
    // validator meets the stranger itself rather than its absence.
    const env = envelopeFrom(assertions, encodeCbor(claim))
    const reparsed = parseSigningEnvelope(env)
    const result = await validateParts(reparsed.claim, reparsed.assertions)
    expect(result.ok).toBe(false)
    expect(result.violations).toContain('unexpected assertion im.creds.withdrawax — the service signs exactly the required five')
    expect(result.violations).toContain('missing required assertion im.creds.withdrawal')
  })

  test('cross-check: a mismatched claim reference hash is rejected', async () => {
    // Zero the withdrawal hash inside the claim alone — assertion bytes are
    // untouched, so only the cross-check can catch it.
    const claim = structuredClone(claimDecoded) as any
    for (const ref of claim.gathered_assertions) {
      if (ref.url === 'self#jumbf=c2pa.assertions/im.creds.withdrawal') ref.hash = new Uint8Array(32)
    }
    const env = envelopeFrom(new Map(parts.map((p) => [p.label, p.bytes])), encodeCbor(claim))
    const reparsed = parseSigningEnvelope(env)
    const result = await validateParts(reparsed.claim, reparsed.assertions)
    expect(result.ok).toBe(false)
    expect(result.violations).toEqual([
      'claim.gathered_assertions: reference hash for im.creds.withdrawal does not recompute over the supplied assertion',
    ])
  })

  test('cross-check: a claim reference to an assertion absent from the envelope is rejected', async () => {
    // Drop the withdrawal payload but keep the claim reference — the
    // structural reference set is intact, so only the cross-check notices
    // the dangling reference. (The missing-assertion rule fires too.)
    const env = envelopeFrom(new Map(parts.map((p) => [p.label, p.bytes])), encodeCbor(claimDecoded), 'im.creds.withdrawal')
    const reparsed = parseSigningEnvelope(env)
    const result = await validateParts(reparsed.claim, reparsed.assertions)
    expect(result.ok).toBe(false)
    expect(result.violations).toContain('claim.gathered_assertions: references im.creds.withdrawal but no such assertion is in the envelope')
  })

  test('reference objects inside actions carry exactly url and hash', async () => {
    const { claim, assertions } = await mutateAssertion('c2pa.actions.v2', (decoded) => {
      const opened = decoded.actions.find((a: any) => a.action === 'c2pa.opened')
      opened.parameters.ingredients[0].hint = 'an extra key'
    })
    const env = envelopeFrom(assertions, claim)
    const reparsed = parseSigningEnvelope(env)
    const result = await validateParts(reparsed.claim, reparsed.assertions)
    expect(result.ok).toBe(false)
    expect(result.violations.some((v) => v.startsWith('actions.opened reference: keys are'))).toBe(true)
  })

  test('the bound soft-binding reference carries exactly url and hash', async () => {
    const { claim, assertions } = await mutateAssertion('c2pa.actions.v2', (decoded) => {
      const bound = decoded.actions.find((a: any) => a.action === 'c2pa.watermarked.bound')
      bound.parameters.relatedAssertions[0].note = 1
    })
    const env = envelopeFrom(assertions, claim)
    const reparsed = parseSigningEnvelope(env)
    const result = await validateParts(reparsed.claim, reparsed.assertions)
    expect(result.ok).toBe(false)
    expect(result.violations.some((v) => v.startsWith('actions.bound reference: keys are'))).toBe(true)
  })

  test('a cbor content-type UUID altered only in bytes 4-15 is rejected', () => {
    const target = byLabel.get('im.creds.withdrawal')!
    const bytes = new Uint8Array(target.bytes)
    // The UUID begins at byte 8 of the jumd content (length+type header),
    // i.e. 8 bytes into the payload: alter only suffix bytes.
    const jumdContent = 8
    const original = bytes[jumdContent + 10]
    bytes[jumdContent + 10] = original ^ 1
    const result = parseAssertionPayload(bytes)
    expect(typeof result).toBe('string')
    expect(result as string).toContain('UUID')
  })

  test('an assertion label that is not valid UTF-8 is rejected, not repaired', () => {
    const target = byLabel.get('im.creds.withdrawal')!
    const bytes = new Uint8Array(target.bytes)
    // jumd content begins after the 8-byte box header; the label starts
    // after kind(4) + uuid-remainder(12) + toggles(1). 0xff is never valid
    // UTF-8 — lenient decoding would silently rewrite it to U+FFFD and the
    // label would be one no signer ever wrote.
    bytes[8 + 17] = 0xff
    const result = parseAssertionPayload(bytes)
    expect(typeof result).toBe('string')
    expect(result as string).toContain('UTF-8')
  })

  test('a non-string c2pa_rs version field is rejected', async () => {
    const claim = structuredClone(claimDecoded) as any
    claim.claim_generator_info['org.contentauth.c2pa_rs'] = 92
    const env = envelopeFrom(new Map(parts.map((p) => [p.label, p.bytes])), encodeCbor(claim))
    const reparsed = parseSigningEnvelope(env)
    const result = await validateParts(reparsed.claim, reparsed.assertions)
    expect(result.ok).toBe(false)
    expect(result.violations).toContain('claim.claim_generator_info.org.contentauth.c2pa_rs: must be a short string')
  })

  test('an action whose action field is itself a map violates rather than crashing validation', async () => {
    // CBOR-decoded nested maps are null-prototype objects: stringifying one
    // throws. Before the guard, sorting the action names crashed the whole
    // validation instead of producing a named rejection.
    const { claim, assertions } = await mutateAssertion('c2pa.actions.v2', (decoded) => {
      decoded.actions.push({ action: { nested: true } })
    })
    const env = envelopeFrom(assertions, claim)
    const reparsed = parseSigningEnvelope(env)
    const result = await validateParts(reparsed.claim, reparsed.assertions)
    expect(result.ok).toBe(false)
    expect(result.violations.some((v) => v.includes('malformed'))).toBe(true)
  })

  test('the dotted xmp.iid form of an instance id is rejected', async () => {
    // The helper writes the colon form; the spec pins the colon form. A
    // validator that tolerates a second spelling is not pinning anything.
    const { claim, assertions } = await mutateAssertion('c2pa.ingredient.v3', (decoded) => {
      decoded.instanceID = (decoded.instanceID as string).replace('xmp:iid:', 'xmp.iid:')
    })
    const env = envelopeFrom(assertions, claim)
    const reparsed = parseSigningEnvelope(env)
    const result = await validateParts(reparsed.claim, reparsed.assertions)
    expect(result.ok).toBe(false)
    expect(result.violations.some((v) => v.includes('instanceID'))).toBe(true)
  })

  test('exclusion ranges that overlap or regress are rejected', async () => {
    const { claim, assertions } = await mutateAssertion('c2pa.hash.data', (decoded) => {
      decoded.exclusions = [
        { start: 20, length: 100 },
        { start: 50, length: 100 },
      ]
    })
    const env = envelopeFrom(assertions, claim)
    const reparsed = parseSigningEnvelope(env)
    const result = await validateParts(reparsed.claim, reparsed.assertions)
    expect(result.ok).toBe(false)
    expect(result.violations).toContain('hash.data.exclusions: ranges must not overlap or regress')
  })

  test('adjacent exclusion ranges are allowed', async () => {
    const { claim, assertions } = await mutateAssertion('c2pa.hash.data', (decoded) => {
      decoded.exclusions = [
        { start: 20, length: 100 },
        { start: 120, length: 100 },
      ]
    })
    const env = envelopeFrom(assertions, claim)
    const reparsed = parseSigningEnvelope(env)
    const result = await validateParts(reparsed.claim, reparsed.assertions)
    expect(result.violations).not.toContain('hash.data.exclusions: ranges must not overlap or regress')
  })

  test('fractional, NaN and infinite exclusion bounds are rejected', async () => {
    for (const bad of [1.5, NaN, Infinity]) {
      const { claim, assertions } = await mutateAssertion('c2pa.hash.data', (decoded) => {
        decoded.exclusions = [{ start: bad, length: 100 }]
      })
      const env = envelopeFrom(assertions, claim)
      const reparsed = parseSigningEnvelope(env)
      const result = await validateParts(reparsed.claim, reparsed.assertions)
      expect(result.ok).toBe(false)
      expect(result.violations).toContain('hash.data.exclusions: malformed entry')
    }
  })

  test('an integer-valued float exclusion bound is rejected as the wrong type', async () => {
    // 1.0 is safe-integer-valued but float-typed on the wire — the pin is
    // on the integer type, not the numeric value. The CborFloat wrapper is
    // what keeps the distinction through decoding; this test fails end to
    // end if floats ever decode to plain numbers again.
    const { claim, assertions } = await mutateAssertion('c2pa.hash.data', (decoded) => {
      decoded.exclusions = [{ start: new CborFloat(1), length: 100 }]
    })
    const env = envelopeFrom(assertions, claim)
    const reparsed = parseSigningEnvelope(env)
    const result = await validateParts(reparsed.claim, reparsed.assertions)
    expect(result.ok).toBe(false)
    expect(result.violations).toContain('hash.data.exclusions: malformed entry')
  })

  test('a nonzero pad byte, a map pad and a text pad are all rejected', async () => {
    const pads: unknown[] = [new Uint8Array([0, 0, 1]), { not: 'bytes' }, 'text']
    for (const pad of pads) {
      const { claim, assertions } = await mutateAssertion('c2pa.hash.data', (decoded) => {
        decoded.pad = pad
      })
      const env = envelopeFrom(assertions, claim)
      const reparsed = parseSigningEnvelope(env)
      const result = await validateParts(reparsed.claim, reparsed.assertions)
      expect(result.ok).toBe(false)
      expect(result.violations).toContain('hash.data.pad: must be zero bytes')
    }
  })

  test('a description without the requestable bit is refused — references repaired, so only the bit explains it', async () => {
    // Toggles live at byte 24 of the assertion payload: box header (8) plus
    // the sixteen UUID bytes. The oracle's assertions all carry 0x13 —
    // private box, label present, requestable. Clearing bit 0x01 leaves
    // everything else byte-identical, and the reference repair means the
    // hash chain cannot mask what the check is for.
    const target = byLabel.get('im.creds.withdrawal')!
    const mutated = new Uint8Array(target.bytes)
    mutated[24] = 0x12
    const repair = await repairReferences(claimDecoded, byLabel.get('c2pa.actions.v2')!, 'im.creds.withdrawal', mutated)
    const assertions = new Map<string, Uint8Array>()
    for (const p of parts) {
      if (p.label === 'im.creds.withdrawal') assertions.set(p.label, mutated)
      else if (p.label === 'c2pa.actions.v2') assertions.set(p.label, repair.actionsBytes)
      else assertions.set(p.label, p.bytes)
    }
    const env = envelopeFrom(assertions, encodeCbor(repair.claim))
    const reparsed = parseSigningEnvelope(env)
    const result = await validateParts(reparsed.claim, reparsed.assertions)
    expect(result.ok).toBe(false)
    // The structural refusal leads; the cascade behind it is honest too —
    // an assertion that cannot be parsed is missing as far as the semantic
    // rules can tell, and the claim's reference to it dangles.
    expect(result.violations[0]).toBe('assertion description must present its label and mark it requestable')
    expect(result.violations).toContain('missing required assertion im.creds.withdrawal')
  })

  test('a salt of neither 16 nor 32 bytes is refused — references repaired', async () => {
    // The withdrawal's salt box declares total length 24 at byte 45 of the
    // payload (jumd header 8, UUID 16, toggles 1, label 19 + NUL). Declaring
    // 23 instead leaves a box that parses — the length check itself must be
    // what refuses it, ahead of any boundary complaint.
    const target = byLabel.get('im.creds.withdrawal')!
    const saltBoxAt = 8 + 16 + 1 + 20
    expect(target.bytes[saltBoxAt + 4]).toBe(99) // 'c' of c2sh — the offset is load-bearing
    const mutated = new Uint8Array(target.bytes)
    mutated[saltBoxAt + 3] = 23
    const repair = await repairReferences(claimDecoded, byLabel.get('c2pa.actions.v2')!, 'im.creds.withdrawal', mutated)
    const assertions = new Map<string, Uint8Array>()
    for (const p of parts) {
      if (p.label === 'im.creds.withdrawal') assertions.set(p.label, mutated)
      else if (p.label === 'c2pa.actions.v2') assertions.set(p.label, repair.actionsBytes)
      else assertions.set(p.label, p.bytes)
    }
    const env = envelopeFrom(assertions, encodeCbor(repair.claim))
    const reparsed = parseSigningEnvelope(env)
    const result = await validateParts(reparsed.claim, reparsed.assertions)
    expect(result.ok).toBe(false)
    expect(result.violations[0]).toBe('assertion carries a private box other than a salt')
    expect(result.violations).toContain('missing required assertion im.creds.withdrawal')
  })

  test('framing layer: a sixth assertion never reaches semantics', () => {
    const dup = parsed.assertions[0]
    expect(() =>
      buildSigningEnvelope({
        policy: 'share-minimal-v1',
        challenge: parsed.challenge,
        certificateSha256: parsed.certificateSha256,
        claim: parsed.claim,
        assertions: [...parsed.assertions, dup],
      }),
    ).toThrow('Invalid signing envelope')
  })
})
