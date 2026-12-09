# Android parity plan — investigation findings and ordered tasks

Written 2026-12-10 after a device investigation on a OnePlus 8 Pro (IN2025, Android 13,
WebView 158.0.8127.92) comparing the Android Capacitor app against the iPhone app, the
macOS shell and the web app. No code has been changed yet. This document is the work
list; it is not an amendment to any invariant (Task 0 is).

Device facts established during the investigation:

- A debug build is installed on the OnePlus with WebView inspection live
  (`webview_devtools_remote` + `adb forward tcp:9223` + Playwright `connectOverCDP`).
  The probe harness lives in `/tmp` on the owner's Mac (`mprobe.cjs`,
  `probe-variant.cjs`, `png_variance.py`) — reusable for future verification.
- Android WebView 158 supports **unprefixed** `backdrop-filter` but not the
  `-webkit-` prefixed spelling.
- `env(safe-area-inset-top)` reports a correct 36px on this device.
- OxygenOS dark mode with auto-dim masks the whole screen to ~69% brightness
  device-wide, including the status bar — the "grey veil" in early screenshots is
  the phone, not manorama. Compare against the clock/battery icons before blaming
  the app for dimming.
- Local/CI Android builds fall back to version `1.0`/`1` unless
  `-PMANORAMA_VERSION_NAME`/`-PMANORAMA_VERSION_CODE` are passed; CI stamps them at
  release. The real mismatch is marketing versions: Android release `0.6.99` vs
  iOS `1.0.1`.

---

## Root causes established

### 1. Missing backdrop blur on Android — a build bug, one-line fix

Vite 8 uses LightningCSS for CSS minification, which dedupes a prefixed/unprefixed
property pair by keeping the **last** spelling. `app/styles/glass.css` writes
`backdrop-filter` first and `-webkit-backdrop-filter` second, so the unprefixed
declaration is dropped from the native bundle. WebView 158 understands only the
unprefixed spelling — computed value `none`, so nothing blurs: sheets, pills,
"The End." card, ad plate, picker bars.

Proven on-device: setting the unprefixed property inline on the live Gallery
Settings sheet made the blur appear instantly (photo-crop luminance variance
126.6 → 6.5); the endcap behaved the same (23.6 → 0.14). `inert`, `isolation:
isolate`, `will-change`, `contain: strict` and `overflow` were all tested and
ruled out.

Fix: reorder the declarations (prefixed first, unprefixed last) or drop the
`-webkit-` spelling entirely — iOS 15.4+ supports unprefixed `backdrop-filter`, and
the shells target modern systems.

### 2. Status-bar overlap — inline padding zeros from the fold-layout code

`env(safe-area-inset-top)` is correct (36px) and the CSS padding rules are correct.
But `readRuntimeFoldLayout()` in `native/lib/fold.ts` reads `--native-safe-top`
from `getComputedStyle(document.documentElement)`, which returns the unevaluated
`env(...)` token — `parseFloat` of that is NaN → 0. So `controlRegions[0].y = 0`
and `librarySafeStyle` in `native/islands/GalleryList.tsx` writes inline
`style="padding: 0px"` on `.native-library-layout`, overriding the stylesheet's
correct `padding: var(--native-safe-top)` forever.

Confirmed live over CDP: `layoutPaddingTop: "0px"`, element inline
`style="padding: 0px"`.

Fix: measure insets with a probe element (or Capacitor's `SystemBars` css
injection) instead of reading the raw custom property; do not write inline
padding when the fold layout contributes nothing.

Separately: content scrolling under the clock mid-scroll is partly inherent —
content scrolls through the scroll container's padding area — and wants a top
scrim or sticky backing. Design decision needed.

### 3. Version numbers explained

Debug `1.0` is the documented fallback, not a bug. Android release `0.6.99` vs
iOS `1.0.1` is a release-process decision to align.

---

## Findings register (status as of 2026-12-10)

