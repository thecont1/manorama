import { inflateSync } from 'node:zlib'

export type Raster = { width: number; height: number; channels: 3 | 4; data: Uint8Array }

/** Minimal PNG reader for the 8-bit non-interlaced RGB/RGBA files that
 *  `adb screencap` and Playwright produce. Enough to measure luminance;
 *  not a general decoder (no palette, 16-bit, interlace or tRNS). */
export const decodePng = (bytes: Uint8Array): Raster => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (view.getUint32(0) !== 0x89504e47) throw new Error('not a PNG')
  let width = 0, height = 0, depth = 0, color = 0, interlace = 0
  const idat: Uint8Array[] = []
  for (let i = 8; i + 12 <= bytes.length;) {
    const len = view.getUint32(i)
    const type = String.fromCharCode(bytes[i + 4]!, bytes[i + 5]!, bytes[i + 6]!, bytes[i + 7]!)
    const body = bytes.subarray(i + 8, i + 8 + len)
    if (type === 'IHDR') {
      const v = new DataView(body.buffer, body.byteOffset, body.byteLength)
      width = v.getUint32(0); height = v.getUint32(4); depth = body[8]!; color = body[9]!; interlace = body[12]!
    } else if (type === 'IDAT') idat.push(body)
    else if (type === 'IEND') break
    i += 12 + len
  }
  if (depth !== 8 || interlace !== 0 || (color !== 2 && color !== 6)) throw new Error(`unsupported PNG (depth ${depth}, color ${color}, interlace ${interlace})`)
  const channels = color === 6 ? 4 : 3
  const raw = inflateSync(Buffer.concat(idat.map((b) => Buffer.from(b))))
  const stride = width * channels
  const out = new Uint8Array(height * stride)
  let p = 0
  for (let y = 0; y < height; y += 1) {
    const filter = raw[p++]!
    const row = y * stride, prev = row - stride
    for (let x = 0; x < stride; x += 1) {
      const a = x >= channels ? out[row + x - channels]! : 0
      const b = y > 0 ? out[prev + x]! : 0
      const c = x >= channels && y > 0 ? out[prev + x - channels]! : 0
      const v = raw[p++]!
      let value: number
      switch (filter) {
        case 0: value = v; break
        case 1: value = v + a; break
        case 2: value = v + b; break
        case 3: value = v + ((a + b) >> 1); break
        case 4: {
          const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c)
          value = v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c); break
        }
        default: throw new Error(`bad filter ${filter}`)
      }
      out[row + x] = value & 0xff
    }
  }
  return { width, height, channels, data: out }
}

export type LumaStats = { pixels: number; peak: number; mean: number; p99: number; top1Mean: number; above90: number; above95: number; at255: number; clippedChannels: number }

/** Relative luminance (Rec.709) over a rect, 0–1. `at255` and
 *  `clippedChannels` say how much of the rect sits at the SDR ceiling —
 *  a tone-mapped screenshot cannot show headroom above it, so these are
 *  ceiling evidence, not HDR proof. */
export const lumaStats = (r: Raster, rect?: { x: number; y: number; width: number; height: number }): LumaStats => {
  const x0 = Math.max(0, Math.floor(rect?.x ?? 0)), y0 = Math.max(0, Math.floor(rect?.y ?? 0))
  const x1 = Math.min(r.width, Math.ceil(rect ? rect.x + rect.width : r.width)), y1 = Math.min(r.height, Math.ceil(rect ? rect.y + rect.height : r.height))
  const values: number[] = []
  let clipped = 0
  for (let y = y0; y < y1; y += 1) for (let x = x0; x < x1; x += 1) {
    const i = (y * r.width + x) * r.channels
    const R = r.data[i]!, G = r.data[i + 1]!, B = r.data[i + 2]!
    if (R === 255 || G === 255 || B === 255) clipped += 1
    values.push(Math.round(((0.2126 * R + 0.7152 * G + 0.0722 * B) / 255) * 1e6) / 1e6)
  }
  values.sort((a, b) => a - b)
  const n = values.length
  const mean = values.reduce((s, v) => s + v, 0) / Math.max(1, n)
  const top = values.slice(Math.floor(n * 0.99))
  return {
    pixels: n, peak: values[n - 1] ?? 0, mean, p99: values[Math.floor(n * 0.99)] ?? 0,
    top1Mean: top.reduce((s, v) => s + v, 0) / Math.max(1, top.length),
    above90: values.filter((v) => v > 0.9).length / Math.max(1, n), above95: values.filter((v) => v > 0.95).length / Math.max(1, n),
    at255: values.filter((v) => v === 1).length / Math.max(1, n), clippedChannels: clipped / Math.max(1, n),
  }
}