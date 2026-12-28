# manorama v1 verification report

## Desktop Library offline unlock: implementation gate, not a release

This work starts at GitHub main `c8e38f627048d0658d01471422d9d2fdea9492fb`. The launch verification and outage/retry tests are present on this base. Reconcile any additional uncommitted Mac work separately. The production enrollment qualification set currently admits only the macOS keychain backend; Windows and Linux remain unqualified. That admission rests on the cold-process and reboot evidence below plus a fresh backend self-test at enrollment time, never on a same-process probe alone.

| Gate | Evidence in this patch | Still required |
| --- | --- | --- |
| F1 | Strict launch parser, marker-independent inventory, corrupt preferences workbench case, synthetic interruption tests. Scoped read-only Vault viewer lifecycle with terminal invalidity (any observed auth/clock/evidence failure, explicit Lock, grant expiry or pagehide teardown — visibility changes alone preserve the unlocked scope — no revival) and the authenticated-envelope open path `openSavedSnapshot` — canonical-payload enforcement verified with real sealSnapshot cryptography against injected stores. This is gate evidence, not shipping: although the startup unlock UI and gated online enrollment sheet are wired and local-folder ownership rows can be gathered during enrollment, the offline child now opens eligible rows through the scoped read-only viewer without owner editing, bearer or API wiring | Real-shell offline child end-to-end evidence, verified recovery after interrupted writes, older-writer tests on both shells |
| F2 | Rust/Swift authenticated enrollment/update transaction core (enrollment intent, attempt, rebind, explicit reactivation, password rotation, forgotten-password reset, revoke, retirement, recovery) with byte-identical parity vectors — in-memory/scratch evidence only. The native cores refuse cross-account session proof themselves, and interrupted reactivation rolls forward only the exact authenticated reactivation shape. Narrow IPC commands and the TypeScript lifecycle orchestration exist. Verified sign-in now synchronizes the record through the serialized renderer lane: an active same-account grant rebinds, a revoked grant is never reactivated, and a wrong-account grant is revoked. Lock Library locks the scope and returns to a blank password gate without changing the grant or online session; test a second unlock without a network. Online account sign-out and a rejected launch/retry verification revoke through native storage before the serialized session-file deletion; unreachability does not. The startup choice, Settings enrollment sheet and password management are wired: the security sheet changes the password through fresh online proof plus the native verifier, and resets a forgotten password through a proof-only interactive provider ceremony whose entitlement is bound to the original session token for five minutes. The pre-release pending schema moved to version 2 to authenticate the enroll/update kind; nothing has shipped, so there is deliberately no compatibility path for the older update-only bytes. The production adapters compile and enrollment is backend-gated: only the macOS keychain backend is currently admitted, while Windows and Linux remain unavailable even if a same-process self-test succeeds | OS qualification on real credential stores with enrolled records, non-exportable keys and persistent throttling; offline startup/go-online and rejection-during-viewing end-to-end evidence |
| F3 | Linux Secret Service with separate writer/reader and daemon restart, missing bus and locked collection; rejected wrong device/backend; fresh-handle probe cleanup failure tests. macOS: BOTH keychain stores cold-process-proven through the production bridge — see the probe section below | Real reboot for Linux. Cold process and reboot for Windows. Repeat with release binaries, app device ID and actual enrolled records. macOS cold-process AND reboot evidence is complete for both keychain stores. |
| F4–F14 | Password-management browser evidence: the offline-security harness spec axe-scans the change form and both reset steps in both themes on chromium and webkit, proves validation precedes any network or native work, a wrong current password rotates nothing, and the reset commits against the original session token with zero external requests. Account proof and claim checks, rollback/expiry predicates, stable association filtering, non-repairing Vault read mode, neutral preflight fixture, deferred native watcher startup, protected cloud ownership evidence, metadata-only macOS/Windows/Linux local-folder probes, digest-bound mirror/local rows, explicit confirmation for unproven folders, live-folder re-proof and scoped resolver lease construction, password rotation/reset transactions whose cross-store ordering is tested against interrupted envelope writes, renderer/session serialization covering slow sign-out against rapid re-sign-in, and an explicit online-only enrollment sheet whose cancellable network preparation is separated from the non-cancellable ordered local commit | Native foreground/expiry end-to-end enforcement evidence, native preview and accessibility review, offline-to-online sync and failure matrix |

