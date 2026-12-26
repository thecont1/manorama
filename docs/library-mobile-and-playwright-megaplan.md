# Megaplan — phone Library at scale, in-feed ads, and the Playwright matrix

Branch: `fix/library-mobile-and-playwright-matrix` (off `origin/main` `04fe563a`).
Already on the branch, verified on the OnePlus 8 Pro and green on `tsc` + 2,976 unit tests:

- `e78e4ee8` rail blank-flash fix and Dropbox rendition upgrade with rendition-aware cover identity
- `a8c9624f` phone Library: compact covers unless pinned
- `cfcaa4e0` refreshed Android six-state captures

Status: **executed.** The plan below is the design record; the outcome is on
the branch. Verification highlights, all physical-device:

- Offline vault (§1.2 target, OnePlus): keep-copy fill completed through the
  real UI; radios down, cold relaunch showed the honest account-list error
  plus "Saved on this device (1)"; the saved copy opened to 8 `blob:`
  photographs decoding at full resolution with zero network.
- Masonry honesty: zero upscaled tiles measured on the live library —
  256px corner bitmaps paint at exactly ratio 1.0.
- Warm covers: 6/6 decoded covers vault-served on second paint.
- In-feed ad (§1.3): the first slot follows exactly the first 6 tiles.
  **Open finding:** its top lands at 1124px against the 905px fold on the
  owner's real library — the 6-tile rule is implemented as written, but
  real photographic tiles are taller than the two-row estimate above, so
  the first-fold intent misses. Awaiting the owner's call on the rule.
- Capture matrices regenerated and reviewed on all four targets: Android
  fresh-install (`15ee8618`), iPhone physical (`17c697ba`), iPad landscape
  (`271ce688`), macOS opening-only (`3653c8f5`).
- Follow-up polish beyond this plan, owner-directed: broken-cover glyph
  root-caused to empty-string `src` on keyless-encrypted covers and
  eliminated; captions suppressed in the phone masonry; status footer
  restructured (`d7071f9c`, `7f553268`, `38ad3374`).

---

## 0. Decisions recorded

| # | Decision | Source |
|---|---|---|
| D1 | Phone Library home sections become a **three-column cover grid** (Instagram density). Covers are **never cropped, never stretched, aspect ratio untouched** (invariants 2 and 13). | Owner, this session |
| D2 | Phone ads move **in-feed**: one labelled slot after the first rows of the first home section, at most two repeats in long libraries. Implemented for **iOS and Android**. | Owner accepted the recommendation |
| D3 | This **supersedes the E4 decision of 2026-12-10** (account slot at the column foot) for phone-width panes only. Wide layouts (≥760px two-pane, iPad, macOS, Duo spread) keep the column-foot slot. Recorded in `docs/manorama-redesign-decisions.md` before any code lands. | Follows D2 |
| D4 | Every native Library gallery with visible media must have a protected on-device Vault cover, independently of offline copies, provider, tier and visitation. | Settled, AGENTS.md §2.14 |
| D5 | Grid layout variant: **three-column masonry** — fixed-width columns, each tile at its own aspect height (Option A in §1.1). | Owner, this session |
| D6 | Playwright specs pinned to copy that changed on purpose may be updated: homepage headline, privacy date, brand-mark geometry. | Owner, this session |

Still open: none blocking. (The brand-mark correction in §2/P4 turned out to be intentional product geometry, not the resize.)

---

## 1. Workstream A — native phone Library (iOS + Android)

All three items live in the shared native bundle (`native/islands/GalleryList.tsx`, `native/islands/LibraryRail.tsx`, `native/styles.css`, `native/lib/*`), so one implementation serves both platforms. Each still needs on-device verification on both.

### 1.1 Three-column, never-cropped cover grid

**Why.** Measured on the OnePlus (411×905 CSS, DPR 3.5): one full-width cover per row averages ~341px a card. 13 galleries take 4,435px (~5 screens); a 99-gallery Visionary would take ~33,700px (~37 screens). Today the `@container native-galleries (max-width: 560px)` rule forces one column, overriding the two-column rule — the phone pane is only 371px wide.

**Geometry.** Pane content width 371px, 2px gaps → three ~122px columns.

Instagram gets its regular grid by square-cropping, which invariant 2 forbids. Options that keep every cover's own aspect:

