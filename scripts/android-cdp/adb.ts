import { execFileSync } from 'node:child_process'

export const PACKAGE = 'in.thecontrarian.manorama'

export type Device = { serial: string; model: string }

export class AdbError extends Error {}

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

/** The WebView debug socket is `webview_devtools_remote_<pid>`. Several can
 *  be listed at once when an old process has not been reaped; the app's own
 *  pid wins, and otherwise the highest pid is the newest process. */
export const pickSocket = (unixTable: string, appPid?: number): string => {
  const sockets = [...new Set(unixTable.match(/webview_devtools_remote_\d+/g) ?? [])]
  if (sockets.length === 0) throw new AdbError('no WebView debug socket — is a debug build of the app running?')
  if (appPid && sockets.includes(`webview_devtools_remote_${appPid}`)) return `webview_devtools_remote_${appPid}`
  return sockets.sort((a, b) => Number(b.split('_').pop()) - Number(a.split('_').pop()))[0]!
}

export const appPid = (serial: string): number | undefined => {
  const raw = adb(['shell', 'pidof', PACKAGE], serial).trim()
  const pid = Number(raw.split(/\s+/)[0])
  return Number.isFinite(pid) && pid > 0 ? pid : undefined
}

/** WebView ships under three package names depending on the device's
 *  provider setting; whichever is installed reports the running version. */
export const webviewVersion = (serial: string): string => {
  for (const pkg of ['com.google.android.webview', 'com.android.webview', 'com.google.android.trichromelibrary']) {
    const out = adb(['shell', 'dumpsys', 'package', pkg], serial)
    const version = out.match(/versionName=(\S+)/)?.[1]
    if (version) return version
  }
  return 'unknown'
}

export const deviceFacts = (serial: string) => ({
  model: adb(['shell', 'getprop', 'ro.product.model'], serial).trim(),
  androidRelease: adb(['shell', 'getprop', 'ro.build.version.release'], serial).trim(),
  sdk: Number(adb(['shell', 'getprop', 'ro.build.version.sdk'], serial).trim()),
  webviewVersion: webviewVersion(serial),
})