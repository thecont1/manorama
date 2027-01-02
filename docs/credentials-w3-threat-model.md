# W3 signing service threat model (draft for review)

Status: draft, prepared for the owner's review and the G2 independent security
review. Nothing here is deployed, provisioned or approved. The document
analyses the design in `docs/002-content-credentials-execution-plan.md` §W3
and the framing contract in `signer/`. Where the design is undecided, the
threat is recorded against the decision, not assumed away.

## 1. What the service is for

A recipient of a shared photograph should be able to confirm — without
trusting the sender — that a signed record exists for it. The Mac produces
signed sharing copies locally; the signing service exists because the
private key that makes a signature mean anything cannot live on the Mac.
The service's entire job, stated as narrowly as possible: **produce an
ES256 signature and a trusted timestamp over one approved, minimal,
fully-validated claim, for an authenticated Manorama installation, within
policy limits — and nothing else, ever.**

The photograph never leaves the Mac. The service sees a claim, assertion
boxes, a challenge answer and authentication material. The withdrawal
secrets, the watermark codes' preimages, the source photographs and the
account's gallery data never cross the boundary. Any design drift that
moves one of those across is not an optimisation; it is a breach of the
threat model's premise.

## 2. Assets, in descending order of consequence

| # | Asset | What compromise means |
|---|---|---|
| A1 | The C2PA signing private key (non-exportable, in the key service) | An attacker signs arbitrary claims as Manorama until the certificate is revoked and the registry enrolment rotated. This is the worst case the operations runbooks exist for. |
| A2 | The integrity of the service's signing decision — the claim validation logic and the registry allowlist it enforces | The service becomes a confused deputy signing claims it should reject: wrong assertion shapes, oversized payloads, claims naming foreign certificates, unsigned parent claims. Harm without touching A1. |
| A3 | The single-use challenge mechanism | Replay: captured signing requests re-executed, multiplying signatures beyond owner intent and burning rate limits against denial-of-wallet or forced revocation. |
| A4 | The installation-binding keys (Secure Enclave, per installation) | A stolen session token alone becomes sufficient to sign — the difference between "database leak, annoying" and "database leak, key abuse". |
| A5 | The audit trail (request id, policy version, outcome, duration — never codes, claims or tokens) | Post-incident blindness; rotation and revocation decisions made on guesswork. |
| A6 | Availability of signing | Owners cannot publish. Recoverable, reputational, not catastrophic — the product must degrade honestly rather than sign insecurely. |
| A7 | Timestamp authority relationship | Timestamps are what let evidence survive certificate expiry. Failure must close the pipeline, never be skipped. |

Explicitly **not** assets of the service, because they are never given to
it: withdrawal secrets, watermark code preimages, photographs, original
file bytes, gallery contents. Their confidentiality is protected by
architecture, not by the service's correctness. The threat model holds even
if the service is fully compromised with respect to these.

## 3. Actors

- **The owner** — legitimate Manorama user publishing sharing copies of
  their own photographs.
- **The recipient** — verifies copies against the registry. Never contacts
  the signing service; out of scope except as the beneficiary.
- **The opportunistic caller** — unauthenticated internet presence probing
  the endpoint with junk, replays and oversized input.
- **The session thief** — holds a valid session token (XSS elsewhere,
  token leak, careless logging upstream) but no installation key.
- **The malicious customer** — a valid signed-in user with a real enrolled
  installation who wants to sign things the policy forbids: someone else's
  photographs, deceptive claims, volumes meant to exhaust the key's
  reputation or the registry allowance.
- **The modified client** — a patched Manorama binary or a reimplementation
  speaking the protocol correctly with valid installation keys extracted
  from the owner's own device. The honest limit of installation
  attestation; see §6.
- **The infrastructure insider** — Cloudflare or AWS operator, or an
  attacker who compromises the Worker's deployment role or the KMS key
  policy. The federated-credential boundary exists precisely to minimise
  this surface.
- **The registry adversary** — attempts to poison the shared registry the
  allowlist comes from. Registry compromise is out of scope here except
  where the signer amplifies it (§5.7).

## 4. Trust boundaries

