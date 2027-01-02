// Service-layer semantic validation for share-minimal-v1.
//
// Written fresh against signer/share-minimal-v1.md and the verified ground
// truth of what the helper constructs — not transliterated from the
// registry's checkProfile, because the registry admits the broader family
// and transliteration would import breadth the service must not have.
// Where the two layers differ the difference is deliberate and documented
// in the spec's reconciliation section.
//
// Input shape: the parsed MCS1 payloads — raw claim CBOR bytes and one
// byte array per assertion, each the full content of the assertion's jumb
// box (description box, payload box, any salt) exactly as embedded. This
// is what the envelope carries, what the hashes cover, and what the
// service can validate completely without ever seeing the photograph.

import { CborFloat, CborTag, decodeCbor, type CborValue } from './cbor'

export type ValidationResult = {
  ok: boolean
  violations: string[]
}

type AssertionPayload = {
  label: string
  decoded: CborValue
  bytes: Uint8Array
}

// The colon form only: that is what the SDK writes (verified against the
// accept fixture) and what the spec pins. Tolerance here would be a second
// spelling of the same value — exactly what a pinning validator exists to refuse.
const INSTANCE_ID = /^xmp:iid:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/
const SHA256_HEX = /^[0-9a-f]{64}$/

function isMap(v: CborValue): v is { [key: string]: CborValue } {
  // CborFloat is excluded for the same reason as CborTag: both are objects
  // carrying a single value field, and a float must not impersonate a map
  // spelled {"value": ...} any more than a tag may.
  return !!v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Uint8Array) && !(v instanceof CborTag) && !(v instanceof CborFloat)
}

function keysOf(v: CborValue): string[] {
  return isMap(v) ? Object.keys(v) : []
}

function exactKeys(v: CborValue, expected: string[]): string | null {
  const keys = keysOf(v).sort()
  const want = [...expected].sort()
  if (keys.length !== want.length || keys.some((k, i) => k !== want[i])) {
    return `keys are [${keys.join(', ')}], exactly [${want.join(', ')}] required`
  }
  return null
}

// Parse one assertion payload: jumd box, then exactly one cbor box.
// A salt may ride inside the jumd as its private box — c2sh, exactly 24
// or 40 bytes total (a 16- or 32-byte salt plus the box header), matching
// the registry's structural rule.
export function parseAssertionPayload(bytes: Uint8Array): AssertionPayload | string {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const boxAt = (off: number, limit: number) => {
    if (off + 8 > limit) return null
    const len = view.getUint32(off)
    const type = String.fromCharCode(bytes[off + 4], bytes[off + 5], bytes[off + 6], bytes[off + 7])
    if (len < 8 || off + len > limit) return null
    return { type, start: off, bodyStart: off + 8, end: off + len }
  }
  const jumd = boxAt(0, bytes.length)
  if (!jumd || jumd.type !== 'jumd') return 'assertion does not start with its description box'

  // jumd content: kind(4) + uuid-remainder(12) + toggles(1), then label,
  // then optional id/signature skips, then optional private box.
  let off = jumd.bodyStart
  if (off + 17 > jumd.end) return 'truncated description box'
  // The content-type UUID is sixteen bytes, all sixteen of them part of
  // the type identity: 'cbor' followed by the fixed C2PA suffix. Checking
  // only the ASCII prefix would accept boxes whose remaining bytes are
  // wrong — a parser-differential surface against every other reader.
  const CBOR_UUID = [0x63, 0x62, 0x6f, 0x72, 0x00, 0x11, 0x00, 0x10, 0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71]
  const kind = String.fromCharCode(bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3])
  if (kind !== 'cbor') return `assertion description kind is ${kind}, not cbor`
  for (let i = 0; i < 16; i += 1) {
    if (bytes[off + i] !== CBOR_UUID[i]) return 'assertion description UUID suffix does not match the cbor content type'
  }
  const toggles = bytes[off + 16]
  // Label present and requestable are both required, not merely the label
  // bit — a label the verifier may not request is not the assertion's
  // identity in any sense the claim references can rely on, and every real
  // assertion carries both (the oracle's toggles are uniformly 0x13).
  if ((toggles & 0x03) !== 0x03) return 'assertion description must present its label and mark it requestable'
  off += 17
  let label: string | null = null
  if (toggles & 0x02) {
    let end = off
    while (end < jumd.end && bytes[end] !== 0) end += 1
    if (end >= jumd.end) return 'unterminated assertion label'
    // Fatal, BOM-preserving — the same decoding the jumd reader applies.
    // Lenient decoding turns malformed bytes into replacement characters,
    // and stripping a leading BOM renames the label: either way two
    // distinct byte spellings collapse into one identity, and the label is
    // exactly what claim references are matched against.
    try {
      label = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.slice(off, end))
    } catch {
      return 'assertion label is not valid UTF-8'
    }
    off = end + 1
  }
  if (!label) return 'assertion carries no label'
  if (toggles & 0x04) off += 4
  if (toggles & 0x08) off += 32
  if (toggles & 0x10) {
    const priv = boxAt(off, jumd.end)
    if (!priv) return 'malformed private box in description'
    const privLen = priv.end - priv.start
    // Exactly a salt: the box total is the header plus 16 or 32 bytes —
    // nothing in between, nothing beyond, no other type. A length merely
    // bounded above would admit any smaller shape a encoder never emits.
    if (priv.type !== 'c2sh' || (privLen !== 24 && privLen !== 40)) {
      return 'assertion carries a private box other than a salt'
    }
    off = priv.end
  }
  if (off !== jumd.end) return 'description box has trailing bytes'

  if (jumd.end >= bytes.length) return 'assertion has no payload box'
  const cborBox = boxAt(jumd.end, bytes.length)
  if (!cborBox || cborBox.type !== 'cbor') return 'assertion payload is not a single CBOR box'
  if (cborBox.end !== bytes.length) return 'trailing bytes after the CBOR payload'

  try {
    const decoded = decodeCbor(bytes.slice(cborBox.bodyStart, cborBox.end))
    return { label, decoded, bytes }
  } catch (e) {
    return `assertion CBOR unreadable: ${(e as Error).message}`
  }
}

