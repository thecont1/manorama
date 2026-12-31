# share-minimal-v1 — semantic signing contract

Status: draft specification, derived from what the pilot signer
(`crates/durable`) actually constructs and what the threat model
(`docs/credentials-w3-threat-model.md`) requires the service to enforce.
Nothing here is deployed. The framing layer — byte-level envelope
structure — is already implemented and tested in `signer/contract.ts`;
this document specifies what the service validates **inside** the frame
before it signs. Where this document and an implementation disagree, the
implementation is wrong until the owner amends this document.

The rule that generates all others: **the service rejects anything it
cannot parse completely.** Tolerance is how confused deputies are born.

## 1. What a signing request is

The Mac's helper builds a C2PA claim for one photograph, pauses before
the signing step, and hands the service: the exact claim bytes, the
assertion box bytes, the challenged single-use token answer, and the
digest of the certificate the client expects. The envelope is MCS1-framed
(`signer/contract.ts`). The service's job is to decide whether this exact
claim may bear the Manorama signature — and to reconstruct, never copy,
the to-be-signed bytes.

## 2. The claim — required shape

The claim CBOR must parse completely as a C2PA claim and satisfy every
rule below. Any violation is rejection.

| Field | Required value |
|---|---|
| `claim_version` | `2` |
| `claim_generator` / `claim_generator_info` | exactly one entry, name `Manorama`; version present, unconstrained in content (the client pins its own) |
| `title` | `photograph.jpg` — constant, carries no information, never user-controlled |
| `format` | `image/jpeg` — the only format this policy signs |
| `instance_id` | one `xmp:iid:` UUID, freshly generated per signing; the service cannot verify freshness and does not pretend to — uniqueness is the client's custody record's job |
| No other fields | a claim carrying anything else — vendor extensions, thumbnails, metadata assertions inlined into the claim — is rejected |

Rationale for the austerity: every field the service cannot interpret is
a field through which a malicious customer smuggles meaning the service
signs blindly. The claim is a locator binding, not a container format.

## 3. The assertions — exactly four, at most five

`assertionCount` in the envelope is 4 or 5: the four required assertions,
plus at most one optional parent ingredient assertion. The service
validates each by label, structure and content.

### 3.1 `c2pa.actions.v2` — required

Must parse as an actions assertion with exactly three actions, in any
order, and nothing else:

| Action | Parameters |
|---|---|
| `c2pa.opened` | `ingredientIds` containing exactly the parent ingredient's instance id — the service checks the id is the one the ingredient assertion declares |
| `c2pa.transcoded` | no parameters beyond the permitted boilerplate |
| `c2pa.watermarked.bound` | `relatedAssertions` referencing exactly the soft-binding assertion in this same claim, by `self#jumbf` reference, with the hash the service itself recomputes from the assertion box bytes |

No other action is permitted. In particular nothing claiming capture,
editing provenance, publication, or any creative work — the watermark is
a locator for sharing history, and the actions say exactly what happened
to the bytes: opened, transcoded, watermark bound. Nothing more.

### 3.2 `c2pa.soft-binding` — required

Must parse completely and satisfy:

- `alg` is exactly the watermark algorithm identifier the pilot uses
  (`com.adobe.trustmark.P` today — pinned, not pattern-matched)
- the block list contains exactly one block
- the encoded value is the 61-bit code in the pilot's framing
  (`1*` prefix + bits)
- **the service does not learn the code as a secret** — it sees the
  assertion content because the assertion is in the signed manifest,
  which is public in the sharing copy. What never crosses the boundary
  is the *preimage binding material* — the withdrawal secret — see 3.4.
  The code itself is not confidential; its presence in the pixels is the
  locator, its presence here is the index.

Rejection cases: wrong algorithm, multiple blocks, malformed bit string,
any additional fields.

### 3.3 The hard binding — required, auto-generated

The C2PA SDK emits the hard binding (exclusion-based hash over the JPEG)
itself. The service therefore does not validate its content directly —
it validates that the claim's referenced hard-binding assertion is the
one the reconstruction step produces (§5), which is a stronger check:
the service never sees a client-influenced hard binding at all.

### 3.4 `im.creds.withdrawal` — required

Must parse completely and satisfy:

- `alg` is `sha256`
- `hash` is exactly 32 bytes (64 hex characters in the JSON encoding)
- nothing else

The hash is the withdrawal commitment: a digest of the secret that later
proves withdrawal authority. The service sees only the commitment —
never the preimage. This is the property that makes withdrawal secrets
safe even under full service compromise, and the service validates shape
only because content validation is impossible by construction. Anything
beyond `alg` and `hash` — a URL, a hint, a nonce field — is rejection.

