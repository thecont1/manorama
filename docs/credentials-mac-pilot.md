# Manorama Content Credentials: Mac pilot

29 December 2026. Development build only. Ordinary publishing still sends
originals, never a preview. This is not a certification or a public release.

## What you can try

1. **File → Check a Photo…** Choose a JPEG. Check its signature and whether
   location information is present. Manorama does not display coordinates.
   The first check is local. A missing record says nothing about authenticity.
2. **Compare with a saved copy…** For a JPEG without embedded credentials,
   select an earlier signed copy. Identical files are distinguished from a
   matching code on a changed file. With no signed binding, a different file
   cannot be linked by this method.
3. **Look up the code** is optional. The Mac checks for a supported code and
   can send it to creds.im, which also sees the network address. The photograph,
   path and account are not sent. An unknown code is not proof of a watermark.
   The Mac checks the returned store's digest, signed declaration, signature
   and asset binding before describing a match. Ambiguous matches are refused.
4. **Share → Dropbox → Review before sharing** checks visible photos in order.
   Use the location indicators to find sensitive pictures. Leave any you do
   not want to expose out of the gallery before publishing originals.
5. **Compare a sharing copy** locally prepares an eligible JPEG, checks it
   and shows the original and copy at fit or 100%. Switch between them
   without moving the image. A second check simulates compression and a
   2048-pixel long-edge limit without upscaling. It does not predict WhatsApp.
   Closing the preview discards the test copy. It cannot be published here.

The temporary signing certificate is for testing only. No production signing
key is included. The preview is not a proof of capture or authorship.

## What the measurements support

In the 200-photo Camera Roll experiment, both exports preserved dimensions
and used 4:4:4 sampling. These are the earlier experimental exports, not
200 production signatures. Rows count exact expected codes over all 200
photos, including initial failures.

| Route | JPEG 95 | JPEG 98 |
|---|---:|---:|
| Fresh export | 198 | 198 |
| Quality 85 recompression | 197 | 195 |
| Quality 70 recompression | 196 | 196 |
| 2048 px and quality 85 | 194 | 196 |
| 1080 px and quality 85 | 191 | 193 |

The first 20 quality-98 exports were downloaded from private Dropbox storage.
All 20 matched the original export bytes and expected codes. The two settings
traded places on individual routes. The pilot uses 98, not a stronger mark.
The native encoder is a different implementation; passing the screen is not
proof of native parity. Blind review is still required.

The native pilot admitted 200/200 Camera Roll files to preview preparation
after accounting for a standard sRGB profile shared by 23 of them. It
identified location metadata in 170/200. Eligibility does not establish
successful export. A bad readback blocks the trial, never triggers a stronger
watermark, a lower quality or an upload.

In a separate random sample drawn from the 452 GPS-bearing Lightroom previews,
all 200 had location information and all 200 were excluded from conversion.
The native reader reported an unlisted signer for 129 and an unavailable
identity check for 71. For the latter it requires both a matching signature
and a matching asset hash before using that explanation. It does not upgrade
an incomplete check to trusted. Removing EXIF from in-memory test versions
had previously broken 200/200 hard bindings. Keep signed originals intact.

## Engineering evidence

- The Mac shell and native helper compiled. The isolated ad hoc development
  bundle passed strict code-signature inspection. No installation, production
  signing, public registration, release or change to the user's app.
- TypeScript and 3,635 project tests passed with a writable temporary test
  home. After the final wording change, typecheck and 34 targeted tests passed.
  Five Rust tests cover eligibility, malformed input, signed-file exclusion,
  tampering, trust anchors and location checks. The native boundary harness
  checks a real helper process, offline comparison and simulated lookup errors.
- The local registry test uses the verifier's WebAssembly engine, in-memory
  database and storage. It rejects an unenrolled certificate, accepts the
  enrolled test store, verifies a receipt, retries idempotently, finds the
  binding, rejects a wrong withdrawal secret, withdraws and refuses replay.
  It also tests a recompressed fixture against correct and unrelated records.
  No live write is required for these tests.
- The pilot uses [C2PA 2.5](https://spec.c2pa.org/specifications/specifications/2.5/specs/C2PA_Specification.html)
  and the [Soft Binding API](https://spec.c2pa.org/specifications/specifications/2.5/softbinding/Decoupled.html).
  A builder-only patch to the pinned SDK resolves the actual salted assertion
  reference before signing. A separate test hashes the box and checks that
  exact reference. No verifier rules are weakened.
- The bundled [signing trust snapshot](https://raw.githubusercontent.com/c2pa-org/conformance-public/c68494b5954bcd19ec528d092377665ae9f62879/trust-list/C2PA-TRUST-LIST.pem)
  is sequence 8, 34 certificates. Refresh and retest before 24 February 2027.
  No automatic remote manifest fetch or online revocation query. This pilot
  does not claim full timestamp, identity or live revocation coverage.

## Before public sharing of signed copies

- Complete hands-on Mac interaction testing, keyboard and VoiceOver review,
  blind colour and detail comparisons, reference encoder parity, resource
  measurement on supported hardware, the real WhatsApp routes and the two
  rounds of five non-specialists in plan 001. Verify cancellation and lock
  behaviour inside the provisioned sandbox. Check model redistribution terms.
- Provision and review the constrained server signer, certificate lifecycle
  and trust-list updates. No production signer or operator enrolment is implied.
- Implement encrypted per-profile records and recovery, a durable withdrawal
  queue, verified receipts and a separate private Dropbox edition with
  byte verification before link creation. Do not reuse the originals path.
  The lifecycle test is not a live app publishing client.
- Keep already signed photos excluded. Supporting a privacy-safe derivative
  with its provenance intact needs a separately approved registry profile.
  Production activation, deployment, installation and release remain separate
  decisions.
