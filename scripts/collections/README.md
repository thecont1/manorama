# Camera Roll C1: would you keep it?

## Integrated Mac experiment

Build with `scripts/build-macos.sh debug` for iteration, or
`scripts/build-macos.sh release` for the signed macOS artifact — the studio
is part of the shell in every build. The owner must
connect a folder under Camera Roll; opening a More like this or Discovery
search starts preparation. This build uses the
compiled DINOv2-S model and Vision revision 2, not the review archive or its
Python environment. It needs `encoder.mlpackage` and the pinned `overture-a.bin`
under the existing development cache at build time. No personal data is bundled.
Run `bash scripts/collections/test-roll.sh "<approved folder>" "<lab .app>"`
to exercise the native path with isolated state.

More like this starts Example from a photograph. Discovery reranks as
photographs are kept or dismissed. Hybrid is the lab default and adds
reciprocal ranks with constant 60; alternatives live in Camera Roll settings. Nearby
restricts results to 1 km from an example and This trip to its visit (or its
event when unnamed). The buttons do not enable network access.

Photographs opens on event covers, newest first. Similar frames near one another in time
must match the lead frame under both encoders; identical prints can also
match across dates. Each wall uses the middle exposure inside its own scope
(later middle for even counts). Show every frame restores source order without
changing any original or event. Unprepared photographs stand alone by default.

Command-click a photograph on the Mac to toggle its Library bookmark. The
sidebar basket previews the four most recent picks. Review opens only the
marked originals and Create gallery keeps the existing source-order rules.
An individual photograph enters the production viewer directly; event
and stack covers still open the picker first.

Drag onto another photograph or stack in the same wall. Shift-click to
gather tiles first, or press M on a source, Shift-M to add more, then M
on the target. Escape cancels. Opening the stack exposes individual frames;
use the photograph menu to choose a representative, remove a frame or
ungroup. Undo is also available in that menu after the brief notice closes.
Edits follow matching originals across views, not the place or collection.
An explicit representative wins where it is a member of the current view.

Re-scan checks the folder and returns to the current destination if present.
Keep and Not this refresh suggestions from that position forward. Example
filters decisions without changing the query; Discovery also learns from
them. Refresh matches in the collection bar reruns the full query without
a folder scan. Stack training is separate and observational only.

Owner account, device and folder identity partition the encrypted on-device
Vault. The account part is the verified immutable account id, not the mutable
owner URL; a validated mapping can adopt the pre-release owner-scoped lane
when its key is still present. Print pages count against the storage budget;
the collection journal is protected from routine eviction. Successful
migration marks the old SQLite cache and JSON journal as imported, then retires
those plaintext inputs after the encrypted write completes. The marker prevents a
later Vault clear from repopulating it from those old files. A clear also
retires those files before it deletes anything, so an import interrupted
before its marker cannot restore them. A failed import removes what it wrote. Names,
notes, membership, scope, example ids and dismissals persist on each choice.
Each collection is a saved search: the strip can preview suggestions, but
only examples and kept photographs are marked for a gallery. Notes do not
populate gallery metadata. Starting a variation retains the original.

Visits use one vote per tagged minute. A known city requires 10 days across
three months. A smaller area needs two days and at least half the visit.
Away events up to 48 hours apart share a caption. These are heuristics, not
boundary containment. Repeated visits group by chosen Overture node, not
by a shared spelling. The original event partition stays unchanged.
Places groups the tagged photographs themselves, independently of visits.
A familiar or dominant city absorbs nearby satellites within 28 km; the
remainder stays at region level. Goa and Kerala explicitly start as regions.
The full wall inside each destination includes even the photographs that
have no finer label. Photographs without a location stay in Events.

Data: modified [Overture Divisions](https://docs.overturemaps.org/attribution/)
2026-12-16.0, © OpenStreetMap contributors, Overture Maps Foundation,
[ODbL 1.0](https://opendatacommons.org/licenses/odbl/1-0/). Includes
geoBoundaries, Esri Community Maps contributors and LINZ under
[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/); upstream attribution
also identifies © Microsoft - Maps Entity Variant Names under ODbL. City and town
points, prominent villages, large-city subdivisions, inferred parents,
regions and countries are packed into MP02. No GeoNames join. Public macOS
distribution carries the required notices, ODbL 1.0, CC BY 4.0 and the
[DINOv2 model licence](https://github.com/facebookresearch/dinov2/blob/main/LICENSE)
in `Contents/Resources/RollLabLicenses`; the build verifies the pinned model
and places-resource hashes. The actual derivative is offered without further
restrictions at
<https://downloads.manorama.xyz/v0.9.0/roll-lab-overture-divisions.mp02.gz>.

The journal evaluation harness remains developer-only: no application imports,
network inference, deployment or automatic scan. The original journal request is about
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