Current offline-protection decisions: the owner has approved a **30-day offline grant separate from the seven-day online session JWT**, a **six-character minimum password**, **visible-presentation-only** ownership evidence, **immediate mutation protection followed by password-confirmed refresh**, and **isolated offline simulation** for boundary testing. These decisions supersede any earlier one-week-offline-grant wording in this document or implementation notes. Concealed images are never offline evidence: a saved cloud manifest matches only its visible presentation, malformed concealment flags fail closed, and a gallery whose presentation is entirely concealed is excluded rather than enrolled. Immediate protection is an authenticated native per-gallery block committed before cloud mutation; it is additive only, never cleared by rotation/rebind/reactivation, and clears only when rebuilt rows are successfully reset or a later refresh proves replacement evidence. The macOS boundary suite's `--offline` simulation is test-only and must fail requests inside the proxy without changing host networking.

Current enrollment state: Settings exposes **Set up** only for an `unenrolled` launch inspection. The sheet checks secure-storage qualification before rendering password fields, proves the current bearer session afresh, gathers cloud and local ownership evidence online, and only then enters the short ordered local commit. Exactly matching current-device server mirrors become digest-bound `mirror` rows only after a live metadata-only filesystem proof. Absent, duplicate, foreign-device or mismatched mirrors become privacy-safe candidates; the owner must explicitly confirm them before they become `local` rows. Candidates never expose paths, item names, inodes or grants, and hidden-gallery titles stay off the password step until the legacy Hidden password verifies locally. The online preparation can be cancelled through Cancel or Escape; once the commit starts, dismissal is blocked. In production this is reachable only where the runtime backend is the qualified macOS keychain and its fresh self-test is clean. Windows and Linux still end at the unavailable state, with no password field, file write or native enrollment call. Visual review so far is limited to axe-clean full-page chromium/WebKit fixture captures of the startup lock and enrollment password/confirmation steps in both themes, plus short-narrow viewport reachability. The fresh complete matrix after the password-management batch completed 500 passed and 12 skipped in 7.3 minutes with 2 failures — the touch-glide physics measurement (`fast=0` under load) and the admin address-rename navigation wait — both in viewer/admin areas this work never touches, and both passing cleanly in isolation immediately after, confirming parallel-worker contention artefacts rather than regressions; the run also shared the machine with a Swift probe compilation. Browser-fixture evidence is current as of `3be98079`. The mirrored unit suite passed 3,299/3,299, the TypeScript check and desktop production build were clean, and the macOS boundary suite passed all checks including the local-folder probe cases and the 50,000-item performance lane. The fresh native six-state matrix, desktop-platform lock/retry/offline states and physical-Android evidence required below remain pending, with Android hardware currently unavailable.

Current scoped-resolver state: mirror and explicitly confirmed local rows can now be re-proved offline against the live folder using the same metadata-only device/inode evidence enrolled them with. Catalogues that are malformed, foreign-device, duplicate, scan-referenced, hidden-state drifted, reordered, membership drifted or unavailable produce no attestation and no lease. A successful open constructs a read-only lease over the original files through the platform asset channel; the authenticated row supplies the title, concealed members stay out of the read-only manifest, and the cloud Vault locator is never a fallback for folder rows. The offline child now mounts a successful lease in the shared viewer with owner mutation surfaces absent. The remaining limitations are that folder-scope restoration is broad to picker-approved roots rather than one gallery, and no fresh native end-to-end media or visual evidence exists yet.

