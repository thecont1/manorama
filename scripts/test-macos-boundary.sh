#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SCRATCH="$(mktemp -d "${TMPDIR:-/tmp}/manorama-macos-boundary.XXXXXX")"
trap 'rm -rf "$SCRATCH"' EXIT
export DEVELOPER_DIR="${DEVELOPER_DIR:-$(xcode-select -p)}"
export CLANG_MODULE_CACHE_PATH="$SCRATCH/modules"
# Keep fixture files inside this run's scratch even when a check exits early.
export TMPDIR="$SCRATCH/"
mkdir -p "$CLANG_MODULE_CACHE_PATH"

# The bridge references the shell's Billing type, so the RevenueCat module
# must be visible here exactly as it is in the app build — same shim
# package, same cached object. The compile below links it in rather than
# dropping coverage of the commands the bridge now answers.
BILLING_OUT="$ROOT/macos/Billing/.build/release"
if [ ! -f "$BILLING_OUT/RevenueCat.o" ]; then
  (cd "$ROOT/macos/Billing" && swift build -c release)
fi

APP="$ROOT/macos/ManoramaMac"
CORE="$ROOT/native/EventClustering/Sources/ManoramaEventClustering"
SWIFTC="$(xcrun --sdk macosx --find swiftc)"
SDK_PATH="$(xcrun --sdk macosx --show-sdk-path)"

SWIFT_SOURCES=(
  "$APP"/{LocalGallery,FolderStore,LocalSchemeHandler,Trace,OAuthLoopback,AppleSignIn,NativeBridge,InvokeReply,FolderDumpScanner,RawDumpEvents,Billing,RollLab,RollPlaces}.swift
  "$CORE"/*.swift
  "$ROOT"/native/CollectionSearch/Sources/CollectionSearch/*.swift
)

for suite in BoundaryTests ManoramaMacTests; do
  if [[ "$suite" == ManoramaMacTests ]]; then
    SWIFT_SOURCES+=("$APP"/{AppModel,ViewerWebView}.swift)
  fi
  "$SWIFTC" -O \
    -sdk "$SDK_PATH" \
    -module-cache-path "$CLANG_MODULE_CACHE_PATH" \
    -I "$BILLING_OUT" \
    "${SWIFT_SOURCES[@]}" \
    "$ROOT/macos/$suite"/*.swift \
    "$BILLING_OUT/RevenueCat.o" \
    -framework AppKit \
    -framework WebKit \
    -framework Security \
    -framework Vision \
    -framework CoreServices \
    -framework StoreKit \
    -o "$SCRATCH/$suite"

  "$SCRATCH/$suite"
  if [[ "$suite" == BoundaryTests ]]; then
    "$SCRATCH/$suite" --config "$SCRATCH/config" --offline --forward-auth --offline-policy-probe
  fi
done

# Slice 6's budget is part of the normal macOS boundary lane, not a silent
# opt-in. It is a separate invocation of the same optimized binary and the
# same production sources, so the other suites' WebKit/process allocations
# cannot contaminate the kernel-reported peak RSS.
printf '\n== macOS event index 50,000-item performance ==\n'
"$SCRATCH/BoundaryTests" --event-index-performance-50k

printf '\n== credential lifecycle ==\n'
bash "$ROOT/scripts/test-credential-lifecycle.sh"

# The credential pilot parses untrusted bytes; it must never merge broken.
# Compile-only: running the harness needs the helper binary and the ONNX
# models, neither of which exists in CI. This is the exact compile unit the
# harness documentation specifies — pilot flag included, because code that
# does not compile behind its flag is code that does not exist.
printf '\n== credential pilot compile check ==\n'
"$SWIFTC" -O \
  -DCREDENTIAL_PILOT \
  -sdk "$SDK_PATH" \
  -module-cache-path "$CLANG_MODULE_CACHE_PATH" \
  "$APP"/Credential*.swift \
  "$ROOT"/scripts/credentials/ShellChecks.swift \
  -framework AppKit \
  -framework SwiftUI \
  -o "$SCRATCH/CredentialShellChecks"

# The harness check compiles the credential files in isolation — but the
# pilot flag also gates the bridge dispatch in NativeBridge and the menu
# command in ManoramaMacApp, and code behind a flag nobody compiles is
# code that does not exist. Typecheck the whole app — every file in
# ManoramaMac plus its package sources — with the flag on: pilot-gated
# call sites and their targets typecheck together, or not at all.
# (Typecheck, not a link — the app entry and the harness entry cannot
# share a binary, and the suites above already prove the unflagged link.)
printf '\n== credential pilot app-source typecheck ==\n'
"$SWIFTC" -typecheck -O \
  -DCREDENTIAL_PILOT \
  -sdk "$SDK_PATH" \
  -module-cache-path "$CLANG_MODULE_CACHE_PATH" \
  -I "$BILLING_OUT" \
  "$APP"/*.swift \
  "$CORE"/*.swift \
  "$ROOT"/native/CollectionSearch/Sources/CollectionSearch/*.swift \
  -framework AppKit \
  -framework WebKit \
  -framework Security \
  -framework Vision \
  -framework CoreServices \
  -framework StoreKit
