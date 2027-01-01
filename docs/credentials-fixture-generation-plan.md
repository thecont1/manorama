# Option B execution plan — shared accept fixtures by extraction

Status: plan, awaiting the owner's go. Drafted 1 January 2027.

## Goal

Produce the shared accept fixtures the execution plan's W3 acceptance
gate requires: real claim and assertion bytes, wrapped in MCS1 envelopes,
that both the signing service and the registry must answer identically —
plus the service-layer semantic validator they exist to exercise, because
fixtures without a validator are inert.

## Why extraction is honest here

The C2PA claim is frozen *before* the signing step — the signature signs
the claim; nothing in the claim or the assertion boxes changes during or
after it. Extracting those bytes from a completed trial signing therefore
yields byte-identical content to what the helper's future
pause-and-hand-off will emit. The one thing extraction cannot reproduce
is timing: nothing here proves the helper *can* pause. That remains plan
step W3.2, and these fixtures deliberately do not test it.

## Inventory — what already exists

- The helper binary, built: `crates/durable/target/release/manorama-credentials`
  in this worktree.
- The TrustMark models: `/Users/home/DEV/tools/c2pa-viewer/spikes/trustmark/models`.
- The fixture input: `/Users/home/DEV/tools/c2pa-viewer/fixtures/A.jpg` —
  verified `eligible: true` with the helper's own check (unsigned,
  complete, 8-bit sRGB, 1024×683). Already a public test fixture, so no
  personal material enters the pipeline. Fixtures contain no image bytes
  regardless — only claim and assertion bytes.
- The JUMBF walker: `signer/jumbf.ts` — needs extension for the nested
  assertion structure (see P1).
- The envelope constructor and parser: `signer/envelope.ts`,
  `signer/contract.ts` — round-trip proven.
- The independent reader: c2pa-viewer's node wasm engine, the same one
  `scripts/credentials/registry.mjs` uses for cross-checking.

## Packages in order

**P1 — the extractor** (`signer/extract-fixture.ts`). Runs `trial` on the
input, parses the resulting store with the walker extended for the nested
assertion superboxes (jumb/jumd/cbor structure as documented in the
registry's `inspectStore`), and extracts: the claim box CBOR payload, and
each assertion box's bytes. The extraction form is decided by evidence,
not preference: whatever byte-range the salted assertion references hash
over — the registry integration test recomputes them over assertion-box
content and that recomputation is the correctness criterion. If the
walker's structural expectations are violated by real output, the
extractor fails loudly rather than adapting silently; the discrepancy is
itself a finding.

**P2 — the extraction proof.** Before anything becomes a fixture: recompute
every salted assertion reference in the extracted claim and compare against
the claim's declarations — extraction is correct only when all match. Then
decode the same bytes with the wasm engine and cross-check the semantic
content (assertion labels, actions, soft-binding schema and bit count,
withdrawal commitment shape). Two independent readers must agree, or the
fixture is evidence of nothing.

**P3 — the accept fixture.** Assemble the MCS1 envelope: real claim and
assertion payloads from P1/P2; transport fields (challenge, certificate
digest) filled with clearly-labelled synthetic values — they are the
authentication layer's inputs, not the semantic layer's, and the fixture
manifest must say so. Write the binary fixture plus a JSON manifest:
provenance (input file digest, helper version, extraction date), extracted
structure summary, expected verdicts per layer.

**P4 — the service-layer validator** (`signer/validate.ts`). A narrowed
port of the registry's `checkProfile` to service strictness, exactly as
`signer/share-minimal-v1.md` reconciled it: constant titles
(`photograph.jpg`, `source.jpg`), exactly the helper's three actions,
schema-1 61-bit soft bindings only, withdrawal commitment required,
full-parse rejection. This is new code written against the spec — the
registry implementation is reference, not source, because porting by
transliteration imports registry breadth the service must not have.

**P5 — the reject battery.** Service-only mutations S1–S4 from the spec
(title vocabulary member instead of the pinned constant; schema-2 binding;
missing withdrawal assertion; a fourth valid C2PA action), each a single
surgical mutation of the accept fixture. Plus the harness: accept passes
the validator; each reject fails for its expected reason and no other.
Mutation tooling operates on decoded CBOR — byte-splicing CBOR produces
corruption, not mutations, and proves nothing.

## Definition of done

1. Extractor runs end-to-end on A.jpg; extraction proof passes both
   independent readers.
2. Accept fixture parses through `parseSigningEnvelope` and round-trips
   through `buildSigningEnvelope` byte-identically.
3. Validator accepts the accept fixture; S1–S4 each reject with the
   named reason.
4. The registry fixture-suite relationship documented: which existing
   `neg-*` fixtures cover registry-layer rejections, so nothing is
   duplicated.
5. Evidence written to `docs/` per project convention — counts,
   digests, commands, failures.

## Honest limits — what these fixtures will not prove

- Nothing about the live signing path: no KMS, no DER conversion in anger
  (covered separately in `der.test.ts`), no timestamp authority, no
  challenge consumption.
- Nothing about the pause-and-hand-off itself — plan step W3.2, untouched.
- The transport fields are synthetic by construction; authentication
  correctness is a different test surface.
- One input photograph at one size. The validator is shape-driven, but
  breadth claims would be theatre.

## Ordering note

P1→P2→P3 are sequential. P4 can start once the spec is stable — it does
not depend on the extractor. P5 needs both. The merge-contracts rule
applies: these artifacts land on `feat/credentials-w3` and flow into the
integration branch, and W4/W5 do not consume them until they exist.
