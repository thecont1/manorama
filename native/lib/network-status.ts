import { Capacitor, registerPlugin } from '@capacitor/core'

/** The shell's answer to "is this connection one the owner would rather not
 *  spend". Android reports `isActiveNetworkMetered` (NET_CAPABILITY_NOT_METERED
 *  absent) and Data Saver; iOS reports NWPath `isExpensive` (cellular, hotspot)
 *  and `isConstrained` (Low Data mode). Neither exists in a web standard the
 *  shells could share — WKWebView has no `navigator.connection` at all — so
 *  the probe is a one-method bridge plugin per platform, with the web API as
 *  the fallback where a browser does implement it. */
export type NetworkStatusBridge = {
  getStatus(): Promise<unknown>
}

export type NetworkConstraint = {
  /** The connection itself is billed or capped: cellular, hotspot, a metered
   *  Wi-Fi the OS knows about. */
  metered: boolean
  /** The owner asked the OS to spend less: Low Data mode on iOS, Data Saver
   *  on Android, `saveData` in a browser. */
  constrained: boolean
}

export const parseNetworkConstraint = (raw: unknown): NetworkConstraint | undefined => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const record = raw as Record<string, unknown>
  if (typeof record.metered !== 'boolean' || typeof record.constrained !== 'boolean') return undefined
  return { metered: record.metered, constrained: record.constrained }
}

let plugin: NetworkStatusBridge | undefined
const bridge = (): NetworkStatusBridge => plugin ??= registerPlugin<NetworkStatusBridge>('NetworkStatus')

/** True while proactive byte spending should not happen. The probe fails
 *  open — a missing bridge or an unreadable answer means the platform cannot
 *  report a constraint, so warm-up runs; the store's own headroom and
 *  dedupe rules bound the cost of a wrong answer either way. */
export const networkConstrained = async (injected?: NetworkStatusBridge): Promise<boolean> => {
  const probe = injected ?? (Capacitor.isNativePlatform() ? bridge() : undefined)
  if (probe) {
    try {
      const status = parseNetworkConstraint(await probe.getStatus())
      if (status) return status.metered || status.constrained
    } catch { /* fall through to whatever the web view can answer */ }
  }
  const connection = (navigator as { connection?: { saveData?: boolean } }).connection
  return connection?.saveData === true
}
