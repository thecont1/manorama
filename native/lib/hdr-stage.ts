import { Capacitor, registerPlugin } from '@capacitor/core'

/** Spike B (P2-3): the settled active photograph is shown by a native
 *  ImageView behind a transparent WebView, because the WebView clamps Ultra
 *  HDR to SDR. Android-only; any failure falls back to the web <img>. */
export type HdrStageCapabilities = { hdrDisplay: boolean; gainMapSupported: boolean; apiLevel: number }
export type HdrStageRect = { x: number; y: number; width: number; height: number }

// The WebView cannot sample the native photograph. Reveal the already
// decoded web copy only beneath the sheet, in the photo's own coordinates.
// Negative insets preserve the sheet corners when it spans a letterbox.
export const hdrSheetClip = (photo: HdrStageRect, sheet: HdrStageRect): string => {
  const x = sheet.x - photo.x
  const y = sheet.y - photo.y
  if (sheet.width <= 0 || sheet.height <= 0 || x >= photo.width || y >= photo.height ||
      x + sheet.width <= 0 || y + sheet.height <= 0) return ''
  return `inset(${y}px ${photo.width - x - sheet.width}px ${photo.height - y - sheet.height}px ${x}px round var(--m-radius-sheet))`
}
export type HdrStageBridge = {
  capabilities(): Promise<HdrStageCapabilities>
  show(options: { url: string; x: number; y: number; width: number; height: number; headers?: Record<string, string>; ground?: string }): Promise<{ gainMap: boolean; width: number; height: number }>
  hide(options?: { moving: boolean }): Promise<void>
}

const productionBridge = (): HdrStageBridge => registerPlugin<HdrStageBridge>('HdrStage')

export const hdrStageAvailable = (platform: string = Capacitor.getPlatform()) => platform === 'android'

/** Decides whether the native surface should carry the frame: Android with
 *  gain-map support (API 34+). The plugin reports whether the decoded file
 *  actually has a gain map; a file without one is hidden again so the web
 *  <img> stays the single renderer for SDR. */
export const shouldUseNativeStage = (platform: string, caps: HdrStageCapabilities | null) =>
  hdrStageAvailable(platform) && !!caps && caps.gainMapSupported

export const createHdrStageController = (deps: { bridge?: HdrStageBridge; platform?: string } = {}) => {
  const platform = deps.platform ?? Capacitor.getPlatform()
  const bridge = deps.bridge ?? productionBridge()
  let caps: HdrStageCapabilities | null = null
  let shownKey: string | null = null
  let busy = false
  let generation = 0
  const capabilities = async () => {
    if (!hdrStageAvailable(platform)) return null
    if (!caps) caps = await bridge.capabilities().catch(() => null)
    return caps
  }
  /** Show the settled frame natively; returns true when the native surface
   *  is carrying it (gain map present). Any error hides and returns false. */
  const show = async (key: string, url: string, rect: HdrStageRect, headers?: Record<string, string>, ground?: string): Promise<boolean> => {
    if (!hdrStageAvailable(platform)) return false
    // Capture the generation before the capabilities await so a hide during
    // that wait cancels this show before it ever reaches the plugin.
    const token = ++generation
    const caps = await capabilities()
    if (token !== generation) return false
    if (!shouldUseNativeStage(platform, caps)) return false
    if (busy || shownKey === key) return shownKey === key
    busy = true
    try {
      const result = await bridge.show({ url, ...rect, headers, ground })
      // A superseded show owns nothing: never hide or mutate the state a
      // newer generation now owns.
      if (token !== generation) return false
      if (!result.gainMap) { shownKey = null; await bridge.hide().catch(() => {}); return false }
      shownKey = key
      return true
    } catch {
      if (token === generation) { shownKey = null; await bridge.hide().catch(() => {}) }
      return false
    } finally { if (token === generation) busy = false }
  }
  const hide = async (moving = false) => {
    generation++
    shownKey = null
    busy = false
    if (!hdrStageAvailable(platform)) return
    await bridge.hide({ moving }).catch(() => {})
  }
  return { capabilities, show, hide, isShowing: () => shownKey !== null }
}
