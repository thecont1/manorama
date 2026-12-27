# Camera Roll C1: would you keep it?

Developer-only Mac experiment. No application imports, network inference, deployment or
automatic scan. Stop for owner review before C2. The original journal request is about
**interesting trees**, not a catalogue of everything that resembles a tree. Ask two
different questions: did we find the subject, and would the photographer keep it?

## Run

After setup, the guided Mac path needs no config. Run from the repository root:

```sh
~/.cache/manorama-c1/env/bin/python -B scripts/collections/journal.py
~/.cache/manorama-c1/env/bin/python -B scripts/collections/journal.py score
```

Choose the local folder, then the example(s). Mark and export the sheet before
running the second command. For full controls including held-out matches use
the manual path below. The guided path does not infer bursts or measure recall.

On Apple silicon with Xcode and uv, run `bash scripts/collections/setup.sh` once.
Setup downloads packages and [DINOv2 Small](https://huggingface.co/facebook/dinov2-small)
under [Apache 2.0](https://github.com/facebookresearch/dinov2/blob/main/MODEL_CARD.md).
It verifies pinned weights, exports the same model three ways and runs synthetic tests.
Review needs no network. Use a fully downloaded, non-synced test folder, not a Photos
library package or a File Provider root. This evaluation reads regular files, not
PhotoKit. Only include eligible photographs and exclude screenshots. No copies created.

Prepare a private JSON file per theme, with paths relative to that folder:

```json
{
  "seeds":["tree.jpg","palm.jpg","winter.jpg","canopy.jpg","dusk.jpg"],
  "reject":["pole.jpg"],
  "bursts":[["tree.jpg","tree-2.jpg"]],
  "known":["return-visit.jpg","other-city.jpg"],
  "region":[0.2,0.1,0.6,0.9]
}
```

Only seeds are required. Start with one. Then use five from distinct occasions
for paired one/three/five comparisons; all arms withhold the same examples and
their declared bursts. Region is an optional left/top/right/bottom fraction of
the upright first frame, for transient model input only. Negative examples are
explicit only. Marking a related but unremarkable tree is **not** evidence that
other trees should be demoted. No automatic retraining from review votes.

```sh
P="$HOME/.cache/manorama-c1/env/bin/python"
OUT="$HOME/Library/Application Support/Manorama-Evidence/trees"
"$P" -B scripts/collections/review.py review "$HOME/Pictures/JournalTest" "$HOME/trees.json" "$OUT"
open "$OUT/review.html"
# After marking the sheet and exporting the choices:
"$P" -B scripts/collections/review.py score "$HOME/Downloads/choices.json" "$HOME/trees.json" "$OUT"
```

Use separate outputs for trees, doorways and one personal visual motif. Include
unrelated frames from the same outing, and different seasons, viewpoints and cities.
Choose known positives from other outings before looking. Use at least 100 eligible
non-seed candidates. Review in a local browser able to show the originals, while
the folder stays materialised. Each candidate from the union of all first twenties
appears once, shuffled, without engine names. Export before closing. Unavailable
frames count as unjudged; rerun before drawing conclusions. Known@100 is recall only
for a complete eligible list. Keep the same config for scoring. Treat the output
as sensitive: local paths, scores, vectors and choices, not an encrypted Vault.
Use a private unsynced folder and remove the experiment files yourself after review.

## Decision

Proposed bars: 7/20 keeps from one example and 10/20 from three in most themes.
Report each theme separately and inspect other-outing retrieval. Do not choose
an engine on synthetic tests. No mixed model rollout. No int8 unless ordered
top 100 agree. Do not confuse inference precision with index precision.

On M1 Max, macOS 27.2.1, 32 deterministic synthetic tensors, 224 square,
float32 reference, cosine checked after normalisation:

| Export | Bytes | Worst cosine | Mean top-20 overlap |
|---|---:|---:|---:|
| Core ML | 43,410,456 | 0.999800 | 98.44% |
| LiteRT | 43,289,016 | 0.999998 | 99.69% |
| ONNX float32 | 86,642,230 | 1.000000 rounded | 100% |

These are Mac conversions, not measurements of phone speed or quality. The
prototype runs Vision revision 2 and ONNX on the same local pool. It checks
Vision distances, reuses a versioned SQLite cache of binary rows, and tests
int8 by dequantising in memory. RSS is the Python process only. Burst lists are
manual, not inferred. The Swift ranker is shared with the headless C2 package
under `native/CollectionSearch`, not a release dependency. Port and parity-test
in Rust only if the shared model is selected.

Later acceptance: save only chosen members, reopen after restart in the same
order, offer new matches separately, retain rejections and never change a gallery
snapshot. Keep a stable, collection-specific member identity so a future private
note can refer to the photograph without a screenshot. No notes feature in C1.
