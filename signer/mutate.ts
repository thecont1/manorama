// Surgical fixture mutation — the reject-battery machinery of the
// fixture-generation plan, package P5.
//
// A mutation is one semantic violation and nothing else. Because mutating
// an assertion changes its bytes, the reference hashes pointing at it
// would go stale and every reject would compound-hash-fail — proving
// nothing about the intended check. The mutation helpers therefore repair
// the reference chain after mutating: the actions assertion's references
// and the claim's references are recomputed over the mutated bytes, so the
// only thing wrong with the fixture is the violation being tested.

import { decodeCbor, type CborValue } from './cbor'
import { encodeCbor } from './cbor-encode'
import { parseAssertionPayload } from './validate'

export type AssertionParts = {
  label: string
  // The raw payload exactly as it sits in the envelope.
  bytes: Uint8Array
  // Byte ranges within it: where the CBOR payload box's content lives.
  cborContentStart: number
  cborContentEnd: number
  decoded: CborValue
}

export function dissect(payload: Uint8Array): AssertionParts {
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength)
  const len0 = view.getUint32(0)
  // The first box is the jumd; the cbor box follows it exactly.
  const cborBoxStart = len0
  const contentStart = cborBoxStart + 8
  const contentEnd = cborBoxStart + view.getUint32(cborBoxStart)
  const parsed = parseAssertionPayload(payload)
  if (typeof parsed === 'string') throw new Error(`cannot dissect: ${parsed}`)
  return {
    label: parsed.label,
    bytes: payload,
    cborContentStart: contentStart,
    cborContentEnd: contentEnd,
    decoded: decodeCbor(payload.slice(contentStart, contentEnd)),
  }
}

// Rebuild an assertion payload with new decoded content, keeping the
// description box — salt included — byte-identical. Box lengths change,
// so both the cbor box header and nothing else are rewritten; the jumd
// box is untouched because its own length does not cover the payload.
export function rebuildAssertion(parts: AssertionParts, newDecoded: CborValue): Uint8Array {
  const cborBytes = encodeCbor(newDecoded)
  const jumdBytes = parts.bytes.slice(0, parts.cborContentStart - 8)
  const boxLen = cborBytes.length + 8
  const header = new Uint8Array(8)
  const view = new DataView(header.buffer)
  view.setUint32(0, boxLen)
  header.set([99, 98, 111, 114], 4) // 'cbor'
  const out = new Uint8Array(jumdBytes.length + 8 + cborBytes.length)
  out.set(jumdBytes, 0)
  out.set(header, jumdBytes.length)
  out.set(cborBytes, jumdBytes.length + 8)
  return out
}

async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource))
}

// Repair every reference that points at a mutated assertion: the actions
// assertion's ingredient/relatedAssertion references, and the claim's
// created/gathered references. Returns possibly-updated copies of both.
export async function repairReferences(
  claimDecoded: CborValue,
  actionsParts: AssertionParts,
  mutatedLabel: string,
  mutatedBytes: Uint8Array,
): Promise<{ claim: CborValue; actionsBytes: Uint8Array }> {
  const newHash = await sha256(mutatedBytes)

  const fixRefList = (list: CborValue): void => {
    if (!Array.isArray(list)) return
    for (const ref of list) {
      if (ref && typeof ref === 'object' && !Array.isArray(ref) && !(ref instanceof Uint8Array)) {
        const r = ref as Record<string, CborValue>
        if (typeof r.url === 'string' && r.url.endsWith(`/${mutatedLabel}`) && r.hash instanceof Uint8Array) {
          r.hash = newHash
        }
      }
    }
  }

  // Actions assertion references first — its bytes feed the claim.
  const actionsDecoded = structuredCloneish(actionsParts.decoded)
  if (actionsDecoded && typeof actionsDecoded === 'object' && !Array.isArray(actionsDecoded)) {
    const acts = (actionsDecoded as Record<string, CborValue>).actions
    if (Array.isArray(acts)) {
      for (const act of acts) {
        if (act && typeof act === 'object' && !Array.isArray(act)) {
          const params = (act as Record<string, CborValue>).parameters
          if (params && typeof params === 'object' && !Array.isArray(params)) {
            fixRefList((params as Record<string, CborValue>).ingredients)
            fixRefList((params as Record<string, CborValue>).relatedAssertions)
          }
        }
      }
    }
  }
  // If actions itself is the mutation, its new bytes come from the caller;
  // otherwise its bytes change because its internal references were repaired.
  const actionsBytes =
    mutatedLabel === 'c2pa.actions.v2' ? mutatedBytes : rebuildAssertion(actionsParts, actionsDecoded)

  const claim = structuredCloneish(claimDecoded)
  if (claim && typeof claim === 'object' && !Array.isArray(claim)) {
    const c = claim as Record<string, CborValue>
    fixRefList(c.created_assertions)
    fixRefList(c.gathered_assertions)
    // The actions assertion itself may have been re-hashed above.
    const actionsHash = await sha256(actionsBytes)
    for (const listName of ['created_assertions', 'gathered_assertions']) {
      const list = c[listName]
      if (!Array.isArray(list)) continue
      for (const ref of list) {
        if (ref && typeof ref === 'object' && !Array.isArray(ref) && !(ref instanceof Uint8Array)) {
          const r = ref as Record<string, CborValue>
          if (r.url === 'self#jumbf=c2pa.assertions/c2pa.actions.v2' && r.hash instanceof Uint8Array) {
            r.hash = actionsHash
          }
        }
      }
    }
  }
  return { claim, actionsBytes }
}

// structuredClone handles Uint8Array in modern runtimes; this is the same
// thing with an explicit name so the intent is visible at call sites.
function structuredCloneish<T>(value: T): T {
  return structuredClone(value)
}

export { decodeCbor, encodeCbor }
