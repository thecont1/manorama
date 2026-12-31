#!/usr/bin/env bash
# macOS native shell build
#
# The Library bundle is built by vite (see vite.config.desktop-shell.ts) and
# copied into the app's Resources as "ViewerBundle". The app serves it over
# the manorama:// scheme, which is how the WKWebView reaches both the page
# and the user's originals.
#
# The bundle is the same one the Tauri shell ships — the app's own Library —
# with the shell's runtime shim installed in front of it.
#
# Usage: scripts/build-macos.sh [debug|release]

set -euo pipefail

cd "$(dirname "$0")/.."

CONFIG="${1:-debug}"
export CREDENTIAL_PILOT=0
if [[ "$CONFIG" == debug && "${MANORAMA_CREDENTIAL_PILOT:-0}" == 1 ]]; then
  export CREDENTIAL_PILOT=1
  MODELS="${MANORAMA_CREDENTIAL_MODELS:?Set the local P model directory}"
  (cd "$MODELS" && shasum -a 256 -c <<'SUMS'
be6d7c33f8a7b376f179e75f3f7c58ff816a9ac7bb6d37fd0a729a635f624c35  decoder_P.onnx
053441c9c9f05fc158ccba71c610d9d58fcd2c82d1912bf0ffcee988cf2f74c8  encoder_P.onnx
SUMS
  )
  bash scripts/credentials/prepare-sdk.sh
  cargo build --release --locked --manifest-path crates/durable/Cargo.toml --target-dir crates/durable/target