async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource))
}

function bytesEqual(a: Uint8Array, b: CborValue): boolean {
  return b instanceof Uint8Array && a.length === b.length && a.every((v, i) => v === b[i])
}

const CLAIM_KEYS = [
  'instanceID', 'claim_generator_info', 'signature',
  'created_assertions', 'gathered_assertions', 'dc:title', 'alg',
]

// validateClaim — the strictest-point rules for the claim itself.
// The signature self-reference is validated for form, not identity: the
// manifest UUID is generated inside the helper's build, so the service
// cannot know it a priori — it can require a well-formed absolute
// self-reference to the manifest's own signature box and no more.
export function validateClaim(claimBytes: Uint8Array): ValidationResult & {
  claim?: CborValue
} {
  const violations: string[] = []
  let claim: CborValue
  try {
    claim = decodeCbor(claimBytes)
  } catch (e) {
    return { ok: false, violations: [`claim unreadable: ${(e as Error).message}`] }
  }
  if (!isMap(claim)) return { ok: false, violations: ['claim is not a map'] }

  const keyProblem = exactKeys(claim, CLAIM_KEYS)
  if (keyProblem) violations.push(`claim: ${keyProblem}`)
  if (claim['dc:title'] !== 'photograph.jpg') {
    violations.push('claim.dc:title: must be exactly photograph.jpg — constant, never user-controlled')
  }
  if (typeof claim.instanceID !== 'string' || !INSTANCE_ID.test(claim.instanceID)) {
    violations.push('claim.instanceID: must be an xmp:iid UUID')
  }
  if (claim.alg !== 'sha256') violations.push('claim.alg: must be sha256')
  const SIGNATURE_REF = /^self#jumbf=\/c2pa\/urn:c2pa:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\/c2pa\.signature$/
  if (typeof claim.signature !== 'string' || !SIGNATURE_REF.test(claim.signature)) {
    violations.push('claim.signature: must be the absolute self-reference to this manifest\'s signature')
  }

  const generator = claim.claim_generator_info
  if (!isMap(generator)) {
    violations.push('claim.claim_generator_info: must be a single map')
  } else {
    const genProblem = exactKeys(generator, ['name', 'version', 'org.contentauth.c2pa_rs'])
    if (genProblem) violations.push(`claim.claim_generator_info: ${genProblem}`)
    if (generator.name !== 'Manorama') violations.push('claim.claim_generator_info.name: must be Manorama')
    for (const field of ['version', 'org.contentauth.c2pa_rs']) {
      if (typeof generator[field] !== 'string' || (generator[field] as string).length > 32) {
        violations.push(`claim.claim_generator_info.${field}: must be a short string`)
      }
    }
  }

  const expectRefs = (list: CborValue, labels: string[], listName: string) => {
    if (!Array.isArray(list)) {
      violations.push(`claim.${listName}: must be an array`)
      return
    }
    const urls = list.map((ref) => (isMap(ref) && typeof ref.url === 'string' ? ref.url : '(malformed)'))
    const want = labels.map((l) => `self#jumbf=c2pa.assertions/${l}`).sort()
    if (JSON.stringify([...urls].sort()) !== JSON.stringify(want)) {
      violations.push(`claim.${listName}: must reference exactly [${labels.join(', ')}]`)
    }
    for (const ref of list) {
      if (!isMap(ref)) {
        violations.push(`claim.${listName}: malformed reference`)
        continue
      }
      const refProblem = exactKeys(ref, ['url', 'hash'])
      if (refProblem) violations.push(`claim.${listName} reference: ${refProblem}`)
      if (!(ref.hash instanceof Uint8Array) || ref.hash.length !== 32) {
        violations.push(`claim.${listName} reference: hash must be 32 bytes`)
      }
    }
  }
  expectRefs(claim.created_assertions, ['c2pa.ingredient.v3', 'c2pa.actions.v2', 'c2pa.hash.data'], 'created_assertions')
  expectRefs(claim.gathered_assertions, ['c2pa.soft-binding', 'im.creds.withdrawal'], 'gathered_assertions')

  return { ok: violations.length === 0, violations, claim }
}

