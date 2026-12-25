import { Capacitor, registerPlugin } from '@capacitor/core'
import { resolveFoldLayout, type FoldDetectionInput, type FoldInsets, type FoldLayout, type FoldReservedRegion, type FoldSegment, type FoldSizeClass, type FoldVerticalBarEdge } from '../../packages/core/fold'

export type IOSLayoutRuntime = {
  viewport: { width: number; height: number }
  horizontalSizeClass: FoldSizeClass
  verticalSizeClass: FoldSizeClass
  verticalBarEdge: FoldVerticalBarEdge
  safeAreaInsets?: FoldInsets
  regions: readonly FoldReservedRegion[]
}

export type FoldRuntimeEnvironment = {
  viewport: { width: number; height: number }
  chromiumMediaQueryMatches: boolean
  cssValue(name: string): string
  safeAreaInsets: FoldInsets
  ios?: IOSLayoutRuntime
  native?: FoldDetectionInput['native']
}

const readPixels = (value: string): number => {
  const pixels = Number.parseFloat(value)
  return Number.isFinite(pixels) && pixels >= 0 ? pixels : 0
}

/** Computed padding of the inset probe, already resolved to pixels by the
 *  CSS engine. Kept separate so the parse rule is unit-testable without a
 *  layout engine. */
export type SafeAreaProbeStyle = {
  paddingTop: string
  paddingRight: string
  paddingBottom: string
  paddingLeft: string
}

export const safeAreaInsetsFromProbeStyle = (style: SafeAreaProbeStyle): FoldInsets => ({
  top: readPixels(style.paddingTop),
  right: readPixels(style.paddingRight),
  bottom: readPixels(style.paddingBottom),
  left: readPixels(style.paddingLeft),
})

/** Measure the safe-area insets at use time with a probe element.
 *
 *  Reading the raw `--native-safe-*` custom properties is a bug: their values
 *  are `env(safe-area-inset-*)` tokens, and `getComputedStyle` returns the
 *  custom property unevaluated, so `parseFloat` saw NaN and every inset read
 *  as 0 — the fold layout then pinned the Library to the top of the screen
 *  under the status bar on Android. A probe whose *padding* uses those same
 *  properties computes to resolved pixels in every WebView.
 *
 *  The var-fallback to the raw `env(...)` keeps the probe honest on surfaces
 *  that mount the native bundle without the stylesheet that defines the vars. */
export const measureSafeAreaInsets = (
  host?: Document,
  computedStyle?: (element: HTMLElement) => SafeAreaProbeStyle,
): FoldInsets => {
  const fallback: FoldInsets = { top: 0, right: 0, bottom: 0, left: 0 }
  const doc = host ?? (typeof document === 'undefined' ? undefined : document)
  if (!doc?.documentElement) return fallback
  const probe = doc.createElement('div')
  probe.style.cssText = [
    'position:fixed',
    'top:0',
    'left:0',
    'visibility:hidden',
    'pointer-events:none',
    'padding-top:var(--native-safe-top, env(safe-area-inset-top, 0px))',
    'padding-right:var(--native-safe-right, env(safe-area-inset-right, 0px))',
    'padding-bottom:var(--native-safe-bottom, env(safe-area-inset-bottom, 0px))',
    'padding-left:var(--native-safe-left, env(safe-area-inset-left, 0px))',
  ].join(';')
  doc.documentElement.appendChild(probe)
  try {
    const read = computedStyle ?? ((element: HTMLElement) =>
      (doc.defaultView?.getComputedStyle(element) ?? getComputedStyle(element)) as SafeAreaProbeStyle)
    return safeAreaInsetsFromProbeStyle(read(probe))
  } finally {
    probe.remove()
  }
}

const segmentFromCss = (cssValue: (name: string) => string, index: number, viewport: { width: number; height: number }): FoldSegment => ({
  x: readPixels(cssValue(`--manorama-segment-left-${index}`)),
  y: readPixels(cssValue(`--manorama-segment-top-${index}`)),
  width: readPixels(cssValue(`--manorama-segment-width-${index}`)) || viewport.width,
  height: readPixels(cssValue(`--manorama-segment-height-${index}`)) || viewport.height,
})

const rounded = (value: number): number => Number.isFinite(value) ? Math.round(value * 1000) / 1000 : value

