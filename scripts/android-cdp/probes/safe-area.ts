import type { Page } from '@playwright/test'
import { injectProbes, readEnvInsets } from '../inject'

export const name = 'safe-area'

export const run = async (page: Page) => {
  await injectProbes(page)
  const env = await readEnvInsets(page, ['env(safe-area-inset-top, 0px)', 'env(safe-area-inset-right, 0px)', 'env(safe-area-inset-bottom, 0px)', 'env(safe-area-inset-left, 0px)'])
  const app = await page.evaluate(() => {
    const { measureSafeAreaInsets } = (window as unknown as { __manoramaProbes: { measureSafeAreaInsets(): { top: number; right: number; bottom: number; left: number } } }).__manoramaProbes
    const layout = document.querySelector<HTMLElement>('.native-library-layout')
    const style = layout ? getComputedStyle(layout) : null
    return {
      appProbe: measureSafeAreaInsets(),
      libraryLayout: layout ? {
        paddingTop: style!.paddingTop, paddingRight: style!.paddingRight, paddingBottom: style!.paddingBottom, paddingLeft: style!.paddingLeft,
        inlineStyle: layout.getAttribute('style'),
      } : null,
    }
  })
  return { env, ...app }
}