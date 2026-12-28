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
