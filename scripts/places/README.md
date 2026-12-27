# Offline Places: point lookup and P2 event names

Only opt-in development builds load the gazetteer. Run `bash scripts/places/test.sh` on the Mac.
Both probes use the same signed-coordinate representation, latitude range
search and great-circle distance. Output is a set of **candidates**, not
event names: locality (0, within 40 km, “near” beyond 10 km), neighbourhood
(1, within 1 km), destination (2, within 400 m). No live geocoder, inferred
country, GPS permission, image access or changes to event grouping.

## Data and licence

Contains modified [GeoNames](https://www.geonames.org/) data, licensed under
[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Derived from
[cities1000.zip](https://download.geonames.org/export/dump/cities1000.zip)
and [allCountries.zip](https://download.geonames.org/export/dump/allCountries.zip),
27 December 2026. Selected feature classes, removed alternate names and
other unused fields, rounded coordinates to 1e-5 degrees, sorted and compressed.
No endorsement or warranty. Carry this attribution into the app before distribution.

To regenerate: `uv run --python 3.11 scripts/places/pack.py ~/.cache/manorama-c1`.
The public files rotate. Keep the matching source archives; a new dump fails
the pins by design. A refresh requires reviewing both hashes, output size,
goldens and the packed digest. Gzip includes no timestamp; use matching zlib.
MP01 contains two input SHA-256 values, a length-prefixed zone table, then
little-endian latitude-sorted records with id, layer, country, zone and UTF-8 name.

| Slice | Records | Independent gzip bytes |
|---|---:|---:|
| Localities, excluding PPLX | 162,682 | 2,742,106 |
| Neighbourhoods, all PPLX | 171,597 | 2,754,505 |
| All tested destinations | 650,910 | 10,834,562 |

All layers together took 16,650,393 bytes. Dropping lakes and islands retained
173,724 destination points including parks, reserves, beaches, gardens, peaks
and historic sites. The resulting 508,003 records take **8,850,633 bytes**
compressed, 16,132,520 unpacked, excluding runtime object overhead.

## What the fixtures do and do not establish

Indiranagar resolves only to Bengaluru; Cubbon Park and LalBagh each add a
useful candidate. Hampi stays Hampi. Central Park adds both the park and a
historical neighbourhood. Tokyo returns a locality and a neighbourhood, not
a confirmed city hierarchy. London and Paris expose distracting nearby
historic sites. Mumbai has only a locality at the test point. Nagarhole still
returns a nearby town. Attari returns Manhala across the border; Pangong has
no close match. The remaining probes exercise water, zero axes, poles, date
line and invalid input. These are regression expectations, not ground truth.

## Development builds

Run the digest and point checks above before preparing a build. Set
`MANORAMA_PLACES=1` for scripts/build-macos.sh debug or scripts/test-macos-boundary.sh.
For the iOS Debug app target pass `CAMERA_ROLL_EXPERIMENTS=MANORAMA_PLACES` to xcodebuild.
Never override dependencies' compilation conditions. The Apple app reads only
the bundled raw resource. To exercise the Swift tests and Rust desktop/JNI builds:

```sh
export MANORAMA_PLACES_RAW="$(mktemp)"
gzip -dc scripts/places/places.bin > "$MANORAMA_PLACES_RAW"
./scripts/test-event-clustering.sh -Xswiftc -DMANORAMA_PLACES
cargo test --locked -p event-clustering --features android,fs-scan
```

The same absolute path at build time enables Tauri debug and Android assembleDebug.
No runtime filesystem path is accepted from a renderer. Disable by unsetting
the variables; release builds exclude the experiment. No layout change in P2.
Carry the data attribution above into the eventual acknowledgements surface.

One vote per geotagged minute, a strict majority and at least two distinct
minutes for neighbourhoods or destinations. Suppress home-cell city votes.
Resolve multi-day events per existing day, deduplicate in chronological order,
return at most 32 hints, otherwise keep the date alone. Nearby destinations
remain estimates. No event merging, title suggestion or timezone regrouping.
