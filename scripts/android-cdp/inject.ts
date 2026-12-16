import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Page } from '@playwright/test'

const repoRoot = fileURLToPath(new URL('../../', import.meta.url))

/** The probes reuse the app's own measurement code rather than a second
 *  implementation: the fps counter, the safe-area probe element, the fold
 *  resolver and the HDR probe are bundled once and exposed on the page as
 *  `window.__manoramaProbes`. Nothing is added to the app bundle. */
export const injectProbes = async (page: Page): Promise<void> => {
  if (await page.evaluate(() => '__manoramaProbes' in window)) return
  const dir = mkdtempSync(join(tmpdir(), 'manorama-cdp-'))
  try {
    const entry = join(dir, 'entry.ts')
    writeFileSync(entry, [
      `import { measureFrameRate } from ${JSON.stringify(join(repoRoot, 'native/lib/fps-probe.ts'))}`,
      `import { measureSafeAreaInsets, readRuntimeFoldLayout } from ${JSON.stringify(join(repoRoot, 'native/lib/fold.ts'))}`,
      `import { probeHdrInShell } from ${JSON.stringify(join(repoRoot, 'native/lib/hdr.ts'))}`,
      'Object.assign(window, { __manoramaProbes: { measureFrameRate, measureSafeAreaInsets, readRuntimeFoldLayout, probeHdrInShell } })',
    ].join('\n'))
    const built = await Bun.build({ entrypoints: [entry], target: 'browser', format: 'iife', minify: false })
    if (!built.success) throw new Error(built.logs.map((log) => String(log)).join('\n'))
    await page.addScriptTag({ content: await built.outputs[0]!.text() })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** Reads `env()` values the way the app does: a hidden element whose padding
 *  carries the env() expression, then the resolved computed padding. Raw
 *  custom properties return the unevaluated token and must not be parsed.
 *  Each expression gets its own element so any number can be read. */
export const readEnvInsets = (page: Page, expressions: string[]) => page.evaluate((list) => {
  const sides = ['top', 'right', 'bottom', 'left'] as const
  return list.map((expr) => {
    const side = sides[0]
    const probe = document.createElement('div')
    probe.style.cssText = `position:fixed;top:0;left:0;visibility:hidden;pointer-events:none;padding-${side}:${expr}`
    document.documentElement.appendChild(probe)
    try {
      return { expr, px: parseFloat(getComputedStyle(probe).getPropertyValue(`padding-${side}`)) }
    } finally { probe.remove() }
  })
}, expressions)