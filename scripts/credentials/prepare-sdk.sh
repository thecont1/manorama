#!/usr/bin/env bash
# c2pa-rs 0.92.2 salts assertion boxes inside the builder. Its public API
# does not expose the resulting hash until after the action has been signed.
# Apply a narrow builder-only change to an isolated copy, never the Cargo cache.
set -euo pipefail
cd "$(dirname "$0")/../../crates/durable"
hash=b2e0515be937264bf66d25269db4c6d89703e033ac5314e7613bc4de955284e2
archive="${CARGO_HOME:-$HOME/.cargo}/registry/cache/index.crates.io-1949cf8c6b5b557f/c2pa-0.92.2.crate"
mkdir -p target
if [[ ! -f "$archive" ]]; then
  archive=target/c2pa-0.92.2.crate
  if [[ ! -f "$archive" ]]; then
    # Download to a temporary file and verify before anything moves into
    # place — a partial or substituted archive must never sit at the cache
    # path, where a later run would mistake it for the real one.
    tmp=$(mktemp target/c2pa-0.92.2.XXXXXXXX)
    if curl -fsSL https://static.crates.io/crates/c2pa/c2pa-0.92.2.crate -o "$tmp" \
      && echo "$hash  $tmp" | shasum -a 256 -c - >/dev/null; then
      mv "$tmp" "$archive"
    else
      rm -f "$tmp"
      echo "c2pa archive download or checksum verification failed" >&2
      exit 1
    fi
  fi
fi
echo "$hash  $archive" | shasum -a 256 -c -
stamp=$(cat binding.patch capture.patch | shasum -a 256 | cut -d' ' -f1)
if [[ -e sdk ]]; then
  [[ -f sdk/.pilot && "$(cat sdk/.pilot)" == "$stamp" ]] || {
    echo "Unexpected SDK tree. Move crates/durable/sdk aside and retry." >&2
    exit 1
  }
  exit 0
fi
work=$(mktemp -d target/sdk.XXXXXXXX)
tar -xzf "$archive" --strip-components 1 -C "$work"
patch -s -d "$work" -p1 < binding.patch
# capture.patch exposes the freeze-point bytes a pausing signer hands over —
# same narrow posture as binding.patch, proven by the handoff_* crate tests.
patch -s -d "$work" -p1 < capture.patch
printf '%s\n' "$stamp" > "$work/.pilot"
mv "$work" sdk
