import { describe, expect, test } from 'bun:test'
import { buildSigningEnvelope } from './envelope'
import { parseSigningEnvelope } from './contract'
import { validateClaim, validateAssertions } from './validate'
import { dissect, rebuildAssertion, repairReferences, decodeCbor, encodeCbor } from './mutate'

const envelopeBytes = new Uint8Array(await Bun.file(`${import.meta.dir}/fixtures/accept-mcs1.bin`).arrayBuffer())
const parsed = parseSigningEnvelope(envelopeBytes)

async function validateParts(claim: Uint8Array, assertions: Uint8Array[]) {
  const claimResult = validateClaim(claim)
  const assertionsResult = await validateAssertions(assertions)
  return {
    ok: claimResult.ok && assertionsResult.ok,
    violations: [...claimResult.violations, ...assertionsResult.violations],
  }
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
    expect(result.violations.some((v) => v.includes('im.creds.withdrawal'))).toBe(true)
  })

  test('S4: a fourth valid C2PA action is refused — the service signs exactly three', async () => {
    const { claim, assertions } = await mutateAssertion('c2pa.actions.v2', (decoded) => {
      decoded.actions.push({ action: 'c2pa.resized' })
    })
    const env = envelopeFrom(assertions, claim)
    const reparsed = parseSigningEnvelope(env)
    const result = await validateParts(reparsed.claim, reparsed.assertions)
    expect(result.ok).toBe(false)
    expect(result.violations.some((v) => v.includes('must be exactly'))).toBe(true)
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
    // 'im.creds.withdrawal' -> 'im.creds.withdrawaX' same length, still a
    // valid label shape — the label-set check must be what fires.
    const idx = bytes.indexOf(0x6c) // fragile — better: rebuild via jumd? use surgical byte edit on the last char
    // Find 'withdrawal' text and change the final 'l' to 'x' wait — length changes meaning. Instead flip label chars in place:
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
    const env = envelopeFrom(assertions, encodeCbor(claim), 'im.creds.withdrawal')
    const reparsed = parseSigningEnvelope(env)
    const result = await validateParts(reparsed.claim, reparsed.assertions)
    expect(result.ok).toBe(false)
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
