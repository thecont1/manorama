#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
echo '31ae688f52f79b77e45556507ad5a32ef84e4c72403ec0fc2abcd0e32064e12d  places.bin' | shasum -a 256 -c -
gzip -dc places.bin > "$tmp/data"
swiftc -parse-as-library -O -D MANORAMA_PLACES ../../native/EventClustering/Sources/ManoramaEventClustering/Gazetteer.swift Probe.swift -o "$tmp/swift"
rustc --edition 2021 -O places.rs -o "$tmp/rust"
for engine in swift rust; do
  "$tmp/$engine" "$tmp/data" < points.txt > "$tmp/$engine.txt"
  diff -u expected.txt "$tmp/$engine.txt"
  echo "$engine: $(wc -l < points.txt) probes passed"
done
