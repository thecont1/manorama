# manorama v1 verification report

## Deployment

| Item | Result |
| --- | --- |
| Public gallery | https://manorama-italy-2018.thecontrarian.workers.dev/italy-2018 |
| Worker | `manorama-italy-2018` |
| Cloudflare version | `4c63335d-63ff-4812-93b1-3ef8c605edae` |
| GitHub repository | https://github.com/thecont1/manorama |
| Final commit | `bf24d06` |
| Valid gallery path | `/italy-2018` |
| Root and unknown paths | 404 |
| Privacy | `X-Robots-Tag: noindex, nofollow, noarchive`; robots disallows crawling |

## Local acceptance matrix

The supplied acceptance spec was extended with explicit alternate-mode and credentialed-reader checks. The complete local run passed **27/27** tests against a sandbox-local Vite server at 375×812 touch, 1440×900 desktop, and 2560×1440 wide viewports.

The passing checks cover curtain dismissal, the one-visible-control rule, hash deep-links, keyboard navigation, pointer drag, modal contents and focus restoration, default-hidden arrows and modal toggling, low CLS, axe accessibility, unsigned-image credentials state, vertical and one-at-a-time mode switching with position preservation, and end-to-end C2PA validation.

## C2PA and image integrity

The supplied `MS201810-Italy0100.jpg` is the credentialed test image. The build pipeline copies it byte-for-byte into the deployed public asset tree. The local browser fetched that served file, initialized `@contentauth/c2pa-web` with the separately served official Wasm binary, read `manifestStore()`, and displayed the `cai-manifest-summary` component from `c2pa-wc`. The panel reported `Content Credentials verified in this browser.`

The public smoke check confirmed one `c2pa: true` manifest entry and found the `c2pa` marker in the bounded download of the deployed credentialed JPEG. The pipeline report contains `PASS` for the credentialed byte-copy check and for all non-credentialed dimension/ICC checks.

## Public smoke checks

The deployed public route returned HTTP 200 with `Cache-Control: no-cache` and the expected noindex header. `/` and `/other` returned HTTP 404. `/robots.txt` returned `User-agent: *` and `Disallow: /`. The public HTML contained the server-rendered curtain and loaded the gallery route successfully in the connected browser.

The full browser matrix was run locally because the isolated public-network Playwright runner exceeded its 30-second navigation timeout against the Workers.dev hostname. Public HTTP and asset checks passed independently, and the deployed page was visually opened in the connected browser.

## Build checks

`bunx tsc --noEmit`, `bun run gallery`, and `bun run build` all passed. The client manifest keeps both `@contentauth/c2pa-web` and `c2pa-wc` in dynamic imports; the initial hydration entry remains separate from the 8 MB Wasm asset and the provenance component chunk. Generated gallery assets and the integrity report are committed, while `dist/`, `node_modules/`, `.wrangler/`, and test artifacts remain ignored.

## Android build and emulator

Gradle needs a JDK, and the system Java on this machine is too old for the
Android Gradle Plugin — point `JAVA_HOME` at the JDK bundled with Android
Studio (the JBR) before invoking the wrapper:

