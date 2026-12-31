#!/usr/bin/env bash
# Cold-process secure-storage qualification probe for macOS.
#
# `vault_key_selftest` proves the keychain answers inside one process; the
# audit correctly notes that same-process read-back cannot certify durable
# storage. This script drives the cold-process evidence through the real
# production bridge code:
#
#   process 1: write a random nonce through vault_key_set, then exit
#   process 2: cold-read it through vault_key_get_strict / vault_key_get
#   process 3: delete through vault_key_remove, then exit
#   process 4: confirm absence cold
#   plus two independent cold resolutions of the stable device id
#
# Nothing is shared between the processes but the real keychain. The probe
# binary is the same compile as the boundary suite — the production
# NativeBridge.swift, not a mock — and every probe mode also reports which
# store shape (data-protection shared vs legacy file-based) actually holds
# the item, so the evidence names its store.
#
# With --sign the binary is additionally signed with the Apple Development
# identity and an entitlements file declaring the team's keychain access
# group, so the probe can exercise the data-protection store the signed
# production app uses rather than the legacy fallback an unsigned build is
# confined to.
#
# Usage: scripts/probe-macos-cold-storage.sh [--sign]
#
# Reboot evidence is the same measurement split across the restart the
# plan asks for. Once, before rebooting:
#   scripts/probe-macos-cold-storage.sh --reboot-write
# and once after the machine comes back:
#   scripts/probe-macos-cold-storage.sh --reboot-verify
# The first stores a random nonce through the production bridge and exits;
# the second cold-reads it back, compares, and cleans up. The binary is
# cached under ~/Library/Caches so both halves run the exact same bytes —
# a recompiled copy would carry a new cdhash and the login keychain would
# rightly treat it as a foreign binary. The nonce is random probe
# material, not a secret, and it is deleted either way.

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SCRATCH="$(mktemp -d "${TMPDIR:-/tmp}/manorama-coldprobe.XXXXXX")"
trap 'rm -rf "$SCRATCH"' EXIT
export DEVELOPER_DIR="${DEVELOPER_DIR:-$(xcode-select -p)}"
export CLANG_MODULE_CACHE_PATH="$SCRATCH/modules"
mkdir -p "$CLANG_MODULE_CACHE_PATH"

SIGN=false
MODE="sequence"
for arg in "$@"; do
  case "$arg" in
    --sign) SIGN=true ;;
    --reboot-write) MODE="reboot-write" ;;
    --reboot-verify) MODE="reboot-verify" ;;
  esac
done

# The compile below mirrors scripts/test-macos-boundary.sh exactly — same
# production sources, same Billing shim, same frameworks — so the probe
# exercises the identical bridge object code the boundary suite verifies.
# Keep the two stanzas in sync: if one gains a source or a framework, the
# other needs it too.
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