export const foldInputFromRuntime = (runtime: FoldRuntimeEnvironment): FoldDetectionInput => {
  const ios = runtime.ios
  const scaleX = ios && ios.viewport.width > 0 ? runtime.viewport.width / ios.viewport.width : Number.NaN
  const scaleY = ios && ios.viewport.height > 0 ? runtime.viewport.height / ios.viewport.height : Number.NaN
  const scaleSegment = (segment: FoldSegment): FoldSegment => ({
    x: rounded(segment.x * scaleX),
    y: rounded(segment.y * scaleY),
    width: rounded(segment.width * scaleX),
    height: rounded(segment.height * scaleY),
  })
  const nativeInsets = ios?.safeAreaInsets
  return {
    viewport: runtime.viewport,
    // Probe insets for the non-iOS path (Android): without this the core
    // layout pinned safeAreaInsets to zero off-iOS and the Library scrim
    // guard (`top > 0`) could never render there. The iOS branch below
    // still prefers the scaled native insets when present.
    safeAreaInsets: runtime.safeAreaInsets,
    chromium: {
      mediaQueryMatches: runtime.chromiumMediaQueryMatches,
      segments: [0, 1].map((index) => segmentFromCss(runtime.cssValue, index, runtime.viewport)),
    },
    native: runtime.native,
    ios: ios ? {
      horizontalSizeClass: ios.horizontalSizeClass,
      verticalSizeClass: ios.verticalSizeClass,
      verticalBarEdge: ios.verticalBarEdge,
      safeAreaInsets: nativeInsets ? {
        top: rounded(nativeInsets.top * scaleY),
        right: rounded(nativeInsets.right * scaleX),
        bottom: rounded(nativeInsets.bottom * scaleY),
        left: rounded(nativeInsets.left * scaleX),
      } : runtime.safeAreaInsets,
      regions: ios.regions.map((region) => ({ ...region, frame: scaleSegment(region.frame) })),
    } : undefined,
  }
}

export const readRuntimeFoldLayout = (): FoldLayout => {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return resolveFoldLayout({ viewport: { width: 0, height: 0 } })
  }
  const rootStyle = getComputedStyle(document.documentElement)
  const cssValue = (name: string) => rootStyle.getPropertyValue(name)
  const horizontalSegments = window.matchMedia?.('(horizontal-viewport-segments: 2)').matches ?? false
  const verticalSegments = window.matchMedia?.('(vertical-viewport-segments: 2)').matches ?? false
  return resolveFoldLayout(foldInputFromRuntime({
    viewport: { width: window.innerWidth, height: window.innerHeight },
    chromiumMediaQueryMatches: horizontalSegments || verticalSegments,
    cssValue,
    // Insets come from the probe, never from the raw --native-safe-* custom
    // properties: those hold unevaluated env() tokens (see measureSafeAreaInsets).
    safeAreaInsets: measureSafeAreaInsets(),
    ios: window.__MANORAMA_IOS_LAYOUT__,
    native: nativeFoldInput({ width: window.innerWidth, height: window.innerHeight }),
  }))
}

export const subscribeToRuntimeFoldLayout = (onChange: (layout: FoldLayout) => void, nativeDeps?: { bridge?: FoldPluginBridge; platform?: string }): (() => void) => {
  if (typeof window === 'undefined') return () => undefined
  let frame: number | null = null
  let disposed = false
  const sync = () => {
    if (disposed) return
    if (frame !== null) cancelAnimationFrame(frame)
    frame = requestAnimationFrame(() => {
      frame = null
      if (!disposed) onChange(readRuntimeFoldLayout())
    })
  }
  const lifetime = new AbortController()
  void subscribeNativeFold(sync, { ...nativeDeps, signal: lifetime.signal })
  const horizontalMedia = window.matchMedia?.('(horizontal-viewport-segments: 2)')
  const verticalMedia = window.matchMedia?.('(vertical-viewport-segments: 2)')
  window.addEventListener('resize', sync)
  window.addEventListener('orientationchange', sync)
  window.addEventListener('manorama:layout', sync)
  horizontalMedia?.addEventListener?.('change', sync)
  verticalMedia?.addEventListener?.('change', sync)
  return () => {
    disposed = true
    lifetime.abort()
    window.removeEventListener('resize', sync)
    window.removeEventListener('orientationchange', sync)
    window.removeEventListener('manorama:layout', sync)
    horizontalMedia?.removeEventListener?.('change', sync)
    verticalMedia?.removeEventListener?.('change', sync)
    if (frame !== null) cancelAnimationFrame(frame)
  }
}

declare global {
  interface Window {
    /** UIKit's current web-view geometry, in native points before adapter scaling. */
    __MANORAMA_IOS_LAYOUT__?: IOSLayoutRuntime
  }
}

export const __private__ = { readPixels, segmentFromCss }

export type NativeFoldReading = {
  none: boolean
  state?: 'FLAT' | 'HALF_OPENED'
  orientation?: 'VERTICAL' | 'HORIZONTAL'
  isSeparating?: boolean
  bounds?: { left: number; top: number; right: number; bottom: number }
}

