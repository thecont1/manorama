# Spike A — HDR rendering on Android (P2-1) and the decision gate (P2-2)

**Decision: FAIL — the WebView clamps Ultra HDR to SDR on the Razr 60 Ultra.**
Proceed to P2-3 (Spike B, native HDR stage surface), then P2-4 and P2-5.
Owner sign-off: **given 2026-12-17** — "I want to see Ultra HDR images show correctly in manorama". Per the gate's FAIL rule (HDR is a must-have, never accepted as a limitation), proceed to Spike B.

Recorded 2026-12-17 on the Motorola Razr 60 Ultra (Android 17, SDK 37,
WebView 159.0.8154.58, Chrome 159.0.8154.107) and the OnePlus 8 Pro
(Android 13, SDK 33, WebView 159.0.8154.58). Fixture gallery:
`manorama.xyz/thecontrarian/uhdr-fixtures`, fed by the owner's private
Dropbox share "uhdr fixtures" (original bytes; Dropbox preserves them).

## Fixtures

| File | Gain map | Notes |
|---|---|---|
| `Ultra_HDR_Samples_Originals_01.jpg` (Google sample, 4080×3072) | yes — MPF + `hdrgm`, `HDRCapacityMax 2.657` (≈6.3×) | the HDR reference |
| `Ultra_HDR_Samples_Originals_01_SDR.jpg` | no | byte-exact primary of the above, marker segments removed; same scene |
| `IMG_20260130_120438.jpg` / `_SDR.jpg` (Razr camera) | yes / no | second same-scene pair |
| `IMG_0384.heic` (iPhone 16 Plus) | yes — Apple `hdrgainmap` auxiliary | P1-5 fixture |
| `Ultra_HDR_Samples_Originals_03/06.jpg`, `IMG_0371/0375.HEIC`, `IMG_20260131_181505.jpg` | yes | additional references in the share |

All five JPEGs and the HEIC pass `scripts/hdr-fixture-check.ts`. The proxy
serves the originals intact **byte-for-byte**: each file downloaded through
`/api/dropbox/file` was compared with `cmp` against the owner's local Dropbox
source (`uhdr_fixtures/`) — all six identical (sample 01 2,746,718 B; 03
7,110,323 B; 06 6,238,247 B; Razr 0130 21,317,333 B; 0131 11,495,492 B;
HEIC 966,165 B), and the HEIC also matches the committed P1-5 fixture. The
two SDR controls match the extracted primaries byte-for-byte.

## Device settings during the test

