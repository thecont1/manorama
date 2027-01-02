# The pause loop, closed — local conformance evidence

1 January 2027, `feat/credentials-w3`. Option A of the execution plan —
the real pause-and-hand-off signing loop — now runs end to end on one
machine, with nothing mocked except what the design says is local. Every
claim below is reproducible; the commands are in each section.

## What the loop is

A photograph enters the helper. Mid-command, the signing callback fires:
the helper freezes the claim and assertions, frames an MCS1 envelope, and
waits. The host — the real Swift `CredentialEngine` — carries the envelope
to the conformance service, which validates it with the exact `signer/`
library the production contract pins, reconstructs the COSE signing input
from its pinned chain, signs, and returns the signature. The helper
resumes, embeds the manifest, and the signed copy verifies independently.
The photograph never leaves the machine; the envelope carries hashes and
metadata only.

## What is real, and what is local

| Piece | State |
|---|---|
| Helper framed protocol, pausing signer, freeze-point capture | Real — shipped code, `crates/durable` |
| Envelope validation | Real — `signer/validate.ts`, unmodified |
| COSE reconstruction | Real — and oracle-proven byte-exact, below |
| Swift mediation (`CredentialEngine.sign`) | Real — the production frame loop and transport-injection shape |
| Service key and chain | **Local** — throwaway probe material, `signer/fixtures/local-service/` |
| Sessions, installation proof, rate limits | **Local-absent** — the production layer's concern, by design |
| Timestamping | **Absent** — ordering is signature-first; production relay undecided |

## The reconstruction oracle

`signer/reconstruct.ts` rebuilds the Sig_structure the service signs. Its
exactness is cryptographic proof, not structural assertion:
`signer/fixtures/cose-oracle.json` carries material extracted from a real
pause-loop signing — the embedded signature verifies over the
reconstructed bytes under the leaf key, and fails on a one-byte mutation.
One wrong byte anywhere in the rebuild and the oracle cannot pass.
`bun test signer/reconstruct.test.ts` — 5/5.

## The proofs, measured

- **Helper, in-crate**: memory-channel pause tests run in CI without
  models; the subprocess end-to-end test completes the loop with a real
  signature, locally and in the durable lane. Required mode means missing
  models fail rather than skip:
  `MANORAMA_TEST_MODELS="$VIEWER/spikes/trustmark/models"
  MANORAMA_E2E_REQUIRED=1 cargo test --locked --release
  --manifest-path crates/durable/Cargo.toml` — 16/16.
- **Service**: the accept fixture signs, the signature verifies over the
  reconstruction, replayed challenges and foreign certificate digests and
  corrupted claims all reject. `bun test signer/local-service.test.ts` —
  5/5. Whole suite: `bun test signer/` — 85/85.
- **Scripted host driver**: `bun scripts/credentials/loop-driver.ts
  <helper> <models> <photo> <outdir>` — pause observed mid-command
  (1,961-byte envelope, challenge matched), independent `check` of the
  signed copy reports `unlisted` with `location:false, complete:true`,
  watermark recovered after simulated forwarding.
- **Swift host**: `VIEWER=<c2pa-viewer> bash
  scripts/credentials/run-loop-checks.sh` — the ShellChecks harness drives
  `CredentialEngine.sign` through the shipped pipe boundary against the
  service. The signed copy re-inspects as `unlisted`, location-free,
  complete, same dimensions. Singularity-verified in both directions: a
  dead service fails the harness (exit 133); a missing service argument
  prints a visible skip notice rather than passing silently.

## What `unlisted` means here

The signature verifies cryptographically; the chain is trusted nowhere,
because it is a throwaway. That is exactly what a conforming verifier must
say about the local service's key — the verdict is the proof the trust
model is honest, not a deficiency of the loop.

## What remains for production

The execution plan's service layer: enrolment, the key service, sessions
and installation proof, rate limits, the timestamp relay. The loop's
semantics do not change when they arrive — transport inputs, exactly as
the accept fixture already models. The Mac pilot UI still uses `trial`'s
ephemeral signatures for sharing copies; wiring the real loop into the
product waits on the enrolment decision, not on any remaining technical
proof.