fi
# The Camera Roll studio is part of the shell, not an experiment: its
# sources compile unconditionally and its assets are required below.
COLLECTION_SEARCH=(native/CollectionSearch/Sources/CollectionSearch/*.swift)
DEFINES=()
case "$CONFIG" in
  # debug compiles without optimisation — the shell is thin enough that the
  # faster build is the better iteration loop; release stays -O for the
  # artifact desktop-release.yml ships.
  debug)   OPTIMISATION=-Onone ;;
  release) OPTIMISATION=-O ;;
  *) echo "usage: scripts/build-macos.sh [debug|release]" >&2; exit 2 ;;
esac
if [[ "$CREDENTIAL_PILOT" == 1 ]]; then DEFINES+=(-DCREDENTIAL_PILOT); fi
APP="macos/ManoramaMac"
# The shared event-clustering core, compiled straight into this binary.
# It is a SwiftPM package for the iOS app and for the core's own tests, but
# the shell and the engine must not be able to drift into two builds of the
# same clustering decision — and the core has no dependencies to link,
# which is what makes taking its sources here cheap rather than a packaging
# problem. Nothing is added to the bundle: these are eight Swift files.
CORE="native/EventClustering/Sources/ManoramaEventClustering"
# Test builds may override the bundle id and output directory — a suite
# that must coexist with an installed copy needs a REAL distinct
# CFBundleIdentifier, since AX probes and `tell application id` resolve
# the bundle's own id, not a launch argument.
BUILD_DIR="${MANORAMA_MACOS_BUILD_DIR:-$APP/build}"
# The bundle id matches the iOS app exactly: the macOS app shares the iOS
# app's App Store Connect record as a universal purchase, and Apple only
# vends the record's in-app purchases to the registered bundle id — a
# distinct .desktop id fetched zero products (proven by direct StoreKit
# probe) regardless of RevenueCat or metadata state.
BUNDLE_ID="${MANORAMA_MACOS_BUNDLE_ID:-in.thecontrarian.manorama}"
# The deep-link scheme is a public contract independent of the bundle id:
# the server (app/lib/desktop-auth.ts) redirects OAuth callbacks to it and
# the desktop web bundle embeds it, so it keeps its historical value even
# though the bundle id no longer carries the .desktop suffix.
URL_SCHEME="in.thecontrarian.manorama.desktop"

echo "==> building the Library bundle"
# Avoid bundling the config through a worktree's shared node_modules symlink.
bunx vite build --config vite.config.desktop-shell.ts --configLoader runner

echo "==> staging the viewer bundle into the app resources"
rm -rf "$APP/Resources/ViewerBundle"
mkdir -p "$APP/Resources/ViewerBundle"
cp -R desktop/dist/. "$APP/Resources/ViewerBundle/"

echo "==> fetching the Camera Roll studio assets"
# The studio's assets are required, pinned and fetched ahead of any use:
# a build without them is not a smaller build, it is a broken one — and
# the failure belongs here, before a long compile, not at assembly time.
scripts/fetch-camera-roll-assets.sh

echo "==> compiling the Swift app"
# The app is assembled as a plain .app bundle rather than through an Xcode
# project: the shell is a handful of Swift files and the viewer bundle is a
# copied resource, so an Xcode project would add ceremony without adding
# capability. Signing runs below from the Developer ID identity;
# notarisation is the remaining step, handled outside this script.
#
# The compiler and the SDK are resolved from one explicitly selected
# developer directory, so they can never come from different Xcodes.
# DEVELOPER_DIR is scoped to this process — the user's global xcode-select
# is left alone. A stray MACOSX_DEPLOYMENT_TARGET in the environment would
# otherwise override the -target flag, so it is cleared for reproducibility.
export DEVELOPER_DIR="${DEVELOPER_DIR:-$(xcode-select -p)}"
unset MACOSX_DEPLOYMENT_TARGET
SWIFTC="$(xcrun --sdk macosx --find swiftc)"
SDK_PATH="$(xcrun --sdk macosx --show-sdk-path)"
SDK_VERSION="$(xcrun --sdk macosx --show-sdk-version)"
SDK_MAJOR="${SDK_VERSION%%.*}"
if [ "$SDK_MAJOR" -lt 26 ]; then
  echo "FATAL: $DEVELOPER_DIR provides macOS SDK $SDK_VERSION, but the shell needs 26 or newer (Xcode 27.x)." >&2
  exit 1
fi
# sed -n '1p', not head -1: head closes the pipe early, and under
# `set -o pipefail` the writer's SIGPIPE becomes a spurious build failure.
xcodebuild -version | sed -n '1p'
"$SWIFTC" --version | sed -n '1p'
echo "macOS SDK: $SDK_VERSION ($SDK_PATH)"
# Invoking the toolchain's swiftc directly skips the /usr/bin dispatcher's
# environment setup, and without SDKROOT the linker stamps the deployment
# target into LC_BUILD_VERSION's `sdk` field — the OS would then treat the
# app as built against macOS 15 and deny it the new system appearance.
export SDKROOT="$SDK_PATH"
mkdir -p "$BUILD_DIR"

echo "==> building RevenueCat (cached unless the pin or SDK changes)"
# The billing SDK is a SwiftPM package, but this shell is a hand-assembled
# .app with no Xcode project — so a shim package in macos/Billing exists
# purely to make SwiftPM fetch and compile purchases-ios, and its output
# is linked into the swiftc invocation below as one object file plus one
# module. Rebuilt only when the pin, the package layout or the toolchain
# output is missing; `swift build` itself is incremental on top of that.
BILLING_PKG="macos/Billing"
BILLING_OUT="$BILLING_PKG/.build/release"
if [ ! -f "$BILLING_OUT/RevenueCat.o" ] || [ "$BILLING_PKG/Package.swift" -nt "$BILLING_OUT/RevenueCat.o" ]; then
  (cd "$BILLING_PKG" && swift build -c release)
fi
[ -f "$BILLING_OUT/RevenueCat.o" ] || { echo "FATAL: RevenueCat build produced no object file" >&2; exit 1; }

"$SWIFTC" \
  $OPTIMISATION \
  -sdk "$SDK_PATH" \
  -target arm64-apple-macosx15.0 \
  -framework AppKit \
  -framework SwiftUI \
  -framework WebKit \
  -framework Security \
  -framework Vision \
  -framework StoreKit \
  -I "macos/Billing/.build/release" \
  -o "$BUILD_DIR/manorama" \
  "macos/Billing/.build/release/RevenueCat.o" \
  "$APP"/*.swift "$CORE"/*.swift "${COLLECTION_SEARCH[@]}" ${DEFINES[@]+"${DEFINES[@]}"}

# The Mach-O headers are the truth about what the compiler emitted: the
# build fails if the minimum-OS version or the SDK it linked against does
# not agree with the toolchain this script resolved. The `sdk` field must
# record the real SDK — see the SDKROOT note above.
MINOS="$(vtool -show-build "$BUILD_DIR/manorama" | awk '$1 == "minos" {print $2}')"
LINKED_SDK="$(vtool -show-build "$BUILD_DIR/manorama" | awk '$1 == "sdk" {print $2}')"
echo "binary: minos $MINOS, linked sdk $LINKED_SDK"
if [ "$MINOS" != "15.0" ]; then
  echo "FATAL: the binary reports minimum macOS $MINOS, expected 15.0" >&2
  exit 1
fi
if [ "$LINKED_SDK" != "$SDK_VERSION" ]; then
  echo "FATAL: the binary was linked against macOS SDK $LINKED_SDK, expected $SDK_VERSION" >&2
  exit 1
fi

echo "==> assembling the .app bundle"
APP_BUNDLE="$BUILD_DIR/manorama.app"
rm -rf "$APP_BUNDLE"
mkdir -p "$APP_BUNDLE/Contents/MacOS" "$APP_BUNDLE/Contents/Resources"
cp "$BUILD_DIR/manorama" "$APP_BUNDLE/Contents/MacOS/manorama"
cp -R "$APP/Resources/ViewerBundle" "$APP_BUNDLE/Contents/Resources/ViewerBundle"
CACHE="${MANORAMA_C1_CACHE:-$HOME/.cache/manorama-c1}"
RES="$APP_BUNDLE/Contents/Resources"
[[ "$(shasum -a 256 "$CACHE/overture-a.bin" | cut -d' ' -f1)" == fdb53951ae3a8d5d4772cf6832b2fc0646eecf56d15fe980cc1bbd78236d6438 ]]
[[ "$(shasum -a 256 "$CACHE/encoder.mlpackage/Manifest.json" | cut -d' ' -f1)" == 1f458a493d3f57c6cc62998e73371d706b2865876be66da1c4883e523c8b8da1 ]]
[[ "$(shasum -a 256 "$CACHE/encoder.mlpackage/Data/com.apple.CoreML/model.mlmodel" | cut -d' ' -f1)" == dee687641a6af29b3ec5ed562dc19286bde4b6e4bf9724fb9dc78355b27af2a3 ]]
[[ "$(shasum -a 256 "$CACHE/encoder.mlpackage/Data/com.apple.CoreML/weights/weight.bin" | cut -d' ' -f1)" == 8e79f262355bdfa4e5ee7f7f09f82b2c6fb8a94d82e616fb222e7389c9595337 ]]
gzip -dc "$CACHE/overture-a.bin" > "$RES/divisions.mp02"
[[ "$(shasum -a 256 "$RES/divisions.mp02" | cut -d' ' -f1)" == ac932443f7c7e76e17dc99d2ca07347147d249e7fbfea4a09cbc998ef7d5473b ]]
xcrun coremlcompiler compile "$CACHE/encoder.mlpackage" "$RES"
[[ -d "$RES/encoder.mlmodelc" ]] || { echo "FATAL: CoreML compilation produced no encoder.mlmodelc" >&2; exit 1; }
mkdir -p "$RES/RollLabLicenses"
cp scripts/collections/licenses/*.txt "$RES/RollLabLicenses/"
# The bundle is not the shell without the studio: fail noisily rather than
# ship a Camera Roll that silently cannot search.
for required in encoder.mlmodelc divisions.mp02; do
  [[ -e "$RES/$required" ]] || { echo "FATAL: the bundle is missing $required" >&2; exit 1; }
done
[[ -d "$RES/RollLabLicenses" ]] || { echo "FATAL: the bundle is missing RollLabLicenses" >&2; exit 1; }
ls "$RES/RollLabLicenses/"*.txt >/dev/null 2>&1 || { echo "FATAL: RollLabLicenses holds no licence texts" >&2; exit 1; }
# The presence check watches the studio's engine identifier rather than the
# roll_lab command string: Swift strings are length-delimited, so the linker
# lawfully merges the command's bytes into the prefix of
# roll_lab_retire_import and an anchored match fails on a healthy binary.
# Substring search survives merging — the bytes either exist contiguously or
# the feature is genuinely absent. grep without -q, output discarded: -q
# exits on the first match, and under `set -o pipefail` the writer's SIGPIPE
# becomes a spurious failure.
strings "$APP_BUNDLE/Contents/MacOS/manorama" | grep -F 'dino-s14+vision2' >/dev/null \
  || { echo "FATAL: the binary does not contain the Camera Roll studio" >&2; exit 1; }
# RevenueCat's resource bundle (the privacy manifest and any lookup tables
# the SDK resolves through Bundle.module). Static linking still compiles the
# SPM-generated accessor into the object, and it searches the main bundle's
# Resources — shipping it here keeps that accessor truthful.
if [ -d "macos/Billing/.build/release/RevenueCat_RevenueCat.bundle" ]; then
  cp -R "macos/Billing/.build/release/RevenueCat_RevenueCat.bundle" "$APP_BUNDLE/Contents/Resources/RevenueCat_RevenueCat.bundle"
fi
if [ -f "src-tauri/icons/icon.icns" ]; then
  cp "src-tauri/icons/icon.icns" "$APP_BUNDLE/Contents/Resources/icon.icns"
fi

# The release version lives in the Tauri config; hardcoding it here let the
# macOS artifact ship as 0.5.2 inside the v0.6.0 release.
APP_VERSION="$(python3 -c "import json; print(json.load(open('src-tauri/tauri.conf.json'))['version'])")"
[[ -n "$APP_VERSION" ]] || { echo "FATAL: could not read the release version from src-tauri/tauri.conf.json" >&2; exit 1; }

cat > "$APP_BUNDLE/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>manorama</string>
  <key>CFBundleDisplayName</key><string>manorama</string>
  <key>CFBundleExecutable</key><string>manorama</string>
  <key>CFBundleIdentifier</key><string>$BUNDLE_ID</string>
  <key>CFBundleIconFile</key><string>icon.icns</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>$APP_VERSION</string>
  <key>CFBundleVersion</key><string>$APP_VERSION</string>
  <key>LSMinimumSystemVersion</key><string>15.0</string>
  <key>LSApplicationCategoryType</key><string>public.app-category.photography</string>
  <!-- Mass-market exemption (5D992): the app encrypts user data at rest but
       qualifies for the standard exemption, so no per-submission export
       docs. The annual self-classification report is a separate obligation
       tracked in docs/owner-setup-runbook.md. -->
  <key>ITSAppUsesNonExemptEncryption</key><false/>
  <key>NSHighResolutionCapable</key><true/>
  <key>CFBundleURLTypes</key>
  <array>
    <dict>
      <key>CFBundleURLName</key><string>$URL_SCHEME</string>
      <key>CFBundleURLSchemes</key>
      <array>
        <string>$URL_SCHEME</string>
      </array>
    </dict>
  </array>
  <key>CFBundleDocumentTypes</key>
  <array>
    <dict>
      <key>CFBundleTypeName</key><string>Folder</string>
      <key>CFBundleTypeRole</key><string>Viewer</string>
      <key>LSHandlerRank</key><string>Alternate</string>
      <key>LSItemContentTypes</key><string>public.folder</string>
    </dict>
  </array>
  <key>NSAppTransportSecurity</key>
  <dict>
    <!-- MEGA's CDN estate is mixed: attribute/preview edges (gfs*.userstorage)
         still serve TLS ≤1.2 with non-PFS ciphers, which default ATS rejects
         with -1200 before any bytes move. Scope the exception to exactly the
         host family that needs it; the modern edges and g.api are unaffected. -->
    <key>NSExceptionDomains</key>
    <dict>
      <key>userstorage.mega.co.nz</key>
      <dict>
        <key>NSIncludesSubdomains</key><true/>
        <key>NSExceptionRequiresForwardSecrecy</key><false/>
        <key>NSExceptionMinimumTLSVersion</key><string>TLSv1.2</string>
      </dict>
    </dict>
  </dict>
</dict>
</plist>
PLIST

# The plist and the binary must agree on the floor — a bundle whose plist
# promises macOS 15 while the Mach-O was compiled for something else is a
# broken artifact either way.
PLIST_MIN="$(/usr/libexec/PlistBuddy -c 'Print LSMinimumSystemVersion' "$APP_BUNDLE/Contents/Info.plist")"
if [ "$PLIST_MIN" != "$MINOS" ]; then
  echo "FATAL: LSMinimumSystemVersion $PLIST_MIN disagrees with the binary's $MINOS" >&2
  exit 1
fi

echo "==> signing the app bundle"
# A linker-signed ad-hoc binary has no stable identity and carries no
# entitlements: any item a differently-signed build left in the file-based
# login keychain keeps an ACL bound to that signature — macOS prompts for
# the keychain password once per item on first read. A stable Developer ID
# signature keeps its own identity across rebuilds, so items it owns stay
# silent; the bridge migrates foreign-signature items on first touch.
IDENTITY="${MACOS_SIGN_IDENTITY:-Developer ID Application: Mahesh Shantaram (373K7W3LKU)}"
if [[ "$CREDENTIAL_PILOT" == 1 ]]; then
  HELPER="$APP_BUNDLE/Contents/MacOS/manorama-credentials"
  cp crates/durable/target/release/manorama-credentials "$HELPER"
  mkdir -p "$APP_BUNDLE/Contents/Resources/CredentialModels"
  cp "$MODELS"/{decoder,encoder}_P.onnx "$APP_BUNDLE/Contents/Resources/CredentialModels/"
  codesign --force --sign "$IDENTITY" --options runtime --timestamp \
    --entitlements "$APP/CredentialHelper.entitlements" "$HELPER"
fi
# App Store builds sign with ManoramaMac-AppStore.entitlements, which adds the
# application/team identifiers the distribution signature requires. Direct
# (Developer ID) builds given a profile sign with the set it authorises; a
# local build without one keeps the leaner set and has no secure storage.
if [ -n "${MANORAMA_MACOS_PROFILE:-}" ]; then
  DEFAULT_ENTITLEMENTS="$APP/ManoramaMac-DeveloperID.entitlements"
else
  DEFAULT_ENTITLEMENTS="$APP/ManoramaMac.entitlements"
fi
ENTITLEMENTS="${MANORAMA_MACOS_ENTITLEMENTS:-$DEFAULT_ENTITLEMENTS}"
# Note: keychain-access-groups belongs only in the files signed alongside a
# profile. It is a restricted entitlement — on a sandboxed Developer ID build with no
# provisioning profile, AMFI cannot validate it and the kernel kills the
# process at exec ("restricted entitlements, code signature validation
# failed"). Shared custody reaches direct builds only when BOTH pieces ship
# together: an embedded Developer ID profile carrying the group AND an
# entitlements file that declares it — the profile alone changes nothing.
# The offline Library's launch check asks the shared group and nothing else,
# so an app without it opens on "Secure storage is unavailable": every
# release build must carry both.
# com.apple.developer.applesignin is restricted the same way: it lives in
# ManoramaMac-DevProfiled.entitlements, which a local build may only use
# together with MANORAMA_MACOS_PROFILE below.
#
# MANORAMA_MACOS_PROFILE embeds a provisioning profile at the location AMFI
# reads it from, so restricted entitlements declared in the entitlements
# file can be validated. The pair for local native-Sign-in-with-Apple
# testing is the manorama-mac-development-desktop profile (regenerate via
# the App Store Connect API when it expires) and the dev signing identity:
#   MANORAMA_MACOS_PROFILE=macos/ManoramaMac/build/manorama-dev.provisionprofile \
#   MANORAMA_MACOS_ENTITLEMENTS=macos/ManoramaMac/ManoramaMac-DevProfiled.entitlements \
#   MACOS_SIGN_IDENTITY="Apple Development: Mahesh Shantaram (TRF3R33X88)" \
#   scripts/build-macos.sh debug
if [ -n "${MANORAMA_MACOS_PROFILE:-}" ]; then
  cp "$MANORAMA_MACOS_PROFILE" "$APP_BUNDLE/Contents/embedded.provisionprofile"
  echo "    embedded provisioning profile: $MANORAMA_MACOS_PROFILE"
fi
codesign --force --sign "$IDENTITY" --options runtime --timestamp \
  --entitlements "$ENTITLEMENTS" "$APP_BUNDLE"

# 0.8.0 shipped without the shared group and opened on "Secure storage is
# unavailable". A release that asks for it must prove the signed app has it.
if [ "${MANORAMA_MACOS_REQUIRE_SECURE_STORAGE:-}" = "1" ]; then
  codesign --verify --strict "$APP_BUNDLE"
  SIGNED_ENTITLEMENTS="$(codesign -d --entitlements - --xml "$APP_BUNDLE" 2>/dev/null)"
  if [ ! -f "$APP_BUNDLE/Contents/embedded.provisionprofile" ] ||
     [[ "$SIGNED_ENTITLEMENTS" != *"373K7W3LKU.manorama.shared"* ]]; then
    echo "FATAL: the signed app has no secure storage: it needs an embedded profile and the shared keychain group" >&2
    exit 1
  fi
  CERT_DIR="$(mktemp -d)"
  codesign -d --extract-certificates="$CERT_DIR/cert" "$APP_BUNDLE" 2>/dev/null
  security cms -D -i "$APP_BUNDLE/Contents/embedded.provisionprofile" |
    python3 scripts/check-macos-profile.py "$BUNDLE_ID" "$CERT_DIR/cert0"
  rm -rf "$CERT_DIR"
  echo "    secure storage: profile verified, shared keychain group signed"
fi

echo "==> done: $APP_BUNDLE"
echo "    run: open '$APP_BUNDLE'"
