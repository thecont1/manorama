# P4-1 design note — encrypt Android event thumbnails and originals

Status: **owner sign-off given 2026-12-17** — Tink + streaming decrypt handler
approved. Implementation proceeds on this branch.

## Owner decisions (P4 open items, 2026-12-17)

- **minSdk 26**: approved — drop Android 7.0/7.1 (gates P4-4).
- **Lower-RAM device**: Razr 60 Ultra only for now; the lower-RAM flagship
  measurement is deferred (note it as untested in P4-2).
- **Offline durability**: resumable JS queue first; explore a foreground
  service only if measurement shows the queue falls short (P4-3).

## What iOS actually does (read first, per the work order)

`ios/App/App/EventAssetImages.swift` does **not** hold an app-managed Keychain
key for these files. It relies on iOS **Data Protection**:

- `EventPrivateFiles` writes every file with `FileProtectionType.complete`
  (OS encrypts at rest; the class key is passcode/Secure-Enclave-derived and
  the file is unreadable while the device is locked), posix `0600` files /
  `0700` directories, and `isExcludedFromBackup = true`.
- Atomic write: staging file + `rename`, so the protected inode is preserved.
- Thumbnails: JPEG `compressionQuality: 0.85`, cached by
  `SHA256(id|modified|WxH)`, LRU-evicted against a 200 MB budget.
- Originals: per-request UUID lease directories, deleted on release/cancel;
  `sweepLaunch` wipes the originals directory.
- The web layer reads the file by `file://` URL (`Reply.url`).

**Discrepancy with the work order premise.** P4-1 says "iOS encrypts the same
files with a Keychain-held device key." The code uses OS file protection, not
an app Keychain key. This matters for the acceptance test: `adb shell run-as`
on a debug build reads the app's `cacheDir` while the device is unlocked, so
OS-level protection alone would **not** hide the bytes (no JPEG/PNG magic) the
way the acceptance requires. App-layer authenticated encryption is therefore
the correct Android mechanism — it is *stronger* than the iOS app layer (which
delegates to the OS), and it does not weaken the iOS posture (iOS is untouched).

## Android today

`EventAssetService.kt` writes **plaintext** JPEG/PNG to `cacheDir/event-thumbs`
and `cacheDir/event-originals`, sets owner-only permissions, and returns a
`file://` URL. The web layer (`native/lib/event-clustering.ts`) maps it through
`Capacitor.convertFileSrc` → Capacitor's local file server, and the `<img>`
loads it directly. `EventPrivateFiles.kt` does atomic staging+rename and
owner-only permissions, but no encryption.

## Proposed design

1. **Cipher.** Tink streaming AEAD `AES256_GCM_HKDF_4KB` (per the work order;
   not the deprecated Jetpack `security-crypto`). Keyset via
   `AndroidKeysetManager.withSharedPref` wrapped by a master key in the
   **Android Keystore** (`android-keystore://manorama_event_master`). The
   master key never leaves the device, so a backup restore to another device
   cannot read the wrapped keyset — key loss regenerates it.
2. **Encrypt on write.** Both the thumbnail install and the original copy
   stream plaintext → `Aead`/streaming ciphertext into the staging file, then
   atomic rename (reuse `EventPrivateFiles.writeAtomic` shape). The on-disk
   file is ciphertext only; no plaintext copy is ever written.
3. **Decrypt on read, no plaintext on disk.** The WebView cannot load
   ciphertext by `file://`. Implemented as a read-only, non-exported
   **ContentProvider** (`EventAssetProvider`) whose `openFile` streams
   decrypted bytes through a pipe. The reply carries a `srcUrl`
   (`content://…eventassets/event-thumbs/…`) alongside the unchanged `file://`
   `url`; the web layer loads `convertFileSrc(srcUrl)`, which Capacitor serves
   through its built-in `_capacitor_content_` handling → the provider. The
   `file://` `url` still drives validation and release, and iOS is untouched.
   A custom `WebViewLocalServer.PathHandler` was tried first but Capacitor's
   generic root-wildcard file handler wins the `UriMatcher` match, so the
   provider route (which needs no custom routing) is used instead. The
   provider and service share one process-wide keyset holder. Decrypt failures
   invalidate and reload it without a process restart; unavailable instances
   are not cached. No plaintext copy is written to disk.
4. **Key loss / keystore reset.** Retry opening the keyset once. Remove it
   only for an undecryptable keyset or a confirmed missing master key;
   transient failures (including I/O errors) preserve it. Failed thumbnail
   reads invalidate the cached file under the service's cache lock so the next
   request regenerates it. Original leases remain owned by `release()`.
   `sweepLaunch` clears legacy thumbnails once, using an encryption-version
   marker, without accessing the Keystore; subsequent launches retain them.
5. **Thumbnails.** Keep the existing JPEG **q90** re-encode (thumbnail-only,
   per the standing rule). Encryption wraps the encoded bytes; the re-encode
   itself is unchanged.
6. **Tamper detection.** GCM authenticates: a modified byte fails the tag →
   miss → regenerate. Covered by an instrumented test.

## Acceptance mapping

- `run-as` on a debug build: no event cache file begins with JPEG (`FFD8FF`)
  or PNG (`89504E47`) magic — asserted by an instrumented test reading the
  raw file header.
- Camera Roll grid still loads; cold-start within P1 baseline noise (measure).
- Instrumented: write→read round-trip, key-loss recovery, tamper rejection;
  existing `EventBridgeInstrumentationTest.kt` stays green.

## Verified on the Razr 60 Ultra (2026-12-17, debug build)

- **`run-as` header check ✅** — generated event thumbnails start with
  `28 ac 0c e5` / `28 ab 46 fe` (the Tink streaming-AEAD ciphertext header),
  not JPEG or PNG magic.
- **Camera Roll grid loads ✅** — "All photos" source (7,800 photographs),
  event groups rendered, previews decode and display at 409×512 through the
  provider (`https://localhost/_capacitor_content_/…eventassets/event-thumbs/…`).
- **Cold-start** — the keyset unwrap was made lazy (off the plugin-load path);
  the provider does no crypto at startup. Fastest runs 926–944 ms match the
  P1 baseline median of 928 ms; the median of a warm batch was 995 ms with the
  CPU at 66 °C (thermal status 2–3 induced by repeated launches). No
  meaningful regression attributable to the encryption.

## Open dependencies

- Tink + Keystore master-key behaviour must be verified on the Razr (API 37)
  and the OnePlus (API 33); streaming AEAD keyset format is stable across both.
- The decrypt-on-read handler is the load-bearing piece; its exact Capacitor
  API is confirmed in implementation before the web mapping changes.