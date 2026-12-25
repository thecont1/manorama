import { describe, expect, test } from 'bun:test'
import { defaultGallerySettings, loadStoredGallerySettings, normalizeGallerySettings, saveGallerySettings, shouldAutoSpread } from './gallery-settings'
import { resolveFoldLayout } from './fold'
import type { GalleryManifest } from './imagesource'

const manifest: GalleryManifest = { slug: 'book', title: 'Book', caption: '', date: '', images: [] }
const viewport = { width: 841, height: 701 }
const nativeBook = resolveFoldLayout({ viewport, native: {
  orientation: 'VERTICAL', state: 'HALF_OPENED',
  segments: [{ x: 0, y: 0, width: 420.5, height: 701 }, { x: 420.5, y: 0, width: 420.5, height: 701 }],
} })

describe('book-pose gallery preference', () => {
  test('defaults off for new and legacy settings', () => {
    expect(defaultGallerySettings(manifest).autoSpreadInBookPose).toBe(false)
    expect(normalizeGallerySettings({}, manifest).autoSpreadInBookPose).toBe(false)
    for (const value of ['true', 1, null, {}, []]) {
      expect(normalizeGallerySettings({ autoSpreadInBookPose: value }, manifest).autoSpreadInBookPose).toBe(false)
    }
  })

  test('normalizes only actual boolean choices', () => {
    expect(normalizeGallerySettings({ autoSpreadInBookPose: true }, manifest).autoSpreadInBookPose).toBe(true)
    expect(normalizeGallerySettings({ autoSpreadInBookPose: false }, manifest).autoSpreadInBookPose).toBe(false)
  })

  test('requires opt-in, validated book posture and renderer eligibility', () => {
    const settings = defaultGallerySettings(manifest)
    expect(shouldAutoSpread(settings, nativeBook, true)).toBe(false)
    settings.autoSpreadInBookPose = true
    expect(shouldAutoSpread(settings, nativeBook, true)).toBe(true)
    expect(shouldAutoSpread(settings, nativeBook, false)).toBe(false)
    expect(shouldAutoSpread(settings, null, true)).toBe(false)
    expect(shouldAutoSpread(settings, { ...nativeBook, bookPose: false }, true)).toBe(false)
    expect(shouldAutoSpread(settings, { ...nativeBook, bookPose: undefined }, true)).toBe(false)
    expect(shouldAutoSpread(settings, resolveFoldLayout({ viewport }), true)).toBe(false)
  })

  test('persists each gallery independently through the existing serializer', () => {
    const globals = globalThis as unknown as { window?: unknown }
    const previous = globals.window
    const values = new Map<string, string>()
    globals.window = { localStorage: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value) },
    } }
    try {
      const defaults = defaultGallerySettings(manifest)
      saveGallerySettings('first', { ...defaults, autoSpreadInBookPose: true })
      saveGallerySettings('second', { ...defaults, autoSpreadInBookPose: false })
      expect(loadStoredGallerySettings('first', defaults).autoSpreadInBookPose).toBe(true)
      expect(loadStoredGallerySettings('second', defaults).autoSpreadInBookPose).toBe(false)
      expect(loadStoredGallerySettings('third', defaults).autoSpreadInBookPose).toBe(false)
      saveGallerySettings('first', { ...defaults, autoSpreadInBookPose: false })
      expect(loadStoredGallerySettings('first', defaults).autoSpreadInBookPose).toBe(false)
    } finally {
      globals.window = previous
    }
  })
})
