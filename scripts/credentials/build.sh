#!/bin/bash
# Compile outside both repositories, reusing the verifier spike's pinned lock.
set -eu
spike=${1:?path to c2pa-viewer/spikes/trustmark}
out=${2:?empty absolute scratch path}
mkdir -p "$out/src"
cp "$spike/Cargo.toml" "$spike/Cargo.lock" "$out/"
cp "$(dirname "$0")/measure.rs" "$out/src/main.rs"
(cd "$spike/models" && shasum -a 256 -c <<'SUMS'
be6d7c33f8a7b376f179e75f3f7c58ff816a9ac7bb6d37fd0a729a635f624c35  decoder_P.onnx
053441c9c9f05fc158ccba71c610d9d58fcd2c82d1912bf0ffcee988cf2f74c8  encoder_P.onnx
SUMS
)
cargo build --offline --release --locked --manifest-path "$out/Cargo.toml" --target-dir "$out/target"
