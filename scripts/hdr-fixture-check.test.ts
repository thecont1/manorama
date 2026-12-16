import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkFile } from './hdr-fixture-check'

const seg = (marker: number, payload: Uint8Array) => {
  const len = payload.length + 2
  return Uint8Array.from([0xff, marker, len >> 8, len & 0xff, ...payload])
}
const str = (s: string) => new TextEncoder().encode(s)
const jpeg = (parts: Uint8Array[]) => Uint8Array.from([0xff, 0xd8, ...parts.flatMap((p) => [...p]), 0xff, 0xda, 0, 6, 1, 0, 0, 63, 0, 0x11, 0x22, 0xff, 0xd9])
const XMP = str('http://ns.adobe.com/xap/1.0/\0<x:xmpmeta xmlns:hdrgm="http://ns.adobe.com/hdrgm/1.0/" hdrgm:Version="1.0" hdrgm:GainMapMax="2.3"><Container:Directory/></x:xmpmeta>')

const dir = mkdtempSync(join(tmpdir(), 'hdr-check-'))
const write = (name: string, bytes: Uint8Array) => { const p = join(dir, name); writeFileSync(p, bytes); return p }

describe('hdr fixture check', () => {
  test('a plain JPEG has no gain map', () => {
    const r = checkFile(write('plain.jpg', jpeg([seg(0xe0, str('JFIF\0abcde'))]))) as { gainMap: boolean; embeddedImages: number }
    expect(r.gainMap).toBe(false)
    expect(r.embeddedImages).toBe(1)
  })

  test('MPF + hdrgm XMP + a second image is an Ultra HDR gain map', () => {
    const primary = jpeg([seg(0xe0, str('JFIF\0abcde')), seg(0xe2, str('MPF\0xxxxxxxx')), seg(0xe1, XMP)])
    const second = jpeg([seg(0xe0, str('JFIF\0abcde'))])
    const r = checkFile(write('ultrahdr.jpg', Uint8Array.from([...primary, ...second]))) as { gainMap: boolean; mpf: boolean; hdrgmXmp: boolean; embeddedImages: number; hdrgmFields: Record<string, string> }
    expect(r).toMatchObject({ gainMap: true, mpf: true, hdrgmXmp: true, embeddedImages: 2 })
    expect(r.hdrgmFields.GainMapMax).toBe('2.3')
  })

  test('XMP alone without a second image is not a gain map', () => {
    const r = checkFile(write('xmp-only.jpg', jpeg([seg(0xe1, XMP)]))) as { gainMap: boolean; hdrgmXmp: boolean; embeddedImages: number }
    expect(r).toMatchObject({ gainMap: false, hdrgmXmp: true, embeddedImages: 1 })
  })

  test('an unknown file is reported, not guessed', () => {
    expect(checkFile(write('x.bin', str('not an image')))).toMatchObject({ format: 'unknown', gainMap: false })
  })

  test('a JPEG truncated after SOS has no primary boundary', () => {
    const full = jpeg([seg(0xe0, str('JFIF\0abcde'))])
    const truncated = full.subarray(0, full.length - 2) // drop the EOI
    const r = checkFile(write('truncated.jpg', truncated)) as { primaryEnd: number | null; embeddedImages: number }
    expect(r.primaryEnd).toBeNull()
    expect(r.embeddedImages).toBe(1)
  })
})

