#!/usr/bin/env bash
# Camera Roll studio assets: the pinned, verified inputs the macOS shell
# ships in every bundle — the Overture divisions pack visual search names
# places from, and the DINOv2 encoder the embeddings come from.
#
# Everything is content-pinned: a file already in the cache is verified
# against its pinned SHA-256 and left untouched; only what is missing is
# downloaded, to a temporary sibling first, verified, then moved into
# place atomically. A mismatch is never repaired silently — the cache
# belongs to the owner's machine and a wrong byte there is a fact to
# report, not a problem to paper over.
#
# MANORAMA_CAMERA_ROLL_ASSET_BASE overrides the download root (a file://
# URL serves a local mirror in tests); MANORAMA_C1_CACHE overrides the
# cache directory for the same reason.

set -euo pipefail

CACHE="${MANORAMA_C1_CACHE:-$HOME/.cache/manorama-c1}"
BASE="${MANORAMA_CAMERA_ROLL_ASSET_BASE:-https://downloads.manorama.xyz}"

OVERTURE_PIN=fdb53951ae3a8d5d4772cf6832b2fc0646eecf56d15fe980cc1bbd78236d6438
MANIFEST_PIN=1f458a493d3f57c6cc62998e73371d706b2865876be66da1c4883e523c8b8da1
MODEL_PIN=dee687641a6af29b3ec5ed562dc19286bde4b6e4bf9724fb9dc78355b27af2a3
WEIGHTS_PIN=8e79f262355bdfa4e5ee7f7f09f82b2c6fb8a94d82e616fb222e7389c9595337

sha() { shasum -a 256 "$1" 2>/dev/null | cut -d' ' -f1; }

fatal() { echo "FATAL: $1" >&2; exit 1; }

# verify_or_fetch <cache-relative-path> <pin> <url> — the file must end up
# present and pinned, having downloaded it only when absent.
verify_or_fetch() {
  local rel="$1" pin="$2" url="$3"
  local target="$CACHE/$rel"
  if [[ -f "$target" ]]; then
    local existing
    existing="$(sha "$target")"
    if [[ "$existing" == "$pin" ]]; then
      return 0
    fi
    fatal "$target is present but its SHA-256 ($existing) does not match the pin — refusing to overwrite it; move it aside or correct it by hand"
  fi
  mkdir -p "$CACHE"
  local stage
  stage="$(mktemp "$CACHE/.fetch.XXXXXX")"
  if ! curl -fsSL --no-progress-meter -o "$stage" "$url"; then
    rm -f "$stage"
    fatal "could not download $url — the Camera Roll studio asset ${rel} is missing and the build cannot continue without it"
  fi
  local got
  got="$(sha "$stage")"
  if [[ "$got" != "$pin" ]]; then
    rm -f "$stage"
    fatal "downloaded $url but its SHA-256 ($got) does not match the pin for $rel — refusing to cache it"
  fi
  mkdir -p "$(dirname "$target")"
  mv "$stage" "$target"
}

mkdir -p "$CACHE"

# The divisions pack is the gzipped mp02 exactly as the bundle's gunzip
# step expects it; the pin covers the compressed bytes themselves.
verify_or_fetch overture-a.bin "$OVERTURE_PIN" "$BASE/v0.9.0/roll-lab-overture-divisions.mp02.gz"

# The encoder is a tarball holding just encoder.mlpackage; the pin covers
# the three files inside, so the archive itself needs no hash of its own.
ENCODER="$CACHE/encoder.mlpackage"
encoder_ok() {
  [[ -f "$ENCODER/Manifest.json" ]] \
    && [[ "$(sha "$ENCODER/Manifest.json")" == "$MANIFEST_PIN" ]] \
    && [[ -f "$ENCODER/Data/com.apple.CoreML/model.mlmodel" ]] \
    && [[ "$(sha "$ENCODER/Data/com.apple.CoreML/model.mlmodel")" == "$MODEL_PIN" ]] \
    && [[ -f "$ENCODER/Data/com.apple.CoreML/weights/weight.bin" ]] \
    && [[ "$(sha "$ENCODER/Data/com.apple.CoreML/weights/weight.bin")" == "$WEIGHTS_PIN" ]]
}
if [[ -e "$ENCODER" ]]; then
  encoder_ok || fatal "$ENCODER is present but its contents do not match the pins — refusing to overwrite it; move it aside or correct it by hand"
else
  # The check above and the install below must be one critical section:
  # two concurrent runs both pass it, and the loser's mv would nest its
  # package inside the winner's directory. mkdir is the atomic primitive.
  lockdir="$CACHE/.encoder-install.lock"
  while ! mkdir "$lockdir" 2>/dev/null; do sleep 1; done
  # Every fatal and exit inside the section must still drop the lock, or
  # one failed download deadlocks every later run.
  release_encoder_lock() { rm -rf "$lockdir"; }
  trap release_encoder_lock EXIT
  stage_dir="$(mktemp -d "$CACHE/.encoder-fetch.XXXXXX")"
  if ! curl -fsSL --no-progress-meter -o "$stage_dir/encoder.tar.gz" "$BASE/camera-roll/encoder-v1.mlpackage.tar.gz"; then
    rm -rf "$stage_dir"
    fatal "could not download $BASE/camera-roll/encoder-v1.mlpackage.tar.gz — the Camera Roll encoder is missing and the build cannot continue without it"
  fi
  tar -xzf "$stage_dir/encoder.tar.gz" -C "$stage_dir" \
    || { rm -rf "$stage_dir"; fatal "the downloaded encoder tarball did not extract"; }
  [[ -d "$stage_dir/encoder.mlpackage" ]] \
    || { rm -rf "$stage_dir"; fatal "the downloaded encoder tarball holds no encoder.mlpackage"; }
  # Verify inside the unique staging dir, then move straight to the final
  # name — a shared .part would let two concurrent fetches collide, and a
  # stale one would disguise which run its bytes belong to.
  ok=1
  for pair in \
    "Manifest.json:$MANIFEST_PIN" \
    "Data/com.apple.CoreML/model.mlmodel:$MODEL_PIN" \
    "Data/com.apple.CoreML/weights/weight.bin:$WEIGHTS_PIN"; do
    rel="${pair%%:*}"
    pin="${pair##*:}"
    if [[ ! -f "$stage_dir/encoder.mlpackage/$rel" ]] || [[ "$(sha "$stage_dir/encoder.mlpackage/$rel")" != "$pin" ]]; then
      echo "FATAL: extracted encoder.mlpackage/$rel is missing or does not match its pin" >&2
      ok=0
    fi
  done
  if [[ "$ok" != 1 ]]; then
    rm -rf "$stage_dir"
    exit 1
  fi
  # A run that waited out the lock finds the winner's package already in
  # place: the pins are the same for every run, so that package is this
  # package — discard the staging copy rather than move anything.
  if [[ -e "$ENCODER" ]]; then
    rm -rf "$stage_dir"
    encoder_ok || fatal "$ENCODER is present but its contents do not match the pins — refusing to overwrite it; move it aside or correct it by hand"
  elif mv "$stage_dir/encoder.mlpackage" "$ENCODER" 2>/dev/null; then
    rm -rf "$stage_dir"
  else
    rm -rf "$stage_dir"
    fatal "the verified encoder package could not be installed to $ENCODER"
  fi
  rm -rf "$lockdir"
  trap - EXIT
fi

echo "camera roll assets verified in $CACHE"
