# Approved gallery ground — the woven photographic field

The Dark and Light Canvas options use the owner's selected **woven** photographic field, chosen on 8 December 2026 from the doodle density lab, not the earlier optical-marginalia tile or the per-URL random glyph scatter. Blank was subsequently retired by the owner: the Canvas control offers Dark and Light only, a gallery with no choice of its own follows the app's Light or Dark (owner, 27 December 2026; visitors with no app theme get Dark), and stored legacy Blank preferences migrate onto it. Every gallery therefore paints the field, and strip frames keep their 10px margins so photographs sit a gutter apart over the artwork. Existing per-gallery canvas preferences, photo staging, the 10px margins, curtain behavior, controls and ad plates are otherwise unchanged. The owner separately authorized stronger inks and the same texture on app surfaces.

## Owner decision — 8 December 2026: woven goes live, field notes is retained

The supplied optical-marginalia reference read as an equipment catalogue at close range and its repeat grid was easy to spot. The lab (`scripts/doodle-lab/`, record and reviewed previews under `outputs/doodle-lab/`) drew fifty original motifs across five families — cameras, darkroom rituals, the act of looking, walks and journeys, and small margin marks — and packed them with toroidal collision masks so tile edges and corners carry crossings instead of empty borders. Two studies were composed from the same vocabulary at seed 81226: **field-notes** (468 placements, 531 wrapped groups) and **woven** (700 placements, 763 wrapped groups, ~1.75× the reference's linework per area at equal ink). The owner selected woven for production and asked that field notes be kept.

`app/assets/gallery-ground.ts` is the baked woven study and is the live ground. `app/assets/gallery-ground-field-notes.ts` is the baked alternate, retained in the repository and exercised by the asset contract but not wired to any surface. Both are static data exports of `bun scripts/doodle-lab/bake.ts`: motif contours once, plus wrapped placement copies carrying a transform and a stroke width that cancels the placement's scale. Neither app startup nor viewport changes rerun layout; the generator, Sharp and the lab browser checks are **not** app dependencies.

## Superseded source — optical marginalia (historical record)

`assets/gallery-ground/approved.project.json` retains the uploaded file byte-for-byte. SHA-256: `16c19ef3be3c830d7ef5a8f8d0fb27c670c1995a765d96667e4cbec9f072565d`. Its recipe was seed1843, 1024×1024 logical pixels, dense, 3px rounded strokes, 20px minimum gaps and scale0.85–1.15, with 24 hand-authored motifs and 80 valid placements. It is no longer shipped or rendered; the asset contract pins its checksum so the historical record cannot drift. The TypeScript-module format lesson still holds and the new assets follow it: the HonoX dev route intercepts equivalent JSON module requests as gallery URLs, so baked geometry ships as `.ts`.

## Shared rendering

`app/islands/SeededDoodleBackground.tsx` keeps the existing shared integration point used by the web gallery, Capacitor native gallery and desktop gallery. Its historical filename remains to avoid changing consumers. The SVG is inert, aria-hidden and decorative at z-index0 inside the stage. It repeats a `userSpaceOnUse` pattern at exactly **1024 CSS pixels** — the artwork's own size, with no extra scale group. Motif contours live in per-instance `<defs>` groups; each wrapped placement is a `<use>` carrying its baked transform and a stroke width of `1.25 / scale`, so every line paints at **1.25 CSS pixels** regardless of placement scale. The root has no scaling viewBox; resizing only exposes more or less of the same fixed texture. URLs, query strings, navigation and device-pixel ratio do not recompose it. Each mounted SVG has its own paint-server ID and its own namespaced motif IDs, so separate viewers cannot resolve another instance's palette or defs; the magnifier's id-stripped clone resolves against the live instance by construction. Photograph bytes and boxes never participate in this vector-only transform.

The stronger Dark pairing uses canvas `#101010`, ink `#484848`; Light uses canvas `#e9e5dc`, ink `#aaa59b`. Both inherit the ink through `currentColor`, sharing every path. The app theme supplies the canvas only until one is chosen in the gallery; `html.light` cannot recolor a chosen canvas. The field uses no photographs, bitmap, filter, clip to a photograph, blur, remote fetch or event handler; existing media bytes and image boxes are untouched. The landing page's embedded demo keeps its existing field exclusion.

## App-wide canvas — owner-authorized 21 November 2026

`app/styles/canvas.css` applies the same fixed 1024px vectors as CSS backgrounds to app walls: opening/loading screens, Library/dashboard, account drawers, Settings, sheets, filmstrip, picker, Global View and editor. The gallery's entry curtain is deliberately **not** a wall (owner, 21 November): it keeps its own gradient veil and frosted blur so the artwork remains the gallery's first reveal. The scope requires the web `app-page` marker or the existing native/desktop body marker. Marketing pages retain `home-page` and do not load this stylesheet. Native and desktop entries import it after their own styles. App walls follow the owner theme; dark viewer sheets, curtain and picker retain their dark presentation. Buttons, cards, photographs, ad plates, endcards and the viewer stage are not selected. The embedded marketing home-demo stage remains opaque and texture-free even though app walls and their Settings sheet have the texture; it is the only surface that still renders the internal bare ("none") canvas state.

`app/lib/app-canvas.ts` exports the two stronger ink values and a deterministic tile serialization. `bun scripts/export-app-canvas.ts` writes `public/app-canvas-{dark,light}.svg`, included by the existing public-directory build in all three bundles. They preserve all 763 wrapped placements, the 50 motif definitions and the per-placement stroke widths at the artwork's natural 1024px size. These are static decorative vector artwork, not provider image bytes or device thumbnails. No procedural generator, source repacking, bitmap conversion, new persistence or runtime DOM decoration is involved. CSS backgrounds add no hit targets or accessibility elements and no decorative animation.

## Translucent UI backings — owner-authorized 21 November 2026

Previously transparent app controls and content containers now use an **82% fill**: dark `rgba(22,22,22,.82)` or warm-paper `rgba(233,229,220,.82)`. Coverage includes text/Cancel buttons, quiet and destructive controls, Settings, drawer and menu actions, switches/inactive segmented options, fields, account-ad containers, gallery cards and preview strips. This is `background-color` only: no element opacity, blur, filter, extra layer, layout or hit-box change. Existing primary buttons, selected controls, disabled behavior and focus rings are retained. The account slot uses the existing `[data-account-ad]` styling hook, keeping native ad classes and rented-ad implementation out of app sources.

The backings follow the owner theme, while `.m-dark`, curtains and viewer picker surfaces retain dark fills. The existing `data-reduced-transparency` root stamp and browser `prefers-reduced-transparency: reduce` or `prefers-contrast: more` make the fill opaque. Photograph elements, photograph buttons, stage frames, in-gallery ad plates and endcards remain outside the backing selector. The gallery default is Dark, and the marketing homepage remains excluded. The approved source JSON, vector geometry, texture density and ink palette did not change in this follow-up.

## Gallery polish - owner round, 21 November 2026

Five presentation changes inside the gallery, all pure paint; no source byte,
ad plate, tier rule or provider boundary is involved:

1. **The curtain shows no artwork.** `.curtain` was removed from the app-wall
   selector in `canvas.css`; the entry veil stays its own gradient and blur.
2. **The bottom controls rest as one blob.** `.m-chrome--bottom` and the side
   rails carry zero gap at rest so the identically-filled pills read as a
   single mass, and expand to a 10px gap only under hover or keyboard focus
   (200ms `gap` transition). The top bar is unchanged.
3. **No film over the field.** The frame's base background became
   `transparent` (it previously re-painted the canvas colour *over* the
   artwork layer wherever a photograph letterboxed inside its frame), the
   short-plate 2.8% white mount lift was deleted, and the portrait-video
   frame dropped its slab. Plates remain defined by the hairline outline at
   the photograph's own edge.
4. **"The End." has no background of its own.** The one-by-one end card lost
   its opaque canvas veil; instead the photograph beneath it fades out on the
   card's own 450ms curve, so the closing beat lands on bare artwork. The
   in-strip and feed cards were already transparent and are unchanged.
5. **A hair of rounding.** Every image and video inside a gallery frame now
   renders with a 4px `border-radius` - a mask on the display box only.
   Source bytes are never re-encoded, cropped or resized (invariants 2/13);
   the owner explicitly requested the rounding, superseding the earlier
   "no rounding" note in the plate comment for display purposes.

Contracts live in `specs/doodle-background.playwright.ts` (curtain veil,
transparent frames/end card, blob gap 0 -> 10 on hover, 4px radius, single
mode fade) and the exclusion list in `app/lib/app-canvas.test.ts` now pins
`.curtain` out of the app-wall selector.

## Verification contract

The owner selected the woven field for every gallery on 8 December 2026 and asked that the field-notes study be retained. Tests assert the baked recipe (seed 81226, 1024×1024, 1.25-unit strokes, 50 motifs, 700 placements / 763 wrapped groups), recompose both studies from the in-repo generator as the independent geometry reference, pin a digest against silent regeneration, and keep the superseded optical-marginalia source checksum as a historical record. The render and serialization contracts assert the fixed 1024px `userSpaceOnUse` repeat at natural size, per-instance namespaced defs, per-placement stroke widths painting at 1.25 CSS pixels, and the exact paired inks. Browser raster checks require four pixel-identical 1024px repeats in a 2048px square. Assertions for the Dark default, legacy-Blank migration, photo margins, click safety, accessibility, reload and controls remain intact. The dashboard's texture-exclusion contract was superseded by the explicit app-wide request: it now asserts its independently themed CSS canvas and still excludes the gallery SVG and gallery preference controls. Marketing exclusion remains mandatory. No unrelated safety assertion is relaxed.

Mandatory acceptance remains root typecheck, complete root unit/privacy suite and the viewer browser matrix. Because the shared component ships to native and desktop, the current six-state iPhone/iPad/macOS evidence must be captured from freshly built shells and reviewed before commit. A fresh native/desktop web bundle or a headless browser screenshot alone is not actual shell evidence; any capture blocker must be reported as a remaining gate rather than passed off as completion.

No provider media is stored, processed or changed by this feature; no gallery metadata, provider source, tier, pin, local-gallery entitlement, remote database or deployment is modified. This document records implementation, not a new production deployment procedure.

## Current verification — 8 December 2026, woven field live

Root typecheck passed. The complete mirrored unit/privacy suite passed **2,882 tests, zero failures, 46,674 assertions across 223 files**, including the recomposed-generator binding and pinned digests for both studies. All four production builds (client, Worker, native-web, desktop-web) passed; the ground ships as a 116 kB chunk (18 kB gzip) and the two public tiles are the deterministic 1024px exports. The canvas contracts passed **51/51** across 375×812 touch, 1440×900 desktop and 2560×1440 wide, including the four-identical-repeat raster proof at 2048px, reload/URL/resize stability, click safety, inertness and the paired inks.

Three stale assertions in `specs/doodle-background.playwright.ts` were corrected, not relaxed: the strip lead frame's left band and the vertical track's top band are 10px margins by explicit CSS rules (`styles.css` first-of-type and vertical-padding rules), and the Library wall lives on the propagated root background with `.admin-page` transparent (`canvas.css`, asserted by the app-canvas spec). All three reproduce identically on unchanged main (six failures there at the same received values), so they pre-date this change; the corrections follow the documented CSS intent and are called out in the integration commit.

**Not merge-ready on native evidence alone:** fresh six-state iPhone, landscape-iPad and macOS captures of the new ground remain pending, and the broader viewer acceptance matrix was not rerun in this pass (its historical blockers stand). No commit was deployed; the change rides `feat/macos-iap` for the owner's merge.

## Current verification — 21 November 2026, translucent backings

Root typecheck passed. The complete mirrored unit/privacy suite passed **2,421 tests, zero failures, 33,550 assertions across 196 files** in 55.35 seconds. All three production builds passed. The existing 42 canvas contracts plus nine new translucent-surface cases passed **51/51** across the required phone/desktop/wide viewports in 1.6 minutes. The new cases load real web/native/desktop stylesheets and check paired alpha fills, dark viewer-scope isolation, opaque accessibility fallbacks, primary/selected color preservation, disabled opacity, unchanged hit-box and image geometry, and excluded photograph/ad/endcard surfaces.

The initial unit run caught native ad class names in shared app styling/test sources; these were replaced with the existing `[data-account-ad]` hook. The native-only placement guard was left unchanged and passed on the final full suite. The final browser matrix ran against a fresh verified direct-CSS response and all four real provider seeds. Earlier failed diagnostics remain in working storage.

The source checksum and both SVG assets remain unchanged and byte-identical in all three bundles. Reviewed Dark/Light Library browser previews are byte-copied under `outputs/gallery-ground-integration/translucent-surfaces/`. Additional local-only Settings/Add-sheet inspection used computed fills and finite-transition readiness, not native-shell evidence. No provider images, protected credentials, installed applications or production records were changed. The mandatory broader viewer matrix and fresh six-state native-shell evidence remain outstanding; no commit or deployment was made.

## Historical verification — 21 November 2026, stronger inks before translucent backings

Root typecheck and the complete mirrored unit/privacy suite passed: **2,419 pass, zero failures, 33,530 assertions across 196 files**. Web/Worker, native-web and desktop-web production builds passed. Both public vector assets are byte-identical to their copies in all three bundles. The gallery/app-canvas contracts passed **42/42** in 1.7 minutes across 375×812 touch/DPR3, 1440×900 desktop and 2560×1440 wide contexts. These include the homepage exclusion and real native/desktop stylesheet fixtures, not native-shell UI evidence.

The initial app-surface run found a real Light-theme shorthand specificity collision; the shared selector was corrected without relaxing assertions. A subsequent 36-pass/6-fail run used stale direct CSS cached by the ignored-worktree dev server. CSSOM inspection confirmed it still exposed the previous selector although the JavaScript-form response and fresh production bundles contained the correction. After restarting only this task's dev server and verifying its direct CSS and four provider seeds, the unchanged 42-case matrix passed. Failed diagnostic logs are preserved, not labelled green.

The independent approved-path comparison at the stronger inks and quarter-scale repeat matched **every pixel and channel in both 1024×1024 fields**. The source JSON checksum still matches the uploaded original. Reviewed current texture PNG/SVGs and eight actual-bundle browser previews are retained under `outputs/gallery-ground-integration/app-canvas-contrast/`. The Light Library screenshot was refreshed with CSS-image decode readiness; an earlier immediate theme-toggle screenshot did not prove paint. Reviewed screenshots were copied without editing their pixels.

**Not merge-ready:** the full viewer matrix remains red/incomplete with the historical blockers below, and the fresh six-state iPhone/landscape-iPad/macOS native-shell captures remain pending. The older 1024px native captures do not certify this presentation. Browser review also identified faint native-web Light opening footer text; complete foreground contrast/accessibility certification is not claimed. This pass did not recreate a protected session fixture or resume screen takeover. No integration commit, push, PR or deployment was made.

## Historical verification — 21 November 2026, before stronger inks/app-wide scope

The root typecheck and complete mirrored unit/privacy suite passed: **2,414 pass, zero failures, 32,457 assertions across 195 files**. Web/Worker, native-web and desktop-web builds passed. The updated artwork browser contract passed **33/33** across 375×812 touch/DPR3, 1440×900 desktop and 2560×1440 wide contexts. Each rasterized 1024px field contains sixteen pixel-identical 256px repeats. An independent reference extracted from the original approved paths, rendered with the same quarter-scale transform and fixed repeat, differed by **zero pixels and zero channel values in both palettes**. The uploaded and retained JSON checksums still match exactly.

Reviewed texture-only PNG/SVG previews are retained in `outputs/gallery-ground-integration/density-256/`; they are browser renders of the actual decorative field, not native-shell evidence. **Fresh six-state iPhone, landscape iPad and macOS captures for the 256px revision remain pending.** The historical captures below are not substituted for that gate. The broader viewer acceptance matrix also remains red/incomplete as documented below; no integration commit or deployment was made. The temporary fixture server was stopped after verification.

## Historical verification — 20 November 2026, 1024px presentation

The root typecheck and complete mirrored unit/privacy suite passed: 2,414 tests, zero failures, 32,452 assertions across 195 files. Web/Worker, native and desktop web builds passed. The 11 background browser checks passed in all three required viewport contexts, 33/33. An independent reference made from the approved paths and the same fixed tiling presentation matched every pixel in both palettes at 1024×1024. Direct-export versus tiled rendering retains small antialias/compositing differences; no cross-presentation or cross-device pixel-equivalence claim is made.

Dark and Light six-state iPhone (1284×2778), landscape iPad (2752×2064) and macOS (2880×1800) sets were captured, reviewed and retained under `demo-captures/{ios,ipad,macos}/`, with Light counterparts in each `light/` folder: 36 files. They show the **superseded 1024px presentation**, not the current 256px texture. The Light iPad opening was corrected after review found a Home-screen false positive. The Mac opening and account surfaces are palette-independent; their same genuine captures are byte-copied into both sets, not claimed as distinct artwork states. The Mac selector is the real vertically scrolling, aspect-ratio thumbnail matrix, not a horizontal strip. Native evidence for the 256px revision still needs a fresh capture pass before commit.

The earlier Mac no-window/provider blockers cleared through a fresh distinct evidence bundle and the user-authorized native folder picker, without shell changes or CLI access to protected originals. That bundle is `in.thecontrarian.manorama.galleryground.resume`, with separate `--store` and `--config`. The supported picker granted access to the owner's 28 Italy photographs. The read-only session fixture was copied through Finder; its contents were never read or displayed, and the existing isolated-config forwarding guard blocked server writes. A subsequent device restart interrupted UI automation, but direct review of the already-saved PNGs confirmed the native Library and position/Settings/Info controls in both first-image captures. Reviewed files were promoted by byte-copy only, without cropping, resizing or re-encoding. The isolated evidence app is stopped, whole-screen control was released, and the owner removed the temporary credential copy after macOS blocked CLI deletion; absence was verified. The installed application, original session/catalogue and photographs were not changed by the task.

The fresh serial owner-picker run passed 4/4; unchanged video playback and WebKit endcap checks passed 7/7. A native-only serial rerun executed all 38 ad/fold/Duo cases with its fixture live: 36 passed, two failed, no skipped cases. All 14 ad-safety and 13 fold checks passed. The two Duo Library failures (waiting for a shared-link textbox before choosing the new cloud-link entry, and the obsolete `.native-account-ad-slot` structure) reproduced independently on the unchanged-main archive. Two standing-preference URL cleanup failures, each leaving a trailing `#`, also reproduced on unchanged main. These are not silently waived by the artwork-specific pass.

**Not merge-ready:** the full viewer acceptance matrix remains red/incomplete. Existing QA control-label/hierarchy and mounted-image decode waits, the video-size helper's obsolete Settings selector/180-second baseline timeout, the baseline-confirmed URL and Duo Library failures, and other unclassified failures from the interrupted broader run remain release blockers. The 51-case native/web diagnostic was interrupted by the device restart and is not a completed run; its attempted recovery stopped at readiness when the public Dropbox seed scan timed out. The later 38-case native-only result is not full viewer certification. No existing QA/video/picker/preferences/ad/fold/Duo assertions were edited, relaxed or skipped to claim green. No integration commit, push, PR or production deployment was performed; the homepage remains unchanged.
