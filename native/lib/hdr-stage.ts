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

/** What the native photograph does this frame, given where its web twin
 *  now sits. One renderer carries a photograph through its whole journey:
 *  it rides along while only its position changes and is still in view,
 *  and is given up the moment it is resized, gone, or out of sight (where
 *  the swap back to web pixels cannot be seen). `canFollow` is false where
 *  the page moves without script, and the native layer would trail it. */
export type HdrFollow = 'hold' | 'move' | 'drop'
export const hdrFollow = (
  shown: HdrStageRect,
  sent: HdrStageRect,
  now: HdrStageRect | null,
  viewport: { width: number; height: number },
  canFollow: boolean,
): HdrFollow => {
  if (!now) return 'drop'
  if (Math.abs(now.width - shown.width) > 0.5 || Math.abs(now.height - shown.height) > 0.5) return 'drop'
  if (now.x + now.width <= 0 || now.x >= viewport.width || now.y + now.height <= 0 || now.y >= viewport.height) return 'drop'
  if (Math.abs(now.x - sent.x) < 0.05 && Math.abs(now.y - sent.y) < 0.05) return 'hold'
  return canFollow ? 'move' : 'drop'
}

export type HdrStageBridge = {
  capabilities(): Promise<HdrStageCapabilities>
  show(options: { url: string; x: number; y: number; width: number; height: number; headers?: Record<string, string>; ground?: string }): Promise<{ gainMap: boolean; width: number; height: number }>
  /** Fetch these originals ahead of the step that will show them. */
  prepare(options: { urls: string[]; headers?: Record<string, string> }): Promise<void>
  /** Slide the shown photograph to where its web twin now is. */
  move(options: { x: number; y: number }): Promise<void>
  /** Ease the brightness back to standard range; resolves once it is there. */
  dim(): Promise<void>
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
  /** Warm the neighbours, so the next photograph reaches its full range as
   *  it settles instead of after a second download. Asked once per URL. */
  const prepared = new Set<string>()
  const prepare = (urls: string[], headers?: Record<string, string>) => {
    if (!hdrStageAvailable(platform) || !shouldUseNativeStage(platform, caps)) return
    const fresh = urls.filter((url) => url && !prepared.has(url)).slice(0, 2)
    if (!fresh.length) return
    fresh.forEach((url) => prepared.add(url))
    void bridge.prepare({ urls: fresh, headers }).catch(() => {})
  }
  /** Fire and forget: a position that arrives late is simply replaced by
   *  the next one, and a photograph that is no longer shown ignores it. */
  const move = (x: number, y: number) => {
    if (shownKey === null) return
    void bridge.move({ x, y }).catch(() => {})
  }
  /** Brightness eases down before a planned return to web pixels, so the
   *  swap itself happens at standard range and cannot be seen. */
  const dim = async () => {
    if (shownKey === null) return
    await bridge.dim().catch(() => {})
  }
  return { capabilities, show, prepare, move, dim, hide, isShowing: () => shownKey !== null }
}
