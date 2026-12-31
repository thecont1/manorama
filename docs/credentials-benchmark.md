# Durable credentials: watermark recovery on Mac

28 December 2026 · [Plan 001](001-apply-invisible-watermarks.md) · **Hold integration.**
Moderate JPEG recompression recovered the exact code on 179 of 200 photos
(89.5%), below the 95% target. Rejecting the two bad exports first still
leaves 179/198 (90.4%). This is a watermark screen, not validation of signed
files or a production forwarding route.

## What survived

Counts require the exact expected 61 bits. Every row except PNG starts
with a marked quality-95 JPEG. Resizing only applies to larger originals.
The second cohort is exploratory and must not replace the first.

| Test | Mixed sizes | Separate sample, long edge ≥512 px |
|---|---:|---:|
| Marked PNG, before JPEG | 199/200 | 199/200 |
| Fresh JPEG, quality 95, 4:4:4 | 198/200 | 198/200 |
| Recompressed, quality 85, 4:2:0 | 179/200 | 191/200 |
| Recompressed, quality 70, 4:2:0 | 119/200 | 139/200 |
| Downscale to 1080 px, quality 85 | 43/44 | 25/25 |
| Downscale to 2048 px, quality 85 | 6/6 | 2/2 |
| Centre crop retaining 90% per axis, quality 85 | 185/200 | 195/200 |
| Centre crop retaining 75% per axis, quality 85 | 39/200 | 39/200 |

In the first sample, quality 85 recovered 73/90 below 512 px and 106/110
at or above it. The separate 191/200 result is one success above the 190
needed. The cutoff was selected after inspecting the first sample. It is
not a settled eligibility rule. Neither small downscale sample supports a
general guarantee. The transforms are separate tests, not sequential steps.

## False matches

Among 10,000 presumed unmarked JPEGs, 9,158 returned no candidate, 832
returned a different schema and 10 returned a 61-bit code not in the test
records. Thus 842/10,000 produced a candidate but **0/10,000 matched any
of the 200 seeded records**. No marked test selected another seeded record.
This is not a zero-risk guarantee. Never turn a decoder hit alone into
“watermark found”, ownership, a signature result or a block on sharing.

## Quality and costs

Medians across the first 200, Apple M1 Max. SSIM is 8×8 block luma SSIM;
PSNR uses RGB. These measurements do not establish invisibility.

| Comparison | PSNR (dB) | SSIM |
|---|---:|---:|
| Original to codec-only JPEG | 48.09 | 0.998921 |
| Original to marked PNG | 48.61 | 0.998855 |
| Codec-only JPEG to marked JPEG | 46.11 | 0.998209 |
| Original to marked JPEG | 44.54 | 0.997363 |

The lowest total PSNR was 36.75 dB and lowest total SSIM 0.9549. Median
file sizes were 142,843 bytes for the unmarked JPEG, 143,571 for the marked
JPEG and 466,448 for the marked PNG. The first run took 147 ms median,
453 ms p95 per prepare/check operation. Peak RSS was 463 MiB for the driver
and 600 MiB for the worker, measured separately. This includes test plumbing,
not signing. Concurrent work and small images limit performance conclusions.

## What remains

