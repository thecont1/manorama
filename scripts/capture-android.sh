#!/usr/bin/env bash
#
# Regenerate the Android screenshot matrix on a physical device over adb.
#
#   bash scripts/capture-android.sh                 # first attached device
#   bash scripts/capture-android.sh --device <serial>
#   bash scripts/capture-android.sh --skip-build    # reuse /tmp APKs + bundle
#   bash scripts/capture-android.sh --fresh-install # state 01 via uninstall
#                                                   # (DESTRUCTIVE: removes the
#                                                   # installed app + its data;
#                                                   # disposable installs only)
#
# Produces the same six states as scripts/capture-screens.sh, into
# demo-captures/android/:
#
#   01-opening-screen.png    the sign-in door, from the plain bundle
#   02-gallery-curtain.png   the curtain over a public gallery
#   03-first-image.png       the strip with its controls
#   04-controls-popover.png  the display-settings modal
#   05-account-admin.png     the signed-in account surface
#   06-global-view.png       the production photo picker with owner originals
#
# The states come from the same harness as iOS (.work/capture-server.ts):
# it serves the real native/dist bundle and injects a driver, chosen per
# launch over HTTP. Android differs only in transport — the harness build's
# server.url points at the device's own loopback and `adb reverse` maps it
# to the Mac, and screenshots are `adb screencap` instead of simctl io.
# The harness reports what each state reached over GET /__capture/report;
# this script waits for that instead of sleeping a fixed number of seconds.
#
# Like the iOS script, this needs `server.url` in capacitor.config.ts for
# the harness build only; the script sets it, builds, and restores the file
# on exit, trap or interrupt.

set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PORT=4181
OUT="$REPO/demo-captures/android"
SKIP_BUILD=0
FRESH_INSTALL=0
REQUESTED_SERIAL=""
CAPTURE_QUERY="${CAPTURE_QUERY:-owner=thecontrarian&slug=italy}"
PKG=in.thecontrarian.manorama
ACTIVITY=$PKG/.MainActivity
HARNESS_APK=/tmp/manorama-capture-harness.apk
PLAIN_APK=/tmp/manorama-capture-plain.apk
KEEP_CONFIG_BACKUP=""
SERVER_PID=""
SERIAL=""
HARNESS_INSTALLED=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --device) REQUESTED_SERIAL="$2"; shift 2 ;;
    --out) OUT="$2"; shift 2 ;;
    --skip-build) SKIP_BUILD=1; shift ;;
    --fresh-install) FRESH_INSTALL=1; shift ;;
    -h|--help) sed -n '2,36p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

log() { printf '\033[1m%s\033[0m\n' "$*"; }

cleanup() {
  # Restore the committed config, stop the harness server, put the plain
  # (bundled-startup) build back if this run installed the harness, and
  # drop the reverse mapping — whatever happened. The plain reinstall
  # uses -r so by design it preserves the owner's app data; without it
  # the device would be left running the harness build, whose
  # server.url points at a port nothing serves any more.
  if [[ -n "$KEEP_CONFIG_BACKUP" && -f "$KEEP_CONFIG_BACKUP" ]]; then
    cp "$KEEP_CONFIG_BACKUP" "$CONFIG"
    log "restored capacitor.config.ts"
  fi
  if [[ -n "$SERVER_PID" ]]; then kill "$SERVER_PID" 2>/dev/null || true; fi
  if [[ "$HARNESS_INSTALLED" == 1 && -n "$SERIAL" && -f "$PLAIN_APK" ]]; then
    adb -s "$SERIAL" shell am force-stop "$PKG" >/dev/null 2>&1 || true
    if adb -s "$SERIAL" install -r "$PLAIN_APK" >/dev/null 2>&1; then
      log "restored the plain build over the harness (data preserved)"
    else
      echo "warning: could not reinstall the plain build; the device still runs the harness build" >&2 || true
    fi
  fi
  if [[ -n "$SERIAL" ]]; then adb -s "$SERIAL" reverse --remove "tcp:$PORT" >/dev/null 2>&1 || true; fi
}
# Cleanup runs on EXIT (normal, error, or signal-driven exit alike).
# INT/TERM must exit nonzero themselves: a trap that only cleans up would
# let the script CONTINUE into later steps after Ctrl-C.
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

CONFIG="$REPO/capacitor.config.ts"

# --- the device ---------------------------------------------------------------

if [[ -n "$REQUESTED_SERIAL" ]]; then
  SERIAL="$REQUESTED_SERIAL"
