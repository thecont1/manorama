import { describe, expect, test } from 'bun:test'
import { defaultGallerySettings, normalizeGallerySettings, shouldAutoSpread, type GallerySettings } from './gallery-settings'
import type { GalleryManifest } from './imagesource'

const manifest = {
  title: 'Album', caption: '', date: '2026-12-17',
  images: [{ id: 'a', alt: 'A', src: 'a.jpg' }],
} as unknown as GalleryManifest

const settings = (overrides: Partial<GallerySettings> = {}): GallerySettings => ({
  ...defaultGallerySettings(manifest),
  ...overrides,
})

describe('autoSpreadInBookPose setting', () => {
  test('defaults off', () => {
    expect(defaultGallerySettings(manifest).autoSpreadInBookPose).toBe(false)
  })

  test('normalization keeps a stored boolean and rejects non-booleans', () => {
    expect(normalizeGallerySettings({ autoSpreadInBookPose: true }, manifest).autoSpreadInBookPose).toBe(true)
    expect(normalizeGallerySettings({ autoSpreadInBookPose: 'yes' }, manifest).autoSpreadInBookPose).toBe(false)
    expect(normalizeGallerySettings({}, manifest).autoSpreadInBookPose).toBe(false)
  })
})

describe('shouldAutoSpread', () => {
  test('engages only when opted in, spread available, and a diptych', () => {
    expect(shouldAutoSpread(settings({ autoSpreadInBookPose: true }), 'diptych', true)).toBe(true)
  })

  test('default off never auto-spreads', () => {
    expect(shouldAutoSpread(settings(), 'diptych', true)).toBe(false)
  })

  test('no spread without a regular-width native layout', () => {
    expect(shouldAutoSpread(settings({ autoSpreadInBookPose: true }), 'diptych', false)).toBe(false)
  })

  test('a single-pane fold never auto-spreads', () => {
    expect(shouldAutoSpread(settings({ autoSpreadInBookPose: true }), 'single', true)).toBe(false)
    expect(shouldAutoSpread(settings({ autoSpreadInBookPose: true }), undefined, true)).toBe(false)
  })
})