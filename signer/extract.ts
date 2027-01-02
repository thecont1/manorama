// Extraction of claim and assertion material from a completed c2pa manifest
// store — the fixture-generation path documented in
// docs/credentials-fixture-generation-plan.md.
//
// The honesty argument: the claim is frozen before the signature is applied,
// so bytes extracted after signing are byte-identical to what the helper's
// future pause-and-hand-off will emit. The extraction proof does not take
// this on faith: every assertion reference in the claim is recomputed over
// the extracted bytes and must match, and the watermarked.bound action's
// reference to the soft binding must match too. If either fails, extraction
// is wrong and nothing becomes a fixture.

import { decodeCbor, type CborValue } from './cbor'
import { content, parseStore, type Box } from './jumbf'
import { parseAssertionPayload } from './validate'

function invalid(message: string): never {
  throw new Error(`Invalid extraction: ${message}`)
}

export type ExtractedAssertion = {
  label: string
  // The exact bytes the assertion's hashed reference covers: the content
  // of the assertion's jumb box — its description box, payload box and any
  // salt — as embedded in the store.
  bytes: Uint8Array
  // The CBOR payload decoded, for semantic validation.
  decoded: CborValue
}

export type ExtractedStore = {
  claimBytes: Uint8Array
  claim: CborValue
  assertions: ExtractedAssertion[]
  activeManifest: string
}

function jumdLabel(store: Uint8Array, box: Box): string {
  const c = content(store, box)
  const toggles = c[16]
  if (!(toggles & 0x02)) invalid('description box carries no label')
  let end = 17
  while (end < c.length && c[end] !== 0) end += 1
  if (end >= c.length) invalid('unterminated label')
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(c.slice(17, end))
  } catch {
    invalid('label is not valid UTF-8')
  }
}

function boxContent(store: Uint8Array, box: Box): Uint8Array {
  return store.slice(box.start + box.headerLength, box.start + box.length)
}

export function extractStore(storeBytes: Uint8Array): ExtractedStore {
  const top = parseStore(storeBytes)
  if (top.children.length !== 2) invalid('store must hold exactly a description and one manifest')
  const manifest = top.children[1]
  if (manifest.type !== 'jumb') invalid('manifest is not a superbox')
  const manifestDesc = manifest.children[0]
  const activeManifest = jumdLabel(storeBytes, manifestDesc)

  const parts = new Map<string, Box>()
  for (const part of manifest.children.slice(1)) {
    const label = jumdLabel(storeBytes, part.children[0])
    if (parts.has(label)) invalid(`duplicate manifest part ${label}`)
    parts.set(label, part)
  }
  for (const required of ['c2pa.assertions', 'c2pa.claim.v2', 'c2pa.signature']) {
    if (!parts.has(required)) invalid(`missing manifest part ${required}`)
  }

  const claimPart = parts.get('c2pa.claim.v2')!
  if (claimPart.children.length !== 2 || claimPart.children[1].type !== 'cbor') {
    invalid('claim part must hold exactly one CBOR box')
  }
  const claimBytes = boxContent(storeBytes, claimPart.children[1])
  const claim = decodeCbor(claimBytes)

  const assertionsPart = parts.get('c2pa.assertions')!
  const assertions: ExtractedAssertion[] = []
  for (const assertionBox of assertionsPart.children.slice(1)) {
    if (assertionBox.type !== 'jumb') invalid('assertion is not a superbox')
    // The superbox content is exactly the shape the service parses — one
    // description box, one CBOR box, nothing else — so extraction validates
    // with the service's own parser rather than a lenient sketch of it.
    // Anything extra or unsupported fails loudly here, before bytes that
    // would not validate can harden into a fixture.
    const payload = boxContent(storeBytes, assertionBox)
    const parsedAssertion = parseAssertionPayload(payload)
    if (typeof parsedAssertion === 'string') invalid(`assertion ${jumdLabel(storeBytes, assertionBox.children[0])}: ${parsedAssertion}`)
    assertions.push({
      label: parsedAssertion.label,
      bytes: payload,
      decoded: parsedAssertion.decoded,
    })
  }

  return { claimBytes, claim, assertions, activeManifest }
}

