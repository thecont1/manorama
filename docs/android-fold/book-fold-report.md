# P3-2 — Book-style fold verification (Pixel Fold emulator)

**Outcome (P3-3 gate, book side): FAIL — the WebView exposes no viewport
segments in any posture, so the diptych never renders. Proceed to P3-4
(`FoldPlugin`, Jetpack WindowManager).** Owner sign-off: **given 2026-12-17** — build FoldPlugin; ship flex mode (P3-5); wire `autoSpreadInBookPose` as an opt-in (default off).

Target: Android Studio **Pixel Fold** AVD (`pixel_fold`), Android 36.1
(API 36), WebView updated to **159.0.8154.58** (the system image shipped 134,
too old for the CDP harness; the Razr's WebView APK was installed to match the
reference devices). Inner display 2208×1840 (841×701 CSS at DPR 2.625);
cover 1080×2092. Postures driven with `cmd device_state state <0|1|2>`.

## Per-posture results

| Posture | Platform state | Viewport-segment queries | `env(viewport-segment-*)` | Fold layout | Viewport |
|---|---|---|---|---|---|
| Open flat | `OPENED` | none match | all 0 | `single`, `fallback`, 1 segment | 841×701 |
| Half-open (tabletop) | `HALF_OPENED` | none match | all 0 | `single`, `fallback`, 1 segment | 841×701 |
| Closed | `CLOSED` | none match | all 0 | `single` | 841×701 (app stayed on the inner window) |

State (photograph 5, strip transform) survived the posture changes on the
emulator. The gallery has 11 photographs (odd); an even-count gallery was not
separately opened because the diptych never engaged — with no validated
segments the viewer stays single-pane regardless of count, which is the
fail-closed rule working as designed.

## What the emulator cannot prove

- The emulator reports `WindowInfoTracker`/`device_state` faithfully, but a
  real book-style device's WebView may differ in segment exposure; this run
  shows the **WebView does not surface the Viewport Segments API** on either
  the flip (Razr, P3-1) or the book fold (here), at WebView 159. That is
  consistent with the API being a Chrome feature not exposed to Android
  WebView, but the report states the observation, not a claim about why.
- The closed posture kept the app on the inner window (viewport unchanged),
  unlike the Razr which moves to the cover; cover behaviour on a real book
  fold is not proven here.

## Reading

Detection is fail-closed and correct (single pane, no broken geometry), but
the diptych the product wants on book folds cannot come from web segments on
this WebView. P3-4's `FoldPlugin` (WindowManager `FoldingFeature` → validated
segments in `native/lib/fold.ts`) is the path. The owner signs off before
Kotlin is written.

Screenshots/probe JSON: `/tmp/bookfold/{flat,half,closed}.*` (attached to the
PR, not committed).
