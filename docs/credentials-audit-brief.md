# Security audit orientation — Manorama content credentials

Prepared for independent adversarial review. Nothing in this system is
deployed: no signing service, no registry writes, no cloud keys, no user
traffic. Every artifact below is local design or implementation evidence,
which is exactly when audit is cheapest. Branch: `feat/credentials-audit` —
an integration branch merging all four credential workstreams onto main;
it contains every credential change and nothing else.

## What the system is, in one paragraph

A Mac app embeds a durable invisible watermark into explicitly requested
sharing copies of photographs (never originals) and signs the copies with
embedded Content Credentials. The watermark survives re-encoding that
strips the embedded credentials, so a recipient can locate the signed
history of a mangled copy. A cloud signing service (designed, not built)
holds the signing key in a non-exportable KMS and signs exactly one
minimal claim shape. The Mac keeps a local encrypted custody record of
everything it signed — the audit-relevant core — including passphrase-
protected backups for migration to a new Mac.

## Deliberate positions — not findings

These are decisions with reasons; reporting them as vulnerabilities wastes
the review's time. Challenging their reasoning is in scope.

1. **The watermark is a locator, not proof.** The system never claims a
   copy's pixels are authentic, unmodified or honestly sourced. It claims
   only: a signed record with this code exists. The honesty boundary is
   documented in the threat model §6 and enforced in UI copy.
2. **Nothing is deployed.** Absence of TLS configuration, production keys,
   rate-limit tuning or deployment hardening is not a finding.
3. **Test credentials everywhere.** All signing in evidence uses throwaway
   in-memory or development credentials.
4. **The signer never receives the photograph.** By architecture, not by
   policy — the service design has no input path for image bytes.
5. **macOS keychain accessibility class is AfterFirstUnlockThisDeviceOnly,
   not WhenUnlocked.** macOS refuses the WhenUnlocked family outright —
   measured, documented in `docs/credentials-keychain-validation.md`,
   owner-amended into the plan 2027-01-01.
6. **`federated_credentials` is beta and the owner accepts the risk**
   at zero users, with AWS KMS as the pre-accepted fallback.

## Audit target 1 — threat model and signing contract

Documents under review:

- `docs/credentials-w3-threat-model.md` — assets, actors, trust
  boundaries, per-boundary threats and mitigations, honest limits
- `signer/share-minimal-v1.md` — the two-layer semantic contract:
  what the signing service validates before signing (strict) vs. what
  the registry admits (deliberately broader; implemented in the separate
  c2pa-viewer repo)
- `signer/contract.ts`, `signer/envelope.ts`, `signer/der.ts` — framing
  parse/build and DER conversion, with their test suites

Attack these as designs: missing threat scenarios, wrong actor models,
confused-deputy paths the validation rules miss, replay or race windows
in the challenge design, over-trusted recomputation steps, places where
the strict/narrow layering can be inverted or bypassed, rotation and
revocation gaps. The plan-level framing is `docs/002-content-credentials-
execution-plan.md` §W3.

## Audit target 2 — the MCB1 backup envelope cryptography

Implementation: `macos/ManoramaMac/CredentialBackup.swift` (in the store
extension), exercised by `macos/BoundaryTests/` and the crash harness in
`scripts/test-credential-lifecycle.sh`.

The construction, exactly:

- Format `MCB1`: 4-byte magic, 16-byte edition UUID, 2-byte salt length,
  16-byte random salt, then the AES-256-GCM combined ciphertext.
- Key: PBKDF2-HMAC-SHA256, 600,000 iterations, 32-byte output, via
  CommonCrypto `CCKeyDerivationPBKDF`. Passphrase is owner-chosen — no
  strength enforcement beyond non-empty.
- AEAD: AES-256-GCM (CryptoKit), combined representation. Authenticated
  data: the literal `manorama.credential.backup`, a version byte, the
  full header, and the account string — binding the ciphertext to
  format, edition and account.
- Plaintext: JSON payload — account, edition, and the full publication
  record including **withdrawal secrets and watermark codes**, the
  crown jewels of the custody record.
- Semantics on restore: recovery-only — a restored publication cannot
  resume publishing, and its withdrawal rights survive.

Questions a cryptographic reviewer should answer, at minimum:

1. Is PBKDF2-HMAC-SHA256 at 600k the right KDF here in 2027, or should
   this be a memory-hard construction (Argon2id/scrypt) given the secret
   value and the offline-attack model? What does the answer cost on the
   oldest supported Mac?
2. Is the passphrase model honest — should there be strength enforcement
   or a generated high-entropy recovery-code design instead?
3. Is the AAD construction sound and complete — does anything malleable
   survive outside it?
4. Nonce handling: CryptoKit generates random nonces per seal — is the
   volume model safe (backups per passphrase lifetime)?
5. Is there any oracle in the error behaviour — `.damaged` vs `.invalid`
   vs success distinguishable in ways that leak?
6. Salt length 16 with per-backup randomness — any concern given
   passphrase reuse across backups?
7. The 48 MiB ciphertext cap and JSON payload — decompression/size
   pathologies, decoder hardening?

## Audit target 3 (bonus) — the custody store and lifecycle

`macos/ManoramaMac/CredentialStore.swift`, `CredentialLifecycle.swift`,
`CredentialStaging.swift`, `CredentialCustody.swift`,
`CredentialStoreLane.swift`. Design contract and test evidence in
`docs/credentials-w2-checks.md`. The store is encrypted with a
keychain-held random key; transitions are revision-and-digest chained;
crash consistency is interruption-tested. Tamper-evidence — not tamper-
proofing — is the design goal on a device the owner controls.

## What a valuable finding looks like

A way to violate one of these, with a concrete path:

- extract or misuse signing capability without the key service
- get a non-conforming claim signed, or a conforming claim replayed
- forge, strip or confuse the watermark-to-record binding
- recover backup contents faster than the KDF work factor implies
- cross the privacy boundary: secrets in logs, web view, sync, or
  crash reports
- abuse the restoration path into resumed publication or doubled
  withdrawal authority

## Verification state of this branch

`bunx tsc --noEmit` clean; credential lifecycle harness ALL PASS
(~780 checks including 17+ real child-process crash recoveries); signer
suite 31/31 green; full unit suite green. TypeScript/macOS test commands
are in `VERIFICATION.md` and `AGENTS.md` §4.
