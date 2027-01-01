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

SCRATCH="$(mktemp -d)/Checks.app/Contents"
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

bun signer/local-service.ts "$PORT" &
SERVICE=$!
trap 'kill $SERVICE 2>/dev/null || true' EXIT
for i in $(seq 1 50); do
  curl -sf -o /dev/null "http://127.0.0.1:$PORT/chain" && break
  sleep 0.1
done

# Bundle discovery needs the binary to sit in a .app — invoke it there.
# The first argument is the fixtures directory; the second turns on the
# signing-loop check against the service.
"$SCRATCH/MacOS/Checks" "$VIEWER/fixtures" "http://127.0.0.1:$PORT"
