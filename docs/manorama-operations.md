# Manorama operations manual

This is the operator knowledge base for Manorama. It documents gallery lifecycle, source-link expectations, slug policy, image ordering, Content Credentials preservation, error recovery, and destructive-action policy. When something is not covered here, say so plainly — never invent procedures.

## Gallery lifecycle

A gallery moves through these states:

1. **Candidate** — a public source link (Dropbox folder, Google Drive folder, iCloud shared album, or MEGA folder/collection) has been scanned through `POST /api/galleries/scan`, and the image inventory and metadata are visible to the owner, but nothing is persisted. The admin UI skips this preview and creates directly; scan exists for tool-assisted flows.

2. **Published** — the gallery exists at `https://manorama.xyz/<owner>/<slug>` and is publicly readable. Gallery pages send `X-Robots-Tag: noindex, nofollow, noarchive` — public, but unlisted. Publication does not copy images; Manorama proxies source-hosted originals and derivative sizes on request.

3. **Stale** — the source folder or album changed (files added, removed, or renamed) since the last refresh. Staleness is not detected automatically; refresh is a manual action (`POST /api/galleries/:slug/refresh`, or the refresh button in the admin). A refresh reconciles the inventory while preserving the owner's ordering — see "Image ordering".

4. **Deleted** — deletion removes the gallery record and its metadata. Original source files are never touched. Deletion is irreversible from the operator side; recovery requires recreating the gallery from the source link.

Both plans allow unlimited Cloud and Local galleries. Gallery totals are informational. Duplicate sources still resolve to the existing gallery or a 409.

Galleries never expire. Plan changes never alter a gallery, mirror, pin, public URL or Vault preference. Legacy read-only rows remain protected until migration 0033.

Camera Roll is included with Visionary. A Free account can opt in for one calendar month starting at the first usable personal index. The app confirms success with the account service, without sending photographs or paths. Downgrade revokes any remaining trial. Creating from Camera Roll requires access; managing or publishing an existing gallery does not.

## Source link expectations

- Only **public share links** are accepted. Login-walled or password-protected links cannot be scanned.

- Four providers are recognized: Dropbox shared folders (`dropbox.com/scl/fo/…` or `/sh/…`), Google Drive folders shared with "Anyone with the link" (`drive.google.com/drive/folders/…`, plus the `/drive/u/{n}/folders/…` and `open?id=…` spellings), iCloud shared albums (`icloud.com/sharedalbum/#…`, `share.icloud.com/photos/…`), and MEGA shared folders or collections (`mega.nz/folder/{id}#{key}`, `mega.nz/collection/{id}#{key}`; legacy `#F!`/`#C!` fragments work too).

- iCloud **Drive** links (`icloud.com/iclouddrive/…`) are a different product: folder contents sit behind authenticated sharing and cannot be scanned anonymously. They are rejected with guidance to share a Photos Shared Album instead.

- Dropbox and Google Drive deliver originals (C2PA preserved; HEIC is transcoded to JPEG renditions for web display). iCloud shared albums serve web-optimized JPEG derivatives only — ~2048px maximum, no originals, no Content Credentials.

- iCloud support rides Apple's undocumented shared-album web endpoints and can break without notice; treat iCloud galleries as best-effort.

