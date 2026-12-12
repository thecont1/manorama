#!/usr/bin/env bash
#
# Regenerate the iPhone screenshot matrix on a physical device over devicectl.
#
#   bash scripts/capture-ios-device.sh                    # Vidya's iPhone
#   bash scripts/capture-ios-device.sh --udid <udid>
#   bash scripts/capture-ios-device.sh --skip-build       # reuse /tmp device apps
#
# Produces the same six states as scripts/capture-screens.sh, into
# demo-captures/ios/. This is the physical counterpart of that script — the
# megaplan's capture matrix is device evidence, and simctl cannot reach a
# phone. The states come from the same harness (.work/capture-server.ts);
# the differences are transport only:
#
#   - server.url points at the Mac's LAN address, because the phone's
#     localhost is itself (the harness binds 0.0.0.0 already).
#   - The ATS keys the simulator script adds to a staged ad-hoc copy are
#     instead written into Info.plist before the build, because post-build
#     edits break the device signature and ad-hoc re-signing is impossible.
#     Both capacitor.config.ts and Info.plist are restored on exit, trap or
#     interrupt, exactly like the simulator script.
#   - Screenshots are `devicectl device capture screenshot`; install, launch
#     and terminate are devicectl process commands.
#
# The device must stay unlocked for the duration — install, launch and
# capture all fail against a locked phone. Temporarily setting Auto-Lock to
# Never in Settings → Display & Brightness is the reliable way.

set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PORT=4181
OUT="$REPO/demo-captures/ios"
SKIP_BUILD=0
REQUESTED_UDID=""
CAPTURE_QUERY="${CAPTURE_QUERY:-owner=thecontrarian&slug=italy}"
PKG=in.thecontrarian.manorama
HARNESS_APP=/tmp/manorama-device-capture-harness.app
PLAIN_APP=/tmp/manorama-device-capture-plain.app
CONFIG="$REPO/capacitor.config.ts"
PLIST="$REPO/ios/App/App/Info.plist"
KEEP_CONFIG_BACKUP=""
KEEP_PLIST_BACKUP=""
SERVER_PID=""
# Set once the harness build lands on the device. The harness points at the
# LAN capture server, so a phone left with it opens onto a dead address the
# next time the owner launches — cleanup owes the device its bundled app back.
HARNESS_INSTALLED=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --udid) REQUESTED_UDID="$2"; shift 2 ;;
    --out) OUT="$2"; shift 2 ;;
    --skip-build) SKIP_BUILD=1; shift ;;
    -h|--help) sed -n '2,28p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

UDID="${REQUESTED_UDID:-00008140-00111C4E14EB001C}"
LAN_IP="$(ipconfig getifaddr en0 2>/dev/null || ipconfig getifaddr en1 2>/dev/null || true)"
[[ -n "$LAN_IP" ]] || { echo "no LAN address on en0/en1 — the phone reaches the harness over wifi" >&2; exit 1; }

log() { printf '\033[1m%s\033[0m\n' "$*"; }

cleanup() {
  if [[ -n "$KEEP_CONFIG_BACKUP" && -f "$KEEP_CONFIG_BACKUP" ]]; then
    cp "$KEEP_CONFIG_BACKUP" "$CONFIG"
    log "restored capacitor.config.ts"
  fi
  if [[ -n "$KEEP_PLIST_BACKUP" && -f "$KEEP_PLIST_BACKUP" ]]; then
    cp "$KEEP_PLIST_BACKUP" "$PLIST"
    log "restored Info.plist"
  fi
  # The device leaves the way it arrived: the harness terminated and the
  # bundled build reinstalled before the server goes away. The install is
  # best-effort — a detached or relocked phone must not mask the run's own
  # exit status, and the captures in $OUT are independent of it.
  if [[ -n "$HARNESS_INSTALLED" && -d "$PLAIN_APP" ]]; then
    if declare -f terminate >/dev/null 2>&1; then terminate; fi
    xcrun devicectl device install app --device "$UDID" "$PLAIN_APP" >/dev/null 2>&1 \
      && log "restored the bundled app on the device" \
      || echo "warning: could not reinstall the bundled app — the device still carries the capture harness" >&2
  fi
  if [[ -n "$SERVER_PID" ]]; then kill "$SERVER_PID" 2>/dev/null || true; fi
}
trap cleanup EXIT INT TERM