| # | Pri | Finding | Status |
|---|---|---|---|
| 1 | P0 | Content runs under the status bar (fold-layout inline padding zeros; mid-scroll slide-through needs a scrim) | Root-caused |
| 2 | P0 | Sheets, Info panel, picker have no blur on Android (LightningCSS dedupe order) | Root-caused |
| 3 | P0 | Visionary screen and account-deletion copy say "App Store" on Android | Confirmed on device |
| 4 | P0 | No Google (`goog_`) RevenueCat key configured; Android purchases likely fail | Config-confirmed, purchase untested |
| 5 | P1 | "The End." and the ad plate sit on a dark card (60% canvas fill + rim + highlight line) hiding the wall — all native shells, predates the dense doodle wall | Confirmed device + code |
| 6 | P1 | Manage Visionary and dense settings screens are cluttered; redesign with /distill → /arrange → /clarify | New |
| 7 | P1 | Ad plate appears in a 5-photo gallery (interim rule vs invariant 3) | **Decided**: interim rule stands, amended — see Task 0 |
| 8 | P1 | Apple sign-in listed first on Android; viewer never goes immersive; no quiet upgrade link on phones | Open |
| 9 | P1 | Android marketing version 0.6.99 vs iPhone 1.0.1 | Process decision |
| 10 | P2 | Untitled galleries display their raw slug ("inlet-opal-coral") | New |
| 11 | P2 | "Camera Roll" wraps in the mode toggle; account-line padding zero; crowded Library top; launch/status-bar colour mismatches | Open |
| 12 | P3 | No Android evidence captures beyond one Nov 2 opening screen | Open |
| — | — | Grey veil over everything | Ruled out: device-wide OxygenOS dimming |

---

## The plan — ordered work

Dependency rule: **Task 0 first, alone** (it amends an invariant, per the Amendment
clause). Everything else lanes out as marked. Every task = one branch off `main`,
one PR, with `bunx tsc --noEmit` and `bun run test:unit` green; viewer-touching
tasks also need the Playwright matrix. Model routing per AGENTS.md §5
(`fugu-max` default; Ultra where flagged).

### Task 0 — docs amendment (lands first, no code)

`docs(agents): amend invariant 3 — plate policy for the interim house-creative period`

Amend invariant 3 in AGENTS.md and sync `docs/native-launch-plan.md` §B per the
owner decisions of 2026-12-10:

- plates appear in any gallery of **4+ photographs**;
- long galleries follow the seeded ~25±4 cadence as specified ("cadence always");
- galleries too short for the cadence carry exactly **one plate**, seeded per
  gallery per UTC day, placed **after the first third** of the strip, never first
  or last;
- proposed index formula to pin in the commit: seeded index in
  `[max(1, ceil(n/3)), n-2]`.

Standalone documentation commit, before any code that depends on it.

### Lane A — Android shell correctness (sequential, one agent)

| # | Task | Acceptance |
|---|---|---|
| A1 | `fix(native): measure safe-area insets at use time, not through raw custom properties` — probe-element measurement in `native/lib/fold.ts`; stop writing inline zero padding when the fold layout adds nothing; regression test | On-device CDP: `layoutPaddingTop` = 36px on the OnePlus; fold unit tests stay green |
| A2 | `fix(native): top scrim/sticky backing so scrolled Library content doesn't slide under the clock` — simplest: gradient strip behind the status bar in the Library only. **Design decision needed** | On-device screenshot review |
| A3 | `feat(native): immersive viewing on Android` — `SystemBars.hide()` on gallery open, `.show()` on exit (bundled in @capacitor/core 8.5.3, no new dependency); verify back gesture and chrome interactions | Photographs fill the screen on Android; iOS unaffected |
| A4 | `fix(native): launch/background colour mismatches` — align `#0a0a0a` vs `#111312`; drop dead statusBar-colour calls on Android 15+ | Cold-start flash gone |

### Lane B — glass & surfaces (parallel with Lane A)

