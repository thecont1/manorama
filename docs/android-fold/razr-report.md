# P3-1 — Fold behaviour on the Razr 60 Ultra (flip fold)

**Outcome (P3-3 gate, flip side): the WebView exposes no viewport segments in
any pose; detection stays fail-closed on a single pane. State is NOT preserved
across a fold/unfold cycle.** The flip's diptych question is moot (a flip is
not a book fold); flex mode is P3-5. No app changes were made.

Device: Motorola Razr 60 Ultra, Android 17 (SDK 37), WebView 159.0.8154.58.
Probes: `fold-segments`, `safe-area`, `env-info` (P1), plus a page-state read
(current photograph, strip transform, scroll, video) and a screenshot per
pose. Gallery: `uhdr-fixtures`, opened to photograph 5 before folding.

## Per-pose results

| Pose | Display | Viewport-segment media queries | `env(viewport-segment-*)` | Insets (top/right/bottom/left) | Viewport / DPR | Fold layout |
|---|---|---|---|---|---|---|
| Open flat | inner | none match (1 or 2, horizontal or vertical); `device-posture` none | all 0 | 44 / 0 / 0 / 0 | 408×997 / 3 | `single`, source `fallback` |
| Half-open (tabletop) | inner | none match | all 0 | 44 / 0 / 0 / 0 | 408×997 / 3 | `single`, `fallback` |
| Closed | cover | none match | all 0 | 0 / 0 / 0 / 0 | 564×665 / 1.9125 | `single` |

`HALF_OPENED_MAIN` is reported by the platform (`dumpsys device_state`), but
the WebView's viewport is unchanged from flat: the flip's hinge is not a
segment boundary the WebView exposes. Chrome ships the Viewport Segments API
from 138; this WebView (159) does not surface it for the flip fold — the
report states what the probes returned, not a guess about why.

## Fold / unfold with a gallery open

| Transition | Page reload? | Current photograph | Scroll / strip position | Video |
|---|---|---|---|---|
| flat → half-open | no | kept (5 of 11) | kept (trackX −4846) | n/a (no video on frame) |
| half-open → closed (cover) | effectively yes | **lost — reset to 1 of 11** | **reset (trackX 0)** | not separately tested |
| closed → open flat | effectively yes | **lost — 1 of 11** | **reset (trackX 0)** | not separately tested |

The inner→cover→inner cycle moves the app between two physical displays; the
gallery remounts at its first photograph and the strip returns to the origin.
The current photograph and scroll position do not survive the fold. This is a
Tier-3 state-preservation gap (P3-6) and is recorded as a finding, not fixed
here (P3-1 makes no app changes).

## Reading

- Detection is fail-closed and correct: with no validated segments the viewer
  shows a single pane in every pose; no broken geometry, no diptych on a flip.
- The flip fold is invisible to the WebView's segment API, so any flex-mode
  layout (P3-5) must come from a native fold source, not web segments.
- State preservation across the display switch fails; P3-6 must address it
  (activity recreation / display change) before the Play adaptive deadline.

Screenshots: `/tmp/fold/razr-{flat,half,cover}.png` (attached to the PR, not
committed — they show the owner's gallery). Probe JSON: `/tmp/fold/razr-*.json`.