Current refresh and reconciliation state: the offline grant is now derived as **thirty days from `trustedAt`** — the native wall clock at successful online verification — never from the token's `iat`, while the online proof input itself stays inside the seven-day JWT window; legacy records remain readable where `exp <= iat + 604800` or `exp` equals the trusted-at derivation, and `trustedAt >= iat` is validated everywhere. Password-confirmed refresh is implemented end to end: the Rust and Swift `refresh` transition validates the current password candidate as a persistent throttled attempt with rotation's monotonicity, requires fresh same-account proof against an active grant, increments only the snapshot generation, preserves verifier/KDF/password generation byte-identically, replaces the digest, clears blocks and applies the fresh session. The renderer orchestration verifies the current password through the persistent native attempt before any plaintext-derived confirmation titles may be shown, writes the transitional two-envelope container (`{version:2,current,previous}`) before native commit so an interrupted or CAS-rejected refresh leaves the previously authenticated snapshot selectable, and never nests beyond two envelopes or falls back unchecked. Saved snapshots are sealed inside a versioned authenticated non-title index (`{version:3,rowCount,index,envelope}`) pinned by the native digest of the exact wrapper; the index is **cloud-rows-only** — mirror and local rows never appear in it, so a sync can never condemn them as missing — while the authenticated `rowCount` preserves the true total for accurate user-facing counts. Index entries carry only stable-id hashes and proof hashes of `[kind,id,hidden,sourceDigest]` in canonical order — never titles, paths or status — and raw legacy envelopes remain readable exactly as before. Sync reconciliation consumes only complete freshly verified account summaries, guarded by the same account and the current session re-checked after the asynchronous load: mismatching previously saved cloud rows — hidden-state drift, deletion, relink, changed source digest — are blocked through the additive native transition, unchanged hidden rows are not continually reblocked, complete new Keeps count as pending additions, an inspector failure never drops independently known blocks, malformed or incomplete summaries signal no deletion, coverage uncertainty still fails closed for currently hidden rows, revoked same-account records reconcile without touching state, and records of another account are skipped entirely. Unindexed legacy records mark update-needed while conservatively blocking only currently hidden ids until refreshed. The reconciliation notice is returned to the active session in memory — no localStorage cache — and a preferences write failure never condemns the whole Library to repair state. Settings exposes **Update offline Library** for an active grant: the refresh mode of the enrollment sheet asks only the current password, reuses the online proof and explicit folder confirmations, offers no repeat or reset fields, and lands on a persistent result summary that distinguishes missing copies from unverified, concealed and stale exclusions; zero-row results never activate an empty grant and leave the existing Library unchanged. The launch-time inspection is refreshed after a session rebind so slot-guarded operations never read a stale revision. Refresh safety rails hold end to end: `online-unavailable` exclusions publish nothing and surface a retry rather than a success, `enrollOfflineLibrary` itself rejects an empty row set before any write, and reset preparation captures its expected slot freshly at the start of preparation rather than trusting a stale render-time inspection. The settings copy describes the grant as thirty days from the last successful online check with no contradictory sign-in-bound expiry; enrollment, refresh and reset completions share one summary helper with human-readable nonzero reasons ('not saved on this device', 'need updating', 'no visible photographs', 'could not be verified'), the completion is a focused persistent `role="status"` region whose only exit is Done — Escape and the backdrop follow the same path — and `openSavedSnapshotPlaintext` copies the grant before its first await. Focused validation for this batch: `bunx tsc --noEmit` clean; the mirrored unit lanes `desktop/lib/offline`, `desktop/islands/OfflineEnrollment.test.tsx`, `desktop/islands/Catalogue.workbench.test.tsx` and `desktop/islands/OfflineLibrarySecurity.test.tsx` pass 335 tests with 0 failures across 16 files; the Linux Docker cargo lib suite passes 95 tests with 0 failures and 1 ignored; `scripts/test-macos-boundary.sh` passes all checks including the refresh parity cases and the 50,000-item performance lane. Cold-boot evidence, migration of shipped records and the full gates remain phase C work.