| Option | Behaviour | Verdict |
|---|---|---|
| **A. Masonry columns (recommended)** | Fixed column width, each tile's height follows its aspect (3:4 portrait ≈163px tall, 3:2 landscape ≈81px). Shortest-column placement in JS so reading order stays newest-first, row by row (CSS `columns` would order top-to-bottom). | Densest honest layout; three true columns. |
| B. Uniform square cells, cover `contain`-fitted | Instagram-like rhythm, letterboxed covers. | Panoramas (2.8:1) shrink to 122×43px bands; wastes area. |
| C. Justified rows (the picker-matrix idiom) | Fixed row height, widths follow aspect, ~3 per row. | Honest, but not a three-column grid. |

Masonry details:

- **Panoramas.** Aspect ≥ 2.2:1 spans all three columns, placed at the tallest column's bottom. A span break can leave short gaps above it; acceptable and tested. Without the span a panorama would be a ~43px sliver.
- **Pixel honesty (invariant 13).** A tile never renders larger than its bitmap: the existing compact-cover `maxWidth`/`maxHeight` from `naturalWidth/dpr` stays. A bitmap smaller than its tile floats centred in the column at its honest size.
- **Rendition.** A 122px column at DPR 3.5 needs ≥427 physical px of width; tall portraits up to ~200 CSS px need ~700px of height. Use a **cover-specific rendition** smaller than the rail's: Dropbox `w1024h768`, Drive `w1024`, Google Photos `h1024`; iCloud/encrypted keep what the scan recorded.
  - Memory: ~15 tiles on screen × ~3 MiB decoded at 1024 ≈ 45 MiB, versus ~190 MiB if the grid inherited the rail's 2048 rendition.
