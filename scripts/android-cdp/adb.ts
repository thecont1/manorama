import { execFileSync } from 'node:child_process'

export const PACKAGE = 'in.thecontrarian.manorama'

export type Device = { serial: string; model: string }

export class AdbError extends Error {}

export const adbBytes = (args: string[], serial?: string): Buffer => {
  try {
    return execFileSync('adb', [...(serial ? ['-s', serial] : []), ...args], { maxBuffer: 64 * 1024 * 1024 })
  } catch (error) {
    const stderr = (error as { stderr?: Buffer }).stderr?.toString().trim()
    throw new AdbError(`adb ${args.join(' ')} failed: ${stderr || (error as Error).message}`)
  }
}

export const adb = (args: string[], serial?: string): string => {
  try {
    return execFileSync('adb', [...(serial ? ['-s', serial] : []), ...args], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 })
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr?.trim()
    throw new AdbError(`adb ${args.join(' ')} failed: ${stderr || (error as Error).message}`)
  }
}

/** `adb devices -l` lines: serial, state, then key=value pairs. Only `device`
 *  is usable — `unauthorized` means the phone has not trusted this Mac, and
 *  `offline` a stalled handshake; both are reported as the reason. */
export const parseDevices = (output: string): Array<{ serial: string; state: string; model: string }> =>
  output.split('\n')
    .filter((line) => /^\S+\s+(device|unauthorized|offline)\b/.test(line))
    .map((line) => {
      const [serial, state] = line.trim().split(/\s+/)
      return { serial: serial!, state: state!, model: line.match(/\bmodel:(\S+)/)?.[1] ?? '' }
    })

/** ANDROID_SERIAL is adb's own convention; --device overrides it. With
 *  several phones attached and neither set, picking one silently would
 *  record a baseline against the wrong device. */
export const selectDevice = (output: string, requested?: string): Device => {
  const devices = parseDevices(output)
  const wanted = requested ?? process.env.ANDROID_SERIAL
  if (wanted) {
    const found = devices.find((device) => device.serial === wanted)
    if (!found) throw new AdbError(`device ${wanted} is not attached`)
    if (found.state !== 'device') throw new AdbError(`device ${wanted} is ${found.state}`)
    return { serial: found.serial, model: found.model }
  }
  const ready = devices.filter((device) => device.state === 'device')
  if (ready.length === 0) {
    const blocked = devices.map((device) => `${device.serial} (${device.state})`).join(', ')
    throw new AdbError(blocked ? `no usable device: ${blocked}` : 'no device attached')
  }
  if (ready.length > 1) throw new AdbError(`several devices attached (${ready.map((d) => d.serial).join(', ')}); set ANDROID_SERIAL or pass --device`)
  return { serial: ready[0]!.serial, model: ready[0]!.model }
}

/** The WebView debug socket is `webview_devtools_remote_<pid>`. With the
 *  app's pid known, only its own socket is acceptable — another app's
 *  socket would silently measure the wrong page. Without a pid the highest
 *  pid is the newest process. */
export const pickSocket = (unixTable: string, appPid?: number): string => {
  const sockets = [...new Set(unixTable.match(/webview_devtools_remote_\d+/g) ?? [])]
  if (sockets.length === 0) throw new AdbError('no WebView debug socket — is a debug build of the app running?')
  if (appPid) {
    const own = `webview_devtools_remote_${appPid}`
    if (!sockets.includes(own)) throw new AdbError(`the app (pid ${appPid}) has no WebView debug socket yet; other sockets present: ${sockets.join(', ')}`)
    return own
  }
  return sockets.sort((a, b) => Number(b.split('_').pop()) - Number(a.split('_').pop()))[0]!
}

export const appPid = (serial: string): number | undefined => {
  // pidof exits non-zero when the app is not running; that is a fact, not a failure.
  let raw = ''
  try { raw = adb(['shell', 'pidof', PACKAGE], serial).trim() } catch { return undefined }
  const pid = Number(raw.split(/\s+/)[0])
  return Number.isFinite(pid) && pid > 0 ? pid : undefined
}

/** The version of the provider actually rendering pages. Android can have
 *  stable, Beta, Dev and Canary installed with any one selected;
 *  `dumpsys webviewupdate` names the current one. */
export const parseWebviewProvider = (dump: string): { package: string; version: string } | null => {
  const match = dump.match(/Current WebView package \(name, version\):\s*\(([^,]+),\s*([^)]+)\)/)
  return match ? { package: match[1]!.trim(), version: match[2]!.trim() } : null
}

export const webviewVersion = (serial: string): string => {
  const provider = parseWebviewProvider(adb(['shell', 'dumpsys', 'webviewupdate'], serial))
  if (provider) return provider.version
  for (const pkg of ['com.google.android.webview', 'com.android.webview', 'com.google.android.trichromelibrary']) {
    const out = adb(['shell', 'dumpsys', 'package', pkg], serial)
    const version = out.match(/versionName=(\S+)/)?.[1]
    if (version) return version
  }
  return 'unknown'
}

/** `dumpsys meminfo <pid>` has an "App Summary" table whose rows are
 *  `Label:  <Pss KB>  <Rss KB>` (first number is PSS), and a detail table
 *  above it with `EGL mtrack  <Pss> …` rows. Only the rows a baseline
 *  compares are kept. */
export const parseMeminfo = (dump: string): { totalPssKb: number | null; rowsKb: Record<string, number> } => {
  const wanted = ['Java Heap', 'Native Heap', 'Dalvik Heap', 'Graphics', 'EGL mtrack', 'GL mtrack', 'Stack', 'Code', 'TOTAL PSS', 'TOTAL RSS', 'TOTAL SWAP PSS', '.so mmap', '.apk mmap', '.art mmap']
  const rowsKb: Record<string, number> = {}
  for (const match of dump.matchAll(/([A-Za-z.][A-Za-z .]*?)\s*:?\s+(\d+)\b/g)) {
    const label = match[1]!.trim()
    if (wanted.includes(label) && rowsKb[label] === undefined) rowsKb[label] = Number(match[2])
  }
  const total = rowsKb['TOTAL PSS'] ?? dump.match(/^\s*TOTAL\s+(\d+)/m)?.[1]
  return { totalPssKb: total !== undefined ? Number(total) : null, rowsKb }
}

export const deviceFacts = (serial: string) => ({
  model: adb(['shell', 'getprop', 'ro.product.model'], serial).trim(),
  androidRelease: adb(['shell', 'getprop', 'ro.build.version.release'], serial).trim(),
  sdk: Number(adb(['shell', 'getprop', 'ro.build.version.sdk'], serial).trim()),
  webviewVersion: webviewVersion(serial),
})