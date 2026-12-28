#!/bin/bash
set -euo pipefail
umask 077
cd "$(dirname "$0")"
D="$HOME/.cache/manorama-c1"
mkdir -p "$D/weights"
if [[ ! -x "$D/env/bin/python" ]]; then uv venv --python 3.11 "$D/env"; fi
uv pip install --python "$D/env/bin/python" torch==2.7.0 transformers==4.52.4 numpy==1.26.4 \
  pillow==13.0.0 pillow-heif==1.9.0 coremltools==9.0 onnx==1.17.0 onnxruntime==1.32.0 \
  tensorflow==2.19.1 protobuf==5.29.6 ai-edge-litert==2.5.0
for f in config.json model.safetensors; do
  if [[ ! -f "$D/weights/$f" ]]; then
    curl -fsSL --retry 2 "https://huggingface.co/facebook/dinov2-small/resolve/ed25f3a31f01632728cabb09d1542f84ab7b0056/$f" -o "$D/weights/$f.part"
    mv "$D/weights/$f.part" "$D/weights/$f"
  fi
done
swiftc -O -parse-as-library Vision.swift -o "$D/vision"
swiftc -O Rank.swift ../../native/CollectionSearch/Sources/CollectionSearch/Retrieval.swift -o "$D/rank"
"$D/env/bin/python" -B encoder.py
"$D/env/bin/python" -B test_review.py
