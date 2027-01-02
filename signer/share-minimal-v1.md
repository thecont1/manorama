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

## 0. Two layers, one profile — read this first

`share-minimal-v1` is enforced at two different strictness levels, and
this document is wrong everywhere it conflates them:

- **The signing service is the strictest point.** It signs exactly one
  shape: what the Manorama helper constructs. Constant titles, exactly
  the actions the helper emits, schema-1 (61-bit) TrustMark values, the
  withdrawal commitment always present. Anything else is rejection,
  because anything else is not a claim this system meant to make.
- **The registry admits a deliberately broader family** — the same
  profile interpreted for enrolment of conforming signers generally.
  That admission logic already exists, implemented and fixtured, in the
  c2pa-viewer checkout: `api/src/registration.js` (`inspectStore` +
  `checkProfile` + `admitStore`), with a negative-fixture suite in
  `fixtures/registry/`. It accepts the closed title vocabulary
  (`photograph`/`image`/`source` with an image extension), TrustMark
  schemas 1/2/3 (61/68/75 bits — 40-bit BCH_SUPER refused for collision
  reasons), 1–16 C2PA-predefined actions, and stores *without* a
  withdrawal commitment (which are then simply not withdrawable).

The relationship is containment: **everything the service signs must be
registry-admissible; not everything registry-admissible may be signed.**
The shared-fixture rule follows: accept fixtures must pass both layers,
and a reject fixture must state which layer is decisive. Where the two
layers would answer differently, the fixture is not shared — it belongs
to one layer's own suite.

The remainder of this document specifies the **service** layer except
where it explicitly cites the registry. Corrections against the first
draft of this document, which conflated the layers, are marked
*(reconciled)*.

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
rule below. Any violation is rejection. *(ground-truth reconciled against
real helper output, 1 January 2027 — the first draft of this section was
written against the engine's decoded view, which normalises names; the
raw claim is what is signed and what the service validates.)*

The claim carries exactly seven keys — no more, no fewer:

| Key | Required value |
|---|---|
| `dc:title` | exactly `photograph.jpg` — constant, carries no information, never user-controlled. *(the registry admits the closed vocabulary `photograph`/`image`/`source` with an image extension, because free text cannot be told apart from a filename and a filename is personal data; the service pins the one constant the helper emits)* |
| `instanceID` | one `xmp:iid:` UUID, freshly generated per signing; the service cannot verify freshness and does not pretend to — uniqueness is the client's custody record's job |
| `alg` | exactly `sha256` |
| `signature` | an absolute self-reference: `self#jumbf=/c2pa/urn:c2pa:<uuid>/c2pa.signature`. Validated for form, not identity — the manifest UUID is generated inside the helper's build and the service cannot know it a priori |
| `claim_generator_info` | a single map with exactly `name` (exactly `Manorama`), `version` (short string), `org.contentauth.c2pa_rs` (the SDK version, short string) |
| `created_assertions` | references to exactly the ingredient, actions and hard-binding assertions |
| `gathered_assertions` | references to exactly the soft-binding and withdrawal assertions |

Ground-truth notes a reader needs:

- Real v2 claims **split the assertion references** into created and
  gathered exactly as above — this is what the SDK emits, and the split
  is pinned because it is part of the construction shape.
- The claim carries **no `dc:format`** — the SDK drops it in v2 output
  even though the builder definition includes it. The format constraint
  is enforced on the ingredient instead.
- References use the **relative** url form
  (`self#jumbf=c2pa.assertions/<label>`); the signature field alone uses
  the absolute form. Both shapes appear in one claim.
- Every reference is exactly `{url, hash}` with a 32-byte hash.
- There is no literal `claim_version` key in the raw CBOR; the v2
  structure is evident from the keys themselves. The engine synthesises
  `claim_version: 2` in its decoded view, which is what the registry
  validates against — another reason the service validates raw structure
  rather than the engine's interpretation.

Type-level strictness applies across the whole envelope, claim and
assertions alike — these are parse-time rejections, not field rules:

- CBOR **map keys are text strings only**. A numeric key is never coerced
  or compared by spelling; the map is malformed.
- **Floats are not integers.** CBOR major type 7 decodes in its own type
  and can never satisfy an integer-typed field, even when integral-valued
  (float64 `1.0` is not the integer `1` — the distinction is a type pin,
  not a value pin).
- **Assertion labels are fatal-decoded UTF-8 with the BOM preserved.** A
  malformed sequence is rejection, never a replacement character; a
  leading U+FEFF stays part of the label, because the label is the exact
  identity claim references are matched against.

Rationale for the austerity: every field the service cannot interpret is
a field through which a malicious customer smuggles meaning the service
signs blindly. The claim is a locator binding, not a container format.