```
Mac (owner device)                Signing service (Worker)
  helper builds claim        B1     session check, installation check,
  Secure Enclave key   ──────────▶  challenge consumption, claim validation
  HTTPS + session                  ── the correctness boundary; everything
                                     the service is for happens here

Signing service                   Key service (AWS KMS)
  federated_credentials      B2     ES256 sign operations
  no stored AWS keys         ◀──    key never leaves, never exportable

Signing service                   Timestamp authority
                           B3     TSA response over the signature

Signing service                   Registry (shared with resolution)
                           B4     enrolment allowlist, admission state

Mac                             Registry (reads, recipient side)
                           B5     out of W3 scope — shared fixtures only
```

## 5. Threats and mitigations, by boundary

### B1 — Mac to service: the correctness boundary

**T1.1 Replay of a captured signing request.**
A copied envelope re-submitted must fail. Mitigation: single-use challenges
issued by the service, bound to the session and consumed atomically with
the signing decision — consumption must be part of the same transactional
unit as validation, or a race between concurrent replays admits both.
Expiry bounds the window for challenges never used. Residual risk: an
attacker who can intercept *and* block the original submission gets one
signature on a valid claim — an availability attack on the owner more than
a forgery, since the claim itself was legitimately constructed.

**T1.2 Confused deputy — signing what should be rejected.**
The service's signature is its only output; every byte it signs is a
statement it stands behind. Mitigations, all required together: strict
framing (implemented in `signer/contract.ts` — magic, exact field widths,
4,096-byte combined payload cap, zero trailing bytes); full parse of the
claim CBOR and every assertion box with rejection of anything not
completely understood; the share-minimal-v1 allowlist of exactly five
required assertions (hard binding, actions, soft binding, withdrawal and
the unsigned parent ingredient — the helper emits all five on every
sharing copy, and the count-4 framing exists only so a missing-assertion
input earns its named semantic rejection); recomputation of every
salted reference rather than trusting client-presented digests;
reconstruction of the COSE signing input from the pinned certificate and
the approved claim — the client never supplies the to-be-signed bytes
directly. Unknown or duplicate assertions are rejection, not tolerance.

**T1.3 Session theft without installation theft.**
A valid session token alone must not suffice. Mitigation: per-installation
non-exportable Secure Enclave keys enrolled after sign-in, answering the
challenge. The thief can impersonate the account for gallery operations —
bad, and the main app's problem — but cannot sign.

**T1.4 Flooding by a valid customer.**
Per-account, per-installation and per-address limits; a global daily limit
protecting both cost and key reputation; an immediate off switch that does
not require a deployment. The registry allowance (E5: 100 photographs per
edition in the pilot) bounds what one edition can consume. Limits are
deny-listed state, so their storage must not become a code/claim leak —
they count, they do not copy.

**T1.5 Downgrade and policy confusion.**
The client fetches the certificate chain and policy version first and
checks the chain is one it accepts. The service pins one policy version
per signing decision and records it in the audit log. A service that
silently signs under an older policy after a policy security fix is a
vulnerability; policy versions must be monotonic and minimum-enforced.

**T1.6 Claiming foreign certificates or keys.**
`certificateSha256` in the envelope names exactly one pinned leaf. The
service rejects any request whose digest is not the current enrolment.
Rotation periods therefore create overlap: two valid digests, both
allowlisted, each with its exact lifetime — the rotation runbook's problem,
and the reason rotation is rehearsed rather than written once.

### B2 — Service to key service

**T2.1 Key extraction.**
The private key never leaves KMS; it is non-exportable by construction.
The Worker holds no AWS credentials at all — `federated_credentials`
(beta) is the whole point of the architecture: there is nothing in the
deployment to steal. Residual: the federation itself is the authority —
compromise of the Cloudflare-side federation identity is compromise of
signing *capability* (though never key custody). This is accepted
knowingly: the owner has accepted beta-infrastructure risk at zero users,
and it must be re-evaluated before any real ones.

**T2.2 DER-to-fixed-length conversion.**
KMS returns DER ECDSA signatures; COSE requires fixed-length r‖s. Mangled
conversion — short integers, high-bit integers, negative-zero pathologies —
produces signatures that verify nowhere or, worse, verify intermittently.
Mitigation: explicit conversion tests over short and high-bit values, in
the contract fixtures, before any integration.

**T2.3 Key service outage or account loss.**
Availability risk only — never a reason to weaken custody. Runbooks cover
provider outage and restoration. The disaster question — the KMS account
is gone entirely — answers with rotation to a new key and certificate,
not export.