- Razr: adaptive brightness off (`screen_brightness_mode=0`), brightness at
  the OEM maximum (`screen_brightness=184` after requesting 255 — Motorola
  clamps to its own scale), `hdr_brightness_enabled=1` ("Enhanced HDR
  brightness" ON), `user_disabled_hdr_formats=` empty,
  `display_color_mode=300`. Panel: `mSupportedHdrTypes=[1,2,3,4]`,
  `mMaxLuminance=2000`, `hdrSdrRatio=1`.
- OnePlus: panel `mSupportedHdrTypes=[2,3,4]`, `mMaxLuminance=540`.
  Android 13 — Ultra HDR display requires Android 14+, so SDR is expected.

## Results

| Case | Razr inner | Razr cover | OnePlus (Android 13) |
|---|---|---|---|
| Ultra HDR JPEG, original bytes: shows headroom? | **No — SDR.** Owner: both the HDR file and its SDR twin look SDR in Manorama while Google Photos shows the same file in HDR ("100%"). Measured: HDR vs SDR top-1% luminance 0.8586 vs 0.8583, peak 0.9955 vs 0.9944 — indistinguishable. | **No — SDR.** HDR vs SDR top-1% 0.9545 vs 0.9541, peak 1 vs 1. | Expected SDR: HDR vs SDR top-1% 0.6311 vs 0.6315, peak 0.6941 both. Clean fallback, no clipping (`clippedChannels=0`), no colour shift. |
| SDR control: unchanged? | Yes — identical to its own pixels; no clipping. | Yes. | Yes. |
| HEIC with gain map: shows headroom? | **No — and not even original pixels.** The stage shows the capped provider thumbnail (`…&size=w2048h1536`, decoded 1024×768); the libheif conversion to the original never completes (still pending after 40 s). | Same thumbnail. | Same thumbnail (expected SDR). |
| Follows system HDR boost control? | No change with "Enhanced HDR brightness" off/on — Manorama is SDR regardless. Google Photos **does** follow the toggle. | not separately toggled (SDR regardless). | n/a (Android 13). |
| Matches Google Photos on the same phone? | **No — Manorama is dimmer.** Google Photos shows headroom on the same file; Chrome 159 also showed the file as SDR in this session. | No. | n/a. |

Supporting probe output (`hdr-render`, `display-caps`): on both Razr screens
the WebView reports `(dynamic-range: standard)`, `(color-gamut: srgb)`,
`screen.colorDepth 24`, canvas `display-p3` available; `probeHdrInShell`
verdict `sdr`. Screenshots are tone-mapped, so the luminance figures are
SDR-ceiling evidence; the owner's side-by-side comparison is the pass
criterion and it fails.

## Reading

The WebView on this device does not apply JPEG gain maps: an Ultra HDR
original and its byte-exact SDR primary render identically, while Google
Photos renders the same original with headroom and follows the system
boost. This is a platform/WebView limitation, not a fixture or pipeline
problem — the bytes arriving at the `<img>` carry the gain map.

The HEIC path has a second, separate defect: the stage never leaves the
capped thumbnail on Android (conversion pending indefinitely), so HEIC
originals are not shown at all, gain map or not. P2-5 must test
`ImageDecoder` on the Apple fixture before any code.

## Decision (P2-2)

**Fail** → P2-3 (Spike B: native HDR stage surface under a transparent
WebView), then P2-4 (`hdr.ts` verified capability + Info-sheet indicator,
owner chose **product feature**) and P2-5 (HEIC via `ImageDecoder`, record
the result first).

Owner sign-off: given — HDR must display correctly; proceed to Spike B.  date: 2026-12-17

## Evidence

Captures (tone-mapped, attached to the PR, not committed): Razr inner /
cover HDR and SDR, HEIC; OnePlus HDR / SDR / HEIC. Probe JSON recorded via
`bun scripts/android-cdp/run.ts hdr-render --device <serial> --label … --out …`.
A short Razr comparison video against Google Photos is required for the
final PR (owner to record).

---

## Spike B (P2-3) — native HDR stage surface: built and verified

`HdrStagePlugin` (Kotlin, registered in `MainActivity`) decodes the original
bytes fetched exactly as the viewer fetches them (proxy URL + bearer), never
re-encoded, never persisted, one bitmap at a time, recycled on hide/destroy.
With a gain map (`Bitmap.hasGainmap()`, API 34+) the window goes
`COLOR_MODE_HDR`; otherwise default. The settled active photograph is shown
in an `ImageView` behind a transparent WebView, above a native ground that
paints the gallery canvas colour with the approved doodle tile repeated at
its 512 CSS px size (rasterised from `app-canvas-*.svg`). During a drag,
glide or single-mode fade the web `<img>` stays the renderer; the native
surface swaps in only once the frame is still, and any plugin error falls
back to the web `<img>`. Web side: `native/lib/hdr-stage.ts` (controller with
a generation token so a hide cancels an in-flight show) and an Android-gated,
dynamically-imported effect in `Viewer.tsx` for strip, single and vertical.

**Verified on the Razr 60 Ultra (Android 17):**
- Owner: "HDR now matches Photos and is definitely Ultra HDR"; the doodle
  wall is back around the photograph (native ground).
- Window `colorMode=COLOR_MODE_HDR` while the native surface is up; restored
  on hide.
- Vertical mode holds HDR across swipes; re-engagement after swipe verified.
- Instrumented: 16/16 pass on the Razr, including `show`/`hide`/colour-mode
  and the real Ultra HDR fixture decoding with a gain map while its SDR
  primary does not. (The OnePlus's EventBridge tests fail to grant
  permissions on that device — pre-existing, unrelated; the HdrStage tests
  pass there and the gain-map decode test skips below API 34.)

**Known follow-ups (not blockers for the HDR proof):**
- The native surface re-fetches the original on each engagement (the WebView
  already has the bytes); a byte cache keyed by URL would remove the latency
  the owner noticed as "SDR for a moment after a swipe".
- Strip / One-by-one re-engagement to be confirmed by the owner on the
  reinstalled build (the instrumented run uninstalls the app afterwards).
- HEIC (P2-5): the stage still shows the capped thumbnail; `ImageDecoder`
  on the Apple fixture is the next experiment.

## Platform note: gain-map decoding needs more than API 34

The API 34 emulator's `ImageDecoder` does not expose the gain map
(`hasGainmap()` false) although the symbol exists; the Razr (API 37) does.
The instrumented tests therefore assert the gain-map **markers**
(platform-independent) unconditionally and gate the decoder assertion on
API 35+. `capabilities()` reports `gainMapSupported` from the API level, but
`show()` verifies per file, so an over-report on such a device fails closed
to the web `<img>`.

## P2-5 — HEIC with a gain map: recorded result

`ImageDecoder` on the Razr (Android 17) decodes the Apple Adaptive HDR HEIC
(`IMG_0384.heic`) to its base image but `hasGainmap()` is **false** — the
platform decoder does not expose Apple's auxiliary gain map. Per the work
order the canvas path is left alone and no transcode is invented; HEIC HDR
is a documented platform limitation. (Separately, the web HEIC stage on
Android currently stays on the capped provider thumbnail — the libheif
conversion never completes — which is a pre-existing defect outside P2-5's
gain-map scope.)
