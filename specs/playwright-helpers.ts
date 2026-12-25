import { expect, type Page } from '@playwright/test'

export type CurtainDissolveObservation = {
  sawFading: boolean
  sawHidden: boolean
  transformWhileFading: string | null
  entryWhileFading: boolean | null
  wordClear: {
    whileFading: boolean
    beforeHidden: boolean
    curtainOpacity: number
  } | null
  classTimeline: string[]
}

/** Records the curtain dissolve inside the page before a gesture starts.
 *  Polling the transient `fading` class from Node races the fade under a
 *  parallel suite: the test process can resume after the class has already
 *  come off. Mutation records, transition events and animation-frame samples
 *  are owned by the page's event loop, so they retain the beat even when the
 *  assertion runs after the veil has hidden. */
export const watchCurtainDissolve = async (page: Page) => {
  const curtain = page.locator('[data-curtain]')
  await curtain.evaluate((element: HTMLElement) => {
    const probe: CurtainDissolveObservation = {
      sawFading: element.classList.contains('fading'),
      sawHidden: element.hidden,
      transformWhileFading: null,
      entryWhileFading: null,
      wordClear: null,
      classTimeline: [element.className],
    }
    ;(window as unknown as { __manoramaCurtainDissolve?: CurtainDissolveObservation }).__manoramaCurtainDissolve = probe
    const content = element.querySelector<HTMLElement>('.curtain-content')
    const noteFading = () => {
      if (!element.classList.contains('fading')) return
      probe.sawFading = true
      if (probe.transformWhileFading === null) {
        probe.transformWhileFading = getComputedStyle(element).transform
      }
      if (probe.entryWhileFading === null) {
        probe.entryWhileFading = document.body.classList.contains('gallery-entered')
      }
    }
    const captureWordClear = () => {
      if (!content || probe.wordClear !== null) return
      probe.wordClear = {
        whileFading: element.classList.contains('fading'),
        beforeHidden: !element.hidden,
        curtainOpacity: Number(getComputedStyle(element).opacity),
      }
    }
    element.addEventListener('transitionend', (event) => {
      if (event.propertyName === 'opacity' && event.target === content) captureWordClear()
    })
    const started = performance.now()
    const sample = () => {
      noteFading()
      if (content && probe.wordClear === null && Number(getComputedStyle(content).opacity) <= 0.01) captureWordClear()
      if (element.hidden) {
        probe.sawHidden = true
        return
      }
      if (performance.now() - started < 5000) requestAnimationFrame(sample)
    }
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        if (record.attributeName === 'class' && record.oldValue?.split(/\s+/).includes('fading')) {
          probe.sawFading = true
        }
      }
      noteFading()
      if (probe.classTimeline.at(-1) !== element.className) probe.classTimeline.push(element.className)
      if (element.hidden) {
        probe.sawHidden = true
        observer.disconnect()
      }
    })
    observer.observe(element, {
      attributes: true,
      attributeFilter: ['class', 'hidden'],
      attributeOldValue: true,
    })
    requestAnimationFrame(sample)
  })
  return curtain
}

export const readCurtainDissolveObservation = async (page: Page) =>
  page.evaluate(() => (window as unknown as { __manoramaCurtainDissolve?: CurtainDissolveObservation }).__manoramaCurtainDissolve)

/** Lifts the opening curtain through the island, not the pre-hydration boot
 *  script: a click landing before hydration is answered by curtain-boot,
 *  which dissolves the veil without the island's word fade or entered
 *  state, so later chrome and opacity assertions race a page that never
 *  entered. Waits for the island to be live first; no curtain, nothing to do. */
export const liftCurtain = async (page: Page) => {
  const curtain = page.locator('[data-curtain]')
  if ((await curtain.count()) === 0) return
  await expect(curtain).toBeVisible()
  await expect(page.locator('[component-name="/app/islands/Viewer.tsx"]')).toHaveAttribute('data-hono-live', '')
  await curtain.click()
  await expect(curtain).toBeHidden()
}

/** Summons the temporary viewer chrome the way visitors do — a stage
 *  tap — falling back to the skip button when the tap can't land
 *  (e.g. the stage is covered by an overlay the test opened). Waits for
 *  the bottom bar to report visible so callers can click straight on. */
export const showChrome = async (page: Page) => {
  const bottom = page.locator('[data-chrome-bottom]')
  if ((await bottom.count()) === 0 || !(await bottom.evaluate((el) => el.classList.contains('is-visible')).catch(() => false))) {
    const stage = page.locator('.viewer-stage')
    const box = await stage.boundingBox().catch(() => null)
    if (box) await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
  }
  if (!(await bottom.evaluate((el) => el.classList.contains('is-visible')).catch(() => false))) {
    await page.locator('.m-chrome-skip').evaluate((el: HTMLElement) => el.click())
  }
  await expect(bottom).toHaveClass(/is-visible/, { timeout: 10000 })
}