Current missing-snapshot recovery state: launch inspection now compares `offline-library.json` with the digest authenticated in the native record before deciding what the password gate may offer. Confirmed absence is `missing`; bytes that neither match directly nor select exactly one v2 transition payload are `mismatched`; an actual read failure remains ordinary repair because uncertainty must never become permission to overwrite. Missing and mismatched states remain enrolled but are not unlockable: cold boot explains the bounded repair and offers only the online route, never a password form that cannot succeed. The online Library is not restricted for this file-only inconsistency. Reconciliation reports the dedicated `snapshot-inconsistent` outcome instead of escalating to whole-Library repair, re-inspection drives Settings, and Settings hides Update offline Library, Turn on and password Change while offering **Rebuild offline Library…**; active records keep the explicit Turn off path because revocation does not depend on reading the snapshot. Rebuild enters the existing provider-proven reset ceremony directly, with copy that names the missing/changed list rather than pretending the password was merely forgotten. Reset is the deliberate exception because it rebuilds rows from current online custody without decrypting the prior snapshot; explicit reactivation is not exempt and now verifies the pinned snapshot before any native activation, so Turn on cannot resurrect a grant whose first unlock must fail. Reset preserves revoked state exactly, the completion copy says offline viewing is still turned off, and the workbench proves the full path end to end: missing file → online Library → provider ceremony → rebuilt pinned snapshot → explicit Turn on → active update/password controls. Focused validation: `bunx tsc --noEmit` clean; the mirrored unit suite passes 3,469 tests with 0 failures and 64,995 assertions across 266 files; `desktop/islands/Catalogue.workbench.test.tsx` passes 137 tests with 0 failures; `desktop/islands/OfflineLibrarySecurity.test.tsx` passes 16 tests with 0 failures; the desktop production build is clean; the isolated-fixture Playwright lane over `specs/desktop-offline-unlock.playwright.ts` passes all twelve cases, including axe-clean missing/changed-snapshot surfaces with correct initial focus and zero external requests. The complete Playwright matrix, fresh native visual evidence and real-world migration evidence remain outstanding.

Current cold-boot, offline-independence and keychain-migration state: an enrolled, active device presents 'Your Library', a Library password field and 'Open Library'. The collapsed 'Forgot your password?' disclosure keeps the account recovery route available. The access deadline remains visible in Settings; no unverified identity from session.json is ever rendered. Expired, revoked, unavailable and clock-rollback states retain recovery actions; an incorrect password returns focus to the field, and the OfflineLibrary empty state points to online Settings → Update offline Library without contradicting a Hidden-only list. Unlocking connects by itself (owner decision, 27 Dec 2026): after the password is accepted the stored sign-in is checked once, for at most 2.5 seconds before the saved Library opens, and a later answer or a returning connection hands over only while no gallery is open. An exactly bound expired token is still never sent; reachability is asked without a credential. Offline grant independence holds end to end: a valid grant stays usable after the online token's natural seven-day expiry (proven at day eight), and choosing online with the exact locally expired previously bound token — matched strictly by fingerprint against the authenticated material plus the original sub/iat claims, expired tolerated only for this local comparison — routes to sign-in without ever sending the expired bearer and without revoking the local grant, offering 'Return to saved photographs' from the signed-out screen with the neutral preview preserved; any other expired token still travels to the server, where a real 401 is exactly the rejection that revokes, and online account sign-out, known server 401s, deletion and verified account switches revoke as before. A decoded claim is never online authorization. macOS keychain migration is explicit and consent-driven: no implicit interactive per-gallery legacy reads or migration happen on ordinary launch, the inventory is a noninteractive metadata-only query filtered strictly to the manorama-vault-key-v1: and manorama.gallery-key.v1. account namespaces that skips already-shared items and performs no Keychain calls at all on isolated configs, and only counts cross the bridge — never account names, never values. The native vault_migration_status command answers {remaining:number} alone and vault_migrate_next migrates at most one pending eligible item per explicit request — SecItemAdd then read-back-identical, never overwriting an existing shared value, refusal or uncertain state throwing with no removal and no new keys minted for pending legacy entries — while ordinary profiled keychainGet/get_strict never report absence when a pending legacy copy exists, refusing with an actionable error instead. Settings carries the macOS-only migration action with the explanation that macOS may ask permission for each older copy, progress with Stop between items, an immediate stop on the first refusal, resume through the same action, and a notice ahead of bulk offline setup while migration is pending. Reconciliation skips already-blocked hashes before issuing transitions, the in-memory notice carries the authenticated rowCount so Settings can speak the real count in the owner's last update, and a completed refresh fetches the fresh account gallery list before reconciling so stale pre-refresh rows never re-block what was just proved. Focused validation for this batch: bunx tsc --noEmit clean; the mirrored unit lane desktop/islands/Catalogue.workbench.test.tsx plus desktop/lib/session.test.ts passes 158 tests with 0 failures; scripts/test-macos-boundary.sh passes all checks including the isolated synthetic vault-migration suite (no interactive reads before consent, refusal stops, no overwrite, resume) and the 50,000-item performance lane. The isolated-fixture Playwright lane scripts/test-playwright.sh --fixture-only --workers=1 over specs/desktop-offline-unlock.playwright.ts, specs/offline-enrollment.playwright.ts and specs/offline-security.playwright.ts passes all thirty-seven cases — the unlock and enrollment specs green in the combined run, the security spec green in its own rerun. Physical-device validation and the full matrix remain outstanding.

