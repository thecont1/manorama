import type { Page } from '@playwright/test'
import { injectProbes, readEnvInsets } from '../inject'

export const name = 'fold-segments'

export const run = async (page: Page) => {
  await injectProbes(page)
  const segmentEnv = await readEnvInsets(page, [
    'env(viewport-segment-left 0 0, 0px)', 'env(viewport-segment-top 0 0, 0px)', 'env(viewport-segment-width 0 0, 0px)', 'env(viewport-segment-height 0 0, 0px)',
    'env(viewport-segment-left 1 0, 0px)', 'env(viewport-segment-top 1 0, 0px)', 'env(viewport-segment-width 1 0, 0px)', 'env(viewport-segment-height 1 0, 0px)',
    'env(viewport-segment-left 0 1, 0px)', 'env(viewport-segment-top 0 1, 0px)', 'env(viewport-segment-width 0 1, 0px)', 'env(viewport-segment-height 0 1, 0px)',
  ])
  const app = await page.evaluate(() => {
    const { readRuntimeFoldLayout } = (window as unknown as { __manoramaProbes: { readRuntimeFoldLayout(): unknown } }).__manoramaProbes
    const queries = ['(horizontal-viewport-segments: 2)', '(vertical-viewport-segments: 2)', '(horizontal-viewport-segments: 1)', '(vertical-viewport-segments: 1)', '(device-posture: folded)', '(device-posture: continuous)']
    return {
      media: Object.fromEntries(queries.map((q) => [q, matchMedia(q).matches])),
      appFoldLayout: readRuntimeFoldLayout(),
      viewport: { innerWidth: innerWidth, innerHeight: innerHeight },
      iosLayoutSnapshot: '__MANORAMA_IOS_LAYOUT__' in window,
    }
  })
  return { segmentEnv, ...app }
}