# The pause is host-mediated — architecture decision

1 January 2027, `feat/credentials-w3`. This records the transport decision for
the pause-and-hand-off (execution plan W3.2, design spike in
`docs/credentials-handoff-design.md`). Owner direction: the feature must
eventually work across all surfaces, not just the Mac; robustness outranks
speed; with zero users, this is the cheapest moment for radical decisions.

## Decision

**The signing core never touches a network.** When c2pa-rs pauses at the
signing step, the helper emits the envelope to its host and blocks on a
framed, bidirectional channel. The host — the app layer on whatever surface —
carries the envelope to the service and writes the signature back. The helper
knows nothing of sessions, challenges, HTTPS or endpoints.

## Why not helper-direct HTTP (the design doc's §5 sketch)

1. **The surfaces decide it.** On iOS and Android there is no subprocess to
   spawn — the crate must link as a library, where the pause is inherently a
   host callback whatever we choose. One architecture serves all surfaces:
   the same frame format over pipes on desktop, over memory buffers through
   FFI on mobile. Helper-direct HTTP would be a second architecture that only
   fits desktops, plus per-platform glue anyway.
2. **TLS does not belong in the crate.** Every platform's native stack
   already does correct HTTPS — certificate validation, root stores, user
   agents, proxies. rustls plus root-store plumbing duplicates that badly,
   and mobile root stores are their own mess. A network dependency in the
   crate also inflates its audit surface for zero gain.
3. **The posture is worth keeping absolute.** Session and challenge material
   never enters the binary that parses untrusted bytes. The crate today has
   no network dependency at all; the audit verified the check path reads no
   network. Host mediation keeps that property structural rather than
   documented.
4. **The execution plan said so.** "The helper… hands the exact bytes and
   assertion boxes to the Swift process." The plan was right; §5 of the
   design spike was the simplification, written before the cross-surface
   constraint was stated.

## Consequences

- **The channel is a framed protocol, not write-close-read.** Today's
  command protocol is: write input, close stdin, read stdout to EOF. A pause
  mid-command needs frames: length-prefixed messages in both directions —
  input in, envelope out, signature in, result out. Existing single-shot
  commands (`check`, `candidate`, `resolve`, `compare`, `trial`) keep the
  simple protocol; only the signing command frames. The framing is
  transport-agnostic: pipes on desktop, FFI buffers on mobile.
- **The envelope carries claim and assertions, not the Sig_structure.**
  share-minimal-v1 already requires the service to reconstruct the exact
  signing input from the pinned certificate chain and approved claim —
  client-supplied signing input is rejected. The conformance property is
  exact: the service's reconstruction must be byte-identical to the bytes
  the helper's callback was handed, or the returned signature cannot verify.
  Loud failure, never silent.
- **The pause export is the frozen claim plus the frozen assertion boxes.**
  The claim is recoverable inside the callback's bytes; the assertions need
  `capture.patch` beside `binding.patch` — the one real gap the spike
  identified.
- **Session, challenge, rate limits and error UX live in the app layer**,
  where they belong on every surface. The local conformance service proves
  the semantic loop without them; they are transport-layer inputs, exactly
  as the accept fixture already models with synthetic values.
- **`signer/validate.ts` is the service's validator in the demo and the
  production contract both.** The local service is not a mock of the
  validator — it is the validator, plus a throwaway key.

## What this does not decide

- The production service itself (separate Worker, key service, enrolment) —
  unchanged from the execution plan.
- The timestamp path. The spike confirmed ordering is signature-first; the
  local service may relay to a public TSA or omit timestamps, and the helper
  must say honestly which happened. Production timestamping is the service's
  relay, per the spike.
- The FFI shape for mobile surfaces — needed only when those surfaces gain
  the signing path; the frame format is designed not to care.