### 3.5 The parent ingredient — optional, at most one

If present: exactly one ingredient assertion, `relationship` exactly
`parentOf`, `format` `image/jpeg`, `instance_id` matching the id the
opened action references, `title` exactly `source.jpg` — constant, for
the same reason the claim title is constant: a user-controlled string is
meaning the service would sign blindly. **The ingredient carries no validation
data, no active manifest reference, no thumbnail** — it is the unsigned
witness that a source photograph existed, not a provenance chain. A
signed parent is out of policy entirely: share-minimal does not import
or vouch for upstream provenance (see the plan's treatment of
already-signed inputs — refused before this point is ever reached).

## 4. What the service recomputes

Nothing the client supplies is trusted where the service can compute the
answer itself:

1. **Every salted assertion reference.** The actions assertion's
   reference to the soft binding carries a hash; the service recomputes
   the hash over the actual soft-binding box bytes and compares. A
   mismatch — including a placeholder digest that would pass a shallow
   signature check — is rejection.
2. **The claim's assertion references.** The claim indexes its
   assertions by hashed reference; the service recomputes each over the
   supplied boxes. The boxes are the ones that will be embedded, so the
   reconstruction is exact.
3. **The COSE signing input.** The service rebuilds the to-be-signed
   structure from the pinned certificate chain, the approved claim, and
   the sigTst layout — the client's envelope is a carrier for
   ingredients, never a source of signing bytes.

## 5. Reconstruction, then signature, then timestamp

In order, each step gated on the last:

1. Validate framing (implemented).
2. Validate the claim (§2) and assertions (§3) — full parse, nothing
   unknown tolerated.
3. Recompute and cross-check every reference (§4).
4. Check the certificate digest against the pinned enrolment (rotation
   overlaps may admit two; never more, never expired ones — lifetimes
   are the runbook's data).
5. Check session, installation key answer, challenge consumption — the
   authentication layer, specified separately.
6. Reconstruct the exact COSE signing input.
7. Sign with the key service. Convert DER to fixed-length r‖s — short
   and high-bit integer cases are fixture-covered before integration.
8. Timestamp the signature. **Failure here fails the whole request** —
   the photograph is not ready to publish; there is no unsigned-timestamp
   fallback, because the timestamp is what lets the evidence survive
   certificate expiry.
9. Return signature and timestamp. Log request id, policy version,
   outcome, duration — never codes, claims, assertion contents or tokens.

## 6. Rejection fixtures — the accept/reject contract's spine

Each row is one fixture pair (accept / reject-by-one-mutation). The
accept fixtures come from real helper output; rejects are single,
surgical mutations — never compounded, so a rejection proves the check
fires, not just that the fixture is broken somewhere.

| # | Mutation | Must reject because |
|---|---|---|
| R1 | extra claim field added | §2 austerity |
| R2 | actions missing `watermarked.bound` | §3.1 — unsigned binding would float free of the actions record |
| R3 | actions carrying `c2pa.created` or any capture claim | §3.1 — provenance inflation |
| R4 | soft-binding wrong algorithm string | §3.2 |
| R5 | soft-binding hash reference points at the wrong bytes | §4.1 recompute |
| R6 | withdrawal hash wrong length | §3.4 |
| R7 | withdrawal assertion carrying an extra field | §3.4 |
| R8 | two ingredient assertions | §3.5 at most one |
| R9 | ingredient `relationship` not `parentOf` | §3.5 |
| R10 | ingredient carrying validation data or a thumbnail | §3.5 |
| R11 | certificate digest not in the current enrolment set | §5.4 |
| R12 | replayed challenge | threat model T1.1 |
| R13 | correct shape, one byte flipped inside the claim CBOR | full-parse must notice |
| R14 | DER signature conversion: short r, high-bit s, both | §5.7 conversion correctness (accept-side fixture — must verify after conversion) |
| R15 | valid claim, timestamp authority unavailable | fail closed — no output at all |
| R16 | claim valid in every way but 1 byte over the payload cap | framing layer, already covered in contract tests |

The shared-fixture rule from the execution plan applies: these same
fixtures run against the registry's admission logic, and divergent
answers are release-blocking.

## 7. Explicit non-goals

- The service does not inspect pixels, JPEG structure or metadata. It
  cannot know what the claim is *about* beyond what the claim says —
  and the claim says almost nothing, deliberately.
- No provenance import. Signed parents, validation statuses, upstream
  chains: out of policy.
- No freshness promises beyond the challenge window. The watermark's
  durability is the product's evidence layer; the signing service is a
  narrow gate in front of a key.
