# Fixture generation evidence — Option B executed

1 January 2027, `feat/credentials-w3`. The five packages of
`docs/credentials-fixture-generation-plan.md` are complete. Everything
below is reproducible: `bun signer/generate-fixture.ts <helper> <models>
<input> signer/fixtures` regenerates the accept fixture; `bun test
signer/` reruns the whole suite.

## What was produced

| Artifact | Bytes | Content |
|---|---:|---|
| `signer/fixtures/accept-mcs1.bin` | 1,961 | MCS1 envelope: real claim + five real assertion payloads from a live trial signing of c2pa-viewer's `A.jpg`, synthetic transport fields |
| `signer/fixtures/accept-manifest.json` | — | provenance: input digest, trial ids, extraction proof, expected verdicts |
| `signer/cbor.ts` / `cbor-encode.ts` | — | strict total CBOR decode/encode |
| `signer/extract.ts` | — | store walker + extraction proof |
| `signer/validate.ts` | — | the service-layer semantic validator |
| `signer/mutate.ts` | — | surgical mutation machinery with reference-chain repair |
| `signer/validate.test.ts` | — | the battery: 11 tests, all green |

## The extraction proof, measured

- **5/5 assertion references** in the claim recompute exactly over the
  extracted bytes — sha256 of each assertion's jumb box content.
- The `watermarked.bound` action's reference to the soft binding
  recomputes exactly too.
- The wasm engine's independent decode agrees semantically: actions
  exactly `c2pa.opened`/`c2pa.transcoded`/`c2pa.watermarked.bound`;
  soft-binding `com.adobe.trustmark.P` schema `1*` with exactly 61 bits;
  withdrawal `{alg: sha256, hash: 64 hex}`; ingredient parentOf with no
  validation data.
- The engine surfaces only 3 assertions where extraction sees 5 — the
  hard binding and ingredient are validation/structural data in its
  interpreted view. Expected divergence, documented, not a defect.

## The battery, measured

42 signer tests green in total, of which the validation battery is 11:
the accept fixture validates clean; S1–S4 each reject for exactly the
named reason and no other (violation lists verified for singularity);
the zeroed-reference-hash fixture is caught by recomputation even with
everything else perfectly formed; withdrawal extra fields, non-empty
scopes and wrong bit counts all reject; a sixth assertion never reaches
semantics because framing refuses it first.

## Ground truth that corrected the spec

The extraction exposed where the spec's first draft described the
engine's interpreted view rather than the signed bytes. All corrections
are now in `signer/share-minimal-v1.md`:

1. Real v2 claims split references into `created_assertions`
   (ingredient, actions, hard binding) and `gathered_assertions`
   (soft binding, withdrawal) — pinned as construction shape.
2. The claim carries no `dc:format` — dropped by the SDK even though
   the builder definition includes it.
3. Raw keys are `dc:title`/`instanceID`/`dc:format` — the engine's
   `title`/`instance_id`/`format` are normalisations.
4. The opened action references its ingredient through a hashed
   one-entry `ingredients` list, not `ingredientIds`.
5. Assertion references are relative urls; the signature self-reference
   alone is absolute.
6. There is no literal `claim_version` key in raw v2 claims.

## Definition of done — the plan's five gates

1. Extractor runs end-to-end; extraction proof passes both independent
   readers — **met** (5/5 references, engine agreement).
2. Accept fixture parses and round-trips byte-identically — **met**
   (verified at assembly time in generate-fixture.ts).
3. Validator accepts the accept fixture; S1–S4 reject with named
   reasons — **met** (battery green).
4. Registry fixture-suite relationship documented, no duplication —
   **met** (the spec's §6 maps registry `neg-*` coverage; this battery
   covers service-strict rejections plus shared-layer machinery proofs).
5. Evidence written to docs/ — **met** (this document).

## Honest limits, restated

Transport fields are synthetic; nothing here tests authentication,
challenge consumption, KMS signing, timestamps or the pause-and-hand-off
itself. One input photograph at one size. The validator validates what
the service can see — never the photograph, never the JPEG structure.
