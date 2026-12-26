import { describe, expect, test } from 'bun:test'
import { largerRenditions } from './thumbnail-rendition'

const need = { width: 700, height: 500 }

describe('larger thumbnail renditions', () => {
  test('Google Photos is asked by height, never past the photograph', () => {
    const thumb = 'https://manorama.xyz/api/gphotos/image?u=x&r=h256'
    expect(largerRenditions(thumb, undefined, need, 3000)).toEqual(['https://manorama.xyz/api/gphotos/image?u=x&r=h512'])
    expect(largerRenditions(thumb, undefined, { width: 900, height: 900 }, 3000)[0]).toContain('r=h1024')
    expect(largerRenditions(thumb, undefined, need, 400)[0]).toContain('r=h400')
    expect(largerRenditions(thumb, undefined, need, 256)).toEqual([])
  })

  test('Drive offers the middle size, then the large one an older proxy knows', () => {
    const thumb = '/api/drive/thumbnail?id=a&size=w256&rk=k'
    expect(largerRenditions(thumb, undefined, need, 3000)).toEqual(['/api/drive/thumbnail?id=a&size=w1024&rk=k', '/api/drive/thumbnail?id=a&size=w2048&rk=k'])
    expect(largerRenditions(thumb, undefined, { width: 1500, height: 900 }, 3000)).toEqual(['/api/drive/thumbnail?id=a&size=w2048&rk=k'])
  })

  test('Dropbox already at its largest has nothing more to give', () => {
    expect(largerRenditions('/api/dropbox/thumbnail?filename=a', undefined, need, 3000)[0]).toContain('size=w1024h768')
    expect(largerRenditions('/api/dropbox/thumbnail?filename=a&size=w2048h1536', undefined, { width: 1500, height: 900 }, 3000)).toEqual([])
  })

  test('an iCloud album falls back to its web-sized still, and never to a camera original', () => {
    const still = '/api/icloud/image?album=A&photo=P&c=large'
    expect(largerRenditions('/api/icloud/image?album=A&photo=P&c=small', still, need, 3000)).toEqual([still])
    expect(largerRenditions('/api/icloud/image?album=A&photo=P&c=small', undefined, need, 3000)).toEqual([])
    const ck = (field: string) => `/api/icloud/image?album=A&photo=P&c=${field}&v=ck`
    expect(largerRenditions(ck('resJPEGThumbRes'), ck('resOriginalRes'), need, 3000)).toEqual([ck('resJPEGMedRes')])
    expect(largerRenditions(ck('resJPEGThumbRes'), ck('resJPEGFullRes'), need, 3000)).toEqual([ck('resJPEGMedRes'), ck('resJPEGFullRes')])
  })

  test('anything without a provider URL is left alone', () => {
    expect(largerRenditions('blob:x', undefined, need, 3000)).toEqual([])
    expect(largerRenditions('', '', need, 3000)).toEqual([])
    expect(largerRenditions('data:image/png;base64,AA', 'https://example.test/a.jpg', need, 3000)).toEqual([])
  })
})