**Unified Library, first desktop increment.** Before the password is accepted there must be no account request. Afterwards, with a stored sign-in and a connection, verify that the full Library opens by itself after `/api/account` is asked. Without a connection, or after signing out, verify that the common rail and eligible Cloud and Local cards appear. Hidden counts must not disclose titles until expanded. Toggle Quiet view, then request Sync Library, Add Gallery and Settings on separate visits. Confirm the requested destination appears only after verification. On a connection failure the saved scope returns; on rejection it must not. After sync, Lock Library must remove both the account host and its cards, leave the session and grant intact and finish with native folder access disabled. Reopen with the password while disconnected. Account sign-out is a separate revoking action.

Use only isolated fixtures. On Linux run `cargo test --locked --manifest-path src-tauri/Cargo.toml --lib`, then `bash scripts/test-library-secret-service.sh` with GNOME Keyring, D-Bus, gdbus, Node and Cargo installed. For this batch the Linux Docker-hosted cargo lib suite passed 95 tests with 0 failures and 1 ignored. The same command on a macOS host is a pre-existing target mismatch, not a regression lane: the Tauri crate is Windows/Linux-only here, its keyring dependency excludes Darwin, and existing credential modules already reference that Linux/Windows-only backend unconditionally. The latter script invokes the isolated test explicitly, under a temporary home and a private bus. It uses a separate fixture credential namespace, random key and device UUID, signed synthetic record and pointer. It tests a service restart, not a reboot. It never targets an existing login collection.

Run `bunx tsc --noEmit`, `bun run test:unit`, `bun run build:desktop` and `scripts/test-playwright.sh --fixture-only --workers=1`. The twelve cases in `specs/desktop-offline-unlock.playwright.ts` count external requests only up to the protected, repair, recovery, unavailable, active, terminal-grant and missing/changed-snapshot recovery surfaces; they also axe-scan those surfaces, assert initial and post-error focus, compare both themes, and exercise narrow/short-viewport reachability. The cases in `specs/offline-enrollment.playwright.ts` cover both themes, focus order, explicit local confirmation input shape and zero external requests in the harness, plus the focused persistent completion before Done — the committed path, the zero outcome that commits nothing, and the partial outcome naming every exclusion reason in human terms — with Escape following the Done path once a result is on screen. They are **not** evidence for an unlocked viewer or a native shell. On a Mac, run `scripts/test-macos-boundary.sh`. Record platform, build, credential backend, pre/post restart identity matches and cleanup result, never passwords, keys, bearer strings, gallery names or photographs.

Before any commit, review the fresh six-state native matrix required by AGENTS.md on macOS, iPhone, landscape iPad and physical Android, plus lock, retry and offline states on all three desktop systems. No native screenshots or reboot evidence are included here.

## macOS cold-process secure-storage probe

`scripts/probe-macos-cold-storage.sh` compiles the production `NativeBridge.swift` into a standalone probe binary (`macos/BoundaryTests/ColdProbe.swift`) and drives the durability question across the boundary `vault_key_selftest` cannot cross: one process writes a random 32-byte nonce through `vault_key_set` and exits, a cold process reads it through `vault_key_get` / `vault_key_get_strict`, a third deletes, a fourth confirms absence. Nothing is shared between the processes but the real keychain. Run 2026-12-22 on this Mac (arm64, macOS 26 SDK, unsigned probe binary):

| Fact | Answer |
| --- | --- |
| Write through the production bridge | succeeded; the item landed in the **legacy file-based login keychain** |
| Cold-process read-back through the bridge | exact nonce returned — cross-process persistence confirmed |
| `vault_key_get_strict` in the unsigned binary | **refused** — correct fail-closed behaviour: strict answers only from the data-protection store, and an unsigned binary's shared queries are rejected with `errSecMissingEntitlement` (-34018); it neither answered from the wrong store nor invented success |
| Delete through the bridge | both stores confirmed absent in a further cold process — no orphaned probe items |

