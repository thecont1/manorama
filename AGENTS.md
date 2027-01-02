# AGENTS.md

Instructions for coding agents working in this repository. Read this fully before your
first edit. If a task contradicts anything in "Invariants", stop and say so rather than
implementing it.

Companion documents:

- `README.md` — the system as it exists today. Authoritative on architecture.
- `docs/native-launch-plan.md` — the native launch plan. It documents the completed launch; treat it as a record, not a live schedule.
- `docs/manorama-operations.md` — gallery lifecycle, source-link rules, destructive-action policy.
- `VERIFICATION.md` — how to prove a change works.
- `docs/owner-setup-runbook.md` — Apple, RevenueCat, AdMob and Mac setup. Owner-only; agents cannot action it.

Issue tracker: GitHub issues #12–#43, tracked in #44.

---

## 1. What manorama is

A photography-first gallery publishing experience. Owners sign in with Dropbox and get
`manorama.xyz/{owner}/{gallery}`, fed by public Dropbox / Google Drive / iCloud / MEGA
share links. HonoX on a Cloudflare Worker, D1 for metadata, TypeScript throughout.

The product thesis, which explains most of the invariants below: **the viewing experience
is the product.** Not the dashboard, not the feed, not the social graph. Someone opened a
link to look at photographs. Everything else is in service of that, or it is out.

We are now taking it native — Capacitor for iOS, a SwiftUI shell for macOS,
Tauri for Windows and Linux — because a local client can do things the web
cannot: an encrypted on-device thumbnail vault, true offline viewing, honest
colour and refresh rate, peer-to-peer sharing.

The desktop shells are not interchangeable. `macos/ManoramaMac` (SwiftUI +
WKWebView) is the ONLY macOS codebase — the Tauri shell in `src-tauri/` is
retired for macOS and remains only for the Windows and Linux builds.
`desktop/` is the shared web bundle both shells host, so web-layer changes
still land there; macOS-native behaviour — sign-in, deep links, the opener,
the vault — lives in `macos/ManoramaMac`. When a task says "the macOS app",
it means the SwiftUI shell; never route a macOS change through `src-tauri/`.

---

## 2. Invariants

These are not preferences. A change that violates one is wrong regardless of how well it
works, and will be reverted.

**Amendment.** An invariant changes only by the owner's explicit decision, landing as a
standalone documentation commit before any code that depends on the change. A task that
contradicts an invariant is never itself the amendment — stop and surface the conflict,
exactly as before.

1. **No image bytes or thumbnails are ever persisted server-side.** D1 holds metadata and
   ordered manifests. Provider media is proxied transiently through `/api/{provider}/*` and
   never written to D1, R2, KV, or the cache API as durable storage. Thumbnails exist only
   on the user's own device, encrypted.
2. **Never upscale, recompress, crop, stretch, or re-encode a source image.** A source short
   on pixels floats smaller and centred at its honest size. ICC profiles and C2PA manifests
   pass through as part of the image bytes. This is the reason the project exists; treat it
   as load-bearing.
   **Sharing-copy exception (owner amendment, 2026-12-28).** Only when the owner
   explicitly requests durable Content Credentials at sharing time may Manorama
   re-encode a separate, full-resolution copy locally to embed a watermark and
   sign the result. Preserve orientation and colour. Never modify or replace
   the source, re-encode already signed photographs, or silently substitute an
   original for a requested copy. Ordinary sharing remains byte-for-byte.
3. **No advertising anywhere (owner amendment, 2026-12-25, 0.8.0).**
   Free and Visionary, owner and visitor, signed in or out: every Library,
   welcome screen and gallery is ad-free on web, desktop and mobile.
   No paid or house ads, sponsorship, reserved inventory, replacement
   upsells, ad requests, ad SDK initialization or ad tracking. Keep actual
   gallery media in source order with honest counts, positions, deep links
   and uninterrupted playback. Do not modify stored manifests to remove
   display-only insertions. Ordinary account and billing actions remain.
   An older client may need a compatibility response that suppresses ads;
   never fail open by removing that endpoint prematurely. Verify absence
   in rendering and network tests. This supersedes the historical plate
   rules in native-launch-plan §B and issues #19 and #23.