// validateAssertions — semantic rules per label, plus the recomputation
// obligations: reference hashes are recomputed over the exact assertion
// bytes, never trusted as presented.
export async function validateAssertions(payloads: Uint8Array[]): Promise<ValidationResult> {
  const violations: string[] = []
  const parsed: AssertionPayload[] = []
  const seen = new Set<string>()
  for (const payload of payloads) {
    const result = parseAssertionPayload(payload)
    if (typeof result === 'string') {
      violations.push(result)
      continue
    }
    if (seen.has(result.label)) {
      violations.push(`duplicate assertion ${result.label}`)
      continue
    }
    seen.add(result.label)
    parsed.push(result)
  }
  const required = ['c2pa.ingredient.v3', 'c2pa.soft-binding', 'im.creds.withdrawal', 'c2pa.actions.v2', 'c2pa.hash.data']
  for (const label of required) {
    if (!seen.has(label)) violations.push(`missing required assertion ${label}`)
  }
  // Nothing else may be present. The pigeonhole argument (exactly five
  // payloads, five required labels) already excludes strangers, but a
  // validation boundary states its rules — it does not rely on arithmetic.
  for (const label of seen) {
    if (!required.includes(label)) violations.push(`unexpected assertion ${label} — the service signs exactly the required five`)
  }
  if (violations.length) return { ok: false, violations }

  const byLabel = new Map(parsed.map((p) => [p.label, p]))
  const hashCache = new Map<string, Uint8Array>()
  const hashOf = async (label: string) => {
    if (!hashCache.has(label)) hashCache.set(label, await sha256(byLabel.get(label)!.bytes))
    return hashCache.get(label)!
  }

  // --- c2pa.ingredient.v3: the unsigned parent witness, exactly ---
  const ingredient = byLabel.get('c2pa.ingredient.v3')!.decoded
  if (!isMap(ingredient)) {
    violations.push('ingredient: not a map')
  } else {
    const problem = exactKeys(ingredient, ['relationship', 'dc:title', 'dc:format', 'instanceID'])
    if (problem) violations.push(`ingredient: ${problem}`)
    if (ingredient.relationship !== 'parentOf') violations.push('ingredient.relationship: must be parentOf')
    if (ingredient['dc:title'] !== 'source.jpg') violations.push('ingredient.dc:title: must be exactly source.jpg')
    if (ingredient['dc:format'] !== 'image/jpeg') violations.push('ingredient.dc:format: must be image/jpeg')
    if (typeof ingredient.instanceID !== 'string' || !INSTANCE_ID.test(ingredient.instanceID)) {
      violations.push('ingredient.instanceID: must be an xmp:iid UUID')
    }
  }

  // --- c2pa.soft-binding: schema-1, 61 bits, whole-image, nothing else ---
  const soft = byLabel.get('c2pa.soft-binding')!.decoded
  if (!isMap(soft)) {
    violations.push('soft-binding: not a map')
  } else {
    const problem = exactKeys(soft, ['alg', 'blocks'])
    if (problem) violations.push(`soft-binding: ${problem}`)
    if (soft.alg !== 'com.adobe.trustmark.P') violations.push('soft-binding.alg: must be com.adobe.trustmark.P')
    if (!Array.isArray(soft.blocks) || soft.blocks.length !== 1) {
      violations.push('soft-binding.blocks: exactly one block required')
    } else {
      const block = soft.blocks[0]
      if (!isMap(block)) {
        violations.push('soft-binding block: not a map')
      } else {
        const bp = exactKeys(block, ['scope', 'value'])
        if (bp) violations.push(`soft-binding block: ${bp}`)
        if (!isMap(block.scope) || Object.keys(block.scope).length !== 0) {
          violations.push('soft-binding scope: must be empty — whole-image bindings only')
        }
        const value = block.value
        if (!(value instanceof Uint8Array)) {
          violations.push('soft-binding value: must be bytes')
        } else {
          const text = String.fromCharCode(...value)
          if (!/^1\*[01]{61}$/.test(text)) {
            violations.push('soft-binding value: must be schema 1 — "1*" followed by exactly 61 bits')
          }
        }
      }
    }
  }

  // --- im.creds.withdrawal: the commitment, exact shape ---
  const withdrawal = byLabel.get('im.creds.withdrawal')!.decoded
  if (!isMap(withdrawal)) {
    violations.push('withdrawal: not a map')
  } else {
    const problem = exactKeys(withdrawal, ['alg', 'hash'])
    if (problem) violations.push(`withdrawal: ${problem}`)
    if (withdrawal.alg !== 'sha256') violations.push('withdrawal.alg: must be sha256')
    if (typeof withdrawal.hash !== 'string' || !SHA256_HEX.test(withdrawal.hash)) {
      violations.push('withdrawal.hash: must be 64 lowercase hex characters')
    }
  }

  // --- c2pa.actions.v2: exactly the helper's three ---
  const actions = byLabel.get('c2pa.actions.v2')!.decoded
  if (!isMap(actions) || !Array.isArray(actions.actions)) {
    violations.push('actions: unreadable')
  } else {
    const ap = exactKeys(actions, ['actions'])
    if (ap) violations.push(`actions: ${ap}`)
    const names = actions.actions.map((a) => (isMap(a) && typeof a.action === 'string' ? a.action : '(malformed)'))
    const wantNames = ['c2pa.opened', 'c2pa.transcoded', 'c2pa.watermarked.bound'].sort()
    if (JSON.stringify([...names].sort()) !== JSON.stringify(wantNames)) {
      violations.push(`actions: must be exactly [${wantNames.join(', ')}], found [${names.join(', ')}]`)
    }
    for (const act of actions.actions) {
      if (!isMap(act) || typeof act.action !== 'string') {
        violations.push('actions: malformed action')
        continue
      }
      if (act.action === 'c2pa.opened') {
        const problem = exactKeys(act, ['action', 'parameters'])
        if (problem) violations.push(`actions.opened: ${problem}`)
        const params = act.parameters
        if (!isMap(params) || exactKeys(params, ['ingredients'])) {
          violations.push('actions.opened.parameters: must be exactly {ingredients}')
        } else if (!Array.isArray(params.ingredients) || params.ingredients.length !== 1) {
          violations.push('actions.opened.ingredients: exactly one reference required')
        } else {
          const ref = params.ingredients[0]
          if (!isMap(ref)) {
            violations.push('actions.opened: malformed ingredient reference')
          } else if (exactKeys(ref, ['url', 'hash'])) {
            violations.push(`actions.opened reference: ${exactKeys(ref, ['url', 'hash'])}`)
          } else if (ref.url !== 'self#jumbf=c2pa.assertions/c2pa.ingredient.v3') {
            violations.push('actions.opened: must reference the ingredient assertion')
          } else {
            const recomputed = await hashOf('c2pa.ingredient.v3')
            if (!bytesEqual(recomputed, ref.hash)) {
              violations.push('actions.opened: ingredient reference hash does not recompute — not the assertion in this envelope')
            }
          }
        }
      }
      if (act.action === 'c2pa.transcoded') {
        const problem = exactKeys(act, ['action'])
        if (problem) violations.push(`actions.transcoded: ${problem}`)
      }
      if (act.action === 'c2pa.watermarked.bound') {
        const problem = exactKeys(act, ['action', 'parameters'])
        if (problem) violations.push(`actions.bound: ${problem}`)
        const params = act.parameters
        if (!isMap(params) || exactKeys(params, ['relatedAssertions'])) {
          violations.push('actions.bound.parameters: must be exactly {relatedAssertions}')
        } else if (!Array.isArray(params.relatedAssertions) || params.relatedAssertions.length !== 1) {
          violations.push('actions.bound.relatedAssertions: exactly one reference required')
        } else {
          const ref = params.relatedAssertions[0]
          if (!isMap(ref)) {
            violations.push('actions.bound: malformed soft-binding reference')
          } else if (exactKeys(ref, ['url', 'hash'])) {
            violations.push(`actions.bound reference: ${exactKeys(ref, ['url', 'hash'])}`)
          } else if (ref.url !== 'self#jumbf=c2pa.assertions/c2pa.soft-binding') {
            violations.push('actions.bound: must reference the soft-binding assertion')
          } else {
            const recomputed = await hashOf('c2pa.soft-binding')
            if (!bytesEqual(recomputed, ref.hash)) {
              violations.push('actions.bound: soft-binding reference hash does not recompute — not the assertion in this envelope')
            }
          }
        }
      }
    }
  }

  // --- c2pa.hash.data: shape only — the asset is absent by design ---
  const hard = byLabel.get('c2pa.hash.data')!.decoded
  if (!isMap(hard)) {
    violations.push('hash.data: not a map')
  } else {
    const problem = exactKeys(hard, ['exclusions', 'name', 'alg', 'hash', 'pad'])
    if (problem) violations.push(`hash.data: ${problem}`)
    if (hard.name !== 'jumbf manifest') violations.push('hash.data.name: must be "jumbf manifest"')
    if (hard.alg !== 'sha256') violations.push('hash.data.alg: must be sha256')
    if (!(hard.hash instanceof Uint8Array) || hard.hash.length !== 32) {
      violations.push('hash.data.hash: must be 32 bytes')
    }
    if (!(hard.pad instanceof Uint8Array) || hard.pad.some((b) => b !== 0)) {
      violations.push('hash.data.pad: must be zero bytes')
    }
    if (!Array.isArray(hard.exclusions) || hard.exclusions.length < 1 || hard.exclusions.length > 4) {
      violations.push('hash.data.exclusions: a short list is required')
    } else {
      // Ranges must march forward: overlapping or regressing exclusions are
      // how a byte region gets hashed twice or skipped silently. Adjacent is
      // fine — the end of one may be the start of the next. Malformed entries
      // never move the frontier, or one bad apple would launder the rest.
      let frontier = 0
      for (const ex of hard.exclusions) {
        if (!isMap(ex) || exactKeys(ex, ['start', 'length'])
          || typeof ex.start !== 'number' || typeof ex.length !== 'number'
          || !Number.isSafeInteger(ex.start) || !Number.isSafeInteger(ex.length)
          || ex.start < 0 || ex.length < 1) {
          violations.push('hash.data.exclusions: malformed entry')
          continue
        }
        if (ex.start < frontier) {
          violations.push('hash.data.exclusions: ranges must not overlap or regress')
        } else {
          frontier = ex.start + ex.length
        }
      }
    }
  }

  return { ok: violations.length === 0, violations }
}