# --- the device ---------------------------------------------------------------

# The device list is captured before it is grepped: `grep -q` exits on the
# first match, and under pipefail the SIGPIPE that sends back up into a
# still-writing devicectl fails the whole pipeline even when the match
# succeeded — the same trap capture-screens.sh documents for `head`.
devices="$(xcrun devicectl list devices 2>/dev/null || true)"
if ! grep -q "$UDID" <<< "$devices"; then
  echo "device $UDID is not paired and available — see devicectl list devices" >&2
  exit 1
fi
log "using device $UDID over lan $LAN_IP"

# --- the two builds -----------------------------------------------------------

if [[ "$SKIP_BUILD" -eq 0 ]]; then
  log "building the bundle"
  ( cd "$REPO" && bun run build:native >/dev/null 2>&1 )

  KEEP_CONFIG_BACKUP="$(mktemp /tmp/capacitor.config.ts.XXXXXX)"
  KEEP_PLIST_BACKUP="$(mktemp /tmp/Info.plist.XXXXXX)"
  cp "$CONFIG" "$KEEP_CONFIG_BACKUP"
  cp "$PLIST" "$KEEP_PLIST_BACKUP"

  log "building the harness app (temporary server.url + ATS keys)"
  python3 - "$CONFIG" "$PORT" "$CAPTURE_QUERY" "$LAN_IP" <<'PY'
import json, pathlib, sys
path, port, query, host = pathlib.Path(sys.argv[1]), sys.argv[2], sys.argv[3], sys.argv[4]
s = path.read_text()
marker = "  plugins: {"
assert s.count(marker) == 1, "capacitor.config.ts shape changed"
url = json.dumps(f"http://{host}:{port}/?{query}")
s = s.replace(marker, (
    "  // TEMPORARY - written and restored by scripts/capture-ios-device.sh.\n"
    f"  server: {{\n"
    f"    url: {url},\n"
    "    cleartext: true,\n"
    "  },\n"
) + marker, 1)
path.write_text(s)
PY
  # The ATS keys ride inside the signed bundle: post-build plist edits break
  # the device signature, and ad-hoc re-signing only works on simulators.
  /usr/libexec/PlistBuddy -c "Add :NSAppTransportSecurity dict" "$PLIST" 2>/dev/null || true
  /usr/libexec/PlistBuddy -c "Add :NSAppTransportSecurity:NSAllowsLocalNetworking bool true" "$PLIST" 2>/dev/null || true
  /usr/libexec/PlistBuddy -c "Add :NSAppTransportSecurity:NSAllowsArbitraryLoads bool true" "$PLIST" 2>/dev/null || true
  ( cd "$REPO" && bunx cap sync ios >/dev/null 2>&1 )
  xcodebuild -project "$REPO/ios/App/App.xcodeproj" -scheme App -configuration Debug \
    -destination "id=$UDID" \
    -derivedDataPath /tmp/manorama-device-capture-harness-build \
    build >/tmp/capture-device-harness.log 2>&1 || { echo "harness build failed; see /tmp/capture-device-harness.log" >&2; exit 1; }
  rm -rf "$HARNESS_APP"
  cp -R /tmp/manorama-device-capture-harness-build/Build/Products/Debug-iphoneos/App.app "$HARNESS_APP"

  log "building the plain app"
  cp "$KEEP_CONFIG_BACKUP" "$CONFIG"
  cp "$KEEP_PLIST_BACKUP" "$PLIST"
  ( cd "$REPO" && bunx cap sync ios >/dev/null 2>&1 )
  xcodebuild -project "$REPO/ios/App/App.xcodeproj" -scheme App -configuration Debug \
    -destination "id=$UDID" \
    -derivedDataPath /tmp/manorama-device-capture-plain-build \
    build >/tmp/capture-device-plain.log 2>&1 || { echo "plain build failed; see /tmp/capture-device-plain.log" >&2; exit 1; }
  rm -rf "$PLAIN_APP"
  cp -R /tmp/manorama-device-capture-plain-build/Build/Products/Debug-iphoneos/App.app "$PLAIN_APP"
fi

# --- the harness --------------------------------------------------------------