- MEGA links must carry the `#key` fragment — it is the share's decryption key. Keys stay on the client: the fragment is never POSTed, manifests carry keyless media references, and scanning plus decryption (AES-128 ECB/CBC/CTR; Set metadata additionally uses AES-GCM/CCM TLV containers) happen on the device in a crypto worker. Whole-file retrieval verifies the uploader's meta-MAC before bytes are served; ranged reads cannot verify and are never presented as integrity-checked. The legacy `/api/mega/file` and `/api/mega/preview` proxy endpoints — which once carried the node key as `?k=` — are removed along with the `LEGACY_ENCRYPTED_DECRYPT` cohort flag (#172); they answer 404 once that removal deploys. MEGA serves decrypted originals (`c2pa` preserved); formats browsers cannot render (HEIC, HEIF) use MEGA's generated JPEG/WebP previews decrypted on-device, and images with no generated preview are excluded. Free-tier MEGA bandwidth limits (HTTP 509) can interrupt image delivery — these surface as 503s; retry later.

- Accepted image formats: JPEG, WebP, AVIF, HEIC, and HEIF. PNG, GIF, TIFF, and all non-image files are consciously ignored at scan time. Video is ignored too, except in iCloud shared albums — see the Video section below.

- Only the top level of a folder is scanned; subfolders are not descended into. Exception: the user-declared Camera Roll folders (event clustering) are indexed recursively, because they are dumps rather than curated galleries. macOS may declare several; the other shells keep one. They never become gallery sources and their subfolders are never published. A folder cannot be both a gallery root and a dump; clear one declaration before making the other.

- Files that are not images are ignored, not deleted.

- **Video: iCloud and Google Photos shared albums.** A shared album containing video produces a mixed gallery — photographs and video slides in one ordered sequence. Apple already transcodes shared-album video to H.264 MP4 derivatives with poster stills, so Manorama stores and transcodes nothing; the clip is proxied through `/api/icloud/video` with byte-range forwarding so seeking does not pull the whole file. A video entry missing either its MP4 or its poster derivative is skipped, exactly like a preview-less image. Google Photos marks video items with a descriptor field (no URL embedded); the same lh3 base serves MP4 transcodes (`=m18`/`=m22`/`=m28`/`=m37`) and the original (`=dv`). Clips play from a direct lh3 URL, not a Worker proxy: `=m`-renditions 302 to signed googlevideo URLs whose signature binds the requester's IP, so the visitor's browser must make both hops itself — a Worker-minted signature fails its own follow-up fetch.

- Dropbox, Google Drive, and MEGA remain image-only. Video in those folders is still ignored — do not promise it.

## Slug policy

Every public gallery URL is `/<owner>/<slug>` — two slugs, two rule
sets.

- **Owner slug** identifies the account. 3–48 characters: lowercase `a-z`, `0-9`, single hyphens, starting and ending with an alphanum. Globally unique; minted from the display name on first sign-in (`name`, `name-2`, `name-3`, …). Changeable via `PATCH /api/account`; galleries follow the account, so every gallery URL changes with it. A released slug is **never recycled**: renaming or deleting the account records it in `owner_slug_reservations`, bound to that account forever. Another account asking for it gets the same refusal as a live collision, so an old shared link 404s rather than serving a stranger's galleries. Only the original owner may take the name back; there is no admin release path — if a legitimate request ever needs one, that is a new policy to write down, not a row to delete. Boundary: reservations only cover releases *after* migration 0019 — nothing recorded which slugs were released before the table existed (deleted accounts left no trace, renames overwrote the field), so a pre-0019 released slug may still be claimable by another account. That exposure is accepted, not fixable: there is no reliable record to backfill from.

- **Gallery slug** is unique per owner, not globally — `/mahesh/italy` and `/sarah/italy` can coexist. Auto-derived from the source title: diacritics stripped, lowercased, non-alphanumerics become hyphens, capped at 48 characters, `gallery` if nothing usable remains. Collisions get `-2`, `-3`, … suffixes automatically.

- Manual renames (`newSlug` in `PATCH /api/galleries/:slug`) must match `^[a-z0-9]+(?:-[a-z0-9]+)*$` — lowercase letters, numbers, and single hyphens only. A rename that collides with another of the owner's galleries fails; slugs are never silently overwritten.

## Image ordering

- Order is persisted in the gallery's stored image manifest; reordering never affects source files.

- Images are keyed by `ref ?? filename`: Drive file ID, iCloud photo GUID, or Dropbox filename (unique within a folder). Reorder and refresh dedupe both use that key.

- The owner reorders by dragging or keyboard-moving thumbnails in the admin rail; the result is saved through `PATCH /api/galleries/:slug` as an `order` array of keys. Images missing from the submitted order keep their relative position at the end.

- A refresh **preserves owner ordering**: matched images stay in their stored gallery positions but are replaced with the freshly scanned objects, so updated scanner metadata and source references flow through. Images removed from the source drop out; newly discovered images append at the end in scan order. Custom ordering survives a refresh.

## Content Credentials preservation

- Originals are proxied byte-for-byte through the same-origin routes (`/api/dropbox/file`, `/api/drive/file`); MEGA originals are fetched from the CDN and decrypted on-device instead. They are never recompressed, cropped, or converted, so embedded C2PA manifests survive intact. MEGA bytes are the file as uploaded — AES-128-CTR restores them and the uploader's meta-MAC verifies them, credentials included.

- The `c2pa` flag is true for Dropbox, Drive, and MEGA images and false for iCloud images, which exist only as web derivatives — there is no original to verify.

- HEIC originals carry credentials, but browsers cannot render HEIC, so the display rendition is a transcoded JPEG. Verification reads the served display bytes, so a HEIC image's credentials do not verify from that rendition even though the flag is set — say so rather than calling it a failed verification.

- Verification is lazy and client-side: the viewer loads the C2PA toolkit and reads the manifest only when a viewer asks, inside their own browser. Manorama never validates or strips credentials server-side.

## Error recovery

- Scan failures return a 422 with a provider-specific message: unrecognized link, folder not shared publicly, no images found, or — for iCloud Drive links — a steer to Shared Albums. Nothing is persisted on a failed scan.

- A failed refresh leaves the stored gallery untouched; the manifest is rewritten only after a successful rescan.

- Duplicate source link → 409 "A gallery from that link already exists".

- Slug conflicts on create retry automatically with the next numeric suffix. A rename colliding with an existing slug returns "That gallery URL is already in use".

- A malformed stored manifest reads as an empty gallery rather than crashing; empty galleries are hidden from the admin list and the public route 404s.

- iCloud image URLs expire, so delivery URLs are resolved fresh per view from the persisted checksum. If a derivative disappears upstream the image 404s until the gallery is refreshed.

- Proxy failures distinguish confirmed misses from temporary provider failures. A confirmed missing asset returns **404** on the image route — recheck the source link and refresh. Missing provider configuration, network errors, and upstream 429 or 5xx responses return **503** — these are temporary provider-side failures; retry before investigating further. Other upstream statuses pass through.

## Destructive-action policy

- Deleting a gallery removes only the Manorama record. Source files — images and non-images alike — are never modified or deleted, on any provider.

- There is no trash, undo, or retention window. The only recovery path is recreating the gallery from the same source link; title, caption, slug suffix, and custom ordering must be redone by hand.

- Camera Roll creation produces two kinds of local records, and removal must never conflate them. A copy gallery owns extracted bytes inside the device container (mobile) or a user-picked folder (desktop); removal deletes those copies. A linked (referenced) gallery owns nothing — removal is the catalogue row and the mirror only, and no filesystem operation may run for it. Publishing a linked gallery graduates it first: extraction runs, and the record becomes the copy under the same id before any upload begins.
- Local galleries and their mirrors survive plan changes unchanged. Never run the retired device-gallery cleanup.

- **0.7.0 rollout order.** Migration 0032 adds the nullable trial start before activation is enabled. Migration 0033 clears historical overflow flags; ensure there are no older writers left that could rank galleries again. Verify both tables have zero overflow flags after cutover. Do not run the retired ranking script.
- **Migration order for destructive column changes.** A migration that drops or renames a column the *deployed* Worker still selects must be applied **after** the Worker that stops selecting it is deployed. Applying 0022 (`DROP COLUMN device_label`) first made the live `/api/device-galleries` answer 503 for every signed-in client until the column was restored by hand. Production was restored to the intended shape by hand and `0023_device_label_drop_after_deploy.sql` now records the ordering rule as an inert migration — 0022 owns the drop, so a fresh database that applies every migration in order must not drop the column twice.
- The account's device list (`devices`, migrations 0021/0022) is anonymous: a random device id, its kind, its number and its pill colour, with first and last seen. No machine name is stored — migration 0022 drops the old `device_galleries.device_label` column that held the owner's ComputerName. Every native sign-in registers or refreshes a device; the web never does, because registration is bearer-only and the browser holds no lasting device id. A device unseen for 180 days is hidden from the list and its device row is swept by the next register call, without deleting gallery mirrors. `Forget` (`DELETE /api/devices/:id`) is the owner's explicit removal of the device and its mirrors, followed by account reconciliation in the same batch. Downgrading to Free preserves both the device list and its gallery mirrors.

- Account deletion is self-serve (`DELETE /api/account`, surfaced in the web dashboard and the app's account area) and removes only Manorama's D1 rows — galleries, sign-in methods, auth flows, the device catalogue, and the user record. Nothing at any provider is touched, and no billing state is altered; subscribers are told to cancel first.

- Refreshes and reorders are non-destructive to the source but overwrite the stored manifest — see the ordering caveat above.

## Encrypted-source cohort migration

Staging binds the same `manorama` D1 database as production (see `wrangler.toml`) — every migration command below targets the database name, never an `--env`, and there is no staging-only migration path.

Legacy MEGA galleries whose stored `source_url` still carries a `#`-fragment key are migrated by the operator, not by each owner through the two-device web flow (the cohort is small enough that a reviewed one-shot is safer):

1. Apply migrations 0013+0014: `bunx wrangler d1 migrations apply manorama --remote`.
2. Emit the rewrite: `bun scripts/migrate-encrypted-sources.ts` — reads keyed rows, scans each source locally with the client scanner, and writes `out/encrypted-migration.sql`. The SET clause contains only keyless URLs and scanned media refs, **but the file is still key-bearing**: each UPDATE's concurrency guard embeds the stored `images_json`, which carries legacy per-item `k=` secrets. Review it in place, never commit or attach it (`out/` is git-ignored), and delete it after applying.
3. Apply it: `bunx bunx wrangler d1 execute manorama --remote --file out/encrypted-migration.sql` — the trailing SELECT should report `keyed = 0` for every row. An UPDATE that matches no row means the gallery changed since the snapshot — re-run step 2 rather than forcing it.

**Concurrency ceiling.** The `images_json` snapshot guard doubles a statement's size, and D1 rejects statements over 100,000 bytes — galleries past roughly 62 items exceed it. For those, the script emits the UPDATE with only `id` + `source_url LIKE '%#%'` + `key_retired_at IS NULL` guards (idempotency is preserved; owner edits between snapshot and apply are last-writer-wins) and prints a warning per gallery. Manifests large enough that the SET clause alone exceeds the limit are skipped with an error — migrate that row through the owner's own two-device flow instead. Apply the file at a quiet moment — owners are not editing galleries mid-migration in this cohort — and if a gallery's stored manifest changes in the window regardless, re-run step 2 to regenerate, or migrate that row through the owner's own two-device flow instead.

The script refuses a schema that lacks the custody columns and skips any gallery whose scan truncates, matching the `PARTIAL_SCAN` rule on the `/migrate` endpoint. Owner devices pick up keys the usual way: the gallery's full link once per device, or the owner's sync passphrase (see "Encrypted gallery keys on the owner's devices").

## Encrypted gallery keys on the owner's devices

A MEGA, Ente or Proton gallery's key is its full share link. The server stores the keyless link only; each device keeps the full link in its own secure store (Keychain or Keystore on the phone app).

- **A device without the key shows the gallery locked.** In the phone app the tile says "Unlock" and opens an unlock sheet in the app. It no longer hands off to the browser. Only a signed-out visitor is still handed to the web page's locked panel.
- **A gallery whose key is not synced yet.** The key is on the device the gallery was added from. The phone's sheet says so, watches for the key while it is open, and asks for the passphrase as soon as the key arrives. Pasting the link is the fallback.
- **Two ways to unlock.** The gallery's full link, pasted once on that device: it must name the same album as the gallery and must open it before the app keeps it. Or the owner's sync passphrase, when the gallery's key has been synced.
- **Sync passphrase.** Key sync is the zero-knowledge key vault: each full link is encrypted on the device under an account vault key, and that key is encrypted under the passphrase. The server holds ciphertext and key-derivation parameters only (`GET/PUT /api/account/key-vault`, `GET/PUT /api/galleries/:slug/key`). Entering the passphrase once on a phone unlocks every synced gallery there. From then on that phone unlocks galleries synced later without asking, and shares the keys it holds. A read-only gallery is unlocked but never written to the vault.
- **Where the vault key rests on the phone.** In the same secure store as the gallery keys, this device only. Sign-out and account deletion erase it with them.
- **Turning sync on.** After a link unlock on a phone that has not joined sync, the app offers it once. If the account has no passphrase yet, the owner chooses one there (six characters or more). "Not now" is remembered on that device until sign-out. Settings shows a "Sync passphrase" row whenever the account has an encrypted gallery, for a device that declined or already holds every key.
- **Desktop.** The desktop apps use the same vault. Settings has the same "Sync passphrase" row: one entry shares every key that computer holds, and it then shares new ones and picks up others' without asking. An open gallery still offers it for that gallery alone. The vault key is kept in the Keychain and removed at sign-out.
- **Someone else's gallery.** A signed-in visitor unlocks it in the app with its full link. That key stays on the device and is never written to the visitor's vault.
- **A lost passphrase is replaced, never recovered.** Nothing server-side can decrypt the vault. On a device that holds the gallery keys, open Settings, then Sync passphrase (on the desktop, "Change…", or "Turn on…" and then "Forgot your passphrase?"), and choose a new one. That device creates a new vault in place of the old one and shares the keys it holds again. The old passphrase stops working everywhere, and every other device asks for the new one before it syncs again; galleries already unlocked there stay unlocked. A key that only another device holds is shared again when that device enters the new passphrase. A device that holds no gallery keys cannot start a reset and says so. Each gallery's own full link still unlocks it.
- **A device left on an old passphrase never writes under it.** The stored vault key carries the vault's `updatedAt`. Before sharing, the device compares it with the server's and drops the key if the vault was replaced.

## MEGA CDN allowlist

Client-side MEGA fetches only ever talk to two fixed endpoints plus the download-host family `*.userstorage.mega.co.nz` (https only), enforced by `assertMegaCdnUrl` in `app/lib/mega-client.ts`. The `g` download URL and the `p` file-attribute URL in API responses are checked against the allowlist before any fetch, and redirects are followed manually: each hop must stay inside the family or the request is refused (browsers hide redirect targets entirely and fail closed). Nothing else in the path trusts a server-chosen URL.

The family is not frozen upstream — MEGA has renumbered CDN hosts before and could add a domain. Review cadence: when a viewer reports encrypted galleries suddenly refusing media with `not an allowed download host`, or on any MEGA client-upstream change, capture the failing `g`/`p` value from the network panel (it is in the API response, never persisted) and check the hostname. If it is a new MEGA-owned download domain, extend `MEGA_CDN_HOST` handling in `mega-client.ts` and update the `CDN host allowlist` tests; if it is not MEGA-owned, treat it as a possible response-integrity incident, not a config gap.

## Video slides

- **Playback model:** ambient muted loop, and only that. A video starts playing, muted, when it becomes the active slide; leaving the slide pauses it and rewinds to zero, so returning shows the poster again. There is no seek bar, no per-item playback mode, and no speed or fullscreen control in v1.

- **Sound** is off on arrival, always. The megaphone control unmutes, and that choice is viewer-level: every video activated afterwards starts audible until the visitor mutes again or leaves. It is never persisted — a fresh visit is always silent. If a browser refuses to autoplay with sound (Safari does), playback falls back to muted rather than stopping.

- **Reduced motion:** a visitor with `prefers-reduced-motion` gets the poster and an explicit Play button. Nothing autoplays.

- **Loading:** only the active slide has a `<video>` element at all. Adjacent slides are their poster image; non-adjacent ones are not mounted. A gallery of clips therefore costs one video stream, not N.

- **Failure:** an unplayable clip shows its poster plus "Video unavailable" and the sequence keeps its layout. Report these as source-side problems — Apple's derivative URLs expire and are re-resolved per view.

- **Admin rail:** video items show their poster thumbnail with a `▶ m:ss` badge. Drag-reordering, refresh, and deletion work identically to photographs — ordering keys on the same `ref ?? filename` identity.

## Quick-add links (manorama.xyz/<share URL>)

- Pasting a supported share link onto the end of `manorama.xyz/` creates the gallery and opens it. A signed-in owner needs zero clicks; a logged-out visitor gets a branded interstitial with one Continue-with-Dropbox button, and the gallery is created automatically after sign-in.

- **MEGA and iCloud keys live in the URL fragment and never reach the server.** The page reassembles the full link in the browser and carries it through OAuth in `?next=`, so the visitor returns to the identical URL. If a support case involves a quick-add link that lost its key, the cause is almost always a link copied without its `#…` portion.

- Revisiting a link that already produced a gallery reopens that gallery (HTTP 409 with the address) instead of creating a duplicate — and does so without re-scanning the source.

- Quick-add accepts new sources regardless of plan or collection size.

## Social preview cards

- Each gallery serves its own Open Graph image at `/api/og/{owner}/{slug}`: the first frame, cover-cropped to 1200×630, with the wordmark on a translucent pill in the bottom-left. When the first item is a video, its poster is used.

- The `?i=` parameter is the first item's key. Reordering a gallery changes it, which busts the social platforms' edge cache without a manual purge — that is the supported way to refresh a stale card.

- Any failure (unknown gallery, empty gallery, unreachable source, compositor fault) redirects to the static `/og-image.png`. A crawler is never handed an error page where an image belongs.