- **Cover cache entry split (correctness).** Today the rail's first cell and the compact cover share `coverEntryId(image.id)` and both use `railPreviewSrcFor`, so their identities agree. Once the grid uses a smaller rendition, a pinned gallery's rail and its home tile would thrash the same entry (each refill invalidates the other). Fix: give the grid tile its own entry, e.g. `coverEntryId(id, 'grid')`, with identity `railCoverIdentityFor(item, gridPreviewSrcFor(item))`. Unit-test that both entries coexist without refetch loops.
- **Tile chrome.** Title on one line below the tile (12–13px, ellipsis); the count/status line drops at phone width (it is in the gallery's settings).
  - The `···` menu keeps a 44×44 hit target (enforced by `native/primitives.playwright.ts`), overlaid on the tile's bottom-right corner on a small glyph plate.
  - Long-press opens the same menu as a shortcut, never as the only path. The menu button stays a real `<button>` for VoiceOver/TalkBack.
- **Pinned section.** Pinned strips stay strips but are capped at 3 visible, followed by "Show all N pinned". Pins remain uncapped (the `library-lean` spec says Visionary pins any number).
- **Find tools** for libraries over ~12 galleries: sort (Recent / A–Z) and a title filter, plus remembered section collapse. Optional; keep it in its own commit.
- **Breakpoints.** Unchanged above 560px (2 columns from 380px, 3 from 760px with honest covers). The masonry applies only inside the ≤560px container query, so Duo halves and narrow split panes get it too.

**Tests**

- Unit (`GalleryList.account.test.tsx`): ≤560px pane renders the masonry with three columns; panorama spans; titles and menu present; pinned shows ≤3 strips plus "Show all".
- Unit: placement function (pure): shortest-column order, span handling, deterministic for a fixed input.
- Unit (`library-media.test.ts`): `gridPreviewSrcFor` per provider (relative and absolute URLs, Dropbox missing-size add, HEIC clamp untouched); grid identity differs from the rail identity.
- `native/shell-config.test.ts`: the phone grid rule outranks the generic `.lib-th` rule (the specificity trap already hit once).
- Playwright `duo-spread` "honest compact covers": update to assert the masonry in closed/narrow poses; no tile wider than its bitmap.

### 1.2 Covers in the on-device Vault — current behaviour and the fix

**0.8.0 decision:** The historical analysis below is not the acceptance
criterion. Reconcile the entire Library on mobile and desktop, retry missing
covers and verify every eligible gallery after a cold offline restart, not
just warmed covers. See the native mobile megaplan §4 for the release gate.

What the code does today (`ba08899d`, "vault gallery covers for offline Library renders"):

- A cover cell first probes the vault (`thumb:` then `cover:` entry). On a miss it paints the remote preview and calls `onRemoteFallback` → `offlineStore.ensureCover(...)` (`GalleryList.tsx` ~L527). One fetch stores the encrypted cover, and later visits render from the vault.
- **Only covers that have been on screen are stored.** A gallery the owner never scrolled to has no vault cover, so a fresh Library is network-bound for every first sighting.
- The write is **refused when a capped vault lacks headroom**, so a cover never evicts a kept gallery. Covers then silently stay remote.
- Fills are one attempt per session per `(gallery, entry, identity)`.
- **Encrypted-source covers (MEGA/Ente/Proton) are probably never vaulted from the Library.** `ensureCoverBytes` exists but nothing in the native bundle calls it, and an encrypted item's `src` is a dead URL, so `ensureCover`'s fetch cannot succeed. Hypothesis — verify first (step 1).
- **Side effect of `e78e4ee8`.** The rendition-aware identity makes every legacy Dropbox cover refetch once at 2048 (~0.9 MB instead of ~58 KB). The grid rendition (§1.1) lowers that to ~0.3 MB.

Device evidence (OnePlus, this session): after reload the first Dropbox covers resolved as `blob:` URLs at `naturalWidth` 2048 — vault-served — while lower covers had not been filled yet.

Plan:

1. **Verify the encrypted-cover gap.** Add a unit test with an encrypted gallery and a cover miss: assert whether a `cover:` entry is ever written. If not, wire `ensureCoverBytes` with a loader that uses the gallery's encrypted resolver to produce preview bytes.
2. **Proactive cover warm-up.** After the account list resolves, warm the vault for every gallery's grid cover:
   - Bounded concurrency (2), lowest priority, behind the visible cells' own loader queue.
   - Paused while a gallery is open (the viewer owns bandwidth).
   - Skipped on a metered or Low Data connection where the platform reports it (Android `ConnectivityManager.isActiveNetworkMetered`, iOS `NWPath.isConstrained`); visible-cell lazy fills still run.
   - Reuses `ensureCover` so dedupe, headroom gating and identity stamping stay single-sourced.
   - Budget: 99 covers × ~0.3 MB ≈ 30 MB, under the existing headroom rule.
3. **Make "peppy" measurable.** Instrument the time from Library mount to "all visible tiles painted" and the share of vault hits on a second launch. Target: second launch with no network shows every warmed cover from the vault (covered by `specs/native-offline-vault.playwright.ts` once its harness runs, §2 P0).
4. **Settings copy.** The vault line already reports bytes. Add nothing unless the warm-up changes what the owner sees.

**Tests:** warm-up order and concurrency, pause on viewer open, metered skip, headroom refusal, identity reuse — all via the existing `OfflineGalleryStore` test seams in `native/lib/offline-gallery.test.ts`.

### 1.3 In-feed phone ad (iOS + Android)

Measured today on the OnePlus: the slot starts at y = 6,447px (~7 screens down with 13 galleries; ~38 with 99), so few sessions ever see it. The 388px creative frame is 43% of the viewport.

**What the ad is, technically.** The Library slot is a **house creative rendered in the WebView** (`accountAdAside`, `GalleryList.tsx` ~L2543). The legacy live AdMob adapter (`native/lib/admob-account-adapter.ts`) paints a **fixed-position native medium rectangle** (`@capacitor-community/admob` banner at `TOP_CENTER`/`CENTER`); the Library only ever retires it. That matters:

- **The in-feed slot stays house-rendered DOM.** It scrolls with the feed natively on both platforms, with no bridge work.
- **The fixed-position AdMob banner must never be pointed at an in-feed slot.** It cannot scroll with content, would cover galleries as soon as the user scrolls, and is an AdMob policy risk (ads overlaying content, accidental clicks). Live in-feed AdMob needs a scroll-synced Native Advanced view or a native-list host. That is a separate future item, out of scope here, and gated on the owner-only setup in `docs/owner-setup-runbook.md`.

Placement rules (phone-width pane, ≤560px container):

1. **First slot** — a full-width break after the first **2 rows** of the first home section's grid (the first 6 tiles in placement order; the masonry is split into segments at the break). Never before the first gallery, never inside a card, never between pinned strips. Estimated top of ad: header ~300px + two rows ~300–360px → **inside the first fold** on the 905px viewport, without leading the screen.
2. **Short libraries** — fewer than 6 tiles: the slot goes after the last tile of the first home section. Zero galleries: no slot.
3. **Repeats** — at most two more breaks, each at least 10 rows after the previous one, only in libraries with more than 30 galleries. Total ≤ 3.
4. **Density** — the creative frame's height is capped at `min(300px, 33vh)`, letterboxed, never cropped (the house creative keeps its own `contain` treatment). The sum of ad heights stays under 30% of the main content height (Coalition for Better Ads mobile density). Below that ratio a slot is dropped, not shrunk.
5. **Separation** — at least 24px clearance from adjacent tiles and their `···` buttons; the "Advertisement" label stays visible without interaction; the CTA stays a bounded link, not a full-card tap target.
6. **Tier** — unchanged policy: Visionary (pro) sees house creatives only; the per-day/per-region master switch (`visibility.show`) still suppresses every slot.
7. **Wide layouts** — ≥760px two-pane, iPad, Duo spread and macOS keep the column-foot slot exactly as E4 left it.

Implementation:

- A pure helper `libraryAdBreaksFor({ tileCount, rowsPlaced, contentHeight })` (in `native/lib/`, unit-tested) returns break indices. The grid renderer splits segments at those indices and renders `accountAdAside` there on phone panes, or at the column foot otherwise (container width read from the existing pane ref).
- Keep `data-account-ad` on whichever single instance is "primary" so `ACCOUNT_AD_SLOT_SELECTOR` stays meaningful; repeats carry `data-account-ad-repeat`.
- CSS in `native/styles/account-ad.css`: full-grid-width break, height cap, clearance.
- Update the E4 unit test ("the account slot sits at the foot of the Library column") into two: phone → in-feed after row 2; wide → column foot.
- Update the `duo-spread` Playwright Library spec: drop the removed `.native-account-ad-slot` locator; assert in-feed on closed poses and column-foot on book/laptop/flat.

**Platform verification**

- Android, OnePlus 8 Pro (`efe7b128`): CDP probe of slot y-position, density, and ≥24px clearance; scroll test proving no overlay. Six-state captures via `scripts/capture-android.sh` (default run, **never** `--fresh-install`).
- iOS: physical iPhone build per AGENTS.md (`xcodebuild … -destination 'id=<UDID>'`, team from `project.pbxproj`, never `DEVELOPMENT_TEAM` on the CLI). The only listed physical iPhone ("Vidya's iPhone") is currently **unavailable**, so this needs a connected, unlocked iPhone. Simulator evidence is acceptable only for layout checks, not for the capture matrix. iPhone captures go under `demo-captures/ios/`.
- Also required by AGENTS.md for any native presentation change: iPad landscape (2752×2064), macOS, and the Android matrix, from fresh bundles, reviewed before commit.

---

## 2. Workstream B — the Playwright matrix (63 failed / 405 passed / 8 skipped)

Ground truth:

- **No CI workflow runs Playwright** (`.github/workflows/verify.yml` is typecheck + unit). That is why the suite drifted.
- The failing web/viewer/privacy/homepage/desktop specs load **no** code from this branch's diff (which is `native/` only), so the failures predate this branch.
- Already confirmed as **spec drift**: homepage headline changed in `46638001`; privacy date moved to 5 December 2026 (unit test updated in `cabda7b2`, Playwright spec not); `.native-account-ad-slot` removed in `8be8faca`; `headersArray()` returns a Promise in Playwright 1.62.1.

Rule for every failure: **a spec changes only when a commit shows the product change was intended; otherwise the product is fixed.**

### P0 — Clean baseline and one runner (gates everything)

- Run the full suite on clean `origin/main` in a scratch worktree with **freshly started** servers, `--workers=1` and `--workers=5`, twice each. Diff the failure sets to split deterministic failures from state/parallelism flakes.
- `scripts/test-playwright.sh`: starts and readiness-checks every server the suite needs and tears them down on exit:
  - 5173 seeded web, with `MANORAMA_DEV_SOURCE_*` from `.env.local`
  - 5174 native fixture
  - 5175 desktop
  - **4181/4182**, the native capture/offline harnesses — `admin-fold` and `native-offline-vault` fail on `ECONNREFUSED`
  - the exact env (`GALLERY_URL`, `NATIVE_GALLERY_URL`, `DESKTOP_URL`, `GALLERY_VIDEO_SLUG`)
- Done when two consecutive baseline runs produce the same failure list.

### P1 — Shared seeded-state editing (~8 failures)

Failures: `picker-edit`, `library-hidden`, `web-reorder`, `library-lean` (free-cap status), `add-to-library` ×3.

- All specs share one in-memory store on a long-lived dev server. `picker-edit`/`library-hidden` mutate the pristine fixtures and, failing midway, never restore them, which poisons later specs (`web-reorder` then finds no `[data-gallery-card]`).
- Fix: per-test namespaced owners/galleries via the existing `/.dev-seed` spawn/reset endpoints; `afterEach` restore that runs on failure; `test.describe.configure({ mode: 'serial' })` plus a dedicated project for the mutating specs.
- `add-to-library` is a **spec bug**: `waitForURL(..., { waitUntil: 'load' })` never resolves because live provider images keep `load` from firing, although navigation and `domcontentloaded` did happen. Use `waitUntil: 'commit'` (or assert URL then `domcontentloaded`).
- Done when the mutating specs pass at `--workers=5` with `--repeat-each=3`.

### P2 — Web viewer navigation (~22 failures; likely 2–3 real product bugs)

1. **Trailing `#` URL** (qa:633 ×3 viewports, viewer-preferences:107/132). Expected `/thecontrarian/dev-dropbox`, got `…/dev-dropbox#`.
   - All history writes go through `app/lib/gallery-url.ts`.
   - Hypothesis: focus lands on an `href="#"` link (candidate: the end-card "Make your own" link, `28b2676f`, or a curtain control) and Enter activates it, or a writer passes an empty fragment.
   - Discriminating check: instrument `pushState`/`replaceState`/`hashchange` in a focused repro and log the stack of the write that adds `#`.
2. **Decode-settle timeouts** (qa:815/984/1029/1656/1911 across phone/desktop/wide) all stall in `waitForMountedDecodes`.
   - Discriminating check: rerun against the local fixture album (no live provider). Green means environmental (live proxy latency or failure) → add a fixture-backed gallery for motion specs. Red means a decode or stall regression → bisect.
3. **One-by-one end card** missing the "Library" control (qa:1872 ×3), **position pill** text "2 of 30" vs "2" (`viewer-entry-anchor`), and "1 of 2" after picker Enter (`macos-chrome` chromium). Classify each against its commit, then fix the product or update the spec.

### P3 — Glass sheets (6 failures)

- `i` does not open the info sheet (`glass-frost` :111/:139/:265) and `g`+Enter does not open the selector (`glass-freeze` :113/:138, qa:340 wide).
- Likely the same focus/keyboard root cause as P2.1: shortcut keys going to a focused link or input. Fix P2.1 first, then re-check the paint assertions (Tier-0 solid `rgba(16,16,18,.94)`, no backdrop-filter ancestor within 3 levels).
- Covered by `app/islands/Viewer.shortcuts.test.tsx`; add a unit regression for whatever focus case caused it.

### P4 — Privacy and header assertions (6 failures)

- `viewer-privacy`: `res.headersArray()` must be awaited (Playwright 1.62). Today the tracking-cookie check **doesn't run at all**, a real coverage hole. Fix first.
- Privacy page spec still expects "1 October 2026" → 5 December 2026 (O1; already intentional per `cabda7b2`).
- **Real a11y defect:** axe `link-in-text-block` (serious) on the policy page footer — `thecontrarian.in` link at 1.58:1 against surrounding text (3:1 required). Fix in CSS (underline or a distinguishable treatment), not in the spec.
- Homepage `h1` ("Your photographic life. One beautiful Library." since `46638001`): spec update (D6). The h1 is two spans with no whitespace between them — the spec must assert the joined text.
- Brand mark: **not** the resize — the PNG's left bearing is proportionally unchanged (0.0178 → 0.0171). The real cause is `a1c0e82d` (2026-11-14), which deliberately reduced the hang-indent from `-28px` to `-16px` to stop narrow-viewport clipping; the spec still encodes the pre-change `+28` geometry. Spec update per D6: assert the 16px hang-indent, comment citing the commit.
- Quick-add: the MEGA `#key` fragment is no longer carried in the sign-in `next`, and zero-click creation lands on the raw source URL. Check against the privacy model in `docs/encrypted-sources-adr.md` (fragment custody): if dropping the key from `next` is intended, update the spec; if zero-click creation broke, fix `app/quickadd.ts`.

### P5 — Video sizing (6 failures, 180s timeouts)

- `mixed-album` is seeded from the live iCloud source (`vite.config.ts` L38/L126). First check the source still resolves and contains video; if not, it's environmental.
- Fix: a local fixture video gallery for `video-size-cap` so the 70%/60% cap and poster-box assertions never depend on iCloud; keep one live smoke test behind an env flag.

### P6 — Owner integration (7 failures)

- `web-owner-integration`: settings-sheet labels ("Open gallery" …), "Allowance → Cloud galleries" copy, ⋯ menu path, inline management. Map each to its commit (ops/settings revamp, PR #291), then fix the spec or product.
- `post-to-x`: menu order ("Post to X" must follow "Share link") — product or spec per commit.
- `macos-chrome` WebKit: after Escape the `.m-scrim--open` keeps intercepting pointer events, so the next card-menu click never lands. That looks like a **real dismissal bug** (scrim not torn down or `pointer-events` left on); reproduce in WebKit and fix in the sheet primitive.

### P7 — Specs out of step with the product (~8 failures)

- `duo-spread` ×3: removed `.native-account-ad-slot` locator (`8be8faca`); "Photograph 4 of 7" stepping; the add-draft dialog timeout. Rewritten together with §1.3's Duo assertions.
- `doodle-background`: expects 1024px tiles, renders 512px — find the commit and decide.
- `translucent-surfaces` ×3: the "Hidden galleries" toggle is `[data-backing]` but transparent. Product or spec.
- `library-lean` free-cap status message: re-check after P1 isolation.
- Homepage wordmark: the PNG was resized to 760×258 in `27926c52`, but the homepage `<img>` elements still carry `width="2027" height="688"` attributes (the resize commit only updated the ops surfaces). Same aspect ratio, so no visual distortion — but the dimensioning intent of that commit is unfulfilled on the one page the world sees. Small product fix in `app/components/home/`.

### P8 — Keep it green

- New CI job in `verify.yml`: `scripts/test-playwright.sh` in **fixture-only** mode (no live providers) for viewer, glass, privacy, native and Library specs, Chromium + WebKit; traces uploaded on failure.
- Live-provider specs move to a `workflow_dispatch` job.
- Update `VERIFICATION.md` and `AGENTS.md` with the runner, ports and env; the `AGENTS.md` "Definition of done" points at the script.

---

## 3. Sequencing

1. **A0** — record D3 in `docs/manorama-redesign-decisions.md` (standalone docs commit).
2. **B-P0** — baseline and runner (unblocks every later measurement).
3. **A1.2 step 1** — verify the encrypted-cover gap (small, informs A1.1 entry design).
4. **A1.1** — grid placement helper + cover entry split + masonry UI + tests.
5. **A1.3** — in-feed ad helper + rendering + tests (depends on the grid's segmenting).
6. **A1.2 steps 2–3** — cover warm-up + measurement.
7. **B-P1 → P4** — isolation, viewer navigation, glass, privacy (P2/P3 share a likely root cause).
8. **B-P5 → P7** — video fixture, owner integration, spec drift.
9. Device verification: OnePlus + physical iPhone; regenerate iPhone, iPad, Android and macOS matrices; review.
10. **B-P8** — CI lane; final full gate.

One commit per item; each keeps `tsc` clean and `bash scripts/test-mirror.sh` green.

## 4. Definition of done

- `bunx tsc --noEmit` clean; `bun run test:unit` (via `scripts/test-mirror.sh`) green, including the privacy canary gate.
- `scripts/test-playwright.sh` green locally twice in a row; the new CI Playwright job green.
- OnePlus and physical iPhone verified:
  - three-column grid with no tile larger than its bitmap and no crop
  - first ad slot top inside the first fold, ≤30% density, no overlay on scroll
  - second launch offline shows every warmed cover from the vault
- Six-state captures regenerated for iPhone, iPad (2752×2064), Android (physical, default run) and macOS, reviewed before commit.
- No push or PR without the owner's go-ahead.

## 5. Risks and open items

- **Masonry confirmed (D5).** Panorama spans can leave short column gaps; if review dislikes them, fall back to justified segments for spanning rows only.
- **iPhone availability** blocks the iOS capture matrix and the on-device ad check.
- **Live AdMob in-feed** is out of scope; the fixed-position banner must stay retired on the Library.
- **Vault cap** — the discretionary offline budget must not displace Library covers or let them evict kept media. Actual storage exhaustion defers acquisition.
- **Spec copy updates** are approved (D6); the first three (homepage headline, privacy date, brand-mark) land with this plan's first commit.