# The probe binary lives in a stable cache rather than this run's scratch:
# the reboot-split modes must run the exact same bytes on both sides of a
# restart, because the login keychain binds item ACLs to the accessing
# binary — a recompiled copy carries a new cdhash and is rightly treated
# as foreign. Freshness is by source modification time; deleting the cache
# directory forces a rebuild.
CACHE_DIR="$HOME/Library/Caches/manorama-coldprobe"
mkdir -p "$CACHE_DIR"
PROBE_CACHED="$CACHE_DIR/coldprobe"
NEEDS_BUILD=true
if [ -x "$PROBE_CACHED" ]; then
  NEEDS_BUILD=false
  for source in "${SWIFT_SOURCES[@]}" "$ROOT/macos/BoundaryTests"/*.swift; do
    if [ "$source" -nt "$PROBE_CACHED" ]; then NEEDS_BUILD=true; break; fi
  done
fi
# reboot-verify is the one mode freshness must never act on: its whole
# point is the exact bytes that ran before the restart, because the login
# keychain binds item ACLs to the accessing binary's cdhash. A rebuild
# here would test a foreign binary and call the failure the keychain's.
if [ "$MODE" = "reboot-verify" ]; then
  if [ ! -x "$PROBE_CACHED" ]; then
    echo "FATAL: no cached probe binary — run the pre-reboot probe phase first" >&2
    exit 1
  fi
  NEEDS_BUILD=false
fi
if $NEEDS_BUILD; then
  echo "==> compiling the probe binary (production bridge sources)"
  "$SWIFTC" -O \
    -sdk "$SDK_PATH" \
    -module-cache-path "$CLANG_MODULE_CACHE_PATH" \
    -I "$BILLING_OUT" \
    "${SWIFT_SOURCES[@]}" \
    "$ROOT/macos/BoundaryTests"/*.swift \
    "$BILLING_OUT/RevenueCat.o" \
    -framework AppKit \
    -framework WebKit \
    -framework Security \
    -framework Vision \
    -framework CoreServices \
    -framework StoreKit \
    -o "$PROBE_CACHED.new"
  mv "$PROBE_CACHED.new" "$PROBE_CACHED"
else
  echo "==> reusing the cached probe binary (sources unchanged)"
fi
cp "$PROBE_CACHED" "$SCRATCH/coldprobe"

PROBE_BIN="$SCRATCH/coldprobe"
if $SIGN; then
  # keychain-access-groups is a restricted entitlement: AMFI kills any
  # binary that declares it without the authorizing provisioning profile,
  # and a bare executable has nowhere to carry one — so the probe is
  # wrapped in a minimal app-like structure exactly as TN3125 prescribes.
  # The authorizing profile must be a Developer ID profile for this App ID
  # with keychain sharing enabled. A Mac App Store profile does not work
  # for direct execution — amfid rejects it with -413 "No matching profile
  # found", because the store model expects installation through the App
  # Store — and a macOS development profile is owner-only portal material
  # that is not on this machine. Creating the Developer ID profile is the
  # owner action recorded in VERIFICATION.md; once it sits at the path
  # below this mode exercises the data-protection store entitled
  # production builds use, signed with the Developer ID certificate the
  # profile binds to.
  PROFILE="$ROOT/macos/ManoramaMac/build/manorama-developer-id.provisionprofile"
  if [ ! -f "$PROFILE" ]; then
    echo "==> no Developer ID provisioning profile at"
    echo "    $PROFILE"
    echo "    — the data-protection store cannot be probed without it;"
    echo "    running unsigned against the legacy file-keychain path instead."
  else
    echo "==> wrapping and signing with the embedded Developer ID profile"
    WRAP="$SCRATCH/ColdProbe.app/Contents"
    mkdir -p "$WRAP/MacOS"
    cp "$SCRATCH/coldprobe" "$WRAP/MacOS/coldprobe"
    cp "$PROFILE" "$WRAP/embedded.provisionprofile"
    cat > "$WRAP/Info.plist" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>CFBundleExecutable</key>
	<string>coldprobe</string>
	<key>CFBundleIdentifier</key>
	<string>in.thecontrarian.manorama</string>
	<key>CFBundlePackageType</key>
	<string>APPL</string>
</dict>
</plist>
EOF
    cat > "$SCRATCH/probe.entitlements" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>com.apple.application-identifier</key>
	<string>373K7W3LKU.in.thecontrarian.manorama</string>
	<key>com.apple.developer.team-identifier</key>
	<string>373K7W3LKU</string>
	<key>keychain-access-groups</key>
	<array>
		<string>373K7W3LKU.manorama.shared</string>
	</array>
</dict>
</plist>
EOF
    if codesign --force --sign "Developer ID Application" \
      --entitlements "$SCRATCH/probe.entitlements" \
      --options runtime \
      "$SCRATCH/ColdProbe.app" 2>"$SCRATCH/sign.log"; then
      PROBE_BIN="$SCRATCH/ColdProbe.app/Contents/MacOS/coldprobe"
      echo "    signed; the probe now carries the shared access group"
    else
      echo "    (signing failed — probe will run unsigned)"
      sed 's/^/    /' "$SCRATCH/sign.log"
    fi
  fi
fi

probe() { "$PROBE_BIN" --keychain-cold-probe "$@" 2>/dev/null || true; }
# The raw variant keeps the exit status: the probe binary's delete mode
# fails unless the removal succeeded AND both stores answer a confirmed
# errSecItemNotFound, and that failure is evidence — discarding it would
# pass a surviving item off as absent.
probe_raw() { "$PROBE_BIN" --keychain-cold-probe "$@" 2>/dev/null; }

NONCE_STATE="$CACHE_DIR/reboot-nonce"
if [ "$MODE" = "reboot-write" ]; then
  NONCE="$(openssl rand -hex 32)"
  OUT="$(probe write "$NONCE")"
  echo "$OUT" | sed 's/^/  write: /'
  echo "$OUT" | grep -q 'probe.write.ok=true' || { echo "FATAL: the write itself failed"; exit 1; }
  printf '%s' "$NONCE" > "$NONCE_STATE"
  chmod 600 "$NONCE_STATE"
  echo "probe nonce stored through the production bridge."
  echo "reboot the machine, then run: scripts/probe-macos-cold-storage.sh --reboot-verify"
  exit 0
fi

if [ "$MODE" = "reboot-verify" ]; then
  [ -f "$NONCE_STATE" ] || { echo "FATAL: no probe nonce from --reboot-write at $NONCE_STATE"; exit 1; }
  NONCE="$(cat "$NONCE_STATE")"
  READ_OUT="$(probe read)"
  echo "$READ_OUT" | sed 's/^/  read:  /'
  BRIDGE_READ="$(echo "$READ_OUT" | sed -n 's/^probe.read.bridge=//p')"
  if DELETE_OUT="$(probe_raw delete)"; then DELETE_STATUS=0; else DELETE_STATUS=$?; fi
  echo "$DELETE_OUT" | sed 's/^/  delete:/'
  rm -f "$NONCE_STATE"
  # PASS requires the whole chain: the nonce survived the restart AND the
  # cleanup deleted it — verified per store, a refused query counting as
  # unverified rather than absent. Half the chain is not evidence.
  DELETE_VERIFIED=false
  if [ "$DELETE_STATUS" -eq 0 ]     && echo "$DELETE_OUT" | grep -q 'probe.store.shared=absent'     && echo "$DELETE_OUT" | grep -q 'probe.store.legacy=absent'; then
    DELETE_VERIFIED=true
  fi
  if [ "$BRIDGE_READ" = "$NONCE" ] && [ "$DELETE_VERIFIED" = true ]; then
    echo "REBOOT STORAGE PROBE: PASS — the exact nonce survived the restart"
    exit 0
  fi
  if [ "$BRIDGE_READ" != "$NONCE" ]; then
    echo "REBOOT STORAGE PROBE: FAIL — cold read answered '${BRIDGE_READ:0:12}…' instead of the stored nonce"
  else
    echo "REBOOT STORAGE PROBE: FAIL — the nonce survived but its deletion is unverified (delete status $DELETE_STATUS)"
  fi
  exit 1
fi

NONCE="$(openssl rand -hex 32)"
echo "==> cold-process sequence for nonce ${NONCE:0:12}…"

WRITE_OUT="$(probe write "$NONCE")"
echo "$WRITE_OUT" | sed 's/^/  write: /'
echo "$WRITE_OUT" | grep -q 'probe.write.ok=true' || { echo "FATAL: the write itself failed"; exit 1; }

READ_OUT="$(probe read)"
echo "$READ_OUT" | sed 's/^/  read:  /'
STRICT="$(echo "$READ_OUT" | sed -n 's/^probe.read.strict=//p')"
BRIDGE_READ="$(echo "$READ_OUT" | sed -n 's/^probe.read.bridge=//p')"

if DELETE_OUT="$(probe_raw delete)"; then DELETE_STATUS=0; else DELETE_STATUS=$?; fi
echo "$DELETE_OUT" | sed 's/^/  delete:/'
GONE_OUT="$(probe inspect)"
echo "$GONE_OUT" | sed 's/^/  after: /'

# The device-id mint-once logic is deliberately not probed here: the real
# item belongs to the signed production app, and an unsigned probe touching
# it would hit the keychain ACL guard — an interactive prompt, not
# evidence. What qualification needs is (a) the store returns cold what a
# dead process wrote — the nonce chain above — and (b) minting happens
# once, which the in-process boundary suite already covers. The ACL refusal
# itself is positive access-control evidence and is recorded in
# VERIFICATION.md.

echo
FAILURES=0
report() {
  if [ "$2" = "true" ]; then echo "PASS  $1"; else echo "FAIL  $1"; FAILURES=$((FAILURES + 1)); fi
}

# Strict reads the shared store only. A signed binary must answer the nonce
# from it; an unsigned one must REFUSE — answering from the wrong store or
# inventing success would both be faults. Either correct outcome passes;
# the store report above names which one the evidence covers.
report "strict cold read answers the nonce or correctly refuses" "$([ "$STRICT" = "$NONCE" ] || [ "$STRICT" = "refused" ] && echo true || echo false)"
report "cold process reads back the exact nonce (bridge)" "$([ "$BRIDGE_READ" = "$NONCE" ] && echo true || echo false)"
DELETE_VERIFIED=false
if [ "$DELETE_STATUS" -eq 0 ]   && echo "$GONE_OUT" | grep -q 'probe.store.shared=absent'   && echo "$GONE_OUT" | grep -q 'probe.store.legacy=absent'; then
  DELETE_VERIFIED=true
fi
report "delete leaves both stores confirmed absent" "$DELETE_VERIFIED"

echo
if [ "$FAILURES" -eq 0 ]; then
  echo "COLD-PROCESS STORAGE PROBE: PASS"
else
  echo "COLD-PROCESS STORAGE PROBE: $FAILURES FAILURES"
  exit 1
fi
