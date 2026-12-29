# Durable Content Credentials for shared photographs

Manorama plan 001 · 28 December 2026 · baseline 39cb2682. This replaces the
21 December draft, including its exclusion of signing. It describes proposed
behaviour, not a release announcement. The owner authorised development of
the [Mac pilot on 29 December](credentials-mac-pilot.md). Quality takes priority.
The [initial screen](credentials-benchmark.md) and the later Camera Roll
measurements have different samples. Keep real forwarding, signature trust,
fidelity and usability as release gates.
Companion: [registry plan 002](https://github.com/thecont1/c2pa-viewer/blob/b5c07d015005eac8a1871705904c99feb8fe2af2/docs/REGISTRATION-PLAN.md).

Someone who receives a photograph should be able to find its sharing history
even if another app removed its metadata. Manorama can attest to preparing a
copy. It cannot attest to the scene, photographer, camera capture or who
forwarded it. A recovered record is not proof that pixels are unchanged.

## Settled decisions

- Everyone can use this, not only Visionary subscribers. Offer it when sharing,
  off by default for each new draft. No camera-roll scanning for marks.
- Only explicitly requested sharing copies may be re-encoded, on device.
  Keep originals byte-for-byte, including their profiles and credentials.
  No edits to ordinary sharing. See AGENTS.md invariant 2, amended separately.
- Pilot on Mac with Dropbox, opaque 8-bit SDR sRGB JPEG stills only. Keep
  full dimensions, honour orientation once and verify colour. No fallback
  conversions of other formats. Treat uncertain profiles as unsupported.
- Already signed photos, including camera-signed ones, can be shared unchanged
  through ordinary sharing only. Never strip their history to fit the registry.
  Block suspect, unreadable or conflicting credentials for manual review.
- Use TrustMark P only, fixed strength and schema. Never silently strengthen,
  switch variants or overwrite an existing mark. A decoder candidate alone
  cannot establish that a mark is present. Do not claim other marks are absent.
- The production key stays on a signing server. Only the data required to
  sign goes there. No photograph or preview goes to the signer or registry.
  The owner’s Dropbox receives the approved sharing copies.
- Only enrolled certificates can register. Each store has a separate
  device-generated withdrawal secret. Public records contain no thumbnail,
  location, camera metadata, identity or filename. Explain separately what
  happens to records found during verification and those registered by a maker.

## Sharing and checking

Use the same confirmation for immediate and later publication. Show account,
destination, gallery name, count and “Anyone with the link can see and share
these photos.” Keep the ordinary action “Upload 36 originals and publish”.

> **Add Content Credentials**
>
> Make copies with a hidden code that can help recover their history. Your
> originals stay unchanged. This won’t stop anyone copying a photo.
>
> **Prepare 36 copies** · How it works · Back

1. Preflight visible items in their chosen order. Explain required downloads
   and storage before starting. Identify unsupported photos individually.
   Offer to leave them out after review or go back to ordinary sharing. Never
   silently omit a photo, upload an original or publish a mixed set.
2. Prepare offline. Show progress and Stop. Let the owner compare each copy
   with the original at fit and 100%. Report failures without changing settings.
   “We couldn’t read the code in this copy. Nothing has been uploaded.”
3. Before approval explain: “Dropbox gets the copies. Manorama signs a record
   without sending the photo to the signing service. The record will be public
   on creds.im. It won’t include your name or the filename. Anyone with the
   code may recognise another copy. Your gallery may still identify you.”
   Disclose device-only withdrawal and record loss. Use “Sign, register and
   publish 36 copies”. Back, Escape and Stop before approval send nothing.
4. Show progress through signing, registration, private upload and publication.
   Report partial results accurately. A public record may exist even if the
   gallery is not live. Never claim signing succeeded on a timeout.
5. In “Check a photo”, use the system picker and compare locally, offline,
   with this profile’s records. Distinguish exact file, known code in a
   different file, no matching record and check unavailable. “No match on this
   Mac” does not mean fake or unmarked. No silent remote check. In the existing
   gallery Info sheet distinguish embedded validation, recovered association,
   unknown signer and invalid signature. Do not present registration alone as
   verification of the photo. Keep external checks separate and explicit.

Test two rounds of five non-specialists, including assistive technology and
shared-device use. Without coaching, have them prepare, reconsider a photo,
handle an unsupported file, publish and check a forwarded copy. Ask who can
see it, what leaves the Mac and what happens after changing computers.
Require 9/10 independent completions and 10/10 understanding of access,
transmission and lack of copy prevention. Revise and retest misunderstandings.

## Imaging gate before integration

Use at least 200 cleared photos across skin tones, hair, grain, dark scenes,
skies, fabric, text, saturated reds and different sizes. Compare reference
and candidate on identical fixtures. Pin models, runtime, preprocessing,
strength, payload and encoder. Check redistribution terms before shipping.
Compare high-quality 4:4:4 JPEG and lossless PNG. Measure total and incremental
PSNR and SSIM against original and codec-only exports, bytes, latency and
peak memory by class. Include negative format, profile and orientation cases.
Review worst pairs blind at fit and 100% on ordinary and calibrated displays.

- Require the exact expected schema and code on every accepted final file.
  Report failures over all inputs, not only successes. Test 10,000 unrelated
  controls against seeded records. Count raw decoder candidates separately;
  any incorrect local match blocks rollout.
- Report numerator and denominator per route: real Dropbox download, messaging
  as file and as photo, 2048 and 1080 downscales, recompression, crops and
  exploratory screenshots. Never upscale. Require at least 95% exact recovery
  on each agreed ordinary forwarding route. Simulations do not qualify a service.
- Stop on failure, visible defects, colour or geometry regressions, missing
  parity or unagreed resource budgets on the oldest supported Mac. Return
  results before any feature work. Do not change the threshold without approval.

## Implementation after approval

### Local preparation and custody

Use macos/ManoramaMac and its native bridge, not the retired Mac Tauri path.
Use opaque job handles bound to the authorised profile and snapshot. Process
one photo at a time off the UI thread. Keep private staging encrypted, outside
synced or watched folders, excluded from backup. Never alter source files.
Rebuild metadata from an allowlist for rendering only. Remove GPS, camera,
times, comments, previews, private XMP and original names. Check actual bytes.

Generate a fresh random 61-bit code per photograph per publication, reject
local collisions and reuse only on an identical retry. No recipient IDs.
Render, mark once, encode, reopen and require the expected code. Seal the
preview digest. Before the first signing or publication request, persist a
separate 32-byte random base64url withdrawal secret per store in the encrypted
profile record with the code, bundle version, edition, item, digest and state.
Use an OS-protected key. No secrets in web state, catalogue, sync, logs,
analytics, URLs or support exports. Lock on sign-out and profile switch.
Before broad release offer explicit encrypted backup and restore; test loss,
wrong passphrases, clean profiles, conflicts and old decoder versions.

### Signing boundary

After approval the Mac assembles a minimal claim and supplies only the signing
inputs. Design a constrained signing service, not a generic sign-anything
endpoint. Validate the allowed claim and assertion structure, recompute
their references, authorise clients, limit abuse and prevent replay. Document
key isolation, audit redaction, rotation, revocation and incident response.
The server cannot verify unseen pixels. The Mac must check that the signed
claim is exactly the one approved, embed it without changing pixels, reopen
the final JPEG, verify the embedded signature and hard binding locally and
recover the exact watermark again. Seal and retain the final byte digest.

Target [C2PA 2.5](https://spec.c2pa.org/specifications/specifications/2.5/specs/C2PA_Specification.html)
and registry profile `share-minimal-v1`:

- One standard manifest, v2 claim, fresh xmp:iid identifiers, one hard
  binding, one c2pa.actions.v2 with Table 4 actions only. Include
  c2pa.watermarked.bound referencing the single whole-image c2pa.soft-binding
  with alg com.adobe.trustmark.P and value `1*<61 binary digits>`.
- At most one c2pa.ingredient.v3 parentOf without a manifest or preview.
  Use accurate derivative history, never claim capture. Omit titles or use
  photograph, image or source with optional image extension. No descriptive
  action text. Limit signed assertions plus claim to 4096 bytes; separately
  enforce registrar store cap.
- Include im.creds.withdrawal with alg sha256 and hash equal to lowercase
  hex SHA-256 of the UTF-8 secret. Only the commitment is public.

### Publication, interruption and withdrawal

Use native HTTP for the [registry API](https://spec.c2pa.org/specifications/specifications/2.5/softbinding/Decoupled.html).
Check storeManifests availability after consent. POST the bare application/c2pa
store to https://c2pa.creds.im/v1/manifests?returnReceipt=true without account,
gallery or device identifiers. Check the returned store ID against SHA-256
of store bytes, not the claim label. Verify the receipt and save it alongside
the secret. A receipt is evidence of registration, not asset verification.

Use desktop/islands/ShareFlow.tsx and desktop/lib/share.ts for both entry
routes. Keep ordinary uploadFilesFor unchanged. Use a separate sealed reader
and edition-specific folder in desktop/lib/providers/dropbox.ts, never the
ordinary existingShareUrl repair path. Invalidate approval if order, source,
visibility, audience, destination, account or digest changes. Recheck read-only
status. Require private staging without inherited link access, neutral ordered
names and verified remote bytes, count and order before granting a link.
Confirm the visitor receives the intended files and cover. Block older clients
from repairing the edition with originals.

Persist each transition, including uncertain outcomes. Reconcile on restart;
never resume publication automatically. Retry only identical bytes. If
abandoned before publication, withdraw registered stores with the saved
secret via DELETE /v1/manifests/{id} using bearer authorisation. Retain pending
withdrawals until confirmed; handle a lost POST response by reconciling the
same store. If a link may already be live, show that risk first. Never delete
provider files or equate gallery removal with link revocation.

Offer separate withdrawal for published records even if registration is off.
Explain that maker registration enables withdrawal; a store found only by
verification first needs registration, which can be unavailable. Withdrawal
blocks those exact bytes here, not cached copies (up to five minutes), other
registries, embedded records or marks. Losing the secret may make it impossible.

## Release gates

Run typecheck, unit, desktop and native builds, Mac boundary tests and viewer
acceptance tests. Test cancelled flows, offline checks, corrupt input, full
disk, restarts at every transition, duplicate retries, account switches,
failed withdrawals, metadata leaks and unsupported old clients. Use disposable
provider accounts and test certificates, never live user galleries. Verify
keyboard focus, announcements, reduced motion and 200% text.

Review [conformance and trust](https://opensource.contentauthenticity.org/docs/conformance/conformance-impl-guide/)
separately. An enrolled registrar is not a publicly trusted signer. Verify in
independent readers and label unlisted signers honestly. Require separate
approval for production certificate enrolment, registration enablement,
deployment, live testing and release. Check recovery capacity before wider
rollout. Measure eligibility, comprehension, restore and real forwarding
before expanding to other providers, formats or platforms.