4. **No private Apple APIs.** Any WebKit `_features` frame-rate trick is an automatic App
   Store rejection. The supported lever is `CADisableMinimumFrameDurationOnPhone` in
   `Info.plist`.
5. **Tier changes go through `setUserTier` (owner amendment, 2026-12-25, 0.7.0).**
   Apply billing events idempotently and in order. Change capability entitlements
   only, never gallery state. A lapse does not restrict existing work or purge
   Vault contents. Vault storage is not an entitlement (owner amendment,
   2026-12-25): both plans have the same device settings, including unlimited.
   Never change a storage preference or evict a copy because of a plan change.
6. **No ambient surfaces.** No screensaver, widget, Lock Screen, StandBy, Apple TV, or
   Vision Pro work. manorama is a place people come to with the intent to look at
   photographs. Owner clarification (2026-12-27): the system may show a bare
   progress count and cancellation for Camera Roll preparation explicitly
   started by the owner (iOS Live Activity or Android ongoing notification).
   No photographs, titles, locations, suggestions or completion promotion.
   End it on completion or cancellation. No other ambient surface is permitted.
7. **The web app receives no feature that requires persistence.** It is the portable
   version, and its forgetfulness is deliberate. Vault, offline, global view and P2P are
   native-only by design.
8. **`packages/core` stays platform-free.** No Worker bindings, no `window`, no Node
   built-ins, no Capacitor imports. Platform code belongs in `app/lib` (Worker) or
   `native/lib` (device).
9. **Deletion never touches the provider.** Removing a gallery removes a D1 row. Nothing at
   Dropbox, Drive, iCloud or MEGA is ever modified or deleted.
10. **Never invent procedures.** If `docs/manorama-operations.md` does not cover something,
    say so plainly.
11. **Pinned is display — and there is no permanence to be separate from.** A pin adds
    a strip view in "Pinned galleries" while the card keeps its home-section slot in
    "Cloud galleries" or "Local galleries" — any gallery can be pinned, and pinning or
    unpinning touches nothing else, because galleries carry no lifecycle state at all:
    they are permanent until the owner deletes them.
12. **Unlimited Cloud and Local galleries on both plans (owner amendment,
    2026-12-25, 0.7.0).** Retire 9/99. No gallery count, device mirror, age,
    visibility or creation source may limit gallery creation or management.
    Camera Roll is a capability; galleries made with it remain ordinary,
    fully editable galleries after expiry. Local catalogues belong to devices.
13. **Pixelated images are anathema.** Never render a bitmap larger than its
    intrinsic pixel dimensions — thumbnails, compact covers, strips included.
    If a provider cannot offer a larger rendition, the surface shrinks to the
    bitmap's own size rather than stretch it (invariant 2 applies to the bytes
    behind it; this governs the box it lands in).
14. **Gallery covers are Library data (owner amendment, 0.8.0).** On mobile
    and desktop, automatically store a representative cover for every gallery
    with visible media in the encrypted on-device Vault. All providers, Local
    and Cloud, either tier, whether opened, pinned or kept offline or not.
    Protect the current cover separately from the discretionary offline budget
    and retain it when removing an offline copy. Prefer an adequate rendition
    without upscaling. Replace atomically; never show concealed or invalidated
    media. Retry missing covers after restart and recovery of connectivity,
    local authorisation or space. Never bypass key custody, explicit erasure,
    account isolation, device storage limits or the web's no-persistence rule.

---

## 3. Repository map

