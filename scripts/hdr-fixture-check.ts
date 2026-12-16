/* Reports whether each HDR fixture carries a gain map, without modifying
 * anything. JPEG: APP2 MPF (multi-picture) plus the hdrgm / GContainer XMP
 * that Ultra HDR and Adobe gain maps write, and the number of embedded
 * JPEG images. HEIC/AVIF (ISO-BMFF): item infos and auxiliary references —
 * Apple Adaptive HDR uses `urn:com:apple:photo:2020:aux:hdrgainmap`, AVIF
 * gain maps `urn:aom:hdr:gainmap` (or a `gain`/`altr` reference to a second
 * image item).
 *
 *   bun scripts/hdr-fixture-check.ts                 # every file in fixtures/hdr
 *   bun scripts/hdr-fixture-check.ts <file> [...]
 *   bun scripts/hdr-fixture-check.ts --extract-primary <jpeg> <out.jpg>
 *
 * --extract-primary copies the first embedded JPEG byte-for-byte (the SDR
 * rendition the camera wrote) — no decode, no re-encode. */
import { readdirSync, readFileSync, writeFileSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

type Segment = { marker: number; offset: number; length: number; payload: Uint8Array }

const jpegSegments = (bytes: Uint8Array): { segments: Segment[]; primaryEnd: number | null } => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const segments: Segment[] = []
  let i = 2
  const primaryEnd: number | null = null
  while (i + 4 <= bytes.length && bytes[i] === 0xff) {
    const marker = bytes[i + 1]!
    if (marker === 0xda) { // SOS: entropy data until EOI; a following SOI starts image 2
      let j = i + 2 + view.getUint16(i + 2)
      while (j + 1 < bytes.length) {
        if (bytes[j] === 0xff && bytes[j + 1] === 0xd9) {
          // Cameras may write the primary's MPF/XMP after its EOI, before
          // the second image. The primary ends where image 2 begins.
          let k = j + 2
          while (k + 1 < bytes.length) {
            if (bytes[k] === 0xff && bytes[k + 1] === 0xd8) return { segments, primaryEnd: k }
            if (bytes[k] !== 0xff) { k += 1; continue }
            const m = bytes[k + 1]!
            if (m === 0x00 || m === 0xff || (m >= 0xd0 && m <= 0xd7)) { k += 1; continue }
            const len = view.getUint16(k + 2)
            segments.push({ marker: m, offset: k, length: len, payload: bytes.subarray(k + 4, k + 2 + len) })
            k += 2 + len
          }
          return { segments, primaryEnd: bytes.length }
        }
        j += 1
      }
      // SOS but no EOI: a truncated image has no primary boundary to extract.
      return { segments, primaryEnd: null }
    }
    const length = view.getUint16(i + 2)
    segments.push({ marker, offset: i, length, payload: bytes.subarray(i + 4, i + 2 + length) })
    i += 2 + length
  }
  return { segments, primaryEnd }
}

const text = (bytes: Uint8Array) => new TextDecoder('latin1').decode(bytes)

const checkJpeg = (bytes: Uint8Array) => {
  const { segments, primaryEnd } = jpegSegments(bytes)
  const app2 = segments.filter((s) => s.marker === 0xe2)
  const mpf = app2.some((s) => text(s.payload.subarray(0, 4)) === 'MPF\0')
  const xmp = segments.filter((s) => s.marker === 0xe1 && text(s.payload).includes('ns.adobe.com/xap/1.0/')).map((s) => text(s.payload)).join('\n')
  const hdrgm = /hdrgm:|http:\/\/ns\.adobe\.com\/hdrgm\/1\.0\//.test(xmp)
  const container = /Container:Directory|GContainer/.test(xmp)
  const icc = app2.some((s) => text(s.payload.subarray(0, 12)) === 'ICC_PROFILE\0')
  const images = primaryEnd && primaryEnd < bytes.length - 1 && bytes[primaryEnd] === 0xff && bytes[primaryEnd + 1] === 0xd8 ? 2 : 1
  const fields = Object.fromEntries([...xmp.matchAll(/hdrgm:(\w+)="([^"]*)"/g)].map((m) => [m[1]!, m[2]!]))
  return { format: 'jpeg', gainMap: mpf && hdrgm && images === 2, mpf, hdrgmXmp: hdrgm, containerXmp: container, icc, embeddedImages: images, primaryEnd, hdrgmFields: fields, bytes: bytes.length }
}

type Box = { type: string; offset: number; size: number; body: Uint8Array }
const boxes = (bytes: Uint8Array, start = 0, end = bytes.length): Box[] => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const out: Box[] = []
  for (let i = start; i + 8 <= end;) {
    let size = view.getUint32(i)
    const type = text(bytes.subarray(i + 4, i + 8))
    let header = 8
    if (size === 1) { size = Number(view.getBigUint64(i + 8)); header = 16 }
    if (size === 0) size = end - i
    if (size < header || i + size > end) break
    out.push({ type, offset: i, size, body: bytes.subarray(i + header, i + size) })
    i += size
  }
  return out
}

