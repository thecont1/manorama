# P4-1 design note — encrypt Android event thumbnails and originals

Status: **design for owner review, before any code.** Branch `feat/android-event-encryption`.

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
   `AndroidKeysetManager` with a master key in the **Android Keystore**
   (`KeyGenParameterSpec`, AES/GCM, no user-auth requirement so background
   reads work). The keyset lives in `noBackupFilesDir` (excluded from backup);
   the master key never leaves the Keystore.
2. **Encrypt on write.** Both the thumbnail install and the original copy
   stream plaintext → `Aead`/streaming ciphertext into the staging file, then
   atomic rename (reuse `EventPrivateFiles.writeAtomic` shape). The on-disk
   file is ciphertext only; no plaintext copy is ever written.
3. **Decrypt on read, no plaintext on disk.** The WebView cannot load
   ciphertext by `file://`. Register a Capacitor local-server **path handler**
   (a `WebViewLocalServer.PathHandler`) that maps a custom URL to a streaming
   decrypted `WebResourceResponse`. `convertFileSrc`/the web mapping produces
   that URL; the handler decrypts on the fly into the response stream. If the
   Capacitor handler API proves unavailable on the pinned version, fall back
   to a plugin call returning decrypted bytes as a blob URL (plaintext in
   WebView memory only, never on disk) — preferred only for thumbnails, since
   originals can be tens of MB (P4-2 memory pressure).
4. **Key loss / keystore reset.** Treat the cache as disposable: a decrypt
   failure (key gone, GCM tag mismatch, tamper) is a cache **miss** — delete
   the file and regenerate silently, never crash. `sweepLaunch` already wipes
   originals; extend it to drop unreadable thumbs.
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

## Open dependencies

- Tink + Keystore master-key behaviour must be verified on the Razr (API 37)
  and the OnePlus (API 33); streaming AEAD keyset format is stable across both.
- The decrypt-on-read handler is the load-bearing piece; its exact Capacitor
  API is confirmed in implementation before the web mapping changes.