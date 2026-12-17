import { writeFileSync } from 'node:fs'
import type { Page } from '@playwright/test'
import { adb, adbBytes } from '../adb'
import { decodePng, lumaStats } from '../png'
import { run as displayCaps } from './display-caps'

export const name = 'hdr-render'

/** Spike A: what the composited stage actually shows. A screenshot is
 *  tone-mapped by the platform, so its luminance stats are ceiling
 *  evidence (how much sits at SDR white), never proof of headroom — the
 *  human comparison against Google Photos is the pass criterion. Records
 *  the display's HDR capabilities and brightness settings alongside. */
export const run = async (page: Page, serial: string, options: { out?: string; label?: string } = {}) => {
  const frame = await page.evaluate(() => {
    const img = document.querySelector<HTMLImageElement>('[data-stage] .viewer-frame[aria-current="true"] img.frame-img')
      ?? document.querySelector<HTMLImageElement>('[data-stage] img.frame-img')
    const stage = document.querySelector<HTMLElement>('[data-stage]')
    if (!img || !stage) return null
    const r = img.getBoundingClientRect()
    const s = stage.getBoundingClientRect()
    return {
      src: img.currentSrc || img.src, natural: { width: img.naturalWidth, height: img.naturalHeight },
      rect: { x: r.x, y: r.y, width: r.width, height: r.height }, stage: { x: s.x, y: s.y, width: s.width, height: s.height },
      innerWidth: window.innerWidth, innerHeight: window.innerHeight, dpr: window.devicePixelRatio,
      colorSpace: (() => { try { return document.createElement('canvas').getContext('2d')?.getContextAttributes().colorSpace ?? null } catch { return null } })(),
    }
  })
  // A foldable has two displays; pick the one the WebView is actually on
  // by matching its pixel width to the viewport × DPR, not the first id.
  const ids = [...adb(['shell', 'dumpsys', 'SurfaceFlinger', '--display-id'], serial).matchAll(/Display (\d+) \(/g)].map((m) => m[1]!)
  let bytes = new Uint8Array(0), raster: ReturnType<typeof decodePng> | null = null, displayId: string | undefined
  if (frame) {
    let best = Infinity
    for (const id of ids) {
      const shot = new Uint8Array(adbBytes(['exec-out', 'screencap', '-d', id, '-p'], serial))
      if (shot[0] !== 0x89 || shot[1] !== 0x50) continue // an OFF display answers with a warning, not a PNG
      const r = decodePng(shot)
      const err = Math.abs(r.width / frame.innerWidth - frame.dpr)
      if (err < best) { best = err; bytes = shot; raster = r; displayId = id }
    }
  }
  if (!bytes.length || !raster) {
    bytes = new Uint8Array(adbBytes(['exec-out', 'screencap', ...(displayId ? ['-d', displayId] : []), '-p'], serial))
    if (bytes[0] !== 0x89 || bytes[1] !== 0x50) throw new Error('screencap returned no PNG (display off or unsupported)')
    raster = decodePng(bytes)
  }
  const scale = frame ? raster.width / frame.innerWidth : 1
  const toDevice = (r: { x: number; y: number; width: number; height: number }) => ({ x: r.x * scale, y: r.y * scale, width: r.width * scale, height: r.height * scale })
  const out = options.out ?? `/tmp/hdr-render-${serial}-${Date.now()}.png`
  writeFileSync(out, bytes)
  const settings = (table: string) => adb(['shell', 'settings', 'list', table], serial).split('\n').filter((l) => /hdr|brightness|color_mode|display_color/i.test(l))
  const display = adb(['shell', 'dumpsys', 'display'], serial)
  const hdr = [...display.matchAll(/hdrCapabilities HdrCapabilities\{[^}]*\}/g)].map((m) => m[0])
  const ratio = [...display.matchAll(/hdrSdrRatio ([\d.]+)/g)].map((m) => Number(m[1]))
  return {
    label: options.label ?? null,
    frame, capture: { path: out, width: raster.width, height: raster.height, scale },
    luminance: frame ? { image: lumaStats(raster, toDevice(frame.rect)), stage: lumaStats(raster, toDevice(frame.stage)) } : null,
    displayCaps: await displayCaps(page, serial),
    device: { displayId, hdrCapabilities: hdr, hdrSdrRatio: ratio, system: settings('system'), secure: settings('secure'), global: settings('global') },
    note: 'Screenshots are tone-mapped: at255/clippedChannels are SDR-ceiling evidence, not headroom. Human comparison is the pass criterion.',
  }
}