Two access-control facts fell out of the measurement itself. Reading the production app's own `device-id` item from the unsigned probe hit the keychain ACL guard with an interactive prompt — a foreign binary cannot silently read another binary's item — and the strict/shared path is structurally unreachable for unsigned code, so there is no silent downgrade.

What this evidence covers and what it does not:

- The **legacy file-based keychain** is the store the Developer-ID build used through 0.8.0: the production build script documented that direct builds carry no `keychain-access-groups` entitlement, and `codesign` inspection of `/Applications/manorama.app` confirms the lean entitlement set. That was the shipped state through 0.8.0, where the offline Library's launch check, which asks only the shared group, reported "Secure storage is unavailable". Releases after 0.8.0 embed the Developer ID profile and carry the group; the build fails otherwise.
- The **data-protection keychain** — used by App Store builds carrying the restricted entitlement — is now cold-process-proven as well. The owner created the Developer ID provisioning profile in the developer portal (`manorama-mac-developer-id`, App ID `in.thecontrarian.manorama`, the team wildcard keychain group, the Developer ID Application certificate — machine-local under `macos/ManoramaMac/build/`, never committed). On 2026-12-22 `scripts/probe-macos-cold-storage.sh --sign` wrapped the probe in the app-like structure, embedded the profile, signed with the Developer ID certificate — and amfid accepted it, where the Mac App Store profile had been rejected for direct execution with -413. The strict read `vault_key_get_strict`, which answers only from the shared store, returned the exact nonce in a cold process (`probe.store.shared=present` at write and read, `absent` after delete). Both macOS stores are therefore cold-process-proven through the production bridge: the legacy file store by the unsigned probe, the data-protection store by the entitled one.
- **Reboot persistence is proven on macOS for both stores.** On 2026-12-22 the owner ran `scripts/probe-macos-cold-storage.sh --sign --reboot-write` before a real machine restart and `--sign --reboot-verify` after it. The strict read — which answers only from the data-protection keychain — returned the exact pre-reboot nonce in the cold post-reboot process, `probe.store.shared` and `probe.store.legacy` both read `present`, and deletion left both confirmed `absent`. Because the strict path cannot answer from anywhere else, the shared store surviving the restart is direct evidence, not inference; the legacy copy survived alongside it. Windows and Linux remain unmeasured for lack of hardware; their entries in the enrollment qualification set stay empty either way.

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
- **No advertising configuration is required.** The mobile SDK was removed
  in PR #335. Check the packaged app for the absence of advertising SDK
  startup and house creatives. Verify that the Library and Viewer make no
  ad requests, including after reconnect, and that strip navigation reaches
  the last media item and end card in source order. Older clients still
  need the server's suppression response.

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

## Running the acceptance matrix

`specs/*.playwright.ts` is the browser acceptance suite. Never start its
servers by hand for a full run: `scripts/test-playwright.sh` owns the whole
harness — it builds `native/dist`, starts every service, waits for readiness,
runs Playwright with the canonical environment, and tears everything down on
exit. It refuses to start if any of its ports are already listening, because
ad-hoc servers are how state and teardown stop being deterministic.

| Port | Service |
| --- | --- |
| 5173 | seeded HonoX web app (`.env.local` loaded when present) |
| 5174 | native Vite fixture |
| 5175 | desktop Vite bundle |
| 4181 | capture/offline harness (`native-offline-vault`) |
| 4182 | capture harness (`admin-fold`) |

The canonical environment is exported by the script: `GALLERY_URL`,
`NATIVE_GALLERY_URL`, `DESKTOP_URL`, `GALLERY_VIDEO_SLUG=mixed-album`;
`CAPTURE_URL` is deliberately unset because the two capture consumers use
their own default ports. One caveat the harness cannot hide: **the capture
harnesses serve the static `native/dist` build** — native-facing specs
measure whatever bundle was built last, not the working tree. The script
rebuilds it every run unless `MANORAMA_PLAYWRIGHT_SKIP_NATIVE_BUILD=1`;
validating a native spec against a stale bundle produces failures — and
passes — that mean nothing.