```sh
export JAVA_HOME="/Applications/Android Studio.app/Contents/jbr/Contents/Home"
cd android && ./gradlew assembleDebug
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

The checked-in AVD is `manorama_api36` (API 36 Google Play image); boot it
with `emulator -avd manorama_api36`. Two things to know when reading the
result:

- **The WebView's origin is `https://localhost`, not `capacitor://localhost`.**
  Capacitor 8's default `androidScheme` is `https`, so every fetch to
  `manorama.xyz` carries `Origin: https://localhost`. The Worker allowlists
  it (PR #119); a production API call that fails CORS on Android but works
  on iOS means the Worker in production predates that deploy.
- **`com.google.android.gms.ads.APPLICATION_ID` must resolve at launch.** It
  is a manifest placeholder wired to `ADMOB_ANDROID_APP_ID` with Google's
  public test ID as the default; an empty value crashes the Mobile Ads SDK
  before first paint. PR #120.

System Back from the landing screen exits the app (`canGoBack: false` →
`App.exitApp`); that is correct behaviour, not a hang.

## References

[1]: https://github.com/thecont1/thecontrarian-in-website "Reference carousel implementation"
[2]: https://opensource.contentauthenticity.org/docs/sdk-repos/c2pa-js/packages/c2pa-web/ "Official c2pa-web documentation"
[3]: https://github.com/honojs/honox "HonoX source repository"
## Running the unit suite

**Use `bun run test:unit`.** A bare `bun test` at the repository root does not work in this
checkout:

```
error: EMFILE reading ".../test/hono-jsx-dom.ts"
error: Cannot read directory ".../app": EMFILE
```

The git worktrees live inside the repository at `.worktrees/`, and each carries its own
`node_modules`. That puts about **1,048,000 files under bun's scan root**, so the runner
exhausts its file-descriptor budget before it can load the `preload` from `bunfig.toml`.
The per-process limit is not the problem — a bun process here can open 122,876 descriptors.

`scripts/test-mirror.sh` mirrors the working tree into a scratch root that holds no
worktrees and no build output, symlinks the one `node_modules`, and runs `bun test` from
there. The checkout itself is only read. Extra arguments pass straight through:

```sh
bun run test:unit                                  # whole suite
bun run test:unit -- ./native/islands              # one directory
bun run test:unit -- -t 'account slot entitlement' # one test name
MANORAMA_TEST_ROOT=/tmp/mirror bun run test:unit   # keep the mirror somewhere else
```

### Running it from a subdirectory is not equivalent

The DOM renderer that `test/hono-jsx-dom.ts` preloads is order-sensitive, and starting the
scan inside a subdirectory changes which specs share a process. Measured on one commit:

| Invocation | Result |
| --- | --- |
| `bun test ./app/server.test.ts` from the repository root | **30 pass / 0 fail** |
| `cd app && bun test ./server.test.ts` | **25 pass / 5 fail** |
| `cd app && bun test` | 569 pass / 62 fail, 45 files |
| `bun run test:unit` | **2815 pass / 0 fail**, 221 files |

Only the repository-root invocation is authoritative, which is exactly the one that needs
the mirror.

### Two files need more than the sandbox grants

`app/lib/gallery-retention.test.ts` (the `(d1)` variants and the `0002` migration) and
`app/account-deletion-api.test.ts` stand up a local miniflare server through wrangler. They
need two things that a restricted execution sandbox refuses: a **writable `~/.wrangler`**
(for wrangler's log file — otherwise `EPERM`) and permission to **bind a loopback port**
(otherwise `EADDRINUSE: Failed to start server. Is port 0 in use?`). When either is denied
the suite reports 24 failures and several cascading `(unnamed)` unhandled errors from the
`dispose()` calls in those files' `afterAll`. With both granted, the whole suite is green,
and the total test count rises from 964 to 1050 because those describes no longer abort
partway.

If you see those `EADDRINUSE` / `EPERM` failures, you are looking at the sandbox, not at a
regression. Do not "fix" the tests.

## Liquid Glass evidence

The tier model and both marker families are specified in
`docs/liquid-glass-design-system.md`. Two machine gates stand in place of
eyeballing where hardware is unavailable:

- `bun run test:unit -- scripts/check-glass.test.ts` — blur budgets, the
  frost/takeover gate split, Tier-0 fallbacks, and the no-`<img>`-ancestor
  rule, evaluated over every stylesheet the suite scans (now including
  `native/styles/`).
- `GALLERY_URL=http://localhost:5173 bunx playwright test specs/glass-freeze.playwright.ts`
  — the frozen web appearance with no shell attributes, plus the DOM-level
  backdrop-filter ancestor assertion.

### Capture matrix status

| Surface | Evidence | Status |
| --- | --- | --- |
| iPhone | `demo-captures/ios/` six-state matrix | Refreshed 2026-12-05 |
| iPad 2752×2064 landscape | `demo-captures/ipad/` six-state matrix | Refreshed 2026-12-05 on iOS 26.5 |
| macOS | `demo-captures/macos/` six-state matrix | Six-state refresh pending; only the opening screen was recaptured 2026-12-05 |
| iPhone Duo | `demo-captures/duo/` | **Gap — real-device only.** iOS 27.x simulators on this host render blank; Playwright two-segment runs are geometry coverage, not native evidence |
| Android | `demo-captures/android/` | **Gap — one stale capture.** No paired device/emulator; the Tier-A bend itself is pending (no producer sets `data-android-glass` yet) — bend trip, fold fallback and mid-range pass all outstanding |
| Web (unchanged) | `demo-captures/web/` | Machine-proven by the freeze spec; a fresh matrix is cosmetic, not load-bearing |

### Accessibility and performance notes

- Tier 0 (solid fill + edge line, no backdrop-filter) covers every painted
  surface under `prefers-reduced-transparency`, `prefers-contrast`, the
  shell's `data-reduced-transparency` stamp, and `@supports not
  (backdrop-filter: …)`. Reduced motion collapses the capsule press and
  sheet-morph springs (`.spring` skipped under
  `accessibilityReduceMotion`); the curtain dissolve already had its own
  reduced-motion path.
- Glass near images is checked within limits, not proven absolutely. The
  gate checks selector *text* — no `.glass-*` selector may name an `img`
  descendant — but it cannot see where a class is actually applied in the
  markup. The freeze spec asserts no backdrop-filter ancestor within three
  levels of a viewer or picker image, in a run with no shell attributes —
  so shell-attribute-gated repaints are not covered, and neither is an
  ancestor at depth four or above. What is claimed: no `.glass-*` selector
  targets an `img` descendant, and no per-thumbnail glass exists anywhere —
  chrome and larger surfaces only — so the compositing audit reduces to
  the named surfaces in the phase list; the picker matrix and Global View
  thumbnails carry no backdrop-filter at any depth the spec exercises.
- The Android bend trip is specified as an rAF frame-budget check (over
  `max(20ms, baseline × 1.2)` sustained 3s), session-scoped with no
  persistence — **pending implementation**; no producer currently sets
  `data-android-glass`.
- Text-at-4.5:1 after blur on real backdrops is verified per surface during
  the device capture pass — folded into the same gap rows above rather than
  claimed.

## 9/99 tier verification (2026-12-05)

Typecheck, web/native/desktop production builds, and 2,815 unit tests across 221 files passed; the privacy canaries and 87 native event-core tests passed. Fourteen focused acceptance tests passed serially for cap enforcement, read-only management, public viewing, pins, revival, and Library layout. The broader browser attempt was **not green**: 250 passed, 209 failed, 11 skipped, with missing local fixtures, development-server restarts, and live-provider 403s. No remote migration or deployment was run.

## Privacy canaries (encrypted sources)

`app/encrypted-privacy-canary.test.ts` is the §L canary gate for the encrypted-source
privacy boundary. A failure there is a privacy regression, not a flake — never weaken or
delete an assertion to get green.

```sh
bun run test:unit -- app/encrypted-privacy-canary.test.ts
```

Expected-red entries are documented in the remediation plan
(`docs/encrypted-sources-remediation-plan.md`) with the task that closes each.