// ISO-BMFF: a minimal meta box with one infe item whose name is the Apple
// gain-map auxiliary URN, and one whose name is empty.
const box = (type: string, body: Uint8Array) => {
  const size = body.length + 8
  return Uint8Array.from([size >>> 24, (size >> 16) & 255, (size >> 8) & 255, size & 255, ...str(type), ...body])
}
const infe = (id: number, type: string, name: string) => {
  const body = Uint8Array.from([2, 0, 0, 0, id >> 8, id & 255, 0, 0, ...str(type), ...str(name), 0])
  return box('infe', body)
}
describe('hdr fixture check (ISO-BMFF)', () => {
  const heic = (items: Uint8Array[], brand: string, extra: Uint8Array[] = []) => {
    const meta = box('meta', Uint8Array.from([0, 0, 0, 0, ...box('iinf', Uint8Array.from([0, 0, 0, 0, 0, items.length, ...items.flatMap((i) => [...i])])), ...extra.flatMap((e) => [...e])]))
    return Uint8Array.from([...box('ftyp', str(`${brand}\0\0\0\0${brand}heic`)), ...meta])
  }
  test('an Apple hdrgainmap auxiliary item is a gain map', () => {
    const r = checkFile(write('apple.heic', heic([infe(1, 'hvc1', ''), infe(2, 'grid', 'urn:com:apple:photo:2020:aux:hdrgainmap')], 'heic'))) as { format: string; gainMap: boolean; appleHdrGainMap: boolean; items: unknown[] }
    expect(r).toMatchObject({ format: 'heif', gainMap: true, appleHdrGainMap: true })
    expect(r.items).toHaveLength(2)
  })
  test('an AVIF with a gain reference is a gain map', () => {
    // from_item_ID 7, reference_count 1 — the count is not the source ID.
    const iref = box('iref', Uint8Array.from([0, 0, 0, 0, ...box('gain', Uint8Array.from([0, 7, 0, 1, 0, 2]))]))
    const meta = box('meta', Uint8Array.from([0, 0, 0, 0, ...box('iinf', Uint8Array.from([0, 0, 0, 0, 0, 1, ...infe(1, 'av01', '')])), ...iref]))
    const bytes = Uint8Array.from([...box('ftyp', str('avif\0\0\0\0avifmif1')), ...meta])
    const r = checkFile(write('gain.avif', bytes)) as { format: string; gainMap: boolean; avifGainMap: boolean; refs: Array<{ type: string; from: number; count: number }> }
    expect(r).toMatchObject({ format: 'avif', gainMap: true, avifGainMap: true })
    expect(r.refs).toEqual([{ type: 'gain', from: 7, count: 1 }])
  })
  test('an AVIF tmap derived item with two dimg inputs is a gain map', () => {
    const iref = box('iref', Uint8Array.from([0, 0, 0, 0, ...box('dimg', Uint8Array.from([0, 3, 0, 2, 0, 1, 0, 2]))]))
    const meta = box('meta', Uint8Array.from([0, 0, 0, 0, ...box('iinf', Uint8Array.from([0, 0, 0, 0, 0, 3, ...infe(1, 'av01', ''), ...infe(2, 'av01', ''), ...infe(3, 'tmap', '')])), ...iref]))
    const bytes = Uint8Array.from([...box('ftyp', str('avif\0\0\0\0avifmif1')), ...meta])
    const r = checkFile(write('tmap.avif', bytes)) as { gainMap: boolean; avifGainMap: boolean }
    expect(r).toMatchObject({ gainMap: true, avifGainMap: true })
  })
  test('an altr group alone is not gain-map evidence', () => {
    const grpl = box('grpl', box('altr', Uint8Array.from([0, 0, 0, 1, 0, 2, 0, 1, 0, 2])))
    const meta = box('meta', Uint8Array.from([0, 0, 0, 0, ...box('iinf', Uint8Array.from([0, 0, 0, 0, 0, 2, ...infe(1, 'av01', ''), ...infe(2, 'av01', '')])), ...grpl]))
    const bytes = Uint8Array.from([...box('ftyp', str('avif\0\0\0\0avifmif1')), ...meta])
    expect(checkFile(write('altr.avif', bytes))).toMatchObject({ gainMap: false })
  })
  test('a plain HEIC has no gain map', () => {
    const r = checkFile(write('plain.heic', heic([infe(1, 'hvc1', '')], 'heic'))) as { gainMap: boolean }
    expect(r.gainMap).toBe(false)
  })
  test('the gain-map URN in an auxC property counts, as Apple writes it', () => {
    const iprp = box('iprp', box('ipco', box('auxC', Uint8Array.from([0, 0, 0, 0, ...str('urn:com:apple:photo:2020:aux:hdrgainmap'), 0]))))
    const r = checkFile(write('auxc.heic', heic([infe(1, 'hvc1', ''), infe(2, 'hvc1', '')], 'heic', [iprp]))) as { gainMap: boolean; appleHdrGainMap: boolean }
    expect(r).toMatchObject({ gainMap: true, appleHdrGainMap: true })
  })
})

afterAll(() => rmSync(dir, { recursive: true, force: true }))