```sh
scripts/test-playwright.sh --workers=1     # the deterministic full matrix
scripts/test-playwright.sh --workers=5     # the parallelism-flake detector
scripts/test-playwright.sh specs/glass-frost.playwright.ts   # one file
```

### Fixture-only mode

`--fixture-only` (or `MANORAMA_PLAYWRIGHT_FIXTURE_ONLY=1`) seeds synthesized
local media instead of scanning the live provider albums: the dev-seed plugin
encodes solid-colour PNGs at photograph-like dimensions into the same slugs
the live vars would fill (`dev-dropbox` with 24 stills, `mixed-album` leading
with the seam-clip video), all as data URIs — no network, no credentials, no
personal albums. `.env.local` is not read, and a deterministic throwaway
`HOST_API_JWT_SECRET` is shared between the seeded server and the Playwright
process so spec-minted session cookies verify. The viewer, glass, privacy
and Library specs read counts and geometry dynamically, so they exercise the
same product paths either way; specs that inherently need a live provider
(real encrypted-source decryption, provider scans) are not fixture-only and
skip or stay out of the lane.

Mutating specs spawn per-run galleries rather than writing into the shared
pristine seeds, because any spec's `.dev-seed/reset` re-pristines the seeds
mid-run. A spawn with `durable: true` goes further: reset re-inserts its
live row — mutations included — instead of deleting it, so a long
save-and-reload cycle survives a sibling spec's beforeEach reset. Reserve
it for tests whose mutation window outlasts a few seconds; ordinary spawns
are cleaned up by the next reset, which is the hygiene the shared store
depends on.

One more isolation rule, learned the hard way: a test that fills an account
to its tier cap — the 99-gallery payload measurement is the canonical one —
holds that account at capacity for as long as it runs, and every sibling
spec spawning into the same account is refused for the duration. Capacity
measurements use the dedicated seeded `dbid:AAATESTbulk` account (pro, slug
`bulk-qa`), never owner1; the canonical seeded set is owner1 (pro), the
retention account (free) and bulk (pro).

### CI lanes

`verify.yml` carries two Playwright jobs:

- **`playwright-fixture`** runs on every push and PR: the fixture-only spec
  list at `--workers=2 --retries=1`, Chromium and WebKit, traces uploaded on
  failure. workers=2 because the lane's specs share one seeded store and
  parallel resets are the coordination hazard; retries=1 is the honest
  acknowledgement of that architecture — deterministic breakage fails both
  attempts and fails the job. When a spec migrates onto spawned or seeded
  fixture media, add it to the job's list.
- **`playwright-live`** is `workflow_dispatch`-only: the full matrix against
  the seeded real albums. It needs the owner's share links as repository
  secrets (`MANORAMA_DEV_SOURCE_ICLOUD` / `MEGA` / `DROPBOX` / `GDRIVE`) plus
  a throwaway `MANORAMA_HOST_API_JWT_SECRET`, and provider availability makes
  it unsuitable as a merge gate. Run it before shipping viewer or
  provider-scanner work.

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

Every iPhone, iPad, macOS and Android state was retaken on 2026-12-28. A file Git
shows as unchanged came out byte-for-byte identical to the one before it.

| Surface | Evidence | Status |
| --- | --- | --- |
| iPhone 1290×2796 | `demo-captures/ios/` six-state matrix, dark and light | Refreshed 2026-12-28 on an iPhone 16 Plus simulator; the previous set came from the physical phone, which was not connected |
| iPad 2752×2064 landscape | `demo-captures/ipad/` six-state matrix | Refreshed 2026-12-28 on the iOS 26.5 simulator, dark and light |
| macOS | `demo-captures/macos/` six-state matrix, dark and light | Refreshed 2026-12-28. States 02 to 06 use a synthetic account, see `EVIDENCE.md` there |
| iPhone Duo | `demo-captures/duo/` | **Gap — real-device only.** iOS 27.x simulators on this host render blank; Playwright two-segment runs are geometry coverage, not native evidence |
| Android 1224×2992 | `demo-captures/android/` six-state matrix | Refreshed 2026-12-28 on a physical Razr 60 Ultra, unfolded. The Tier-A bend itself is pending (no producer sets `data-android-glass` yet), so bend trip, fold fallback and mid-range pass are outstanding |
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
