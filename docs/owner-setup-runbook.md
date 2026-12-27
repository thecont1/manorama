# Owner setup runbook

Everything on the critical path that **only Mahesh can do** — it needs an Apple account login,
a dashboard, a credit card, or physical hardware. No agent can do any of this.

Apple Developer Program enrolment cleared **2026-09-22**. The critical path has moved: it is
now the Paid Apps Agreement, not the membership.

Do the gates in order. Gate 1 blocks Gate 2 blocks the paywall (#18). Gate 3 can run any time.

**Version alignment (decided 2026-12-10).** The release version is `0.6.3` everywhere:
`src-tauri/tauri.conf.json` is the source of truth (the macOS shell reads it at build time);
Android release builds stamp the git tag (`v0.6.3` →
versionCode 603, monotonic while minor/patch stay under 100); iOS `MARKETING_VERSION` is
pinned to match in `project.pbxproj`. Bump all of them together when the version moves —
an iOS-only bump is how 1.0.1 drifted. (If a 1.0.1 build was ever processed by App Store
Connect, ASC will refuse 0.6.3; confirm in ASC before the first upload.)

Two release mechanics to respect:

- **The parity changes ship AS `v0.6.3` — by moving the tag, not by bumping the
  version.** The `v0.6.3` GitHub release is a never-published Draft and nothing
  distributed identifies as 0.6.3, so after the parity PR merges: move the `v0.6.3`
  tag to the merge commit on `main` (force-push — owner-confirmed hand-over step,
  never a silent rewrite). The Android and desktop release dispatches run from the
  tag, so the moved tag is what makes them include the parity changes. **Publish
  the existing Draft only after BOTH rebuild workflows (Android and desktop) have
  finished successfully and their assets are verified in the release** — publishing
  waits for both uploads, not just the tag move. Android versions derive from the
  tag, so no Gradle edit is needed. Before publishing, settle the open `0.6.99`
  question: if a versionCode-699 Android build ever reached a Play track, a
  versionCode-603 (0.6.3) release cannot upgrade it and this decision must be
  revisited.
- **The downloads page does not read `tauri.conf.json`.** It serves the mutable
  `latest.json` pointer from the downloads bucket, which the desktop release workflow
  repoints using the release tag when a release dispatches. Changing tauri.conf.json
  alone publishes nothing on the website — the version moves only when a tagged release
  actually runs.

---

## Gate 1 — App Store Connect foundations (~30 min, blocks everything commercial)

**1.1 Sign the Paid Apps Agreement first.** Business → Agreements → Paid Apps → *View and
Agree to Terms*, then complete tax and banking. Requires the **Account Holder** role.

This is the real gate, and it is badly documented. Apple's own help states the agreement "must
be active in order for you to submit or update paid apps and In-App Purchases" and that "you
won't be able to create a new app or In-App Purchase until you've agreed to the most recent
version" ([App Store Connect Help](https://developer.apple.com/help/app-store-connect/manage-agreements/sign-and-update-agreements/)).
With banking pending, the Create button for in-app products is simply greyed out and Apple
tells you nothing useful — a long-standing trap
([Stack Overflow](https://stackoverflow.com/questions/39732297/unable-to-create-in-app-product-as-the-create-option-is-disabled)),
and products can return as invalid identifiers in sandbox purely because bank details are not
yet active ([Stack Overflow](https://stackoverflow.com/questions/24221054/inapppurchase-invalid-product-identifiers-is-it-due-to-pending-bank-details)).

- [ ] Paid Apps Agreement accepted
- [ ] Tax forms submitted
- [ ] Banking details submitted
- [ ] Agreement status reads **Active**, not Pending

**1.2 Register the App ID.** Certificates, Identifiers & Profiles → Identifiers → new App ID
`in.thecontrarian.manorama`, with the **In-App Purchase** capability enabled.

**1.3 Create the app record** in App Store Connect. Name, primary language, bundle id, SKU.

**1.4 Create a Sandbox tester.** Users and Access → Sandbox → Testers. Use an email alias you
control that is *not* your Apple ID.

**1.5 Generate the In-App Purchase Key.** Users and Access → Integrations → In-App Purchase →
*Generate In-App Purchase Key*. This is required for StoreKit 2 and RevenueCat SDK v5+, which
is what `@revenuecat/purchases-capacitor` uses
([RevenueCat](https://www.revenuecat.com/docs/service-credentials/itunesconnect-app-specific-shared-secret/in-app-purchase-key-configuration)).

> **The `.p8` file downloads exactly once.** Save it somewhere you will still have on Saturday.
> Note the Issuer ID and Key ID alongside it.

**1.6 Optional but saves fiddling** — an App Store Connect API key with at least **App Manager**
access, so RevenueCat imports products and prices instead of you retyping them
([RevenueCat](https://www.revenuecat.com/docs/service-credentials/itunesconnect-app-specific-shared-secret/app-store-connect-api-key-configuration)).
Same one-download rule.

---

## Gate 2 — RevenueCat (~20 min, needs 1.5)

- [ ] Project created, iOS app added with bundle id `in.thecontrarian.manorama`
- [ ] In-App Purchase Key uploaded (Issuer ID + Key ID + `.p8`)
- [ ] Entitlement created, identifier exactly **`will_pay`** — the native adapter and hosted paywall key off this string
- [x] App Store product created with product ID **`in.thecontrarian.manorama.visionary.annual`**, one-year duration, price, and localization
- [x] RevenueCat product `in.thecontrarian.manorama.visionary.annual` imported and attached to the current Offering (`$rc_annual` annual package)
- [ ] Hosted Paywall configured for that Offering; Customer Center enabled
- [ ] Public SDK key copied to `VITE_REVENUECAT_API_KEY` for native builds
- [ ] Webhook URL pointed at `/api/revenuecat-webhook` with dashboard Authorization and HMAC signing enabled

Create the product in App Store Connect too (#17), with a price and **at least one
localization**, or it will not return in sandbox even with the agreement active
([Apple TN3186](https://developer.apple.com/documentation/technotes/tn3186-troubleshooting-in-app-purchases-availability-in-the-sandbox)).

### macOS billing (App Review, 1.0 build 34 — Guideline 2.1(b))

The macOS shell purchases through the same project, entitlement and product —
a subscription bought on either platform credits the same account through the
one webhook.

- [x] macOS app added to the **same** RevenueCat project, as an App Store app whose
      bundle id is `in.thecontrarian.manorama.desktop` — the id `scripts/build-macos.sh`
      writes into the pkg
- [x] The **same** `will_pay` entitlement and the same annual product attached — do not
      create a second product or entitlement, or one platform's buyers strand on the other
- [x] macOS app's public SDK key copied to **`VITE_REVENUECAT_MACOS_API_KEY`** for desktop
      builds (separate from the iOS `VITE_REVENUECAT_API_KEY` — RevenueCat keys are per app)
- [ ] App Store Connect: the Visionary Annual subscription carries an **App Review
      screenshot** (it is `MISSING_METADATA` without one — the exact thing Apple's
      2.1(b) rejection names) and is added to the submission **as an item alongside the
      app version**, or review cannot see it

Sandbox verification on macOS: sign the desktop build in with a sandbox Apple Account
(System Settings → Apple Account → Sandbox), click Upgrade in the Library — the store
sheet must quote the catalog price, complete, and the account line must flip to
Visionary within a minute of the sheet closing.

---

## Gate 3 — AdMob (~15 min, and read the warning)

- [ ] AdMob account created and verified
- [ ] App added, marked **"not published yet"** for now
- [ ] Ad unit: banner for the plate (300×250 medium rectangle) — #19
- [ ] Ad unit: banner for the account slot — #21
- [ ] App ID added to `Info.plist`; SKAdNetwork identifiers added — #36
- [ ] Android app created separately in the AdMob console and its id passed to Gradle via
      `ADMOB_ANDROID_APP_ID` (`gradle.properties` or `-PADMOB_ANDROID_APP_ID=…`); the build
      falls back to Google's test id without it

> ### Expect near-zero fill until after launch
>
> A new AdMob app enters **limited ad serving** and must pass app readiness review before it
> serves normally. Review requires the app to be **published** and **listed in a supported
> store**, linked correctly in AdMob ([AdMob Help](https://support.google.com/admob/answer/10564477?hl=en)).
> Unpublished apps get limited serving and cannot complete the readiness path at all
> ([WebInto](https://webinto.app/blogs/get-admob-approval-new-app)).
>
> **Two consequences, both already reflected in the tracker:**
>
> 1. **The house fallback plate (#22) is no longer optional.** Without it, an App Store
>    reviewer opening a gallery sees an empty frame where an ad should be — which looks like
>    a bug, and invites a rejection you cannot afford on Sep 27.
> 2. **The IAP is the launch monetization path, not the ads.** Since ads
>    demonstrably cannot serve before publication, #18 and #19's purchase path
>    carries revenue at launch. Ads mature in the days after launch.

**After the app is live** (post-launch):

- [ ] AdMob → App settings → App store details → **search by store URL, not bundle id**. AdMob
      has not indexed a freshly published app, so a package-name search finds nothing
      ([r/admob](https://www.reddit.com/r/admob/comments/1w8vluj/limited_ad_serving_linking_your_store_page_is/)).
- [ ] Publish `app-ads.txt` at `manorama.xyz/app-ads.txt` — see #46
- [ ] Confirm app readiness moves from limited to full serving

---

## Gate 4 — The Mac (~30 min, can run in parallel)

- [ ] Xcode installed, command line tools selected (`xcode-select -p`)
- [ ] **Xcode 27.1** if you want the Duo work in #35 — it is required to reach the screen edge,
      and #35 is first on the cut list precisely because this may not land in time
- [ ] Signed into Xcode with the developer account; Automatic signing on
- [ ] Physical iPhone registered as a test device and trusted
- [ ] `bun` and `node` current; `bun install` clean in the repo
- [ ] A real gallery on `manorama.xyz` bookmarked as the demo for #38

## Gate 5 — The macOS app (~20 min, desktop is the SwiftUI shell now)

The desktop app is `macos/` — the SwiftUI shell, signed `in.thecontrarian.manorama.desktop`,
App-Sandboxed (`macos/ManoramaMac/ManoramaMac.entitlements`). The Tauri shell is deprecated.

- [ ] **Apple Distribution certificate** ("3rd Party Mac Developer Application") + a Mac App
      Store **provisioning profile** for `in.thecontrarian.manorama.desktop` — Developer ID
      signs outside-store builds but is not accepted for App Store upload
- [ ] **Developer ID provisioning profile** for `in.thecontrarian.manorama`, stored as the
      repository secret `MACOS_PROVISIONING_PROFILE_BASE64`. Direct downloads need it for secure
      storage, and the release workflow stops without it. The profile is tied to the Developer ID
      certificate: when that certificate is renewed, create a new profile and replace the secret:
      `base64 -i <profile> | gh secret set MACOS_PROVISIONING_PROFILE_BASE64 --repo thecont1/manorama`
- [ ] **App record** in App Store Connect for the macOS bundle ID (can share the iOS record's
      family or stand alone — decide the SKU early)
- [ ] **Export compliance**: the app encrypts user data at rest but ships under the mass-market
      exemption (5D992), so the plist declares `ITSAppUsesNonExemptEncryption=false`. The annual
      **BIS self-classification report** (January) is still an owner obligation — put it on the
      calendar; missing it is how accounts get flagged a year later
- [ ] **First-run migration**: sandboxing moves the app's private files into its container and
      Tauri-era security-scoped bookmarks do **not** carry over — each local folder gets re-picked
      once through the open panel. Keychain items (vault + gallery keys) are readable unchanged.
      Sign-in state carries over if `session.json` is copied into the container once
- [ ] **Bundle rename (`ManoramaMac.app` → `manorama.app`)**: the build no longer deletes or
      replaces an installed copy — it only assembles the new bundle. Before opening
      `manorama.app`, quit the old app and move `/Applications/ManoramaMac.app` to the Trash;
      leaving both installed gives LaunchServices two manorama apps and the stale one can keep
      launching. Keychain items carry over silently while the signature is the
      same; a differently-signed copy prompts once per item on first read
      ("Always Allow" settles it permanently for that signature).
- [ ] **Local-gallery publish providers** — the share lane needs OAuth client IDs baked at
      build time (`MANORAMA_DESKTOP_*` in `.env.local`; a missing ID renders that provider
      "Not configured in this build"):
    - **Dropbox** (reuses `DROPBOX_APP_KEY` as `MANORAMA_DESKTOP_DROPBOX_CLIENT_ID`):
      in the app console register the redirect URI
      `in.thecontrarian.manorama.desktop://oauth/dropbox` — Dropbox matches
      redirect URIs exactly, so the connect flow uses this registered
      custom scheme (an ephemeral loopback port can never satisfy it) —
      plus scopes `files.content.write`, `sharing.write`,
      `sharing.read`
    - **Google Drive**: a *Desktop app* OAuth client in Google Cloud Console (loopback
      `http://127.0.0.1` is auto-allowed, `drive.file` scope) →
      `MANORAMA_DESKTOP_GOOGLE_CLIENT_ID` + `MANORAMA_DESKTOP_GOOGLE_CLIENT_SECRET`

---

## Daily rhythm, Tue 22 → Wed 30

| Day | Yours (dashboards, hardware) | Agents (code) |
| --- | --- | --- |
| **Tue 22** | Gates 1, 2, 4 | #14 native SPA entry |
| Wed 23 | Gate 3 · #17 products in ASC | #15 Capacitor iOS · #29 plist · #30 colour |
| Thu 24 | Sandbox purchase test on device | #24 #25 vault · #16 #19 #22 billing + plate |
| Fri 25 | #37 screenshots · #38 reviewer notes · listing copy | #26 offline · #18 paywall · #23 ad tests · #13 |
| **Sat 26** | **Archive, upload, submit.** Arm #40 as manual release | fix whatever the archive surfaces |
| Sun–Tue | Watch review status. Resubmit within hours if rejected | #27 #31 #28 #32 #33 #34 as time allows |
| **Wed 30** | **Hit Release** the moment it is approved. Before 11:45 PM PDT | — |

## Each evening, check three things

1. `bunx tsc --noEmit` clean and `bun test` green on `main`. A red suite compounds.
2. The build still installs and opens a gallery on the physical iPhone. Simulator success is
   not evidence.
3. Nothing on the never-cut list has quietly slipped: #14 #15 shell · #16 #18 #19 #22 #23
   eligibility and ad safety · #24 #25 #26 vault and offline · #29 · #36 #37 #38 #40.

## If review rejects on Guideline 4.2

The prepared answer is #38: encrypted on-device vault, full offline operation, global view,
native IAP, native share, ProMotion and P3 rendering. Reply in Resolution Center the same day
with that list and a screen recording of airplane-mode operation — an offline cold launch is
the single most persuasive artefact, because it is the thing a website cannot do.