export type FoldPluginBridge = {
  current(): Promise<NativeFoldReading>
  addListener(event: 'fold', listener: (reading: NativeFoldReading) => void): Promise<{ remove(): void | Promise<void> }>
}

export const segmentsFromFold = (reading: NativeFoldReading, viewport: { width: number; height: number }): readonly FoldSegment[] => {
  if (reading.none || !reading.bounds || !['FLAT', 'HALF_OPENED'].includes(reading.state ?? '')) return []
  const b = reading.bounds
  if (![b.left, b.top, b.right, b.bottom, viewport.width, viewport.height].every(Number.isFinite) || viewport.width <= 0 || viewport.height <= 0) return []
  // FoldPlugin divides physical bounds by density. Only the outer span is
  // compared to an integer DOM dimension; never quantise the crease itself.
  if (reading.orientation === 'VERTICAL') {
    if (b.top !== 0 || Math.round(b.bottom) !== viewport.height || b.left <= 0 || b.right < b.left || b.right >= viewport.width) return []
    return [
      { x: 0, y: 0, width: b.left, height: viewport.height },
      { x: b.right, y: 0, width: viewport.width - b.right, height: viewport.height },
    ]
  }
  if (reading.orientation !== 'HORIZONTAL' || b.left !== 0 || Math.round(b.right) !== viewport.width || b.top <= 0 || b.bottom < b.top || b.bottom >= viewport.height) return []
  return [
    { x: 0, y: 0, width: viewport.width, height: b.top },
    { x: 0, y: b.bottom, width: viewport.width, height: viewport.height - b.bottom },
  ]
}

type NativeFoldWatch = {
  active: boolean
  sequence: number
  subscribers: Set<() => void>
  handle?: { remove(): void | Promise<void> }
  ready: Promise<void>
}

let latestNative: NativeFoldReading = { none: true }
let nativeWatch: NativeFoldWatch | undefined
// Capacitor registrations live for the process, listeners only for a mount.
let registeredBridge: FoldPluginBridge | undefined

const removeListener = async (handle?: NativeFoldWatch['handle']) => {
  try { await handle?.remove() } catch { /* A destroyed bridge may already be gone. */ }
}

export const subscribeNativeFold = async (
  onChange: () => void,
  deps: { bridge?: FoldPluginBridge; platform?: string; signal?: AbortSignal } = {},
): Promise<() => void> => {
  const platform = deps.platform ?? Capacitor.getPlatform()
  if (platform !== 'android' || deps.signal?.aborted) return () => {}
  const notify = () => onChange()
  let watch = nativeWatch
  if (!watch) {
    const current: NativeFoldWatch = { active: true, sequence: 0, subscribers: new Set([notify]), ready: Promise.resolve() }
    watch = current
    nativeWatch = current
    const bridge = deps.bridge ?? (registeredBridge ??= registerPlugin<FoldPluginBridge>('Fold'))
    const initial = (async () => bridge.current())().then(reading => {
      // A late cold read must not overwrite a newer event.
      if (current.active && current.sequence === 0) latestNative = reading
    }).catch(() => {})
    const listener = (async () => bridge.addListener('fold', reading => {
      if (!current.active) return
      current.sequence += 1
      latestNative = reading
      for (const subscriber of current.subscribers) subscriber()
    }))().then(handle => {
      if (current.active) current.handle = handle
      else void removeListener(handle)
    }).catch(() => {
      // A failed registration is not a usable watch. Do not strand later
      // subscribers on it or trust a cold reading we can no longer update.
      current.active = false
      if (nativeWatch === current) {
        nativeWatch = undefined
        latestNative = { none: true }
      }
    })
    current.ready = Promise.all([initial, listener]).then(() => {})
  } else {
    watch.subscribers.add(notify)
  }
  const current = watch
  const unsubscribe = () => {
    deps.signal?.removeEventListener('abort', unsubscribe)
    if (!current.subscribers.delete(notify) || current.subscribers.size) return
    current.active = false
    if (nativeWatch === current) {
      nativeWatch = undefined
      latestNative = { none: true }
    }
    void removeListener(current.handle)
  }
  // A pending cold read must never keep the native listener alive after
  // its last view unmounts. A late handle is retired by the handler above.
  deps.signal?.addEventListener('abort', unsubscribe, { once: true })
  await current.ready
  if (current.subscribers.has(notify)) notify()
  return unsubscribe
}

export const nativeFoldInput = (viewport: { width: number; height: number }, platform = Capacitor.getPlatform()): FoldDetectionInput['native'] => {
  if (platform !== 'android') return undefined
  return {
    none: latestNative.none,
    segments: segmentsFromFold(latestNative, viewport),
    orientation: latestNative.orientation,
    state: latestNative.state,
  }
}