## 3. The assertions — exactly five

`assertionCount` in the envelope is 4 or 5 at the framing layer, but the
service signs exactly five assertions — hard binding, actions, soft
binding, withdrawal and the parent ingredient — because the helper emits
exactly five on every sharing copy. The count-4 framing exists so that a
missing-assertion input reaches semantic validation and earns its named
rejection, rather than dying unnamed at the frame boundary. The ingredient
is not optional: an opened action must reference a parent, and the parent
is always present in anything the helper produces. The service validates
each assertion by label, structure and content — exactly those five labels,
never an unknown sixth riding in place of a required one.

### 3.1 `c2pa.actions.v2` — required

Service layer: exactly the three actions the helper emits, in any
order, and nothing else. *(reconciled: the registry admits 1–16
C2PA-predefined actions — the complete Table 4 vocabulary — requiring
only that a `c2pa.watermarked.bound` action referencing the soft binding
is present. The service is stricter because it signs intent, not
membership.)* The three:

| Action | Parameters |
|---|---|
| `c2pa.opened` | `parameters.ingredients` — exactly one hashed reference `{url, hash}` (nothing else on the reference object) to `self#jumbf=c2pa.assertions/c2pa.ingredient.v3`; the hash must recompute over the ingredient assertion's exact bytes. This is the raw form: the builder definition writes `ingredientIds`, and the SDK converts it to hashed references at freeze time (§3.5) |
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
  (`1*` prefix + bits). *(reconciled: the registry additionally admits
  schemas 2 and 3 — 68 and 75 bits — and refuses 40-bit BCH_SUPER
  because identifiers that short collide by chance at registry scale and
  a collision is a wrong manifest shown for someone's photograph. The
  service pins schema 1 because that is what the helper encodes)*
- **the service does not learn the code as a secret** — it sees the
  assertion content because the assertion is in the signed manifest,
  which is public in the sharing copy. What never crosses the boundary
  is the *preimage binding material* — the withdrawal secret — see 3.4.
  The code itself is not confidential; its presence in the pixels is the
  locator, its presence here is the index.

Rejection cases: wrong algorithm, multiple blocks, malformed bit string,
any additional fields.

### 3.3 The hard binding — required, auto-generated, honestly limited

The C2PA SDK emits the hard binding (exclusion-based hash over the JPEG)
itself. The service validates the supplied assertion's structure and
cross-checks the claim's reference against its exact bytes — but it
**cannot verify that the digest describes the photograph**, because the
photograph never crosses the boundary. A client-influenced hard binding
is therefore not excluded by validation: what is excluded is a hard
binding that does not match its claim reference or violates the pinned
shape. The digest's correspondence to the asset is enforced where the
asset exists — in the helper, which verifies the final signed JPEG after
assembly — not at the service. This limit is deliberate, not an oversight:
it is the price of the service never seeing the photograph, and the
threat model prices it in.

The pinned shape the service does enforce, exactly:

- exactly five keys — `exclusions`, `name`, `alg`, `hash`, `pad`
- `name` exactly `jumbf manifest`; `alg` exactly `sha256`
- `hash` a 32-byte byte string
- `pad` a byte string of zero bytes only — the pad is reserved length,
  not a channel; any nonzero byte is rejection, as is a non-bytes value
- `exclusions` a list of one to four entries, each exactly `{start,
  length}` with both values non-negative safe integers and `length` at
  least 1. Ranges must march forward without overlapping or regressing —
  adjacent is fine, the end of one may be the start of the next. A
  malformed entry is rejection in its own right and never advances the
  frontier, or one bad entry would launder the rest.

### 3.4 `im.creds.withdrawal` — required at the service, optional at the registry

*(reconciled: the registry admits stores without this assertion — they
are simply never withdrawable through the API. The service requires it
on every signature, because Manorama's product promise is that every
signed copy is withdrawable by its maker. The MCS1 envelope's assertion
counts of 4 or 5 are framing tolerance, not optionality — the service
signs exactly five assertions (§3), the ingredient among them, and the
count-4 admission exists so a missing-assertion input reaches semantic
validation and earns its named rejection — while registry-admissible
stores can carry as few as 3.)*

Must parse completely and satisfy:

- `alg` is `sha256`
- `hash` is exactly 64 lowercase hexadecimal characters, encoded as a CBOR
  text string — this is the required representation on the wire, not a
  JSON-only encoding detail. (The helper writes the commitment as hex text;
  the validator pins that form because constant shape is the contract.)
- nothing else