else
  SERIAL="$(adb devices | awk '$2 == "device" { print $1; exit }')"
fi
if [[ -z "$SERIAL" ]]; then
  echo "no attached Android device (adb devices is empty); connect a device or pass --device <serial>" >&2
  exit 1
fi
MODEL="$(adb -s "$SERIAL" shell getprop ro.product.model | tr -d '\r')"
case "$MODEL" in
  IN2025) DEVICE_LABEL="OnePlus 8 Pro" ;;
  *) DEVICE_LABEL="$MODEL" ;;
esac
log "using device $SERIAL ($MODEL, label: $DEVICE_LABEL)"

launch() {
  # A dozing/locked device screencaps as a black frame with no status bar;
  # wake it explicitly at every launch rather than trusting the timeout.
  adb -s "$SERIAL" shell input keyevent WAKEUP >/dev/null 2>&1 || true
  adb -s "$SERIAL" shell wm dismiss-keyguard >/dev/null 2>&1 || true
  adb -s "$SERIAL" shell am force-stop "$PKG" >/dev/null 2>&1 || true
  adb -s "$SERIAL" shell am start -n "$ACTIVITY" >/dev/null 2>&1
}

# --- the two builds -------------------------------------------------------------

build_apk() { # <dest>
  # Gradle wants a Java 21 toolchain; the default JDK here is newer, so
  # point at Android Studio's bundled JBR (or Homebrew's openjdk@21) when
  # one is present — the same JVM the IDE build would use.
  local jbr="/Applications/Android Studio.app/Contents/jbr/Contents/Home"
  local brew21="/opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home"
  if [[ -x "$jbr/bin/java" ]]; then export JAVA_HOME="$jbr";
  elif [[ -x "$brew21/bin/java" ]]; then export JAVA_HOME="$brew21"; fi
  ( cd "$REPO/android" && ./gradlew assembleDebug >/tmp/capture-android-build.log 2>&1 )
  cp "$REPO/android/app/build/outputs/apk/debug/app-debug.apk" "$1"
}

if [[ "$SKIP_BUILD" -eq 0 ]]; then
  log "building the bundle"
  ( cd "$REPO" && bun run build:native >/dev/null 2>&1 )

  log "building the harness APK (temporary server.url)"
  KEEP_CONFIG_BACKUP="$(mktemp /tmp/capacitor.config.ts.XXXXXX)"
  cp "$CONFIG" "$KEEP_CONFIG_BACKUP"
  python3 - "$CONFIG" "$PORT" "$CAPTURE_QUERY" <<'PY'
import json, pathlib, sys
path, port, query = pathlib.Path(sys.argv[1]), sys.argv[2], sys.argv[3]
s = path.read_text()
marker = "  plugins: {"
assert s.count(marker) == 1, "capacitor.config.ts shape changed"
url = json.dumps(f"http://localhost:{port}/?{query}")
s = s.replace(marker, (
    "  // TEMPORARY - written and restored by scripts/capture-android.sh.\n"
    f"  server: {{\n"
    f"    url: {url},\n"
    "    cleartext: true,\n"
    "  },\n"
) + marker, 1)
path.write_text(s)
PY
  ( cd "$REPO" && bunx cap sync android >/dev/null 2>&1 )
  build_apk "$HARNESS_APK"

  log "building the plain APK"
  cp "$KEEP_CONFIG_BACKUP" "$CONFIG"
  ( cd "$REPO" && bunx cap sync android >/dev/null 2>&1 )
  build_apk "$PLAIN_APK"
else
  [[ -f "$HARNESS_APK" && -f "$PLAIN_APK" ]] || { echo "--skip-build needs both APKs in /tmp; run without it first" >&2; exit 1; }
fi

# --- the harness ----------------------------------------------------------------

mkdir -p "$OUT"
adb -s "$SERIAL" reverse "tcp:$PORT" "tcp:$PORT" >/dev/null

( cd "$REPO" && bun .work/build-global-view-fixture.ts >/tmp/capture-global-build.log )
( cd "$REPO" && CAPTURE_DEVICE_LABEL="$DEVICE_LABEL" exec bun .work/capture-server.ts ) >/tmp/capture-server.log 2>&1 &
SERVER_PID=$!
for _ in $(seq 1 60); do
  if curl -sf "http://localhost:$PORT/__capture/status" >/dev/null; then break; fi
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then cat /tmp/capture-server.log >&2; exit 1; fi
  sleep 1
