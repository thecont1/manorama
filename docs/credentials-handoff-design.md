# The pause-and-hand-off — design from the c2pa-rs spike

1 January 2027. This note records what the vendored c2pa-rs 0.92.2 source
actually does at signing time, and what that means for the plan's W3.2 step
("pause at the signing step and hand the bytes over"). The spike's verdict:
**the pause needs no resumability machinery at all, no determinism
guarantees, and no patch for the signing or timestamp flows — the `Signer`
trait is the designed interception surface and everything else was a
non-problem.** The one real gap is small: capturing the frozen assertion
bytes, a ~20-line addition beside `binding.patch`.

Every claim below is grounded in the vendored source at `crates/durable/sdk`.

## 1. What actually happens when `Builder::sign` runs

`builder.rs` `sign()`:

1. `to_claim()` assembles the claim from the definition (private method).
2. `to_store_with_claim(claim)` assembles the store — assertions are salted,
   hashed references computed.
3. `store.save_to_stream(...)` writes the output and, inside it,
   `Store::sign_manifest` (a *public* method) performs the signature.

**The freeze point is `sign_claim`.** Claim and assertion bytes are final
when it is entered — the signature it produces commits to exactly those
bytes, and nothing in them can change afterwards. It is also the single
funnel every signing path passes through, which is why `capture.patch`
records there: frozen and observable in one place.

`store/store_core.rs` `sign_manifest()`:

1. `provenance_claim()` — the frozen claim.
2. `sign_claim(pc, signer, reserve_size, context)` — the signature.
3. `pc.set_signature_val(sig)`; `to_jumbf_internal(...)` — final serialization.

`crypto/cose/sign.rs` `sign_v2_embedded()` (v2 claims, our case):

1. Build the protected header (carries the certificate chain).
2. Build the COSE Sig_structure over the claim payload — `tbs`.
3. **`signer.sign(&tbs)` — the one and only signing call.** The bytes are the
   exact Sig_structure serialization; the claim is its payload field.
4. **If the returned signature parses as DER, c2pa-rs converts it to P1363
   itself** (`parse_ec_der_sig` → `der_to_p1363`, using the curve from the
   signing certificate). KMS can return raw DER; conversion is automatic.
5. Only then — *after the signature exists* — `build_unprotected_header`
   acquires the timestamp: `cose_countersign_data(signature, protected_header)`
   is passed to `signer.send_time_stamp_request(...)`. For v2 the token is
   sigTst2/CTT, countersigning the signature. **The ordering is
   signature-first — exactly what a remote service needs.**

## 2. The four spike questions, answered

**What does the callback receive?** The exact to-be-signed Sig_structure
bytes. The claim is recoverable from inside them — no side channel needed
for the claim. The `Signer` trait also carries `certs()`, `alg`,
`reserve_size()`, and every timestamp hook. Nothing here requires a patch.

**Is determinism required?** *No — the question is moot.* It only arises for
rebuild-style architectures (build once to inspect, build again to sign,
which fails because salts, manifest UUIDs and timestamps re-randomize per
build). The blocking-callback architecture has exactly one build: the bytes
that are validated are the bytes that are signed, because they are the same
bytes in the same process at the same moment.