The hash is the withdrawal commitment: a digest of the secret that later
proves withdrawal authority. The service sees only the commitment —
never the preimage. This is the property that makes withdrawal secrets
safe even under full service compromise, and the service validates shape
only because content validation is impossible by construction. Anything
beyond `alg` and `hash` — a URL, a hint, a nonce field — is rejection.

### 3.5 The parent ingredient — required, exactly one

Exactly one ingredient assertion with exactly four keys —
`relationship` exactly `parentOf`, `dc:format` exactly `image/jpeg`,
`dc:title` exactly `source.jpg` at the service layer (constant, for the
same reason the claim title is constant), `instanceID` a valid xmp:iid
UUID. *(ground-truth reconciled: raw keys are `dc:title`/`dc:format`/
`instanceID`; the engine normalises them in its decoded view. The opened
action references the ingredient through a one-entry `ingredients` list
of hashed references — not `ingredientIds` as the builder definition
writes it; the SDK converts. The registry admits the neutral vocabulary
here too, and refuses ingredients carrying validation data, manifests or
thumbnails — the `neg-ingredient-manifest` and `neg-ingredient-title`
fixtures.)* **The ingredient carries no validation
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

The registry layer's suite **already exists** in the c2pa-viewer
checkout (`fixtures/registry/`, generated by
`scripts/make-registry-fixtures.mjs`, exercised by the contract tests).
Its coverage, mapped to this contract:

| Registry fixture | Contract rule |
|---|---|
| `neg-creative-work` | no creative-work assertions — provenance inflation |
| `neg-custom-assertion` | no assertions outside the admit list |
| `neg-ingredient-manifest` | ingredient carries no validation data / manifest |
| `neg-ingredient-title` | ingredient title from the neutral vocabulary only |
| `neg-metadata` | no metadata assertions |
| `neg-no-bound-action` | the bound-watermark action is required |
| `neg-region-scope` | whole-image soft binding only (scope must be empty) |
| `neg-tampered` | full parse notices mutation |
| `neg-thumbnail` | no thumbnails under any label |
| `neg-title` | claim title from the neutral vocabulary only |
| `neg-unknown-signer` | enrolled signing certificates only |
| `neg-unlisted-alg` | soft-binding algorithm must be listed TrustMark |
| `neg-withdrawal-shape` | withdrawal commitment exact shape |
| `neg-wrong-bit-count` | bit count must match the declared schema |
| `neg-bch-super` | 40-bit BCH_SUPER refused for collision risk |

Service-layer rejection is a strict superset. The additional fixtures
the service needs — none of which the registry can test, because they
live on the signing side of the boundary:

| # | Mutation | Must reject because |
|---|---|---|
| S1 | valid registry-admissible claim, but title `image.jpeg` instead of `photograph.jpg` | service pins constants, not the vocabulary |
| S2 | valid claim with schema-2 (68-bit) soft binding | service pins schema 1 — what the helper encodes |
| S3 | valid claim missing the withdrawal assertion | service requires it on every signature |
| S4 | valid claim with a fourth action (any C2PA-defined) | service signs exactly the helper's three |
| S5 | correct shape, certificate digest not in the current enrolment set | §5.4 |
| S6 | replayed challenge | threat model T1.1 |
| S7 | DER conversion: short r, high-bit s, both | conversion correctness — covered in `signer/der.test.ts` against real P-256 cryptography |
| S8 | timestamp authority unavailable | fail closed — no output at all |
| S9 | claim valid in every way but 1 byte over the payload cap | framing layer, covered in `signer/contract.test.ts` |

Shared accept fixtures — real helper output, registry-admissible and
service-signable — must give the same answer in both layers. A divergent
answer is a release-blocking defect by the execution plan's own gate.
The shared accept fixtures exist: signer/generate-fixture.ts extracts them
from real helper output — the bytes the helper actually embeds, lifted rather
than hand-assembled — and docs/credentials-fixture-evidence.md documents the
extraction proof and expected verdicts. The helper's pause-and-hand-off
integration step (execution plan W3 step 2) is closed in its local
conformance form: docs/credentials-loop-evidence.md documents the loop
running end to end — real helper, real validator, oracle-proven
reconstruction, real Swift host mediation — with only the service key and
session layer local by design. The production gate that remains is the
service layer itself: enrolment, the key service, sessions, rate limits
and the timestamp relay.

## 7. Explicit non-goals

- The service does not inspect pixels, JPEG structure or metadata. It
  cannot know what the claim is *about* beyond what the claim says —
  and the claim says almost nothing, deliberately.
- No provenance import. Signed parents, validation statuses, upstream
  chains: out of policy.
- No freshness promises beyond the challenge window. The watermark's
  durability is the product's evidence layer; the signing service is a
  narrow gate in front of a key.