done
curl -sf "http://localhost:$PORT/state/0" >/dev/null || { echo "harness did not start; see /tmp/capture-server.log" >&2; exit 1; }

# A foldable has two screens, and screencap given no choice writes a warning
# into the picture itself, ahead of the PNG. Name the one that is showing.
screencap() { # <name>
  local display
  display="$(adb -s "$SERIAL" shell dumpsys display 2>/dev/null | tr -d '\r' \
    | grep -oE "isActive=true, displayId=[0-9]+, uniqueId='local:[0-9]+'" | sed -nE "1s/.*local:([0-9]+)'/\1/p" || true)"
  adb -s "$SERIAL" exec-out screencap ${display:+-d "$display"} -p > "$OUT/$1"
}

is_png() { [[ "$(head -c 8 "$OUT/$1" | xxd -p)" == 89504e470d0a1a0a ]]; }

shoot() { # <name>
  screencap "$1"
  is_png "$1" || { echo "$1 is not a PNG, refusing invalid evidence" >&2; exit 1; }
  local dimensions
  dimensions="$(sips -g pixelWidth -g pixelHeight "$OUT/$1" 2>/dev/null | awk '/pixelWidth/{w=$2}/pixelHeight/{h=$2}END{print w"x"h}')"
  local bytes
  bytes="$(stat -f %z "$OUT/$1")"
  if [[ "$bytes" -lt 20480 ]]; then
    echo "$1 is only $bytes bytes — a pre-door or black frame, refusing invalid evidence" >&2
    exit 1
  fi
  printf '  %-30s %s (%s bytes)\n' "$1" "$dimensions" "$bytes"
}

wait_ready() { # <state> <tries>
  local ready=0
  for _ in $(seq 1 "$2"); do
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
# A reinstall preserves data and would open the signed-in Library, not the
# sign-in door the simulator's fresh install shows (pm clear is denied to
# the shell on non-root devices, so uninstall is the fresh-install path).
# Uninstalling deletes the installed app AND its data, so it is opt-in
# only: the default run never removes an existing (possibly production)
# installation — state 01 then reflects whatever the current install
# shows, and --fresh-install is reserved for disposable installs.
if [[ "$FRESH_INSTALL" == 1 ]]; then
  adb -s "$SERIAL" uninstall "$PKG" >/dev/null 2>&1 || true
else
  log "keeping the existing install (--fresh-install uninstalls first)"
fi
# -r: replacement install — keeps existing data on the default path and
# installs cleanly when the package is absent (after --fresh-install).
adb -s "$SERIAL" install -r "$PLAIN_APK" >/dev/null
launch
# A cold device takes longer than 5s to paint the bundled door, and a
# launch-splash frame is nearly as bad a lie as a black one: the iOS harness
# measured ~79KB black, ~127KB splash, ~250-340KB real door, so the gate
# sits at 200KB here too.
bytes=0
for _ in $(seq 1 10); do
  sleep 3
  screencap 01-opening-screen.png
  bytes="$(stat -f %z "$OUT/01-opening-screen.png" 2>/dev/null || echo 0)"
  [[ "$bytes" -gt 204800 ]] && break
done
[[ "$bytes" -gt 204800 ]] || { echo "01-opening-screen.png still showed a pre-door frame after retries" >&2; exit 1; }
is_png 01-opening-screen.png || { echo "01-opening-screen.png is not a PNG, refusing invalid evidence" >&2; exit 1; }
printf '  %-30s %s bytes\n' 01-opening-screen.png "$bytes"

log "02 curtain, 03 first image, 04 controls"
# Flag BEFORE the install: a signal landing mid-install exits through
# the trap before any following statement runs, and cleanup must still
# know the harness may be (partially) on the device.
HARNESS_INSTALLED=1
adb -s "$SERIAL" install -r "$HARNESS_APK" >/dev/null
for pair in "0:02-gallery-curtain.png" "1:03-first-image-hover.png" "2:04-controls-popover.png"; do
  state="${pair%%:*}"; name="${pair#*:}"
  curl -sf "http://localhost:$PORT/state/$state" >/dev/null
  launch
  log "state $state -> $name"
  wait_ready "$state" 45
  sleep 1
  shoot "$name"
done

log "05 account admin"
curl -sf "http://localhost:$PORT/state/3" >/dev/null
launch
wait_ready 3 60
sleep 3
shoot 05-account-admin.png

log "06 photo picker"
curl -sf "http://localhost:$PORT/state/4" >/dev/null
launch
wait_ready 4 60
sleep 2
shoot 06-global-view.png

echo
log "done"
