# Android baselines

One JSON file per device per recording day:
`<model>-android<release>-<YYYY-MM-DD>.json`, written by
`bun scripts/android-cdp/baseline.ts --device <serial> --poses flat[,half-fold,cover]`.

## What is in a file

| Key | Meaning |
|---|---|
| `device`, `model`, `androidRelease`, `sdk`, `webviewVersion` | which phone and software the numbers came from |
| `recordedAt` | UTC timestamp of the run |
| `coldStart` | five `am start -W` runs after `force-stop`, `TotalTime` in ms, and their median |
| `poses.<pose>` | every probe (`env-info`, `safe-area`, `blur`, `fold-segments`, `display-caps`, `fps`, `memory`) in that physical pose. `blur` is read with the Library Add sheet open (`--open-sheet`) and closed afterwards |
| `fixtures.100` / `fixtures.1000` | `memory` after opening a synthesized 100- and 1,000-photograph gallery (four JPEGs at 1600×1067, 1200×1600, 2400×1600, 1080×1080, referenced by URL and served through CDP interception), with the mounted image/frame counts. Recorded flat, each in a fresh process |

Poses are physical: the script waits for the operator to fold the phone
between them. `--no-cold-start` / `--no-fixtures` skip those measurements and
update the same-day device file, merging the new pose keys while keeping the
cold starts and fixtures already recorded. A run on a different WebView
version never merges into an older WebView's file; it writes
`<model>-android<release>-<date>-webview<version>.json` instead. An undetected
version (`unknown`) never merges and never overwrites an existing file. Nothing is
written to the account; the app is relaunched on its normal startup
afterwards, also when a fixture fails.

## Reading the numbers

- `safe-area.env` and `safe-area.appProbe` must agree, and
  `libraryLayout.paddingTop` must equal the top inset. A zero there with a
  non-zero inset is the P0-1 regression.
- `blur.surfaces.sheet.backdropFilter` must not be `none` on a shell
  (`data-android-shell` present). `none` is the P0-2 regression.
- `fps.sample.framesPerSecond` is the delivered rate, not the panel's maximum;
  it varies with the device's refresh-rate policy and power mode.
- `display-caps.media` is what the WebView *claims*. Both reference phones
  claim sRGB / standard dynamic range while their panels support HDR; the
  app's `probeHdrInShell` verdict is fail-closed (`sdr`) by design.
- `memory.totalPssKb` is the process PSS from `dumpsys meminfo`; compare like
  poses and like fixture counts, not across devices.

## When to refresh

After a WebView major update, an Android OS update on a reference phone, a
Capacitor or shell change, or any change to the viewer's decode window, glass
or safe-area code. Keep the previous file; the history is the point.

Reference phones: OnePlus 8 Pro (IN2025, Android 13) and Motorola Razr 60 Ultra
(Android 17). Do not commit serials or screenshots with personal content.