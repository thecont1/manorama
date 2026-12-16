import type { Page } from '@playwright/test'
import { injectProbes } from '../inject'

export const name = 'display-caps'

export const run = async (page: Page) => {
  await injectProbes(page)
  return page.evaluate(() => {
    const { probeHdrInShell } = (window as unknown as { __manoramaProbes: { probeHdrInShell(doc: Pick<Document, 'createElement'>): unknown } }).__manoramaProbes
    const queries = ['(dynamic-range: high)', '(dynamic-range: standard)', '(video-dynamic-range: high)', '(color-gamut: srgb)', '(color-gamut: p3)', '(color-gamut: rec2020)', '(min-monochrome: 0)']
    const canvas = document.createElement('canvas')
    // A context that ignores the colour-space request still exists; only a
    // context reporting display-p3 counts, as probeHdrInShell does.
    const p3 = (() => {
      try {
        const ctx = canvas.getContext('2d', { colorSpace: 'display-p3' })
        return !!ctx && ctx.getContextAttributes?.().colorSpace === 'display-p3'
      } catch { return false }
    })()
    return {
      media: Object.fromEntries(queries.map((q) => [q, matchMedia(q).matches])),
      canvasDisplayP3: p3,
      canvasColorSpace: canvas.getContext('2d')?.getContextAttributes().colorSpace,
      screenColorDepth: screen.colorDepth,
      appHdrReport: probeHdrInShell(document),
    }
  })
}