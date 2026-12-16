import type { Page } from '@playwright/test'
import { injectProbes } from '../inject'

export const name = 'fps'

export const run = async (page: Page) => {
  await injectProbes(page)
  return page.evaluate(async () => {
    const { measureFrameRate } = (window as unknown as { __manoramaProbes: { measureFrameRate(o: { frames?: number; requestFrame: (cb: (t: number) => number) => number }): Promise<{ frames: number; durationMs: number; framesPerSecond: number }> } }).__manoramaProbes
    const requestFrame = (cb: (t: number) => number) => requestAnimationFrame(cb)
    // Two windows: the first can land while the page is still settling.
    const warm = await measureFrameRate({ frames: 30, requestFrame })
    const sample = await measureFrameRate({ frames: 120, requestFrame })
    return { warm, sample, visibility: document.visibilityState, hasFocus: document.hasFocus() }
  })
}