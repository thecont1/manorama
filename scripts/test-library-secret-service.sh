#!/usr/bin/env bash
# Linux only. Everything including the bus and the login collection is
# disposable. This exercises two processes, NOT a host reboot.
set -euo pipefail
cd "$(dirname "$0")/../src-tauri"
[[ "$(uname -s)" == Linux ]]
for tool in dbus-run-session gnome-keyring-daemon gdbus cargo node; do command -v "$tool" >/dev/null; done
bin=$(cargo test --locked --lib --no-run --message-format=json | node -e '
  const messages = require("fs").readFileSync(0,"utf8").trim().split("\n").map(s=>JSON.parse(s))
  const found = messages.filter(m => m.target?.name === "manorama_desktop_lib" && m.executable)
  if (found.length !== 1) process.exit(1)
  console.log(found[0].executable)')
export MANORAMA_TEST_BIN="$bin"
profile=$(mktemp -d /tmp/manorama-keyring-XXXXXXXX)
trap 'rm -rf "$profile"' EXIT
export HOME="$profile" XDG_RUNTIME_DIR="$profile/run" XDG_DATA_HOME="$profile/data" XDG_CONFIG_HOME="$profile/config"
mkdir -m 700 "$XDG_RUNTIME_DIR" "$XDG_DATA_HOME" "$XDG_CONFIG_HOME"
unset GNOME_KEYRING_CONTROL DISPLAY DBUS_SESSION_BUS_ADDRESS
DBUS_SESSION_BUS_ADDRESS="unix:path=$HOME/missing" MANORAMA_ISOLATED_PHASE=missing "$bin" --ignored isolated_secret_service
for phase in write read; do
  echo "Isolated Secret Service: $phase"
  export MANORAMA_ISOLATED_PHASE="$phase"
  dbus-run-session -- bash -ec '
    printf "%s" isolated-test-only | gnome-keyring-daemon --unlock --components=secrets >/dev/null
    gnome-keyring-daemon --start --components=secrets >/dev/null
    "$MANORAMA_TEST_BIN" --ignored isolated_secret_service
    if [[ "$MANORAMA_ISOLATED_PHASE" = read ]]; then
      gdbus call --session --dest org.freedesktop.secrets --object-path /org/freedesktop/secrets \
        --method org.freedesktop.Secret.Service.Lock "[objectpath \"/org/freedesktop/secrets/collection/login\"]"
      MANORAMA_ISOLATED_PHASE=locked "$MANORAMA_TEST_BIN" --ignored isolated_secret_service
    fi
  '
done