async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource))
}

function asBytes(value: CborValue): Uint8Array | null {
  return value instanceof Uint8Array ? value : null
}

function referencesFrom(claim: CborValue): { url: string; hash: Uint8Array }[] {
  if (typeof claim !== 'object' || claim === null || Array.isArray(claim)) invalid('claim is not a map')
  const refs: { url: string; hash: Uint8Array }[] = []
  for (const listName of ['created_assertions', 'gathered_assertions']) {
    const list = (claim as Record<string, CborValue>)[listName]
    if (!Array.isArray(list)) continue
    for (const ref of list) {
      if (typeof ref !== 'object' || ref === null || Array.isArray(ref)) invalid('assertion reference is not a map')
      const url = (ref as Record<string, CborValue>).url
      const hash = asBytes((ref as Record<string, CborValue>).hash)
      if (typeof url !== 'string' || !hash) invalid('assertion reference lacks url or hash')
      refs.push({ url, hash })
    }
  }
  return refs
}

function labelFromUrl(url: string, activeManifest: string): string | null {
  if (!url.startsWith('self#jumbf=')) return null
  const path = url.slice('self#jumbf='.length).replace(/\/+$/, '')
  const prefix = `/c2pa/${activeManifest}/`
  const rel = path.startsWith(prefix) ? path.slice(prefix.length) : path
  const match = /^c2pa\.assertions\/(.+)$/.exec(rel)
  return match ? match[1] : null
}

// The extraction proof. Every assertion reference in the claim must recompute
// exactly over the extracted bytes — and so must the binding inside the
// actions assertion, which references the soft binding the same way the
// claim does. Anything less is not a fixture.
export async function proveExtraction(extracted: ExtractedStore): Promise<{
  checked: number
  labels: string[]
}> {
  const refs = referencesFrom(extracted.claim)
  if (refs.length === 0) invalid('claim references no assertions')
  const labels: string[] = []
  let checked = 0
  const recompute = async (ref: { url: string; hash: Uint8Array }, what: string) => {
    const label = labelFromUrl(ref.url, extracted.activeManifest)
    if (!label) invalid(`reference url does not name an assertion here: ${ref.url}`)
    const assertion = extracted.assertions.find((a) => a.label === label)
    if (!assertion) invalid(`${what} references assertion ${label} that is not in the store`)
    const recomputed = await sha256(assertion.bytes)
    if (recomputed.length !== ref.hash.length || !recomputed.every((b, i) => b === ref.hash[i])) {
      invalid(`hash mismatch on ${label}: extraction does not reproduce the ${what}'s reference`)
    }
    return label
  }
  for (const ref of refs) {
    labels.push(await recompute(ref, 'claim'))
    checked += 1
  }

  // The watermarked.bound action's soft-binding reference is part of the
  // extraction form too: it must recompute over the extracted soft-binding
  // bytes, or the fixture's binding does not describe the extracted parts.
  const actionsAssertion = extracted.assertions.find((a) => a.label === 'c2pa.actions.v2')
  if (!actionsAssertion) invalid('store carries no actions assertion')
  const actionsDecoded = actionsAssertion.decoded as Record<string, CborValue>
  const actions = actionsDecoded?.actions
  if (!Array.isArray(actions)) invalid('actions assertion is unreadable')
  const bound = actions.find(
    (a) => typeof a === 'object' && a !== null && !Array.isArray(a) && (a as Record<string, CborValue>).action === 'c2pa.watermarked.bound',
  ) as Record<string, CborValue> | undefined
  if (!bound) invalid('actions assertion carries no watermarked.bound action')
  const params = bound.parameters as Record<string, CborValue> | undefined
  const related = params?.relatedAssertions
  if (!Array.isArray(related) || related.length !== 1) invalid('watermarked.bound does not reference exactly one assertion')
  const rel = related[0] as Record<string, CborValue>
  const relUrl = rel.url
  const relHash = asBytes(rel.hash)
  if (typeof relUrl !== 'string' || !relHash) invalid('watermarked.bound reference lacks url or hash')
  labels.push(await recompute({ url: relUrl, hash: relHash }, 'watermarked.bound action'))
  checked += 1

  return { checked, labels }
}
