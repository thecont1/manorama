# HDR fixtures

Known test images for the HDR spike (Phase 2). Nothing here is rendered or
re-encoded by the product; `bun scripts/hdr-fixture-check.ts` reports whether
each file carries a gain map, reading markers only.

| File | Origin | Format | Gain map | Expected behaviour |
|---|---|---|---|---|
| `razr-ultrahdr-20260502.jpg` | Motorola Razr 60 Ultra camera, 2 May 2026 (`IMG_20260502_185407674_HDR_PCT.jpg`), 4096×3072, Display P3 ICC | Ultra HDR JPEG (ISO 21496-1 gain map): APP2 `MPF`, `hdrgm` XMP, two embedded JPEGs | yes (`gainMap: true`, 2 images) | Where the platform renders Ultra HDR, the gain map lifts highlights above SDR white; where it does not, the primary SDR image shows unchanged. ICC and EXIF (GPS included, owner's decision) pass through. |
| `razr-sdr-control-20260502.jpg` | The primary image of the file above, extracted byte-exact (`--extract-primary`); only the MPF and `hdrgm`/Container XMP marker segments removed | plain JPEG, same pixels (verified by decoding both and comparing) | no | The SDR control: identical scene and pixels, no gain map. Any difference in rendering against the Ultra HDR file is the gain map's doing. |
| `iphone-adaptive-hdr-IMG_0384.heic` | iPhone 16 Plus, iOS 26.6.1, 7 Sep 2026, Kodai-Coimbatore (`IMG_0384.heic`), 3087×2314, Display P3 | HEIC with Apple Adaptive HDR: auxiliary item `urn:com:apple:photo:2020:aux:hdrgainmap` in `auxC`, `auxl` reference | yes (`appleHdrGainMap: true`) | Apple platforms apply the gain map; other platforms show the SDR base. The browser HEIC path decodes and re-encodes (drops the gain map) — a known exception, thumbnails only. |

Not yet present: an AVIF with a gain map. No AVIF encoder on the owner's Mac
produces one today; add it when a source exists and list it here.

Notes on the sources:
- Motorola writes most `HDR_PCT` files as Ultra HDR, but not all:
  `IMG_20260528_215755453_HDR_PCT.jpg` has no MPF, no `hdrgm` XMP and one
  image. The check script, not the filename, decides.
- Motorola puts the primary's MPF/XMP after its scan, before the second
  image; the checker treats everything up to the second SOI as the primary.
- All seven HEICs in the owner's `Kodai-Coimbatore 2026` folder carry the
  Apple gain map; the smallest with only that auxiliary was chosen.

## Licence

Photographs by Mahesh Shantaram, the repository owner, committed with his
permission for use as test fixtures in this repository. They carry GPS and
capture-time EXIF by his decision. No third-party material.

## Which provider paths preserve the original bytes

From the repo's own pipeline (`app/lib/*-public.ts`, `app/api.ts`,
`packages/core/imagesource.ts`):

| Provider | Stage `src` | Gain map survives? |
|---|---|---|
| Dropbox | raw original via `/api/dropbox/file` | yes |
| Google Drive | original via `/api/drive/file` | yes |
| MEGA | original decrypted client-side | yes |
| Proton | original decrypted via SDK | yes |
| iCloud shared albums | provider derivatives (`resOriginalRes` preferred when displayable) | only when the original rendition is served; thumbnails/transcodes drop it |
| Any provider thumbnail / preview | provider transcode | no |

The browser HEIC decode path (`app/lib/heic.ts`) re-encodes to JPEG for
display and drops the gain map; Android event thumbnails likewise. Viewer
originals are never re-encoded (invariant 2).

## Checking

```sh
bun scripts/hdr-fixture-check.ts                       # every file here
bun scripts/hdr-fixture-check.ts path/to/file.heic     # any file
bun scripts/hdr-fixture-check.ts --extract-primary in.jpg out.jpg
```