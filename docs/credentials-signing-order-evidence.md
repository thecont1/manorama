# Evidence: the signing-order problem (demo scan, 31 December 2025)

While staging the interactive demo, every folder of the owner's own
photography was scanned for watermarking eligibility. The result is not a
demo inconvenience — it is a product-design finding with direct
consequences for W3 and the production share flow.

## What the scan found

| Folder | Photos | Credential-free | Watermark-eligible | Why |
|---|---:|---:|---:|---|
| `thecontrarian.in-original/public/library/originals` (published library) | 2,268 | 68 | **0** | 2,200 carry embedded C2PA credentials (1,823 standard, 377 with identity assertions); the 68 unsigned are fully metadata-stripped book/web exports with no colour information |
| `~/Desktop/TCNWM` working files | 23 | 0 | **0** | all signed with identity assertions |
| `throwaways` (same publishing repo) | 50 | most | 7 | eligible but small: best 2,272×1,704, most ~1 MP web exports |
| Ghana 2019 pre-signing masters | 20 | 20 | 18 | unsigned, intact EXIF, explicit sRGB — what the demo used |

## The finding

**Every high-quality photograph in the owner's digital life is already
signed.** The owner runs creds.im and signs at export. Photographers who
care most about provenance — the exact photographers Manorama's content
credentials are for — are precisely those whose libraries the pilot
correctly refuses: watermarking changes pixels, and re-encoding a signed
photograph invalidates the signature it already carries.

## The consequence

For these photographers, watermarking-after-signing is architecturally
impossible, not merely excluded by policy. The production design must
therefore integrate watermarking **before or inside** the signing step of
the owner's existing pipeline, not bolt it on afterwards. The demo's
workflow (watermark the unsigned master, then sign the watermarked copy)
happens to be the correct order — and it means the natural integration
point is the export/signing pipeline itself, wherever the photographer's
existing credential embedding happens.

Open questions this raises, deliberately not answered here:

1. Is Manorama's production share flow the *same* signing event as the
   photographer's own credential embedding, or a second one referencing
   the first?
2. Does the C2PA conformance posture (the W7a inquiry) constrain
   multiple credentials on one asset or the treatment of unsigned
   inputs in ways that decide question 1?
3. Where does this leave photographers who do **not** already sign —
   the simple path the pilot implements today — versus the
   already-signing population this evidence says dominates the target
   demographic?

This document is evidence and framing only. It amends nothing; the plan
decisions belong to the owner.