The [reproduction instructions](../scripts/credentials/README.md) describe
the pinned candidate, selection and per-class report. The public
[Imagenette dataset](https://github.com/fastai/imagenette) is a screening
sample, not the required representative, permission-cleared portfolio.
The first sample spans 160–2592 px on the long edge; the second 512–2515 px.
No personal library, service upload or app integration was involved.

Keep P, strength and the 95% target unchanged. Next, predefine a real route
and evaluate larger, representative photographs through Dropbox and a named
messaging app, as file and as photo. Reject any copy failing exact readback.
Before integration also require reference parity, colour and orientation
checks, blind visual review and agreed resource limits. Human comprehension,
signed-file interoperability and public trust remain separate questions.

## W1 native export preflight (29 December 2026)

Pilot base `8d38abd6`, macOS, Python 3.11 with Pillow 13.0.0, local release
helper and TrustMark P models. Run from the repository root:

```sh
uv run --offline scripts/credentials/forwarding.py "$MODELS" --self-test
```

The synthetic sRGB JPEG was exported and checked; the JPEG without an
explicit colour space was rejected and retained in the denominator. Metadata,
source integrity and refusal to overwrite the batch passed. These two fixtures
are not a forwarding result.

For an independently confirmed cohort, replace `--self-test` with
`--cohort "$LIST" --output "$NEW_PRIVATE_DIRECTORY"`. Use an ordered JSON
array of 200 objects with `path` (absolute) and `sha256` (lowercase). Use a
new local, unsynced directory outside the repository. Only review numbered
JPEGs in `review/`. Keep the source list, manifest and its printed digest
private. Record the digest separately before sending. Never use a partial
output without a completed manifest. An owner must review every copy before
any self-chat test. No automatic sends or registration.

## W1 native Camera Roll export (29 December 2026)

Pilot base `8d38abd6`, local W1 harness, macOS, Python 3.11, Pillow 13.0.0,
TrustMark P, quality 98. Used `uv run --offline --no-project --python 3.11
--with pillow==13.0.0 python -B -` with an in-memory adapter from the owner's
ordered CSV to `forwarding.export`. All 200 original SHA-256 hashes matched
before and after. The first run stopped on a native readback rejection at
42 because the harness did not catch that error. After fixing the error
classification, verified the first 41 signed files and recovered expected
codes from their signed declarations, retained 42 as failed without retry,
and called `finish_batch` from 43. No replacement images or strength changes.

199/200 (99.5%) prepared. All 199 file hashes, embedded codes, dimensions
and ICC profiles matched the manifest or originals as applicable. 170 originals
had GPS tags. ExifTool found no EXIF, GPS, XMP, IPTC or comments in the copies;
the corresponding original filenames were absent. The private manifest and
photos stay off-repository. Owner visual review, WhatsApp delivery and G1
remain pending. Keep 200 as the denominator for each full photo route.

## W1 delivery scoring preflight

Owner reviewed and approved the 199 prepared copies. Use the same 10 ordered
batches for Standard and HD, omitting only failed export 042. Use 001-020
for Document and for one extra in-chat forward of each photo route. Self-chat
only. Record versions, device, actual quality, send order and save method.
Keep phone and linked Mac downloads separate. A sender-side cache is not
proof of delivery. Preserve files without conversions, renaming or overwrites.

Pilot base `8d38abd6`, macOS arm64, Python 3.11, Pillow 13.0.0. The local
synthetic quality-85 JPEG decoded exactly in the preflight. Ambiguity,
wrong-record, missing, duplicate and document checks passed. No service
result inferred. Run from the repository root:

```sh
uv run --offline scripts/credentials/check_delivery.py "$MODELS"
uv run --offline scripts/credentials/delivery.py "$BATCH_ROOT" "$FROZEN_SHA256" "$MODELS" Phone Standard "$NEW_REPORT"
```

Use the private batch root containing `manifest.json` and `WhatsApp/Received`.
Put saved files directly in the separate device and route folders. Use Phone
or Mac and Standard, HD, Document, Forwarded-Standard or Forwarded-HD. Use
a new report outside Received for every run. Input numbers refer to sorted
filenames (excluding `.DS_Store`), not necessarily chat order. No filenames,
secret or raw code in reports. Match exact bytes first, otherwise use 32x32
RGB mean absolute difference against all approved references before decoding.
Require distance at most 8 and runner-up margin at least 2; manually reconcile
ambiguous or duplicate files by chat order and visual comparison, never by code.
Check every assignment against the send order before accepting results. An
identical file inherits its verified export readback. Documents require exact
bytes. Missing, unresolved and failed rows never count as successes. Any wrong
record blocks the gate. Report each device separately, never pool them.

## W1 WhatsApp Standard: first 20, provisional (29 December 2026)

Pilot base `8d38abd6`, local W1 harness. Owner confirmed Standard quality,
saved from WhatsApp 2.26.49.97 on Motorola Razr 60 Ultra (Android 17) to
Dropbox, then synced to Mac. Not a separate WhatsApp Mac download. Sender
device and chat order not independently confirmed. Local run via
`uv run --offline --no-project --python 3.11 --with pillow==13.0.0 python -B -`
using delivery.identify against 199 frozen references, followed by native
check and delivery.score with native candidate. WhatsApp filename order
differed from source order. All 20 matched uniquely to 001-020 before decode.

19/20 exact (95%), no wrong records or unknown codes. 006 had no readable
code (3000x4000 to 1200x1600). All 20 changed, long edge 1600; 126,838,391
bytes became 6,039,569. No embedded C2PA manifests, EXIF, GPS, XMP or IPTC
detected. Local code recovery is not signature validation of the delivered
pixels or a public lookup. Not G1: 179 Standard copies outstanding, 042
remains an export failure, HD and the other routes are separate.

## W1 WhatsApp Standard: 141-160 and combined pilot (29 December 2026)

Owner clarified both routes: local files to WhatsApp Mac to WhatsApp Android
to Dropbox Android to Dropbox Mac. Same pilot base, device, environment and
scoring command as 001-020. All 20 new downloads matched distinct 141-160
references visually before decoding; filename order again differed. All 20
codes recovered exactly. The 145,245,842 bytes became 6,415,447; all had a
1600 px long edge, no detected embedded manifest, EXIF or location.

Combined: 39/40 delivered photos (97.5%), 006 absent, no wrong matches.
This is a two-batch pilot, not an estimate from a random sample or a G1 pass.
042 remains a separate export failure in the frozen 200. Standard needs 151
more exact recoveries from 159 remaining, with no wrong matches. HD, document,
second-forward and independent Mac download evidence remain separate.

## W1 reverse route: 061-080, Standard (29 December 2026)

Owner confirmed Standard: Mac to Dropbox Mac to Dropbox Android to WhatsApp
Android to WhatsApp Mac to local files. Same pilot base `8d38abd6`, environment
and offline scoring command as 001-020. The Mac received 20 unique JPEGs;
filename order differed. Matched all 20 visually to 061-080 against the 199
frozen references before decoding. No ambiguous assignments.

19/20 exact (95%), no wrong matches. 068 had no readable code (4624x3472 to
1600x1201). All long edges were 1600; 188,549,535 bytes became 5,644,928.
No embedded credentials, GPS, EXIF, XMP or IPTC detected. This is a separate
Android-to-Mac observation, not a repeat on the earlier photographs, a
second forward or a G1 pass. Different samples cannot isolate direction.

## W1 two Standard sends via Proton Drive: 181-200 (29 December 2026)

Owner saved the first WhatsApp delivery and reattached it as a photo for a
second Standard send, with Proton Drive as the intermediate service. Same
pilot base `8d38abd6`, environment and local scoring command as 001-020.
Matched the 20 final JPEGs uniquely to 181-200 against 199 frozen references
before decoding, despite reordered filenames. All 20 expected codes recovered
exactly; no wrong matches. Total bytes went from 221,318,817 to 6,091,029.
Long edges: 19 at 1600 px, one at 1599 px. No embedded manifests, EXIF, GPS,
XMP or IPTC detected.

The owner later supplied the first-pass JPEGs. Matched them independently
against the same 199 references with the same offline scorer, then paired by
source number, not filename or decoded code. First pass: 20/20 exact,
27,036,831 bytes, long edges 3264-4160 px, no embedded credentials. Pillow
13.0.0 found different JPEG quantization tables for every pair at both steps.
All 20 final files were smaller in dimensions than the intermediate ones;
none was byte-identical. Both stages therefore show re-encoding, but the
files alone do not identify which app performed it. These are the same 20
photographs, not 20 more trials. Not an in-chat Forward or a G1 pass.

## Informal visual inspection: demo copies (29 December 2026)

Owner compared `~/Desktop/manorama-demo/originals/01-original.jpg` with
`signed/01-signed.jpg` side by side in Preview at 100% and reported no
visible difference. The signed copy is a quality-98 re-encode carrying a
TrustMark P watermark at strength 0.95, produced locally by the pilot
with in-memory test credentials.

This is encouraging but weak evidence: one observer, unblinded, knowing
which file was which, as few as one photograph, one display, no print
check, and a comparison that conflates watermark noise with recompression.
Visibility can also depend on image content; smooth gradients and skies
are untested here. It does not substitute for the W6a blind evaluation,
which remains pending with its original design.