const checkIsoBmff = (bytes: Uint8Array) => {
  const top = boxes(bytes)
  const ftyp = top.find((b) => b.type === 'ftyp')
  const brands = ftyp ? [...text(ftyp.body).matchAll(/[a-z0-9]{4}/gi)].map((m) => m[0]) : []
  const meta = top.find((b) => b.type === 'meta')
  const children = meta ? boxes(meta.body, 4) : []
  const iinf = children.find((b) => b.type === 'iinf')
  const items: Array<{ id: number; type: string; name: string }> = []
  if (iinf) {
    // iinf is a FullBox: version/flags, then a 2-byte (v0) or 4-byte (v1+)
    // entry count, then the infe boxes.
    const countBytes = iinf.body[0] === 0 ? 2 : 4
    for (const infe of boxes(iinf.body, 4 + countBytes).filter((b) => b.type === 'infe')) {
      const v = infe.body[0]!
      const p = 4
      const view = new DataView(infe.body.buffer, infe.body.byteOffset + p)
      const idBytes = v >= 3 ? 4 : 2
      const id = v >= 3 ? view.getUint32(0) : view.getUint16(0)
      const type = text(infe.body.subarray(p + idBytes + 2, p + idBytes + 6))
      const name = text(infe.body.subarray(p + idBytes + 6)).split('\0')[0] ?? ''
      items.push({ id, type, name })
    }
  }
  const iref = children.find((b) => b.type === 'iref')
  // Each SingleItemTypeReferenceBox is from_item_ID, then reference_count,
  // then the target IDs; ID width follows the iref version.
  const idBytes = iref && iref.body[0] === 0 ? 2 : 4
  const refs = iref ? boxes(iref.body, 4).map((b) => ({ type: b.type, from: new DataView(b.body.buffer, b.body.byteOffset).getUint16(0), count: new DataView(b.body.buffer, b.body.byteOffset).getUint16(idBytes) })) : []
  // Auxiliary type URNs live in auxC properties (Apple writes the gain-map
  // URN there, not in the item name) as well as in item names.
  const ipco = children.filter((b) => b.type === 'iprp').flatMap((b) => boxes(b.body).filter((c) => c.type === 'ipco'))
  const auxTypes = [
    ...items.map((i) => i.name),
    ...ipco.flatMap((b) => boxes(b.body).filter((c) => c.type === 'auxC').map((c) => text(c.body.subarray(4)).split('\0')[0] ?? '')),
  ].filter((n) => n.startsWith('urn:'))
  const appleGain = auxTypes.some((n) => /apple.*hdrgainmap/i.test(n))
  // AVIF 1.2 can carry the gain map as a `tmap` derived item with the base
  // and gain map as its `dimg` inputs, without any URN or `gain` reference.
  // An `altr` group alone is not evidence.
  const tmapInputs = items.some((i) => i.type === 'tmap') && refs.some((r) => r.type === 'dimg' && r.count >= 2)
  const avifGain = auxTypes.some((n) => /aom:hdr:gainmap|iso:21496:1/i.test(n)) || refs.some((r) => r.type === 'gain') || tmapInputs
  const ispe = ipco.flatMap((c) => boxes(c.body).filter((d) => d.type === 'ispe'))
  return { format: brands.includes('avif') ? 'avif' : 'heif', brands, gainMap: appleGain || avifGain, appleHdrGainMap: appleGain, avifGainMap: avifGain, items, auxTypes, refs, imageSizes: ispe.map((b) => ({ width: new DataView(b.body.buffer, b.body.byteOffset).getUint32(4), height: new DataView(b.body.buffer, b.body.byteOffset).getUint32(8) })), bytes: bytes.length }
}

export const checkFile = (path: string) => {
  const bytes = readFileSync(path)
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return { path, ...checkJpeg(bytes) }
  if (text(bytes.subarray(4, 8)) === 'ftyp') return { path, ...checkIsoBmff(bytes) }
  return { path, format: 'unknown', gainMap: false, bytes: bytes.length }
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  if (args[0] === '--extract-primary') {
    const [, src, out] = args
    const bytes = readFileSync(src!)
    const { segments, primaryEnd } = jpegSegments(bytes)
    if (!primaryEnd) throw new Error('no primary JPEG boundary found')
    // Some cameras (Motorola) write the MPF and hdrgm XMP on the primary
    // image too. Drop those marker segments so the control is plain SDR;
    // the compressed image bytes are copied untouched.
    const drop = segments.filter((s) =>
      (s.marker === 0xe2 && text(s.payload.subarray(0, 4)) === 'MPF\0') ||
      (s.marker === 0xe1 && /hdrgm:|Container:Directory/.test(text(s.payload))))
    let outBytes = bytes.subarray(0, primaryEnd)
    for (const s of [...drop].reverse()) {
      outBytes = Uint8Array.from([...outBytes.subarray(0, s.offset), ...outBytes.subarray(s.offset + 2 + s.length)])
    }
    writeFileSync(out!, outBytes)
    process.stderr.write(`wrote ${out} (${outBytes.length} bytes; primary image byte-exact, ${drop.length} gain-map marker segments removed)\n`)
  } else {
    const dir = fileURLToPath(new URL('../fixtures/hdr/', import.meta.url))
    const files = args.length ? args : readdirSync(dir).filter((f) => /\.(jpe?g|heic|heif|avif)$/i.test(f) && statSync(`${dir}${f}`).isFile()).sort().map((f) => `${dir}${f}`)
    process.stdout.write(`${JSON.stringify(files.map(checkFile), null, 2)}\n`)
  }
}