// validateServiceInput — the service's entry point. Beyond validating the
// claim and the assertions on their own terms, it cross-checks every
// reference the claim makes: each must name a supplied assertion, and its
// hash must equal SHA-256 over that assertion's exact bytes. A claim whose
// references do not recompute over the envelope it arrived in is not
// signed, however well-formed each piece looks alone.
export async function validateServiceInput(
  claimBytes: Uint8Array,
  payloads: Uint8Array[],
): Promise<ValidationResult> {
  const claimResult = validateClaim(claimBytes)
  const assertionsResult = await validateAssertions(payloads)
  const violations = [...claimResult.violations, ...assertionsResult.violations]

  if (claimResult.claim && isMap(claimResult.claim)) {
    const byLabel = new Map<string, Uint8Array>()
    for (const payload of payloads) {
      const parsed = parseAssertionPayload(payload)
      if (typeof parsed !== 'string') byLabel.set(parsed.label, payload)
    }
    for (const listName of ['created_assertions', 'gathered_assertions']) {
      const list = claimResult.claim[listName]
      if (!Array.isArray(list)) continue
      for (const ref of list) {
        if (!isMap(ref) || typeof ref.url !== 'string' || !(ref.hash instanceof Uint8Array)) continue
        const label = ref.url.replace(/^self#jumbf=c2pa\.assertions\//, '')
        if (label === ref.url) continue // not an assertion reference form — structural rules report it
        const bytes = byLabel.get(label)
        if (!bytes) {
          violations.push(`claim.${listName}: references ${label} but no such assertion is in the envelope`)
          continue
        }
        const recomputed = await sha256(bytes)
        if (!bytesEqual(recomputed, ref.hash)) {
          violations.push(`claim.${listName}: reference hash for ${label} does not recompute over the supplied assertion`)
        }
      }
    }
  }

  return { ok: violations.length === 0, violations }
}