### B3 — Service to timestamp authority

**T3.1 Timestamp failure or refusal.**
Fail closed: no timestamp, no publication. The evidence value of the whole
system depends on signatures remaining valid after certificate expiry,
which is exactly what the timestamp buys. A design that treats
timestamping as best-effort converts a temporary outage into permanent
evidence damage.

**T3.2 Timestamp authority compromise or error.**
Out of our control; mitigated by choosing a provider on the C2PA list (E4)
and by independent validation in the accept fixtures — a simulated date
after certificate expiry must still validate through the timestamp.

### B4 — Service to registry

**T4.1 Allowlist poisoning.**
The signer enforces a shared registry allowlist. If the registry write
path is compromised, the signer amplifies the poison. Mitigation here is
architectural separation plus the registry's own admission controls —
owned by the registry workstream, tracked as a dependency, not assumed.

**T4.2 Signer–registry semantic drift.**
The shared accept/reject fixtures run against both, and for those fixtures
identical verdicts are required — divergence is a release-blocking defect
by definition. The service-only rejection cases S1–S4 are the deliberate
exception: the registry *admits* registry-valid vocabulary titles,
schema-2 bindings, withdrawal-free stores and broader action sets by
design, so those fixtures carry separate expected verdicts per layer —
service rejects, registry may admit — and the gate checks each layer
against its own contract. Containment, not identity, is the relationship;
the gate exists to catch drift inside the shared core, not to erase the
deliberate strictness gap.

### Cross-cutting

**T5.1 Audit-log sensitivity.**
The log holds request id, policy version, outcome, duration — never codes,
claims, assertion contents or tokens. This is not hygiene, it is what
keeps a log leak from becoming a watermark-code leak or a session leak.
The privacy canary pattern from the main app applies: automated checks
that forbidden content never appears in log output.

**T5.2 Dependency supply chain.**
Scanned every build; unresolved critical or high findings block release.
The signing service's dependency surface should be aggressively small —
every dependency is code that runs one confused-deputy mistake away from
the key.

**T5.3 The off switch.**
Immediate, independent of deployment, and tested — a compromise response
that requires a deploy is not a response. Its existence is a mitigation
for every threat above; its absence converts each into an incident with a
blast radius measured in key revocation.

## 6. Honest limits — what this design does not defend against

1. **A modified client with valid installation keys.** Secure Enclave keys
   prove the caller controls an enrolled installation, not that the binary
   is unmodified. App Attest on macOS is uncertain (Apple documentation
   says unsupported; an Apple engineer says macOS 27 changes that for full
   Mac apps). Until the conformance administrator answers the W7a
   questions, this gap is avowed, not papered over. What bounds the blast
   radius: rate limits, the registry allowance, the audit trail and the
   off switch — detection and response, not prevention.
2. **The owner's own device fully compromised.** An attacker with control
   of the owner's Mac can sign whatever the owner could sign, while the
   owner is signed in. No service-side design can fix that; it is the
   shared premise of every client-held-key system.
3. **Photograph content.** The service validates claim structure, never
   pixels. It can be used to sign a lie — a photograph of anything, making
   any statement the format allows within the minimal assertion set. The
   system's honesty claim is narrow and deliberate: the watermark is a
   durable locator for signed sharing history, not proof of capture,
   authorship, scene truth or unchanged pixels.
4. **Beta infrastructure.** `federated_credentials` is beta. Its failure
   modes are not yet fully characterised; the fallback architecture
   (dedicated worker identity or Google Cloud KMS equivalent) is known but
   unbuilt.

## 7. Open questions feeding forward

1. Does the conformance administrator accept Secure-Enclave installation
   keys plus single-use challenges as Level 1 attestation on macOS?
   (W7a inquiry — drafted, not sent.)
2. Challenge consumption atomicity: what exactly is the transactional
   primitive on the service's database choice? To be answered in the
   service design, with a test harness that hammers concurrent replays.
3. Rotation overlap mechanics: how many concurrent valid certificate
   digests, for how long, and how does the Mac learn rotation has begun?
   Runbook territory, but the envelope format already implies the answer
   shape.
4. What the malicious-customer volume limits actually are — numbers,
   not directions — derived from the E5 edition size and realistic owner
   behaviour, and how they are adjusted without deployment.