```
packages/core/       platform-free heart: ImageSource, GalleryMediaItem, BundledSource,
                     image-dims, image-staging (effectiveImageDpr + imageStageSize),
                     gallery-settings. Runs in Worker, web bundle, and native shells.
app/routes/          HonoX routes — landing, dashboard, gallery, quick-add catch-all, auth
app/islands/         Viewer.tsx (the stage), Admin.tsx (dashboard), VideoSlide.tsx
app/lib/             Worker-side: provider scanners, OAuth, session, repositories, OG cards.
                     Also thin re-export shims for everything moved to packages/core.
app/api.ts           Session-gated API surface
native/              (being built) client-only SPA entry, Capacitor shells, vault, billing
desktop/             shared desktop web bundle hosted by the macOS and Windows shells
macos/               SwiftUI macOS shell (ManoramaMac) + boundary tests — the only macOS code
src-tauri/           Tauri shell — the Windows and Linux builds; retired for macOS
migrations/          D1 migrations
specs/               acceptance specs (*.playwright.ts) plus shared helpers
```

Full table in `README.md` § Project layout.

---

## 4. Commands

```sh
bun install
bun run dev                  # vite dev server with the dev-seed plugin, port 5173
bunx tsc --noEmit            # typecheck — must be clean
bun run test:unit            # unit tests — 1050 passing at time of writing
./scripts/test-event-clustering.sh   # native event-core Swift tests — 37 passing
bun run build                # client + worker production build
scripts/test-playwright.sh   # acceptance suite — owns the seeded dev server,
                             # native fixture, desktop bundle and both capture
                             # harnesses; see VERIFICATION.md § Running the
                             # acceptance matrix. --fixture-only seeds
                             # synthesized media, no .env.local needed.
```

`bun test` does **not** work from the repository root in this checkout. The git worktrees
live inside the repository at `.worktrees/`, each with its own `node_modules` — about a
million files under bun's scan root — so the runner dies with `EMFILE` before it can load
its preload. `bun run test:unit` mirrors the working tree into a scratch root without the
worktrees and runs the suite from there. Running the suite from a subdirectory instead is
not equivalent: the preloaded DOM renderer is order-sensitive, and `app/server.test.ts` is
30 pass / 0 fail from the repository root but 25 pass / 5 fail from `app/`. Two files —
`app/lib/gallery-retention.test.ts` and `app/account-deletion-api.test.ts` — start a local
miniflare server, so they need a writable `~/.wrangler` and permission to bind a loopback
port. Details in `VERIFICATION.md` § Running the unit suite.

The mirror copies the working tree, not the committed tree — **untracked files are swept
into the local suite and never reach CI**. A scratch `*.test.ts` left anywhere in the
repository runs locally and fails the local run, while the same commit is green on
`actions/checkout`. Before chasing a local failure, check whether its file is tracked
(`git ls-files`); if it is not, it is not a failure of your change. CI checks out only
tracked files, so a spec that only fails locally is either untracked scratch or a
spec that depends on the working tree.

Playwright needs the seeded harness, and `scripts/test-playwright.sh` owns it — the live
albums come from `MANORAMA_DEV_SOURCE_*` vars in `.env.local`; with `--fixture-only` the
seed is synthesized local media and no env file is needed at all:

```sh
scripts/test-playwright.sh --workers=1
```

