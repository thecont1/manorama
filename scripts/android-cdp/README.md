# Android on-device probes

Read-only measurements from the running app's WebView, over Chrome DevTools
Protocol. Nothing here ships in the app bundle; the probes only evaluate
JavaScript in the live page and read `adb` facts.

```sh
bun scripts/android-cdp/run.ts env-info
bun scripts/android-cdp/run.ts env-info --device ZD222T4NF2 --pose half-fold
```

Each run prints one JSON object to stdout: `probe`, `device`, `pose` (when
given), `recordedAt`, and `result`. Logs and errors go to stderr.

## Attaching a phone

1. **USB debugging.** Settings → About phone → tap *Build number* seven times,
   then Settings → System → Developer options → *USB debugging*. Plug the phone
   in and accept *Allow USB debugging?* on the phone (tick *Always allow*).
   If no prompt appears, set the USB mode to *File transfer* from the USB
   notification, or *Revoke USB debugging authorizations* and replug.
2. **A debug build.** Release builds do not expose the WebView socket. Install
   one with `bun run build:native && bunx cap sync android && (cd android && ./gradlew assembleDebug)`
   and `adb install -r android/app/build/outputs/apk/debug/app-debug.apk`.
   `adb install -r` keeps the app's data and sign-in.
3. **The app must be in the foreground and the phone unlocked.** Android cuts
   network access and may stop the WebView for a cached app; a locked foldable
   shows `isKeyguardShowing=true` and the probe will attach to a stale page.
   `adb shell monkey -p in.thecontrarian.manorama -c android.intent.category.LAUNCHER 1`
   brings it forward.

### Which device

`--device <serial>` wins, then `ANDROID_SERIAL` (adb's own convention). With one
phone attached neither is needed; with several the run refuses rather than
guessing. `adb devices -l` lists serials; `unauthorized` means step 1 is not
finished on that phone.

### How the connection is made

The app's WebView listens on a local abstract socket named
`webview_devtools_remote_<pid>`. The harness finds it with
`adb shell cat /proc/net/unix`, prefers the app's own pid (`pidof`), and maps it
to a local port with `adb forward tcp:9223 localabstract:<socket>`; Playwright's
`chromium.connectOverCDP` then attaches. The forward is removed when the run
ends. Override the port with `--port` or `ANDROID_CDP_PORT`.

To do it by hand:

```sh
adb shell cat /proc/net/unix | grep devtools          # find the socket
adb forward tcp:9223 localabstract:webview_devtools_remote_<pid>
# Playwright: chromium.connectOverCDP('http://127.0.0.1:9223')
adb forward --remove tcp:9223
```

## Probes

| Probe | Reports |
|---|---|
| `env-info` | model, Android release and SDK, WebView version, user agent, `devicePixelRatio`, viewport, `screen`, `visualViewport`, page URL, Capacitor platform |
| `safe-area` | resolved `env(safe-area-inset-*)` via a probe element, the app's own `measureSafeAreaInsets()`, and `.native-library-layout` computed padding plus its inline style |
| `blur` | computed `backdrop-filter` on the sheet, sheet scrim, chrome pill, picker bar, end card and Library top scrim (null when not mounted), every element with a non-`none` value, and the shell's `data-*` attributes. `--open-sheet` opens the Library's Add sheet, reads it, and closes it |
| `fold-segments` | `(horizontal/vertical-viewport-segments: 1\|2)` and `device-posture` media queries, `env(viewport-segment-*)` for segments 0/1 in both axes, and the app's `readRuntimeFoldLayout()` |
| `display-caps` | `dynamic-range`, `video-dynamic-range`, `color-gamut` media queries, display-p3 canvas support and context colour space, and the app's `probeHdrInShell()` verdict |
| `fps` | delivered `requestAnimationFrame` rate via the app's `measureFrameRate` (30-frame warm-up, then 120 frames), visibility and focus |
| `memory` | `performance.memory`, image and frame counts, and `adb shell dumpsys meminfo <pid>` (TOTAL PSS and the heap/graphics rows) |

`safe-area`, `fold-segments`, `display-caps` and `fps` reuse the app's own
measurement code (`native/lib/fold.ts`, `hdr.ts`, `fps-probe.ts`): it is bundled
once per run with `Bun.build` and injected as `window.__manoramaProbes`. Nothing
is added to the app bundle.

`--pose flat|half-fold|cover` only labels the output. A probe cannot fold the
phone; the operator does that physically, then runs the probe.

## Baselines

`bun scripts/android-cdp/baseline.ts --device <serial> --poses flat,half-fold,cover`
runs every probe in each pose (the operator folds between them), five cold
starts (`am start -W`), and memory after a 100- and a 1,000-photograph fixture
gallery, and writes `docs/android-baselines/<model>-android<release>-<date>.json`.
See that directory's README for reading and refreshing them.

## Notes

- Screenshots: use `adb shell screencap -d <display-id> -p …`. A foldable has
  two displays and `screencap` without `-d` prints a warning into the PNG
  stream; `adb shell dumpsys SurfaceFlinger --display-id` lists the ids.
- Do not commit device serials, absolute paths from a personal machine, or
  screenshots with personal content. Baselines live under `docs/android-baselines/`.