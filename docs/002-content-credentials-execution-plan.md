# Content Credentials: execution plan

Manorama plan 002 · 29 December 2026 · branch feat/credentials-sharing-pilot at
5b3831a0. This is the handoff for everything between the
[Mac pilot](credentials-mac-pilot.md) and a public release.
[Plan 001](001-apply-invisible-watermarks.md) remains the product specification.
Its settled decisions are not reopened here. Where this plan adds to it, the
addition is marked **New**.

## Owner amendment: engineering feasibility accepted (29 December 2026)

**G1a accepted for engineering; G1 remains open for release.** This changes
sequencing only. It supersedes the forwarding-related stop-before-feature-work
instruction in plan 001 and the original wait for full G1 in this plan. It does
not waive visual fidelity, reference parity, resource, privacy or safety checks.
The [pilot evidence](credentials-benchmark.md) covers 78 exact codes from 80
distinct delivered photographs across different Standard workflows, no wrong
matches. This is not a per-route qualification or a reliability claim.

Before any W8 rollout, including invitations, complete W1 on the frozen 200
inputs for both Standard and HD. Each separately requires at least 190/200
exact and no wrong match. Count failed exports (including 042), never pool
routes, and complete the document, repeat-forward and device checks below.
A saved-and-resent photo does not substitute for an in-chat forward. If a gate
fails, stop and return the evidence for an owner decision. No threshold change,
production activation, deployment or release is authorised by this amendment.

## Pilot baseline before the amendment

| Area | Built | Missing |
|---|---|---|
| Mark, sign, check | crates/durable, temporary certificate made for each preview | Production signature, trusted timestamp |
| Records | The helper returns the code, withdrawal secret and store | Nothing is saved; closing the preview discards them |
| Registry | Deployed at c2pa.creds.im. Withdrawal is on, registration is off | An enrolled certificate, registration switched on |
| Withdrawal | Registry API | Any interface in Manorama |
| Dropbox | Uploads originals and reuses the gallery's folder and link | A separate path for signed copies |
| Forwarding | Simulations; 20/20 through private Dropbox | WhatsApp |
| Human evidence | None | Blind viewing, accessibility, comprehension |
| Public trust | None | Conformance, then a certificate |

## What this plan adds to plan 001