The matrix is 375×812 touch, 1440×900 desktop, 2560×1440 wide. Fold work (#34) adds a
2-segment viewport.

### iOS build / signing

This app uses SPM, not CocoaPods — **there is no `App.xcworkspace`**. Build the project
directly, against the connected physical iPhone:

```sh
xcodebuild -project ios/App/App.xcodeproj -scheme App -configuration Debug \
  -destination 'id=<iPhone UDID>' -derivedDataPath ios/build/DerivedData build

APP=ios/build/DerivedData/Build/Products/Debug-iphoneos/App.app
xcrun devicectl device install app --device <iPhone UDID> $APP
xcrun devicectl device process launch --device <iPhone UDID> in.thecontrarian.manorama
xcrun devicectl list devices        # to find the UDID
```

**Never pass `DEVELOPMENT_TEAM` on the command line.** The signing team is **373K7W3LKU**,
already set in `project.pbxproj` with `CODE_SIGN_STYLE = Automatic`. `TRF3R33X88` is *not* a
team ID — it is the user-ID suffix Apple appends to certificates issued to individual
(non-enrolled) team members, so it shows up in the certificate's Common Name:

```
Apple Development: Mahesh Shantaram (TRF3R33X88)   # CN suffix = user ID
  ...OU=373K7W3LKU...                              # OU = the real team
```

Overriding with `DEVELOPMENT_TEAM=TRF3R33X88` fails with
`No Account for Team "TRF3R33X88" / No profiles for "in.thecontrarian.manorama" were found`
even though the account is signed in and the provisioning profile is present and valid. The
profile lives in `~/Library/Developer/Xcode/UserData/Provisioning Profiles/` and already
covers bundle `in.thecontrarian.manorama` plus the connected device. No Xcode GUI step or
manual profile download is needed — the build resolves everything on its own.

**Definition of done for any change:** `bunx tsc --noEmit` clean, `bun run test:unit` green, and
`scripts/test-playwright.sh` green for anything touching the viewer. No exceptions during a deadline
week — a red suite on Friday is how a submission gets missed. That includes the privacy
canary gate (`app/encrypted-privacy-canary.test.ts`, declared in `VERIFICATION.md` §
Privacy canaries) — it is a privacy boundary check, not duplication to be tidied away.

**Native/desktop visual evidence:** after every native or desktop presentation change, capture
the current six-state matrix for iPhone, iPad landscape, Android and macOS builds under
`demo-captures/{ios,ipad,android,macos}/`: opening screen, gallery curtain, first image with controls,
display-settings popover, signed-in account/admin surface, and Global View (or the desktop
filmstrip selector where the Tauri shell does not mount the native encrypted-vault GlobalView
island). The iPad evidence is horizontal **2752×2064**; iPhone and macOS use their documented
submission dimensions. Android captures come from a physical device via
`scripts/capture-android.sh` at the device's native resolution. Captures must come from freshly built bundles, use authorized source
photographs without editing their pixels, and be reviewed before commit.

**Photo Picker layout requirement (owner amendment, 2026-12-26, 0.8.0):** inside a gallery,
the picker and Global View hang the photographs as **the same wall the Library does**, not a
fixed-height matrix, a horizontal strip or a single column. Rows are justified edge to edge
from the source aspect ratios, so row height varies around a viewport-relative target
(12dvh by default, set by the size slider where there is one); a short final row keeps that
target and ends where its photographs end. Photographs hang a 2px seam apart, in source
order, and the wall scrolls vertically. Nothing is cropped or stretched to fill a row, and a
bitmap smaller than its tile floats inside it at its own size (invariant 13). The active
photograph is highlighted in shocking pink. One solver, `packages/core/photo-wall.ts`, serves
the Library and every picker. **Camera Roll on the Mac uses the same wall (owner amendment,
2026-12-28):** events, visual matches, places, collections and the photographs inside an
event. Names sit on the photograph and actions appear over it, never between rows.
The mobile event list keeps its grid until Camera Roll is integrated there.
**One exception (owner amendment, 2026-12-31):** the Collections library hangs each
collection as a square wall inside the collection's own square — justified rows of up
to nine leads, worked by `layoutSquareWall` in `packages/core/photo-wall.ts`, never
cropped, stretched or upscaled — and the squares hang in a responsive grid. The square
is a way into the collection, not a picker: its photographs carry no menus, marks or
actions of their own.
**Cover-fit exception to the exception (owner amendment, 2026-12-31):** within the
Collections square wall alone, the wall covers its square completely. A photograph
may flow past the square's boundary to achieve that — the only place in the product
where a photograph is ever presented cropped — and the wall hangs from the top,
so the first photograph is always whole at the top: it is the collection's
reference frame (owner refinement, 2026-12-31). A photograph the bottom boundary
actually cuts fades out there, the way an ellipsis ends a sentence: the picture
dissolving into the wall behind it, so the crop is always acknowledged, never
hidden. Nothing else carries a treatment — the top edge never fades, because
nothing is ever cropped there, an uncropped photograph is untouched, and a flank
the wall crosses is a clean cut, the deliberate viewport over a scroll that
continues downward (owner refinement, 2026-12-31). The
layout may scale up only within the honest bitmap budget — a bitmap is still never
rendered larger than its own pixels (invariant 13 stands), nothing is stretched, and
the wall stays centred across its width so the visible slice is the heart of
each photograph. This concession applies to the Collections square wall and
nowhere else.

**Web photo editing (the horizontal-row exception retired):** the owner's reorder and
hide editing on web now lives inside the gallery picker's Edit mode, so it follows the
same picker wall rule as everywhere else — the dashboard's one-row overlay is gone.
The native picker and Global View keep the wall rule above; the photograph viewer is
untouched by it.

---

## 5. Model routing

We run two Sakana Fugu models. They share one OpenAI-compatible endpoint and differ by a
parameter, so switching is a one-line change.

| | `fugu-max` | `fugu-ultra-v2.0` |
|---|---|---|
| Use for | the default; most tickets | the short list below |
| Strengths | Terminal Bench 2.1, AutomationBench — shell, tooling, config, scaffolding | DeepSWE 74.3, Toolathon, Chartography 48.3 — deep multi-step reasoning, visual/structured data |
| Latency | faster | slower by design |
| Cost per 1M | $2 in / $6 out | $5 in / $30 out ($10/$45 over 272K context) |

**Default to `fugu-max`.** Most of this week is mechanical: Capacitor scaffolding, plugin
installs, plist edits, CSS, store metadata, spec writing. Paying 5× the output rate and
waiting longer for `npx cap sync` is the wrong trade.

**Use `fugu-ultra-v2.0` for these issues only:**

| Issue | Why it needs Ultra |
|---|---|
| #24, #25 | Vault crypto — AES-256-GCM, Keychain/Keystore handling, proving no plaintext temp file survives. Mistakes here are silent. |
| #19 (retired) | Removing legacy plates touches shared viewer positions. Preserve media identity across navigation, folds and deep links. |
| #13 | Lifting stage geometry out of `Viewer.tsx`, the largest island, with no behaviour change. |
| #33, #35 | Diptych and Duo geometry — sustained reasoning over visual and structured layout. |
| #20 | The `setUserTier` webhook seam, where an idempotency bug corrupts paying accounts. |

**Escalation rule.** If a `fugu-max` run fails the same ticket twice, stop and re-run it on
`fugu-ultra-v2.0` rather than attempting a third time. If Ultra also fails twice, open a
comment on the issue describing what was tried and stop — do not keep burning tokens on a
task that needs a human decision.

**Operational notes.**

- Use the pay-as-you-go **Token Plan**, not a monthly subscription. Consumption tokens are
  served at higher priority than monthly-plan tokens, and being deprioritised the night
  before submission would be self-inflicted.
- `fugu-ultra-v2.0` has a training cutoff of **2026-08-28**. It does not know about iPhone
  Duo, the Duo HIG (published 2026-09-09), or Xcode 27.1. **Paste the relevant guidance into
  context** for #33/#34/#35 — the citations are in `docs/native-launch-plan.md` §E.
- Ignore SWEFish when choosing between them. It is Sakana's internal benchmark and both
  models are claimed to top it against different peer groups.
- Neither Max nor Ultra lets you restrict which underlying models see your prompt; only base
  `fugu` allows opting models out. Do not paste production secrets, `HOST_API_JWT_SECRET`,
  provider keys, or real user gallery data into a prompt.

---

## 6. Working agreement

**One issue, one branch, one PR.** Branch from `main` as
`feat/<area>-<slug>` or `fix/<area>-<slug>`. Reference the issue number in the PR body.

**Lane discipline.** Each issue names the files it owns. Do not edit files owned by another
open issue — if you need a change there, say so in a comment instead of reaching across.
Concurrent agents editing `Viewer.tsx` is the most likely way this week goes wrong.

**Commits** follow the existing convention: `type(scope): imperative summary`, e.g.
`feat(viewer): add strip-mode decoded window`, `refactor(core): extract packages/core`.
Body explains why, not what. No agent attribution or tool signatures in commit messages.

**Scope.** Implement the issue and nothing else. No drive-by refactors, no dependency
upgrades, no reformatting, no "while I was in here". If you spot a real problem outside
scope, open an issue.

**Tests.** New behaviour ships with a test. Replace obsolete positive ad
expectations with absence and media-continuity assertions. Do not weaken or skip an existing test to make a change pass — if a
test is genuinely wrong, say so explicitly in the PR and explain why.

**Dependencies.** Prefer first-party Capacitor plugins, then actively maintained community
ones. Do not introduce an advertising SDK or ad delivery dependency.

`@protontech/drive-sdk` is pinned at **0.23.0** (with `@protontech/crypto` 2.2.0, its raw-TS
peer). The crypto package is GPL-3.0 and ships inside the Proton island chunk — that licensing
posture is accepted; keep it confined to that chunk. Proton has announced a breaking
cryptographic-model migration for end-2026/early-2027: older SDK clients stop interoperating
until upgraded, so a version bump must come with a regression check against a live public
link — `docs/proton-drive-integration-plan.md` has the details. The SDK must stay behind the
dynamic import in `app/lib/proton-client.ts`; it never enters the Worker graph (the
architecture test enforces it).

**Secrets.** Never commit them. Server-side secrets live in Worker bindings:
`HOST_API_JWT_SECRET`, `DROPBOX_APP_KEY`/`SECRET`, `GOOGLE_DRIVE_API_KEY`. Native builds
carry public RevenueCat app IDs only.

**Comments** explain why a non-obvious decision was made. The existing codebase does this
well — match its voice: plain, specific, no cheerleading.

**hono/jsx/dom, measured.** Three renderer behaviours have bitten in production-shape
code; all three are non-obvious enough to lose a day to.

1. **Never hoist JSX to a module-level constant.** `buildNode` mutates vnode props in
   place — svg children get re-wrapped in a namespace-provider layer on every render of
   the *same object*, so shared static JSX corrupts progressively until recursion in
   `invokeTag` blows the stack. Create vnodes fresh in the component body or a
   `() => (` factory. (Regression: the PasswordInput eye glyphs, which froze every
   sheet that mounted them.)
2. **`updateSync` swallows render errors whole** (`catch { return }`). When a re-render
   throws, the DOM silently keeps the first render — event listeners included — so
   controlled forms submit their *initial* state. If a submit ever reads stale values,
   suspect a swallowed render error before suspecting the listener mechanism; listeners
   do rebind correctly on healthy re-renders.
3. **`useEffect` callbacks are deferred to `requestAnimationFrame`.** In the macOS
   shell, rAF does not fire while the window is occluded, the screen is locked or the
   display is asleep — so no effects run at all and the app freezes at first render
   until visibility returns. Boot-time work therefore cannot start in those states;
   launches while the machine is locked self-heal on wake, but evidence lanes must
   keep the display awake.

**The JS–Swift bridge, measured.** Every value crossing `window.webkit.messageHandlers`
into `NativeBridge` arrives as an ObjC-bridged `NSNumber`/`NSString`, never a native
Swift `Int`/`Bool` — and Swift's `value is Bool` on an `NSNumber` is *value-based*:
any number exactly 0 or 1 casts as a boolean. Validation written as
`!(x is Bool) ? x as? Int : nil` therefore rejects legitimate `1` and `0` — this made
`library_lock_enroll` fail for every real user (`kdf.version: 1`) while the boundary
tests, which feed native Swift ints, stayed green. Discriminate by type tag instead
(`CFGetTypeID(x) == CFBooleanGetTypeID()`), as `FolderDumpScanner` already does, and
write boundary tests that bridge values through `NSNumber` so they reproduce what
WebKit actually delivers.

**Destructive actions.** Never run a remote D1 migration, a `wrangler deploy`, a force-push,
or a branch deletion. Prepare it and hand it over.

---