| # | Task | Acceptance |
|---|---|---|
| B1 | `fix(glass): emit unprefixed backdrop-filter after the prefixed spelling` — reorder in `app/styles/glass.css` or drop `-webkit-` after checking the minimum iOS target; pin with a build-output assertion test (bundle must contain unprefixed `backdrop-filter`) | **Verify on device over CDP before merging** with the /tmp probe harness; frost visible in sheets, pills, endcap |
| B2 | `fix(glass): retire the dark card behind "The End." and the ad plate` — remove fill/blur/rim from `.viewer-endcap` on shells (including reduced-transparency and @supports arms); check the light-canvas `--ink` contrast the original comment worried about | Visual review, dark + light canvas, iOS + Android + macOS captures |
| B3 | `feat(ads): plate placement per amended invariant 3` — single plate after-first-third in short galleries, cadence in long ones; update `singlePlatePositionsFor`, the B8 assertions in `native/ads.playwright.ts`, end-to-end. **Route to fugu-ultra-v2.0** (#19-class, AdMob suspension risk) | Browser suite green incl. cadence/adjacency/arming assertions |

### Lane C — payer flows (parallel; C2 owner-blocked)

| # | Task | Acceptance |
|---|---|---|
| C1 | `fix(native): Google-correct copy on Android` — paywall button/note, Terms of Use link, subscription-management path in account deletion; platform-branched strings | Copy review on device |
| C2 | **Owner action** (runbook): create the Android app in RevenueCat, get the `goog_` key, create the AdMob Android app id — then agent task `feat(billing): platform-keyed RevenueCat keys` | Sandbox purchase passes |
| C3 | `feat(native): quiet upgrade link on phones` — port the desktop `.admin-upgrade-link` treatment; replace the "Go Visionary" pill | Visual parity with desktop |
| C4 | `fix(native): Google sign-in first on Android` — platform-sorted provider order in Welcome | Visual check |

### Lane D — declutter pass (after C1)

`redesign(native): Manage Visionary and dense settings screens` — run the skill
chain **/distill → /arrange → /clarify**:

- subscriber vs free-user layouts (a subscriber gets a calm "you're subscribed"
  summary, not the sales pitch);
- the comparison as two short columns (Free → Visionary) instead of the cramped
  definition list whose labels wrap to four lines;
- legal links collapse to one quiet footer line;
- a single primary action, worded for Google Play on Android;
- match the quiet underlined upgrade affordance from the desktop app.

Both phone platforms share the code, so both improve together. Verify with
captures on both.

### Lane E — shared polish (parallel, quick wins, batch into 2–3 PRs)

1. `Camera Roll` toggle no-wrap — port the desktop inline-grid treatment to
   `native/styles.css` (`white-space: nowrap`, equal columns).
2. `.native-lib-foot-open` inner padding (~12px horizontal) and card radius so the
   account line doesn't touch its translucent band's edge.
3. Untitled-gallery display titles — fallback away from raw slugs like
   "inlet-opal-coral".
4. Library top declutter — wordmark placement, one-line account line, ad
   placement. **Design decision needed — loop in the owner.**

### Lane F — process (parallel, small)

- `test(captures): add Android to the six-state evidence matrix` — extend
  `scripts/capture-screens.sh` or write the adb equivalent (the CDP harness is
  proven); `demo-captures/android/` gets all six states; update AGENTS.md's
  evidence requirement.
- Version alignment decision for Android marketing versions (owner decision,
  then a line in the runbook).

### Final gate (after all lanes merge)

- On-device CDP verification of the full list on the OnePlus (blur, insets,
  immersive, copy).
- Fresh six-state captures on Android + iPhone + macOS.
- `bunx tsc --noEmit` clean, `bun run test:unit` green, Playwright matrix green.

### Suggested spawn order

Task 0 → three parallel subagents on Lanes A, B, E (disjoint file sets), one on
C1/C3/C4; Lane D after C1; B3 to Ultra after B1 merges. The long pole is B3;
everything else is small.
