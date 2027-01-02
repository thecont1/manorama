# Offline watermark screen

For the current Mac pilot, see [status and limits](../../docs/credentials-mac-pilot.md).
The following commands are run from the Manorama root. Set VIEWER to an
absolute c2pa-viewer checkout containing the registry fixtures and models.
Set PHOTO to an authorised, unsigned, upright 8-bit sRGB JPEG with EXIF
colour space 1. The integration test uses in-memory test credentials only.

```sh
bash scripts/credentials/prepare-sdk.sh
# Build before testing: cargo test does not build the plain executable the
# subprocess tests spawn, and REQUIRED turns the end-to-end skip into a
# failure — a pause loop that never ran must never look green.
cargo build --release --locked --manifest-path crates/durable/Cargo.toml
MANORAMA_TEST_MODELS="$VIEWER/spikes/trustmark/models" MANORAMA_E2E_REQUIRED=1 cargo test --release --locked --manifest-path crates/durable/Cargo.toml
bun scripts/credentials/registry.mjs "$VIEWER" "$PHOTO"
MANORAMA_CREDENTIAL_PILOT=1 \
MANORAMA_CREDENTIAL_MODELS="$VIEWER/spikes/trustmark/models" \
MANORAMA_MACOS_BUILD_DIR="$PWD/.work/credential-pilot" \
bash scripts/build-macos.sh debug
```

The optional trial requires the usual Mac signing setup. The flag is ignored
for release. No keys, models or user photographs are checked in. The SDK
preparation script checks the published archive digest and patches a separate
copy under the ignored sdk directory. Recheck binding.patch on any SDK change.
The separate boundary harness is compiled alongside the two Swift source files:

```sh
D="$(mktemp -d)/Checks.app/Contents"
mkdir -p "$D/MacOS" "$D/Resources/CredentialModels"
cp crates/durable/target/release/manorama-credentials "$D/MacOS/"
cp "$VIEWER"/spikes/trustmark/models/*_P.onnx "$D/Resources/CredentialModels/"
xcrun swiftc -DCREDENTIAL_PILOT -target arm64-apple-macosx15.0 \
  macos/ManoramaMac/Credential*.swift scripts/credentials/ShellChecks.swift \
  -o "$D/MacOS/Checks"
"$D/MacOS/Checks" "$VIEWER/fixtures"
```

The signing-loop integration proof builds the same harness, stands up the
local conformance service, and drives CredentialEngine.sign end to end —
pause, envelope, validation, signature, embedding, independent
verification — in one command:

```sh
VIEWER=/path/to/c2pa-viewer bash scripts/credentials/run-loop-checks.sh
```

It needs the release helper built and bun on PATH. The evidence and what
is local-versus-production are in docs/credentials-loop-evidence.md.

## Earlier screening harness

This measures a candidate for [plan 001](../../docs/001-apply-invisible-watermarks.md).
It does not sign, upload, register or change photos. Use only the indicated
benchmark archive, not a personal collection. No images, trained weights or
temporary build products belong in this repository.

## Reproduce on Apple silicon

Use [Imagenette full size](https://github.com/fastai/imagenette) and the
[verifier spike at b5c07d0](https://github.com/thecont1/c2pa-viewer/tree/b5c07d015005eac8a1871705904c99feb8fe2af2/spikes/trustmark).
Set SPIKE to that directory. Obtain the P model files as described there.
The build checks both hashes. Use a populated Cargo cache (or run
`cargo fetch --locked --manifest-path "$SPIKE/Cargo.toml"` first).
From the Manorama root, with uv, Rust and Python 3.11 available:

```sh
set -eu
D=$(mktemp -d)
echo "$D"
curl -fSL https://s3.amazonaws.com/fast-ai-imageclas/imagenette2.tgz -o "$D/photos.tgz"
echo "6cbfac238434d89fe99e651496f0812ebc7a10fa62bd42d6874042bf01de4efd  $D/photos.tgz" | shasum -a 256 -c -
tar -xzf "$D/photos.tgz" -C "$D" 'imagenette2/*/*/*.JPEG'
bash scripts/credentials/build.sh "$SPIKE" "$D/worker"
uv run --no-project --python 3.11 --with pillow==13.0.0 --with numpy==1.26.4 python -B scripts/credentials/check.py
for mode in positive controls holdout; do
  uv run scripts/credentials/measure.py "$D/imagenette2" \
    "$D/worker/target/release/trustmark-spike" "$SPIKE/models" "$mode" > "$D/$mode.jsonl"
done
python3 scripts/credentials/report.py "$D"
```

## Protocol

- Select by SHA-256 of file bytes, with exact duplicate exclusion across
  cohorts. No perceptual deduplication. RGB JPEG, short side at least 128,
  at most 6 MP, no literal c2pa marker. This is a dataset filter, not a
  signature parser. Treat untagged files as sRGB for screening only.
- First cohort: upright, no ICC, sRGB or missing EXIF colour space. From each
  validation class take the ten lowest hashes, then ten largest long edges
  among the rest. Controls: first 10,000 remaining hashes across both splits,
  allowing ICC, other orientations and colour tags. Decode as stored.
  These are presumed unmarked, not independently certified negatives.
- Exploratory follow-up: after seeing size effects in the first cohort,
  take the first 200 remaining eligible hashes with long edge at least 512.
  Repeat the same 200 test codes on different images. Do not combine the
  cohorts or present the cutoff as a release rule.
- Rust trustmark 0.5.0, ort 2.0.0-rc.10, image 0.25.10. P, strength 0.95,
  BCH_5, 61 deterministic bits per index. Reopen the marked 8-bit RGB PNG;
  export JPEG quality 95, 4:4:4 from those pixels. Decode exported bytes,
  not the in-memory float image. Compare expected bits exactly. Other
  schemas and unknown codes are not matches. Operational errors stop a run.
- Forwarding simulations start from that JPEG, not the original. Pillow
  JPEG 85 or 70 at 4:2:0; centre crops retaining about 90% or 75% per axis
  then quality 85; Lanczos thumbnail only above each requested long edge
  then quality 85. Denominators include failures at initial export. The
  report separately shows the subset that passed initial JPEG recovery.
- Metrics: RGB PSNR (dB) and mean luma SSIM on non-overlapping 8×8 blocks,
  excluding incomplete blocks. Total compares source to marked JPEG;
  incremental compares codec-only to marked JPEG. Codec and lossless compare
  source to unmarked JPEG and marked PNG respectively. Report per-file
  medians, not a pooled pixel score. Timing includes IPC, PNG serialization,
  watermarking, JPEG export and first decode, not signing or model load.
  Driver and child peak RSS are separate high-water marks, not additive.
  Run sequentially on an idle machine for timing comparisons.
