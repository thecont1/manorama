import { describe, expect, test } from 'bun:test'
import { deflateSync } from 'node:zlib'
import { decodePng, lumaStats } from './png'

const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0 })
const crc32 = (b: Uint8Array) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 0xff]! ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0 }
const chunk = (type: string, body: Uint8Array) => {
  const out = new Uint8Array(12 + body.length); const v = new DataView(out.buffer)
  v.setUint32(0, body.length); out.set([...type].map((c) => c.charCodeAt(0)), 4); out.set(body, 8)
  v.setUint32(8 + body.length, crc32(out.subarray(4, 8 + body.length)))
  return out
}
/** Builds an 8-bit RGBA PNG with the given filter per row. */
const png = (w: number, h: number, pixels: number[][], filters: number[]) => {
  const ihdr = new Uint8Array(13); const v = new DataView(ihdr.buffer)
  v.setUint32(0, w); v.setUint32(4, h); ihdr[8] = 8; ihdr[9] = 6; ihdr[12] = 0
  const rows: number[] = []
  for (let y = 0; y < h; y++) { rows.push(filters[y]!); rows.push(...pixels[y]!) }
  return Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...chunk('IHDR', ihdr), ...chunk('IDAT', new Uint8Array(deflateSync(Buffer.from(rows)))), ...chunk('IEND', new Uint8Array(0))])
}

describe('png reader', () => {
  test('reads filter 0 rows', () => {
    const r = decodePng(png(2, 1, [[10, 20, 30, 255, 200, 210, 220, 255]], [0]))
    expect(r).toMatchObject({ width: 2, height: 1, channels: 4 })
    expect([...r.data]).toEqual([10, 20, 30, 255, 200, 210, 220, 255])
  })
  test('unfilters Sub, Up, Average and Paeth', () => {
    // row0 raw [100,100,100,255, 150,150,150,255]; encode row0 with Sub, row1 (same values) with Up, row2 with Average, row3 with Paeth
    const base = [100, 100, 100, 255, 150, 150, 150, 255]
    const sub = [100, 100, 100, 255, 50, 50, 50, 0]
    const up = [0, 0, 0, 0, 0, 0, 0, 0]
    const avg = [50, 50, 50, 128, 25, 25, 25, 0] // base - floor((a+b)/2): first pixel a=0, second a=first pixel
    const r = decodePng(png(2, 4, [sub, up, avg, up], [1, 2, 3, 4]))
    for (let y = 0; y < 4; y++) expect([...r.data.subarray(y * 8, y * 8 + 8)]).toEqual(base)
  })
  test('rejects a 16-bit PNG rather than guessing', () => {
    const ihdr = new Uint8Array(13); const v = new DataView(ihdr.buffer); v.setUint32(0, 1); v.setUint32(4, 1); ihdr[8] = 16; ihdr[9] = 6
    expect(() => decodePng(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...chunk('IHDR', ihdr)]))).toThrow('unsupported')
  })
})

describe('luminance stats', () => {
  const solid = (v: number, w = 4, h = 4) => ({ width: w, height: h, channels: 4 as const, data: Uint8Array.from(Array.from({ length: w * h }, () => [v, v, v, 255]).flat()) })
  test('a mid-grey rect has its luminance and no ceiling pixels', () => {
    const s = lumaStats(solid(128))
    expect(s.peak).toBeCloseTo(128 / 255, 5); expect(s.at255).toBe(0); expect(s.clippedChannels).toBe(0); expect(s.pixels).toBe(16)
  })
  test('white reads at the ceiling', () => {
    const s = lumaStats(solid(255))
    expect(s.peak).toBe(1); expect(s.at255).toBe(1); expect(s.clippedChannels).toBe(1)
  })
  test('a rect limits the sample', () => {
    const r = solid(0); for (let i = 0; i < 4; i++) { const o = ((1 * 4) + 1) * 4; r.data[o] = r.data[o + 1] = r.data[o + 2] = 255 }
    expect(lumaStats(r, { x: 1, y: 1, width: 1, height: 1 }).peak).toBe(1)
    expect(lumaStats(r, { x: 0, y: 0, width: 1, height: 1 }).peak).toBe(0)
  })
})