1. **New: timestamp every signature.** The specification says manifests without a
   timestamp [cease to be valid when the signing credential expires or is revoked](https://spec.c2pa.org/specifications/specifications/2.5/specs/C2PA_Specification.html).
   Level 1 certificates last [at most 366 days](https://github.com/c2pa-org/conformance-public/blob/main/docs/v0.2/C2PA%20Certificate%20Policy.md).
   Without a trusted timestamp, a "durable" copy would fail within about a year.
2. **New: enrol the exact certificate, never the public authority.** The registry's
   issuer scope accepts every certificate an authority issued. With a public
   authority that would admit other companies' products. Use leaf scope and
   overlap old and new certificates at rotation.
3. **New: the signer can link an account to a public code.** The public record holds
   no name, but the signing request carries a session and the code. Do not store
   or log the pair. Say so in the consent text and privacy policy.
4. **New: a public certificate comes last.** A product must
   [pass conformance before it can obtain one](https://opensource.contentauthenticity.org/docs/technical-faqs/tech-faq-conformance/).
   Copies signed earlier cannot be upgraded afterwards. Keep earlier work in a
   closed test environment.
5. **New: large galleries exceed the registry's allowance.** It accepts 200
   registration attempts per network address per day.

## Order of work

| Package | Depends on | Who acts | Gate |
|---|---|---|---|
| W1 WhatsApp forwarding | Nothing | Owner sends, implementer measures | **G1a:** accepted; **G1:** mandatory before W8 |
| W2 Encrypted records | Nothing | Implementer | Record survives every interruption |
| W3 Signing service | W2 record format, E2 | Implementer; owner approves deployment | **G2:** security review |
| W4 Isolated Dropbox | W2, W3 | Implementer | No original can reach an edition |
| W5 Withdrawal | W2, W3 | Implementer | Works with registration off |
| W6a Blind viewing | Nothing | Owner recruits viewers | No visible harm |
| W6b Accessibility and comprehension | W4, W5 | Owner recruits participants | **G3:** people understand it |
| W7a Conformance groundwork | E1 | Owner | Entity and architecture questions answered |
| W7b Conformance submission | W3 to W5, G2 | Owner signs, implementer prepares | **G4:** notice of conformance |
| W8 Release | G1 to G4 | Owner approves each step | Limited rollout |

Continue W1 qualification alongside W2, W6a and W7a. W3 threat modelling,
contract and fixture work may proceed now. W3 service implementation still
requires the W2 record contract and E2. Resolve caller authentication with the
conformance administrator before implementing it. W4 and W5 still require W2
and W3; merge their contracts and shared fixtures first.

## Decisions for the owner

| | Question | Recommendation |
|---|---|---|
| E1 | Which legal entity applies? | Settle this first. Its name goes into the agreement, public listing and certificate. Changing it later may mean applying again. |
| E2 | Where does the signing key live? | A cloud key service that never exports the key, called by a small separate Cloudflare Worker. Choose between AWS KMS and Google Cloud KMS on current price, audit logs and account ownership. |
| E3 | Which assurance level? | Level 1 now. Level 2 requires hardware-backed proof from the Mac before every signature. Keep the key arrangement compatible with it. |
| E4 | Which certificate and timestamp provider? | Request quotes only from providers on the C2PA lists. Prefer one that supplies both. |
| E5 | Largest signed edition in the pilot? | 100 photographs. Raise it only with the registry allowance. |
| E6 | Release publicly before conformance? | No. Recipients would see an unlisted signer, permanently. |
| E7 | Accept already-signed photographs? | Not in this release. Keep sharing them unchanged. |

## W1. WhatsApp forwarding

**Outcome:** measured recovery from files WhatsApp actually delivered.

WhatsApp offers [standard quality, HD quality and sending as a document](https://faq.whatsapp.com/453914586839706/?cms_platform=android).
Test all three. They behave differently.

1. Export quality-98 copies of the 200 Camera Roll photographs through the native
   helper. The earlier exports used a different encoder and do not count.
2. The owner reviews all 200 for privacy. The owner approved all 199 successful exports; 042 failed readback.
   Confirm no location, camera data or original filename remains.
3. Freeze a manifest before sending: order, digest, dimensions, expected code.
4. Send to the owner's self-chat only: all successful copies as Standard and again as HD, plus 20 as documents. Keep both denominators at 200.
   Record app versions, device and settings.
5. Save the delivered files from the phone and the linked Mac. Match them by order and
   image comparison, not by decoded code.
6. Repeat 20 of each photo route after forwarding once more.
7. Record dimensions, bytes, metadata, exact recovery and the reason for every
   failure. Include failed exports in the denominator.

**Pass:** at least 190/200 exact on standard and on HD, no wrong match. Documents
must be byte-identical to be described as unchanged.

**If it fails:** publish the result and stop. Do not strengthen the mark, change the
variant, drop difficult photographs or lower the 95% target without a decision.

No public registration is needed. Match against local records. Test copies stay in
the self-chat; ask before deleting any.

**Files:** scripts/credentials/, docs/credentials-benchmark.md.

## W2. Encrypted credential records

**Outcome:** the Mac can always say what it signed, where it was sent and how to
withdraw it, including after a crash.

1. Add macos/ManoramaMac/CredentialStore.swift. Use one authenticated, encrypted file per
   edition with atomic replacement, outside synced and watched folders and excluded
   from backup. Bind account, edition and format version as authenticated data.
2. Keep a random 256-bit key in the data-protection keychain under a new service name,
   bound to this device and as tightly access-bound as the platform's keychain permits:
   readable only while unlocked where the platform supports that class (iOS), and under
   the strongest device-only unlocked-access class the platform accepts elsewhere
   (owner amendment, 2027-01-01 — macOS refuses the entire WhenUnlocked family:
   every insert fails errSecInteractionNotAllowed even in a fully entitled, profiled
   build, while AfterFirstUnlock classes succeed in the same process. The strongest
   class macOS accepts is therefore AfterFirstUnlockThisDeviceOnly, consistent with
   the vault's existing custody of the same class of secret. Evidence:
   docs/credentials-keychain-validation.md). Do not reuse the library key.
3. Store per photograph: code, withdrawal secret, commitment, store and its identifier,
   receipt, final digest, order and state. Keep source paths only while preparing.
4. Persist this sequence:

       prepared > approved > signed > sealed > registered > uploaded > linked > published
       any stage > abandoned > withdrawal pending > withdrawn

   Mark any request without a confirmed answer **uncertain**. Reconcile it on
   restart. Never resume publishing without the owner.
5. Flush the secret to disk before the first signing request.
6. Keep secrets out of the web view, catalogue, sync, logs, analytics and crash reports.
   The web view gets an opaque handle and display state.
7. Lock on sign-out and account switch. Before an explicit erase, show how many public
   records can still be withdrawn and offer a backup.
8. Add an explicit passphrase-encrypted backup and restore. Start from the key
   derivation in app/lib/key-vault.ts and have it reviewed. Restore merges; it
   never replaces a newer state.

**Accept when:** tests cover a kill at every transition, full disk, damaged and truncated
files, wrong passphrase, wrong account, older format, duplicate restore and a locked
keychain. A damaged record is reported and preserved, never overwritten. A search of
logs, web state and exports finds no secret.

**Files:** new store, NativeBridge.swift, a new suite in macos/BoundaryTests/.

## W3. Production signing service

**Outcome:** a signature for one approved, minimal claim, without the photograph
leaving the Mac.

### Shape

- A separate Worker, database and deployment role. Do not add signing to the main app
  Worker. The existing staging environment shares the production database, so it is not
  suitable for signing tests.
- ES256 with a P-256 key generated inside the key service. The Worker may
  request signatures but cannot read or export the key.
- Key services commonly return DER signatures. The signing format needs fixed-length
  values. Test the conversion with short and high-bit integers.

### Exchange

1. The Mac fetches the current certificate chain and policy version, and checks that the
   chain is one it accepts.
2. The helper builds the claim, pauses at its signing step, and hands the exact bytes and
   assertion boxes to the Swift process. Extend the c2pa Signer implementation in
   crates/durable; do not write a second manifest builder.
3. The Mac requests a single-use challenge and answers it with the installation's key.
4. The service checks the session, installation, challenge, limits and claim. It
   recomputes every assertion hash and applies share-minimal-v1, including size limits.
   It rejects anything it cannot parse completely.
5. The service signs, obtains a timestamp over the signature and returns both.
   If timestamping fails, the photograph is not ready to publish.
6. The Mac embeds the result, reopens the JPEG, and checks the signature, timestamp,
   file binding, pixels, colour profile, dimensions, metadata and hidden code. Only then
   does it seal the digest.

### Proving the request came from Manorama

Level 1 requires the service to
[positively confirm the caller is a valid instance of the app](https://github.com/c2pa-org/conformance-public/blob/main/docs/v0.2/C2PA%20Generator%20Product%20Security%20Requirements.md).
A signed-in session alone does not show that. Proposed: a non-exportable Secure
Enclave key for each installation, enrolled after sign-in, with challenge and response.

This identifies an enrolled installation. It does not prove the app is unmodified.
Apple's reference page says App Attest support reads
[false on a Mac](https://developer.apple.com/documentation/devicecheck/dcappattestservice/issupported), while
[an Apple engineer](https://developer.apple.com/forums/thread/836329) says macOS 27 supports it for full Mac apps.
Test it, but do not depend on it. Put the proposed method to the conformance
administrator in W7a **before** building it.

### Operations

- Limits per account, installation and address, a global daily limit and an immediate off switch.
- Log request identifier, policy version, outcome and duration. Never log codes, claims,
  assertion contents or tokens.
- Write runbooks for rotation, suspected compromise, provider outage and restoration.
  Rehearse rotation with overlapping registry enrolments.
- Scan dependencies on every build. Block release on unresolved critical or high findings.

### Registry work, in c2pa-viewer

- Add fixtures with a real-length chain and timestamp. Current admission reads trust only
  the registrar's certificate; prove that timestamped stores still pass.
- Decide how a store first registered after its certificate expires is handled.
- Set the address allowance to match E5.

**Accept when:** the shared accept and reject fixtures give the same answer in the
service and registry; altered claims, replays, expired challenges, other accounts and
oversized input are refused; an independent reader validates the result; a simulated
date after certificate expiry still validates through the timestamp. An independent
security review closes G2.

**Files:** new signer/, crates/durable/src/main.rs, CredentialReview.swift; separately,
api/src/registration.js and its tests in c2pa-viewer.

## W4. Isolated Dropbox publishing

**Outcome:** a signed edition contains exactly the approved copies.

The current retry path in desktop/lib/share.ts finds an existing gallery link and repairs
that folder from originals. Signed copies must never enter that path.

1. Add a separate publishing function and sealed-file reader. Leave uploadFilesFor
   and shareLocalGallery unchanged.
2. Create a new folder with a random identifier for every edition. Use neutral numbered
   filenames. Carry the gallery title separately; recipients can see the folder name.
3. Before upload, check that no parent folder or existing link already gives access.
4. Upload with automatic renaming off and strict conflict checking on. Compare each returned content
   hash with the sealed file, then list the folder and compare name, size, hash and count.
5. Cross these points in order: final approval, signatures, registration,
   private upload, remote verification, public link, gallery.
6. If source, order, visibility, destination, account or digest changes, cancel approval.
7. Mark the gallery as an edition on the server. Refuse repair, refresh or relinking from an
   app version that does not understand editions. This needs a database migration, which the
   owner runs.
8. Confirm the public gallery serves the intended files, order and cover.
9. If a link may already be live, say so before offering any other action. Do not delete
   files from Dropbox.

**Accept when:** tests stop the process after every request, lose responses, create name
conflicts, pre-share the parent folder, expire the token, fill the account and run an older
client. No case uploads an original, mixes a set or reports false success. Ordinary
publishing tests remain unchanged. Use a disposable Dropbox account.

**Files:** desktop/lib/providers/dropbox.ts, a new desktop/lib/credential-edition.ts,
desktop/islands/ShareFlow.tsx, app/device-gallery-api.ts, a new migration.

## W5. Withdrawal people can use

**Outcome:** the owner can remove a public record and understand what remains.

Put **Shared copies** in the gallery's Info panel, listing each edition, date, count and
state. Offer **Remove public record…** for an edition or one photograph.

> **Remove the public record for 36 photos?**
>
> People will no longer be able to find this history on creds.im. Copies already
> shared, their hidden code and any history inside the files will remain. Your
> gallery and Dropbox files won't change.
>
> **Remove record** · Cancel

| State | Text |
|---|---|
| Working | Removing 12 of 36 |
| Done | Removed from creds.im. Saved copies can appear for up to five minutes. |
| Offline | Not removed yet. Manorama will ask to try again when you're online. |
| Partly done | 34 removed. 2 still public. **Try again** |
| Secret missing | This Mac can't remove this record. Restore a backup made on the Mac that shared it. |

1. Send the secret only to the fixed registry address, never through a redirect.
2. Reconcile an unclear answer by checking the same store. Treat "not found" as removed
   only when the record was previously confirmed.
3. Offer withdrawal when publishing is abandoned after registration.
4. Keep the withdrawn record locally so the owner can see what happened.
5. Work when registration is off. A store that was only found through
   verification must first be registered by its maker, so explain when that is unavailable.

**Accept when:** one, many, partial, offline, restarted, wrong-secret, restored-backup and
registration-off cases pass against an isolated registry. Removed records stop resolving,
exact stores cannot be registered again, and nobody in W6b mistakes this for unsharing.

## W6. Visual inspection and accessibility

### W6a. Blind viewing

1. Use native exports. Choose 40 pairs: the 20 lowest-scoring and 20 at random.
   Cover skin, hair, grain, sky, dark scenes, fabric, text and saturated red.
2. Ask five viewers, including two experienced with photographs, to identify which of
   two images matches a reference. Randomise order. Allow fit and 100%.
3. Use one calibrated and one ordinary display. Never enlarge beyond 100%.
4. Separately compare original with unmarked export and unmarked with marked export,
   so compression is not blamed on the mark.
5. Compare the native encoder with the Adobe reference on identical inputs. Each must
   decode the other's output.

**Proposed pass:** fewer than 113 correct of 200 pooled answers, plus no confirmed colour,
geometry or texture defect. Report results by viewer and photograph too; repeated answers are not
independent. A visible defect blocks release even if the total passes.

### W6b. Accessibility

Test preparing, comparing, approving, stopping, publishing, checking and withdrawing:

- VoiceOver alone and keyboard alone, with sensible order, names, state and focus return.
- Announced progress, partial failure and completion, without repeating every photograph.
- The original and copy comparison without relying on sight, colour or dragging.
- 200% text, increased contrast, reduced motion, light and dark appearance.
- Escape and Stop at every point, with a truthful statement of what has been sent.

Automated checks cover the web view only. The native sheets need manual testing.

### Comprehension

Run two rounds of five non-specialists, including people who use assistive technology and
people who share a Mac. Use the tasks in plan 001. Fix problems between rounds.

**G3:** 9/10 complete the tasks unaided. 10/10 correctly explain who can see the photographs,
what leaves the Mac, that copying is not prevented and what withdrawal leaves behind.

## W7. Public trust and conformance

**Outcome:** Manorama is a listed C2PA generator and signs with a certificate that
conforming readers recognise.

### W7a. Groundwork, start now

1. Settle E1. The [application asks for the registered legal name and address](https://opensource.contentauthenticity.org/docs/conformance/conformance-impl-guide/),
   and an authorised officer signs the agreement.
2. Email conformance@c2pa.org with an architecture summary and these questions:
   - Is Mac preparation plus remote signing the **distributed** class?
   - Does the W3 installation key satisfy Level 1 caller authentication?
   - Can version 2.5 be asserted? The published walkthrough uses 2.4.
   - Manorama refuses signed JPEGs but records an unsigned parent as opened. Must JPEG
     also be declared and evidenced as a validated input?
   - Can the applicant type in E1 sign the agreement?
3. Ask eligible authorities for price, issuance method, timestamp service, renewal and
   revocation terms.

The programme charges [no application or listing fee](https://trufo.ai/tca/repository/c2pa/conformance-program/current.pdf).
Certificates, timestamps, key storage and security review may still cost money.

### W7b. Submission, after G2

1. Freeze the architecture. A material change after listing requires a new application.
2. Submit the expression of interest, sign the agreement and complete the intake form.
3. Prepare the required Markdown security document and diagram: key storage, access,
   rotation, caller authentication, encrypted traffic, dependency scanning, hosting and fixes.
4. Supply a signed JPEG and its report for each declared use. Evaluation samples
   [may use test certificates, but not self-signed ones](https://opensource.contentauthenticity.org/docs/technical-faqs/tech-faq-conformance/).
5. Answer findings and resubmit where needed.
6. After the notice, generate the production key, request the certificate with exactly the
   listed name, install it, and enrol that leaf in the registry.
7. Refresh the bundled signer and timestamp trust lists through a reviewed update. The app must
   say when its list is out of date.
8. Check final files in creds.im and at least two independent readers.

**G4:** notice received, product name matches the certificate, and independent readers report a
trusted signer and timestamp. Until then use neither "certified" nor "C2PA conformant".

The creds.im verifier is a separate product type and would need its own application. That is
outside this plan.

## W8. Release

1. Run the complete project, Mac boundary, Rust, signer and registry suites from a clean checkout.
2. Test a clean Mac, an upgrade from the current release and a downgrade with records present.
3. Update consent text, privacy policy, support instructions and retention wording.
4. Get separate owner approval for: database migration, signer deployment, certificate enrolment,
   registration switch, merge and app release.
5. Begin with invited owners. Watch signing failures, registration failures, uncertain records,
   withdrawal failures and comprehension problems. Collect no codes or photograph details.
6. Expand only after existing withdrawals succeed and no original has entered an edition.

**Stopping safely:** turn off new signing and registration. Keep reads, withdrawal, local records and
ordinary original sharing working. Never roll back to a version that cannot read saved records
without first making a backup.

## Rules for implementers

- One package per issue, branch and pull request. State the files it owns.
- W2 defines the record format and W3 the signing contract. Merge those contracts and shared
  fixtures before parallel work on W4 and W5.
- Keep all new publishing behind the existing pilot switch until W8.
- Use test certificates, a disposable Dropbox account and an isolated registry and database.
- Do not run remote migrations, deploy, enrol a certificate, enable registration, publish a
  link, merge or release without the owner's approval for that action.
- Report failures over all inputs. Do not change a threshold after seeing a result.
- Record evidence in docs/: commit, environment, command, counts, failures and remaining limits.
- A package is complete when its acceptance checks pass on the merged code, not when it compiles.

## Current handoff

1. Owner: confirm applicant eligibility, decide E2 before service implementation and name five viewers.
2. Implementer A: retain the frozen manifest and finish W1 qualification before W8.
3. Implementer B: W2 record format, store and interruption tests.
4. Implementer C: W3 threat model, claim contract and accept/reject fixtures. No deployment.
5. Owner with C: send the W7a questions once the architecture summary is ready.

Review full G1 evidence before W8. All other dependencies and approvals stand.
