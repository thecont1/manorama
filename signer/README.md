# W3 signing boundary (draft, not deployed)

MCS1 selects share-minimal-v1. In order: magic (4 bytes), single-use challenge
(32), SHA-256 of the selected leaf DER (32), assertion count (1), then claim
and 4 or 5 assertion payloads. Each assertion payload is the assertion's jumb
box contents excluding the outer box header — the jumd description box first,
then the cbor box — which is the shape parseAssertionPayload consumes. Each
payload has a two-byte big-endian length; combined payload <=4096 bytes. The service signs exactly five
assertions — hard binding, actions, soft binding, withdrawal and the
unsigned parent ingredient — because the helper emits exactly five. The
count-4 framing exists so a missing-assertion input reaches semantic
validation for its named rejection rather than dying at the frame boundary.
The client sends no photograph, path, withdrawal secret or private metadata.
Session authentication and installation proof are outside this body. The proof
must bind the complete envelope to the session, installation and policy.

Framing is not permission to sign. A future isolated service must authenticate
and rate-limit the caller, bind and consume a fresh challenge atomically, fully
parse the claim and boxes, enforce the shared registry allowlist, recompute all
salted references and reconstruct the exact COSE signing input from the pinned
certificate and approved claim. Reject unknown or duplicate assertions and any
client-supplied arbitrary signing input. Return only the corresponding ES256
signature and trusted timestamp; fail closed on either failure. The Mac checks
the embedded file and final pixels before sealing. The signer cannot see them.
Never log claims, account/code pairs, tokens or request bodies. No deployment,
KMS selection or caller-authentication approval is implied. Synthetic framing
fixtures are not registry interoperability or conformance evidence.

## Focused verification

Pilot base `8d38abd6`; isolated `feat/credentials-w3` worktree. From `signer/`,
`bun test ./contract.test.ts` passed 12 tests with 0 failures and 163
assertions. The fixtures cover 4 and 5 assertions, exact 4096/4097 payload
boundaries, subarray copying and input mutation, zero lengths, truncation at
every offset, invalid version, unknown counts, trailing bytes and the overall
wire cap. The main workspace TypeScript compiler exited 0 for:

```sh
tsc --noEmit --strict --target es2022 --module ESNext --moduleResolution bundler --skipLibCheck contract.ts
```

This verifies only synthetic framing and negative handling. It is not a
semantic C2PA validator, signing service, authentication design, registry
interoperability result, conformance result or deployment approval.
