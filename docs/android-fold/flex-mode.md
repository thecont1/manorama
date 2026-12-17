# P3-5 — Flex mode (half-open flip) design proposal

**Status: proposal — owner decides whether it ships.** No code yet.

## The posture

A flip phone (Razr) half-opened stands like a laptop: a horizontal hinge,
the upper panel tilted toward the viewer, the lower panel flat on the table.
The platform reports `HALF_OPENED` with a horizontal `FoldingFeature`. Today
the WebView keeps the full inner viewport and the viewer ignores the hinge
(P3-1), so the photograph spans both panels and the hinge crosses it.

## Proposed behaviour

Single photograph only — never a diptych (a flip is not a book fold).

```
        ┌───────────────────────────┐
        │                           │
        │        photograph         │   upper panel: the image, contain-fit,
        │      (whole, uncropped)   │   centred, never enlarged past source
        │                           │
        ╞═════════ hinge ═══════════╡   fold line: no control on it
        │  ◀   3 of 24   ▶   ⚙  ⓘ  │   lower panel: the chrome row
        └───────────────────────────┘
```

- The photograph occupies the larger (upper) region; the chrome (position,
  arrows, settings, info) sits in the lower region.
- The fold line is kept clear of every control and of the photograph's
  subject: the image is letterboxed within the upper region, not split.
- Driven by the same validated fold source as P3-4 (`FoldPlugin`), as a
  `tabletop` layout in `fold.ts` for `HALF_OPENED` + horizontal orientation.
  Fail-closed: if the geometry does not validate, the normal single-pane
  viewer stays.
- Swiping still moves photographs; the layout is a presentation of the same
  stage, not a second surface.

## What it costs

- A new `tabletop` mode in `packages/core/fold.ts` (platform-free) and its
  geometry in the viewer; the chrome already docks, so the lower region reuses
  the existing bar.
- Only meaningful once `FoldPlugin` exists (the WebView exposes no segments).
- iOS/macOS untouched; Android-gated.

## Open question for the owner

Does flex mode ship? If yes it follows P3-4; if no, this note closes the task.

## `autoSpreadInBookPose`

The setting exists in `gallery-settings` but is never read. Recommendation:
**remove it** — diptych activation is the explicit Spread mode, not an
automatic book-pose behaviour, and a dead toggle misleads. If the owner wants
auto-diptych in book pose instead, wire it as the opt-in (default off) in the
P3-4 PR. The PR will state which was chosen.