( cd "$REPO" && bun .work/build-global-view-fixture.ts >/tmp/capture-global-build.log )
( cd "$REPO" && CAPTURE_BASE_HOST="$LAN_IP" exec bun .work/capture-server.ts ) >/tmp/capture-server.log 2>&1 &
SERVER_PID=$!
for _ in $(seq 1 60); do
  if curl -sf "http://localhost:$PORT/__capture/status" >/dev/null; then break; fi
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then cat /tmp/capture-server.log >&2; exit 1; fi
  sleep 1
done
curl -sf "http://localhost:$PORT/state/0" >/dev/null || { echo "harness did not start; see /tmp/capture-server.log" >&2; exit 1; }

mkdir -p "$OUT"

terminate() {
  local pid
  local processes
  processes="$(xcrun devicectl device info processes --device "$UDID" 2>/dev/null || true)"
  pid="$(grep -i "manorama" <<< "$processes" | awk 'NR==1{print $1}' || true)"
  if [[ -n "$pid" ]]; then
    xcrun devicectl device process terminate --device "$UDID" --pid "$pid" >/dev/null 2>&1 || true
  fi
}

launch() {
  terminate
  xcrun devicectl device process launch --device "$UDID" "$PKG" >/dev/null 2>&1
}

shoot() { # <name> <countdown seconds>
  sleep "$2"
  xcrun devicectl device capture screenshot --device "$UDID" --destination "$OUT/$1" >/dev/null 2>&1
  local dimensions
  dimensions="$(sips -g pixelWidth -g pixelHeight "$OUT/$1" 2>/dev/null | awk '/pixelWidth/{w=$2}/pixelHeight/{h=$2}END{print w"x"h}')"
  printf '  %-30s %s\n' "$1" "$dimensions"
}

wait_ready() { # <state> <name>
  local ready=0
  for _ in $(seq 1 60); do
    sleep 2
    if curl -sf "http://localhost:$PORT/__capture/report" 2>/dev/null | grep -q '"ready":true'; then
      ready=1
      break
    fi
  done
  if [[ "$ready" -ne 1 ]]; then
    echo "state $1 never reported ready; last report:" >&2
    curl -sf "http://localhost:$PORT/__capture/report" 2>/dev/null >&2 || echo "(none)" >&2
    echo "see /tmp/capture-server.log" >&2
    exit 1
  fi
}

log "01 opening screen"
xcrun devicectl device install app --device "$UDID" "$PLAIN_APP" >/dev/null 2>&1
launch
# The byte gate from the simulator script carries over: a black frame is
# ~79KB, the splash ~127KB, the real door 250-340KB.
bytes=0
for _ in $(seq 1 10); do
  sleep 3
  xcrun devicectl device capture screenshot --device "$UDID" --destination "$OUT/01-opening-screen.png" >/dev/null 2>&1
  bytes="$(stat -f %z "$OUT/01-opening-screen.png" 2>/dev/null || echo 0)"
  [[ "$bytes" -gt 204800 ]] && break
done
dimensions="$(sips -g pixelWidth -g pixelHeight "$OUT/01-opening-screen.png" 2>/dev/null | awk '/pixelWidth/{w=$2}/pixelHeight/{h=$2}END{print w"x"h}')"
printf '  %-30s %s\n' 01-opening-screen.png "$dimensions"
[[ "$bytes" -gt 204800 ]] || { echo "01-opening-screen.png still showed a pre-door frame after retries — is the phone unlocked?" >&2; exit 1; }

log "02 curtain, 03 first image, 04 controls"
xcrun devicectl device install app --device "$UDID" "$HARNESS_APP" >/dev/null 2>&1
HARNESS_INSTALLED=1
for pair in "0:02-gallery-curtain.png" "1:03-first-image-hover.png" "2:04-controls-popover.png"; do
  state="${pair%%:*}"; name="${pair#*:}"
  curl -sf "http://localhost:$PORT/state/$state" >/dev/null
  launch
  log "state $state -> $name"
  wait_ready "$state" "$name"
  shoot "$name" 1
done

log "05 account admin"
curl -sf "http://localhost:$PORT/state/3" >/dev/null
launch
wait_ready 3 05-account-admin.png
shoot 05-account-admin.png 3

log "06 photo picker"
curl -sf "http://localhost:$PORT/state/4" >/dev/null
launch
wait_ready 4 06-global-view.png
shoot 06-global-view.png 2

echo
log "done"
