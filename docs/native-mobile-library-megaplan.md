# Native mobile Library megaplan: a wall of photographs

**Target: 0.8.0 · baseline: 0.7.0 ([PR #323](https://github.com/thecont1/manorama/pull/323)).**
The product decisions below are settled. Wall implementation and device
sign-off are still outstanding. Scope: the photographer's Library on
iPhone and Android, including authorised local work when the account service
is unavailable. This is not a second redesign of the opening screen.

**No ads anywhere.** The wall layout is phone-specific; the
[advertising decision](manorama-redesign-decisions.md#no-advertising-anywhere-25-december-2026)
is not. All Libraries and galleries, including public links, are to be
ad-free on every platform. This is the same for everyone, not a Visionary
benefit. The 0.7.0 comparison build predates this change.

### What the wall inherits

- **One Library.** Follow the unified desktop model, not separate Online and
  Offline screens. Show accessible work immediately. Request a connection,
  sign-in or unlock only when the selected action needs it. Preserve the
  existing authentication boundary: a cached preview is not permission to
  open a gallery. Do not introduce a new mobile sign-out or unlock flow.
- **Unlimited galleries.** Free and Visionary owners can create Cloud and
  Local galleries without a count check. Changing plans never deletes,
  hides, locks or unpublishes existing work. A pin adds a strip, not a
  second gallery. See [gallery lifecycle](manorama-operations.md#gallery-lifecycle).
- **Device storage, not a plan allowance.** Both plans have the same Vault
  choices, including unlimited. Keep device preferences and saved copies
  through a plan change. Distinguish a full device or a user-selected
  storage limit from a subscription restriction.
- **Camera Roll is a capability, not a gallery type.** Preserve the existing
  opt-in trial starting at the first usable personal index. Browsing the
  Library must not start it. After access ends, galleries already created
  remain editable and publishable. Defer Camera Roll redesign, folder
  selection and indexing changes to their own project.

## 1. What success looks like

A photographer with dozens of galleries can recognise a cover and its title,
open it in one tap, then return to the same place. They can manage that gallery
without covering the photograph, and can tell a missing preview from lost work.
The first thing they notice is their photography. The last thing in the list
is their own collection, not a promise of future advertising.

### Settled decisions

| Decision | Consequence |
| --- | --- |
| Keep mobile masonry for density. | Keep the multi-column wall, not a rail per home gallery. Use all available safe width. |
| Cloud covers hang as a wall of photographs (owner direction, 26 December 2026). | Justified rows: every cover keeps its own proportions, every complete row runs the full pane, 2 CSS px seams. No square slots, no title band, no space around a cover that has the pixels. Supersedes the equal-tile decision of 25 December. Every pane width hangs the same wall, tablets and open folds included; only its scale changes. |
| The title is written on the cover. | White ink with a soft halo, bottom edge, two lines at most, whatever the theme. Dark ink on a drawn cover. Geometry never depends on the title or the text scale. |
| Never crop, stretch, upscale, round, re-encode or recompress. | The tile takes the photograph's shape, not the reverse. A cover the Vault holds too few pixels for floats centred at its honest size on the tile's dark mount. |
| Library and Camera Roll are two places (owner direction, 26 December 2026). | The rail names both where the screen's title goes; the current one is the title. No "Galleries" label and no mode switch: the Library is the galleries. Each place keeps its own action row. The desktop shells use the same shared component. Camera Roll itself is not redesigned here. |
| An encrypted gallery unlocks where it hangs (owner direction, 26 December 2026). | A locked tile opens an unlock sheet in the app, never the browser. The owner's sync passphrase, entered once on a device, unlocks every synced gallery there and keeps later ones unlocked; the gallery's own full link always works. The vault key rests in the device's secure store beside the gallery keys and is erased with them. |
| No advertising anywhere. | Remove placements, requests and insertion logic. Never replace them with a house promotion, subscription pitch or blank space. |
| Keep account status where it is. | Retain the existing position, information and actions. Reduce visual weight, not access. |
| Full pass. | Address layout, interaction, states, language, accessibility and verification together. Not a mandate to add unrelated management features. |

**Geometry resolves the apparent contradiction.** Traditional masonry varies
tile heights within a row and breaks reading order. Justified rows do
neither: a row shares one height, solved from the proportions of the covers
in it, and rows read left to right, newest first. Row breaks are chosen for
the whole section at once, so one awkward cover never strands a sliver or
stretches a neighbour. Rows are planned within the pixels of the protected
cover rendition (a 1024 × 768 box); on a 3× phone that caps a row near
256 CSS px and a tile near 341. A short final row keeps the wall's scale
and stops where it ends. The equal-slot grid survives only as the fallback
before a pane can be measured.

### Boundaries and prior decisions

- Read [AGENTS](../AGENTS.md), [design context](../.impeccable.md),
  [copy labels](copy-labels.md) and [verification](../VERIFICATION.md) first.
- The [executed phone plan](library-mobile-and-playwright-megaplan.md) is the
  baseline, not a backlog. Keep D1's density and D4's warm-cover intent.
  Replace D5's variable heights and D2/D3's phone ad placement. The old
  first-fold ad timing question is closed: remove the slot, do not retune it.
- The [phone exception](manorama-redesign-decisions.md#080-phone-library-exception-25-december-2026)
  supersedes items 2 and 8 for phones. The product-wide decision supersedes
  11–11c and the old viewer cadence. [PR #329](https://github.com/thecont1/manorama/pull/329)
  amended [AGENTS](../AGENTS.md) invariant 3 before implementation.
  Replace positive placement tests with absence and media-continuity tests.
- Remove advertising without redesigning the tablet, desktop, web or visitor
  interfaces. Picker and Global View retain their own matrix contracts.
- Preserve pinned strips **and** home entries, hidden-gallery protection,
  offline access, genuine legacy restrictions, provider data and Vault
  boundaries. Never obtain missing covers by storing image bytes server-side.

## 2. Findings to carry forward

Historical critique, before #323: two supplied captures and source review. **18/40** on Nielsen's
heuristics; **5/8** cognitive-load failures (focus, chunking, hierarchy,
choice load, progressive disclosure). These are design judgments, not task
timings. No device, assistive-technology or network diagnosis was made.

| Heuristic (0-4) | Before | What the next review must examine |
| --- | ---: | --- |
| System status | 2 | Can an owner explain a blank-looking cover? |
| Real-world match | 3 | Do titles and account language describe the work? |
| Control and freedom | 2 | Can the owner dismiss, return and resume scanning? |
| Consistency | 2 | Do Cloud and Local share recognisable actions? |
| Error prevention | 2 | Can someone open actions without opening the gallery? |
| Recognition | 2 | Can similar titles be distinguished without recall? |
| Efficiency | 1 | Can a returning owner locate older work among hundreds of entries? |
| Minimalism | 2 | Do photographs win over chrome and account information? |
| Recovery | 1 | Is there an appropriate next step for a failed cover? |
| Help | 1 | Can an owner tell what opens here and what needs another device or a connection? |

Keep the visible Add Gallery action, honest image proportions and collapsible
Cloud/Local groups. The generic feed impression came from the combination of
wallpaper, floating buttons, panel borders, uneven captions and unfinished
advertising. Removing the wall itself would solve the wrong problem.

Do not turn observations into diagnoses. Verify the apparent logo clipping
against real safe areas. The old 14 Cloud + 15 Local versus 30 account
example is not a quota bug. Trace membership in a fresh fixture before
changing counts. Never reveal protected titles to explain a total.
A dark photograph is not evidence of a failed request. Historical device
results in the executed plan are useful comparisons, not proof for this pass.

## 3. Delivery sequence

Each phase has an exit check. Use one issue, branch and PR per agreed lane;
pair changed behaviour with tests in the same lane. Land the decision record
first. The dimensions below are **prototype defaults**, not owner mandates.

### 0. Freeze the comparison

Start from the rendering paths in `native/islands/GalleryList.tsx`. The
same section heading does not guarantee the same tile implementation.

| Surface | Current path | Required outcome |
| --- | --- | --- |
| Cloud, unlocked Hidden, Saved on this device | `NativeLibraryGrid` with account or cached rows | Equal slots, shared title and actions; keep saved-only access during account failure. |
| Local on this phone | Wall tiles in `NativeLibraryGrid` | The same wall as Cloud covers. Open the device copy, not a network substitute. A linked Camera Roll record's cover is the photo library's own rendition of its first photograph, stored in the Vault once and shaped from its remembered proportions; a photograph still in the cloud has no cover until it is on the device. |
| Other-device records | A folded index, grouped by device | "On other devices": each device's pill heads its galleries, set as an index (owner direction, 26 December 2026): names run across the full pane in alphabetical order, each followed by its count, so a device's galleries take lines rather than a row each. An entry opens only a gallery that is also published. No menus (owner decision, 26 December 2026): a gallery on another device is not removed from here, and forgetting a device is done once, in Settings. A device the account no longer lists carries "Forget this device…" on its own heading, since Settings cannot reach it. |
| Pinned | Separate strip list | Retain strips and home tiles. Do not hang the strips as wall tiles. |

- [ ] Confirm these paths on the baseline build, including which surfaces
  remain reachable when disconnected, signed out or locked. Record the
  differences before changing presentation.
- [ ] Capture comparable before/after views with the same permitted images,
  ordering, theme, text size and scroll position: first fold, mid-list,
  Cloud/Local boundary, final row, missing media and an open actions menu.
- [ ] Record cold and warm entry, first visible covers, requests, scroll
  stability and return position on the same devices. Keep missing evidence
  marked unverified. Do not use synthetic blanks to diagnose production.

**Exit:** a route inventory, decision amendment and reproducible baseline.

#### Comparison record, 25 December 2026

At `4180860b` (the application tree before the release-only version bump),
the following four fixture tests passed. Retain the twelve local screenshots
from the compact-cover test: Library and footer at 320×568, 382×580,
678×466 and in flat, book and laptop poses at 951×669. Copy the originals
out of `test-results` before running another suite.

```sh
scripts/test-playwright.sh --fixture-only --workers=1 \
  specs/duo-spread.playwright.ts specs/admin-fold.playwright.ts \
  -g 'Library uses honest compact covers|Library and an open add draft|account controls stay off'
```

The original tests asserted sponsorship and variable masonry. Keep the
ad-absence checks and replace phone masonry assertions with justified-row
checks. Retain hinge, draft, honest-pixel, strip and navigation
assertions. The homepage band is not a native wall fixture. These browser
captures do not establish physical-device timings, missing-media recovery,
VoiceOver or TalkBack behaviour. The device comparisons above remain open.

### 1A. P1 - remove advertising across the product

Deliver this separately from the wall geometry. Hiding the slots with
CSS or turning off a remote switch is not completion.

Implementation record: [web and compatibility](https://github.com/thecont1/manorama/pull/331),
[mobile SDK](https://github.com/thecont1/manorama/pull/335) and
[native and desktop shells](https://github.com/thecont1/manorama/pull/337).
The shared Viewer cleanup retires the insertion engine and bundled artwork.
Implementation checks below do not substitute for the release matrix in §4.

- [x] **Library and welcome.** Remove `accountAdLoader`, `accountAdAside`,
  `cloudAdBreaks` and their equivalents in web and desktop shells. Trace
  the signed-out `Welcome` prop, native overlays, repeated breaks and
  column foot. Remove reserved tracks, separators and focus stops in all poses.
- [x] **Gallery viewer.** Remove house and paid frames, seeded insertion,
  cadence, targeting, visibility requests, click handlers and impression
  events. Preserve actual media order, captions, original indices, deep
  links, rewind and the end card. Never rewrite a manifest to remove a
  display-only insertion. Test shared links as a signed-out visitor.
- [ ] **Runtime and distribution.** Inventory ad-only adapters, SDKs,
  initialization, dependencies, native configuration, build inputs,
  telemetry and privacy disclosures. Remove unused integration points
  without affecting billing, consent required elsewhere or media delivery.
  Check older clients before retiring endpoints: do not let a missing
  visibility response re-enable house ads. Treat any remote changes as
  separate, authorised operations.
- [ ] **Product language.** Remove sponsorship promises and any suggestion
  that paying removes ads. Preserve ordinary account and capability actions.

**Exit:** no ad content, empty slots, ad requests, SDK startup or tracking
on new builds. No interruption between adjacent photographs. Verify Free,
Visionary and visitor paths online, offline where supported, and on reconnect.

### 1B. P1 /distill - quiet the phone Library

- [ ] Keep account status in its current location before and after loading.
  Use secondary text and a quiet action rather than a competing raised panel.
  Preserve Settings, Explore Visionary, save progress and actionable
  storage, billing or genuine legacy warnings. Never show quota pressure.
- [ ] Retain the shared light and dark doodle canvas behind the Library,
  including phones and compact folds. Keep photographs unobstructed and
  floating sheets flat. No repeated card shadows, faux glass or entrance motion.
  Keep pink for existing data and selection semantics.

**Exit:** no sponsored text, focus stop, request solely for a removed slot,
or unexplained gap in empty, short, long, collapsed or rotated phone layouts.
Account status and its actions remain available. Non-ad viewer behaviour is unchanged.

### 2. P1 /arrange and /adapt - hang the wall

- [x] `packages/core/photo-wall.ts` solves justified rows from aspect ratios,
  pane width and pixel ratio alone; `native/islands/LibraryGrid.tsx` measures
  the pane and hands each tile its box. No row spans, panorama breaks or
  shortest-column packing. Keep newest-first data order, DOM order, visual
  order and focus order aligned within sections.
- [x] 2 CSS px seams in the ground colour and zero outer gutters on phones.
  Wider panes keep their own inset beside the rail. Keep headings and
  touch controls inside safe insets. Measure the usable pane, not `100vw`:
  the row height aims for 46% of the pane, between 132 and 240 CSS px, so
  a tablet or open fold hangs larger covers and more of them to a row. A
  pane that scrolls inside its own fold region (laptop pose) also limits a
  row to 55% of its visible height, so more than one row shows. Never count
  the hinge or an adjacent pane.
- [x] Hang the inside of a gallery the same way. `app/components/ui/PhotoWall.tsx`
  carries the solver to the viewer's picker, Reorder, Global View, Post to X
  and linked Local galleries; the native editor lays out the same rows and
  mounts only those on screen. The size slider sets the row height the wall
  aims for. Camera Roll keeps its fixed-height matrix until its own redesign.
- [x] A pin adds a photostrip above the wall when online, or offline only
  for a complete matching Vault copy. A cover alone never creates a strip.
  Keep the wall tile, pin order and tapped frame position in either case.
- [x] Take geometry from the manifest dimensions each card carries, so the
  wall is hung before any cover decodes. A gallery with no media, and a
  cover of unknown shape, takes a square. Proportions beyond 1:2 or 4:1
  keep a usable tile and float inside it. A partial last row never stretches.
- [x] The decoded rendition still sets the pixel ceiling. For decoded
  dimensions `w,h` and pixel ratio `d` the cover draws no larger than
  `w/d` by `h/d`, centred. `object-fit: contain` alone does not prevent
  upscaling. Plan rows inside the protected rendition so this is rare.
- [x] Titles and the actions target live inside the tile, so text scale,
  long names, decode, retry and pinning never move a tile. Narrow tiles
  set the title one step smaller rather than clipping it early.
- [x] Large tiles (320 CSS px and wider) set the title one step larger.
  The wall prints no count, status or caption at any width: the gallery's
  actions sheet states the count, read-only state and saved copy instead.
- [x] Local galleries on this device hang on the same wall. Galleries that
  live on another device leave the wall for a folded "On other devices"
  register without per-gallery actions (see the table in section 1).
- [x] A locked encrypted gallery unlocks from its tile and from its actions
  sheet ("Unlock on this device"), by sync passphrase or by its full link.
  One passphrase entry unlocks every synced gallery; the covers and the
  cover reconcile restart when a key arrives.
- [x] Settings carries a sync passphrase row whenever the account has an
  encrypted gallery. A locked gallery from another account unlocks in the
  app from its link. The desktop unlock form reaches the same key vault and
  keeps its key in the Keychain.
- [x] A forgotten sync passphrase is replaced from Settings on any device that
  holds gallery keys. The old one stops working everywhere; photographs and
  galleries are untouched.
- [x] No link is needed on the phone. The desktop's Settings turns sync on for
  every key the computer holds, and a locked gallery's sheet on the phone
  points there and moves on by itself when the key arrives.
- [x] Linked Camera Roll records store a protected cover from the photo
  library's own rendition, without a network request or a prompt. Not yet
  exercised on a device that holds a linked gallery.

**Exit:** every complete row spans the pane to within one device pixel.
Portrait, landscape, square, panoramic and tiny covers show every edge.
No tile moves as covers arrive. No horizontal scroll or hinge obstruction.

### 3. P1 /normalize - make opening and managing distinct

- [ ] Refactor the compact cover button in `LibraryRail.tsx` so cover and
  title form one open action where available. Leave strip cells alone. Keep
  a separate, visually quiet 44 x 44 minimum actions button. On the wall
  it sits in the tile's top corner, drawn as three dots in the title's
  ink (owner direction, 26 December 2026: the title band is gone). Use sibling controls, not
  nested buttons. Label actions
  with the full gallery name. Keep the full name available in the menu or
  details even when the two-line preview truncates.
- [ ] Apply the same title, action and availability conventions to native Local
  records and mirrors. Use a real accessible cover when available; identify
  another device when required. Do not fabricate a cover, imply a remote
  catalogue is on this device or offer an action the record cannot perform.
- [ ] Keep Pinned as an additional strip, not a moved or duplicated account
  record. Preserve section expansion, return position and visible focus.
  Dismissing a menu restores its trigger; after removal choose the next
  logical item or section heading. Do not expose hidden names while locked.

**Exit:** tap, keyboard, VoiceOver and TalkBack distinguish opening from
management. Opening a menu never navigates. No long press is required.

### 4. P1 /harden - make missing media understandable

Drive these treatments from known source, device and decode state, not colour
or elapsed time. Examples below are draft copy, subject to the label guide.

| State | In the reserved frame | Recovery or behaviour |
| --- | --- | --- |
| Loading | Quiet stable surface; delayed "Loading cover" if needed | Replace in place; avoid announcing every tile |
| Ready, including true black | Only the photograph | No placeholder or control remains |
| No cover | "No cover" | Keep the gallery usable if available |
| Offline, no cached preview | "Cover offline" | Use a valid local copy first; retry on reconnect |
| Locked or missing key | Safe generic locked state | Use existing authorised unlock path only if supported |
| Other device | "On [device]" when known | Explain availability, no futile download |
| Retryable failure | "Cover unavailable" | Offer Retry outside the image; retry only this cover |
| Unknown cause | Neutral unavailable message | Never claim deletion, corruption or encryption without evidence |

- [ ] Determine preview state and open capability independently. A missing
  preview must not block an accessible local gallery; a cached cover must
  not promise that the originals are available. A connection prompt belongs
  to the requested action, never to Library entry. Distinguish
  an empty account (one sentence and Add) from account-load failure (recovery
  plus permitted saved copies). Preserve successful add/open feedback.
- [ ] Enforce AGENTS.md §2.14 on mobile and desktop. Reconcile every visible
  first photograph or poster at discovery, including offscreen and encrypted
  galleries. Keep the best valid cover through rendition upgrades and removal
  of offline contents. Retry blocked acquisition; never count a miss as ready.
- [ ] Gate the grid on a cold airplane-mode relaunch after acquisition: scroll
  the entire collection, including never-opened galleries, with zero provider
  requests. Compare decoded covers against eligible galleries, not loaded
  images. Exercise missing keys, reconnect, full disk, cap reduction, replacement,
  concealment, deletion and account changes on phone, tablet and desktop.
  No empty image URL, stale completion after a source change, duplicate
  requests per rerender, eager full-library decode or plaintext fallback.
  Verify cold, warm, offline and reconnect paths with actual request evidence.

**Exit:** failures do not resemble lost originals. Recovery never shifts the
wall, leaks protected metadata or discards a working local copy.

### 5. P2 /typeset and /clarify - make the collection readable

- [ ] Use Bricolage Grotesque for UI, DM Mono sparingly for metadata.
  Order emphasis: Library, section heading, readable gallery name, supporting
  information. Keep long captions in Details. Use `galleryDisplayName` and
  test fallbacks without renaming a gallery or changing its public address.
- [ ] Keep Add Gallery easy to find. Give Quiet view and the Galleries /
  Camera Roll switch unambiguous names and states. Use directional chevrons
  and accurate expanded semantics, not checkmark-like badges.
- [ ] Explain Local availability once where needed. Keep the existing
  informational account total, section membership counts and complete
  saved-copy count distinct. Do not add them together, infer totals from
  visible tiles or expose hidden names. Keep actual Vault bytes separate
  from gallery counts. No plan denominator, remaining slots or upgrade
  prompt tied to the size of the collection.
- [ ] Test whether owners can find older work and reach Add from deep in the
  list. If scanning still fails, document a separate proposal for name search
  or a return shortcut. Sort, filters, batch tools and a persistent toolbar
  are not assumed solutions.

**Exit:** names remain distinguishable, counts are explainable and the owner
can tell which galleries are accessible here without opening each one.

## 4. Verification and handoff

### /audit - regression matrix

| Layer | Required evidence |
| --- | --- |
| Unit/component | Extend grid, rail, media, metrics and warmup tests. Assert justified rows, DPR limits, order, state transitions, pin duplication rules and account presence. Replace positive ad expectations with explicit regressions, not skips. |
| Ad-free playback | Exercise 1, 3, 4, 20, 21, 25 and 100 items across web, desktop, iOS and Android. Compare every viewer position with the source sequence, including mixed media. Check keyboard, swipe, strip, spread, picker, end and rewind. Assert no ad nodes, clicks, requests or tracking. |
| Browser | Review `specs/home-library.playwright.ts`, `library-lean`, `library-quiet`, `library-hidden` and `add-to-library`. Assert measured rectangles before/after decode, separate hit targets, full accessible names, menu dismissal and scroll restoration. Exercise slot boundaries at 5/6/7 galleries and repeated-break lengths. |
| Scale | Empty, one, incomplete row, 30, 100 and 500 galleries on both plans. Include mixed Cloud/Local, pinned, hidden, legacy read-only and saved copies. Compare first visible covers, request count, scroll stability and return position to phase 0. |
| Availability | Cold and warm starts, no network, failed account request, reconnect, locked copy, missing preview and other-device record. Assert no mode switch, no duplicate rows on reconnect and no disclosure while locked. |
| Plan change | With more than 99 galleries, transition from Visionary to Free. Verify Add still works, pins and URLs survive, saved copies and Vault settings stay intact, and an existing Camera Roll gallery remains editable and publishable. Verify Library entry does not activate a trial. |
| Responsive | 320, 375, 390, 430 and 559/560/561 CSS px; portrait, landscape, compact fold and divided pane. Check light/dark, increased type, 200% text, reduced motion, safe areas and real Android/iPhone touch. |
| Accessibility | WCAG AA: normal text 4.5:1, large text and meaningful UI boundaries 3:1, visible focus, 44px targets, non-colour cues, no focus traps. Test VoiceOver, TalkBack and hardware keyboard. Announce user-triggered outcomes without a chorus of cover updates. |

Run from the repository root for implementation, following `VERIFICATION.md`:

```sh
bunx tsc --noEmit
bun run test:unit
scripts/test-playwright.sh --fixture-only --workers=1
```

Use the seeded harness, not raw root `bun test`. Keep privacy canaries.
Run the full required acceptance suite for viewer-impacting changes; fixture
results alone do not prove live-provider or native behaviour.

After each native presentation change, review freshly built, authorised,
unedited six-state captures **before commit** in `demo-captures/{ios,ipad,android,macos}/`:
opening, curtain, first image with controls, display settings, signed-in
account/Library and Global View (documented selector equivalent where applicable).
Use physical iPhone and Android (`scripts/capture-android.sh`, native resolution),
iPad landscape 2752 x 2064 and documented iPhone/macOS dimensions. Use the
SwiftUI macOS shell. Add the Library-specific comparisons from phase 0;
the six-state set alone does not prove scrolling or recovery.

### /polish - final walkthrough and decision

1. **Casey, one-handed:** open a gallery, return, open its menu, dismiss it
   and collapse a section. Record mis-taps, lost position or unclear state.
2. **Alex, 500 galleries:** locate an older, similarly named gallery, pin it
   and find it in both places. Record wrong opens, search time and count changes.
   Confirm that returning from the viewer restores the same row.
3. **Asha, photographer:** distinguish a black image from a locked, offline
   or failed cover. Recover a retryable preview and open a saved gallery
   offline. Check that the first and last screenfuls feel like her work.

Review the wordmark, safe areas, common baselines, press feedback, partial
rows and final spacing on devices. Repeat the original critique with the
same ten heuristics and eight cognitive checks; report observed changes,
not a projected score. Attach before/after evidence, command results,
unresolved findings and scope exceptions. Missing hardware or failing checks
remain explicit gaps, not passes. Do not sign off while photo integrity,
privacy, account placement, reachable actions or ad-free playback and browsing fails.
