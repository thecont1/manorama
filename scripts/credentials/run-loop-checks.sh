#!/bin/bash
# The signing loop, proven through the real Swift host: builds the harness
# exactly as the boundary lane compiles it, stands up the local conformance
# service, and drives CredentialEngine.sign end to end — pause, envelope,
# validation, signature, embedding, independent verification. Nothing is
# mocked except what the design says is local: the service's key and the
# absence of sessions.
#
# Usage: VIEWER=/path/to/c2pa-viewer bash scripts/credentials/run-loop-checks.sh
# Needs: the release helper built (cargo build --release --locked
# --manifest-path crates/durable/Cargo.toml) and bun on PATH.
set -euo pipefail
cd "$(dirname "$0")/../.."
ROOT="$PWD"
: "${VIEWER:?set VIEWER to the c2pa-viewer checkout}"
PORT=8794

SCRATCH_ROOT="$(mktemp -d)"
SCRATCH="$SCRATCH_ROOT/Checks.app/Contents"
# The scratch root holds a compiled binary and copies of the models — it
# must not survive the run, whatever happens after this point.
cleanup() {
  rm -rf "$SCRATCH_ROOT"
  [ -n "${SERVICE:-}" ] && kill "$SERVICE" 2>/dev/null || true
}
trap cleanup EXIT
mkdir -p "$SCRATCH/MacOS" "$SCRATCH/Resources/CredentialModels"
cp crates/durable/target/release/manorama-credentials "$SCRATCH/MacOS/"
cp "$VIEWER"/spikes/trustmark/models/*_P.onnx "$SCRATCH/Resources/CredentialModels/"

xcrun swiftc -O -DCREDENTIAL_PILOT -target arm64-apple-macosx15.0 \
  macos/ManoramaMac/Credential*.swift scripts/credentials/ShellChecks.swift \
  -framework AppKit -framework SwiftUI \
  -o "$SCRATCH/MacOS/Checks"

# The bundle lookup in CredentialEngine resolves the auxiliary executable
# and CredentialModels relative to the running binary's bundle — the Checks
# binary is inside the .app layout, so Bundle.main behaves exactly as in
# the shipped shell.

# Refuse to test against an orphan: if the port already answers, the
# harness would exercise a leftover service, not the child started here.
if curl -sf -o /dev/null --max-time 1 "http://127.0.0.1:$PORT/chain"; then
  echo "port $PORT already serves /chain — a service is already running; refusing to test against it" >&2
  exit 1
fi

bun signer/local-service.ts "$PORT" &
SERVICE=$!
ready=""
for i in $(seq 1 50); do
  # A dead child is a failed startup, not a reason to keep waiting.
  if ! kill -0 "$SERVICE" 2>/dev/null; then
    echo "service exited during startup" >&2
    exit 1
  fi
  if curl -sf -o /dev/null "http://127.0.0.1:$PORT/chain"; then
    ready=1
    break
  fi
  sleep 0.1
done
if [ -z "$ready" ]; then
  echo "service did not come up" >&2
  exit 1
fi

# Bundle discovery needs the binary to sit in a .app — invoke it there.
# The first argument is the fixtures directory; the second turns on the
# signing-loop check against the service.
"$SCRATCH/MacOS/Checks" "$VIEWER/fixtures" "http://127.0.0.1:$PORT"