**How does the pause work?** `Signer::sign` is a synchronous trait method.
The implementation ships the envelope to the service, blocks on the HTTP
response, and returns the signature bytes — or an error, which fails the
sign cleanly with nothing written. The pause lasts seconds, the process
simply waits, and there is no state to serialize, no process resumption, no
timeout imposed by c2pa-rs (any timeout is the helper's own policy).

**What about timestamps?** After `sign()` returns, c2pa-rs calls
`send_time_stamp_request` *on the same signer object*. Two honest options:
(a) point `time_authority_url` at the signing service, which relays the
RFC3161 query to a real TSA — the query carries only the signature hash, no
content; or (b) override `send_timestamp_request` entirely and have the
service return the token in the same logical round trip. Either way the
owner's Mac never talks to a TSA directly and the service controls
timestamping, as the plan requires.

## 3. The one real gap: assertion bytes

The service must validate the assertion boxes *before* signing — that is the
entire posture of share-minimal-v1 — but the callback sees only `tbs`, which
contains the claim, not the assertions. The assertions freeze by the time
`sign_claim` runs and are invisible outside the crate: `to_store`,
`to_claim` and `to_store_with_claim` are private, and the helper never
receives the `Store`.

The proportionate fix — implemented as `capture.patch` beside
`binding.patch`: at `sign_claim`, the freeze point itself, write the frozen
claim and assertion boxes
to a side channel the callback reads when it fires. ~20 lines, no control-flow
change, same posture as the existing patch. Alternatives were considered and
rejected honestly:

- *Post-hoc validation* (validate after signing, destroy on mismatch) —
  weaker: the service's signature already exists on unvalidated bytes, and
  "the artifact won't verify anyway" does not cover conformant-looking
  artifacts with privacy-leaking assertion content.
- *Reconstructing assertions service-side* — impossible: soft-binding bits
  and salts are random per build.
- *Patching visibility of the builder internals for a full two-phase
  rebuild* — strictly more patch surface for a worse architecture.

## 4. Consequence for already-committed work

`signer/der.ts` — the DER-to-P1363 converter — is no longer needed on the
critical path: c2pa-rs converts DER itself. The work is not waste (it is
proven correct against 400 real signatures and can still serve service-side
normalization), but the design should not depend on it, and the envelope
contract should carry whatever KMS returns.

## 5. The shape of W3.2 when it is built

1. `capture.patch` — frozen assertion boxes to a side channel, ~20 lines.
2. `RemoteSigner` in the durable crate implementing `Signer`: `sign(tbs)`
   recovers the claim from `tbs`, reads the captured assertions, assembles
   the MCS1 envelope (the format PR #348 already proves), POSTs, blocks,
   returns the signature. `certs()`/`alg`/`reserve_size()` describe the
   production chain. `send_timestamp_request` routes the timestamp.
3. The validation oracle already exists: pause-emitted envelopes must parse
   and validate exactly as `signer/fixtures/accept-mcs1.bin` does — the
   fixture suite becomes the hand-off's conformance test, closing the loop
   Option B deliberately left open.

## Empirical confirmation — same day

The two load-bearing readings are now proven by probe tests in the helper
(`crates/durable/src/main.rs`, `handoff_*`):

1. **The callback interception** — a probe signer wrapping a real ES256
   signer records the bytes it is handed: they parse exactly as a COSE
   Sig_structure (`array(4)`, `"Signature1"`, protected, empty aad, payload,
   no trailing bytes); the payload carries the raw claim keys
   (`dc:title`/`instanceID`/`alg`/`signature`/`claim_generator_info`); and
   the payload is embedded byte-for-byte verbatim in the final store —
   validation input and signed output are one build.
2. **The DER conversion** — the probe converts the local signer's P1363
   output to genuine DER (asserted SEQUENCE shape, 68-72 bytes — the KMS
   response shape) and returns that. Parsing the finished store's
   `c2pa.signature` box directly, the embedded COSE signature is exactly
   64 bytes: fixed-width P1363. c2pa-rs performed the conversion itself.

Both probes run green in the crate's test suite (7/7), and the certificate
chain they use is probe-only throwaway material — minted locally for a
nonexistent host because the C2PA certificate profile rejects naive
self-signed certs (the profile demands AKI/SKI presence, forbids anyEKU and
self-signed CAs; minting the two-tier chain was itself instructive).

## Honest limits

- The capture ordering — frozen assertions readable at callback time — is
  still source-level only until `capture.patch` exists and is itself probed.
- Dynamic assertions (`signer.dynamic_assertions()`) complicate the freeze
  point if ever used; the helper does not use them and the spec forbids them.
- The capture patch lands in the same verified-patch pipeline as
  `binding.patch` (`scripts/credentials/prepare-sdk.sh`); its review burden
  is real but small.
