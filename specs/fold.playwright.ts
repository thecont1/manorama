/// <reference types="node" />
import { expect, test, type Page } from '@playwright/test'
import type { GalleryImage } from '../app/lib/imagesource'

const nativeUrl = process.env.NATIVE_GALLERY_URL
const apiPattern = '**/api/gallery/**'
const svg = (label: string) => `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="640" height="900"><rect width="100%" height="100%" fill="#171817"/><text x="32" y="80" fill="#f3f0e8">${label}</text></svg>`)}>`

const manifest = {
  manifest: {
    slug: 'fold-fixture',
    title: 'Fold fixture',
    caption: 'A deterministic fold acceptance gallery.',
    date: '2026-09-24',
    images: [0, 1].map((index) => ({
      id: `fold-${index}`,
      filename: `fold-${index}.svg`,
      src: svg(`photograph ${index + 1}`),
      width: 640,
      height: 900,
      alt: `Fold photograph ${index + 1}`,
      c2pa: false,
      placeholder: svg(`placeholder ${index + 1}`),
    })),
  },
  settings: {
    title: 'Fold fixture',
    caption: 'A deterministic fold acceptance gallery.',
    date: '2026-09-24',
    curtainKicker: 'A single album',
    curtainPrompt: 'Tap, click, or press Enter to enter',
    defaultMode: 'strip',
    defaultShowCaptions: false,
    defaultShowArrows: false,
    imageCaptions: {},
    imageAlts: {},
  },
}

const foldImage = (index: number, overrides: Partial<GalleryImage> = {}): GalleryImage => ({
  ...manifest.manifest.images[0],
  id: `fold-${index}`,
  filename: `fold-${index}.svg`,
  src: svg(`photograph ${index + 1}`),
  alt: `Fold photograph ${index + 1}`,
  ...overrides,
})

const installIOSFold = async (page: Page) => {
  await page.addInitScript(() => {
    Object.assign(window, {
      __MANORAMA_IOS_LAYOUT__: {
        viewport: { width: 1440, height: 900 },
        horizontalSizeClass: 'regular',
        verticalSizeClass: 'regular',
        verticalBarEdge: 'unspecified',
        safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 },
        regions: [{ kind: 'division', active: true, frame: { x: 700, y: 0, width: 40, height: 900 } }],
      },
    })
  })
}

const openFoldFixture = async (
  page: Page,
  images: GalleryImage[] = Array.from({ length: 6 }, (_, index) => foldImage(index)),
) => {
  await installIOSFold(page)
  await page.route(apiPattern, (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      ...manifest,
      manifest: { ...manifest.manifest, images },
      settings: { ...manifest.settings, defaultMode: 'spread' },
    }),
  }))
  await page.goto(`${nativeUrl}/?owner=fixture&slug=fold-fixture`, { waitUntil: 'domcontentloaded' })
  await expect(page.locator('[data-curtain]')).toBeVisible()
  await page.locator('[data-curtain]').click()
  await expect(page.locator('[data-diptych-stage]')).toBeVisible()
  await expect(page.locator('[data-curtain]')).toBeHidden()
}

const seqLabel = (photo: number) => `Photograph ${photo} of 6 — open Fold fixture`

const describeIfConfigured = nativeUrl ? test.describe : test.describe.skip

describeIfConfigured('native fold runtime', () => {
  test('Android 841px: only a verified vertical hinge unlocks Spread', async ({ page }) => {
    await page.setViewportSize({ width: 841, height: 701 })
    await page.route(apiPattern, route => route.fulfill({ json: manifest }))
    await page.goto(`${nativeUrl}/?owner=fixture&slug=fold-fixture`, { waitUntil: 'domcontentloaded' })
    await page.locator('[data-curtain]').click({ timeout: 15000 })
    await expect(page.locator('[data-curtain]')).toBeHidden()
    const reveal = page.getByRole('button', { name: 'Show controls', exact: true })
    if (await reveal.isVisible()) await reveal.press('Enter')
    await page.getByRole('button', { name: 'Gallery Settings', exact: true }).click()
    const spread = page.getByRole('radio', { name: 'Spread', exact: true })
    const toggle = page.getByRole('switch', { name: 'Spread in book pose' })
    await expect(page.getByRole('radio', { name: 'Strip', exact: true })).toBeChecked()
    await expect(spread).toHaveCount(0)
    // Load the actual runtime after the web fixture has booted. Declaring
    // Android at startup also switches unrelated storage and auth plugins.
    await page.evaluate(async () => {
      const modulePath = '/lib/fold.ts'
      const runtime: typeof import('../native/lib/fold') = await import(modulePath)
      Object.assign(window, { androidBridge: {} })
      const unsubscribe = await runtime.subscribeNativeFold(() => {
        window.dispatchEvent(new Event('manorama:layout'))
      }, {
        platform: 'android',
        bridge: {
          current: async () => ({ none: true }),
          addListener: async (_, notify) => {
            const receive = (event: Event) => notify((event as CustomEvent).detail)
            window.addEventListener('fixture-fold', receive)
            return { remove: () => window.removeEventListener('fixture-fold', receive) }
          },
        },
      })
      window.addEventListener('pagehide', unsubscribe, { once: true })
    })
    const fold = async (orientation: 'VERTICAL' | 'HORIZONTAL') => page.evaluate(value => {
      window.dispatchEvent(new CustomEvent('fixture-fold', { detail: {
        none: false, state: 'HALF_OPENED', orientation: value,
        bounds: value === 'VERTICAL'
          ? { left: 420.5, right: 420.5, top: 0, bottom: 701 }
          : { left: 0, right: 841, top: 350, bottom: 350 },
      } }))
    }, orientation)
    await fold('VERTICAL')
    await expect(spread).toBeVisible()
    await expect(toggle).not.toBeChecked()
    await toggle.click()
    await expect(spread).toBeChecked()
    await page.keyboard.press('Escape')
    const frames = page.locator('[data-diptych-frame] img')
    await expect(frames).toHaveCount(2)
    const left = (await frames.first().boundingBox())!
    const right = (await frames.last().boundingBox())!
    expect(left.width).toBeGreaterThan(0)
    expect(right.width).toBeGreaterThan(0)
    expect(left.x + left.width).toBeLessThanOrEqual(421)
    expect(right.x).toBeGreaterThanOrEqual(420)
    await fold('HORIZONTAL')
    await expect(page.locator('[data-stage]')).toHaveClass(/mode-strip/)
    await expect(frames).toHaveCount(0)
  })

  test.use({ viewport: { width: 1440, height: 900 } })

  test.beforeEach(async ({ page }) => {
    await page.route(apiPattern, (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(manifest),
    }))
  })

  test('keeps the ordinary strip on a one-segment viewport', async ({ page }) => {
    await page.goto(`${nativeUrl}/?owner=fixture&slug=fold-fixture`, { waitUntil: 'domcontentloaded' })
    await expect(page.locator('[data-curtain]')).toBeVisible()
    await page.locator('[data-curtain]').click()
    await expect(page.locator('[data-curtain]')).toBeHidden()
    await expect(page.locator('[data-track]')).toHaveCount(1)
    await expect(page.locator('[data-diptych-stage]')).toHaveCount(0)
    await expect(page.locator('[data-track] [data-index]')).toHaveCount(2)
  })

  test('an active division leaves ordinary Strip continuous and only moves its controls', async ({ page }) => {
    await installIOSFold(page)
    await page.goto(`${nativeUrl}/?owner=fixture&slug=fold-fixture`, { waitUntil: 'domcontentloaded' })
    await expect(page.locator('[data-curtain]')).toBeVisible()
    const curtainCopy = await page.locator('.curtain-content').boundingBox()
    expect(curtainCopy!.x).toBeGreaterThanOrEqual(740)
    await page.locator('[data-curtain]').click()
    await expect(page.locator('[data-track]')).toHaveCount(1)
    await expect(page.locator('[data-diptych-stage]')).toHaveCount(0)
    await expect(page.locator('[data-chrome-bottom]')).toHaveCSS('left', '740px')
    await page.keyboard.press('End')
    await page.keyboard.press('ArrowRight')
    const endcard = page.locator('[data-endcard]')
    await expect(endcard).not.toHaveAttribute('inert', '')
    await expect.poll(async () => (await endcard.boundingBox())?.x).toBeCloseTo(740, 0)
    const endcardBox = (await endcard.boundingBox())!
    expect(endcardBox.x + endcardBox.width).toBeCloseTo(1440, 0)
  })

  test('explicit Spread renders two physical panes and advances the active pane pair', async ({ page }) => {
    await page.addInitScript(() => {
      const nativeMatchMedia = window.matchMedia.bind(window)
      window.matchMedia = ((query: string) => {
        if (query !== '(horizontal-viewport-segments: 2)') return nativeMatchMedia(query)
        return {
          matches: true,
          media: query,
          onchange: null,
          addListener: () => undefined,
          removeListener: () => undefined,
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
          dispatchEvent: () => false,
        } as MediaQueryList
      }) as typeof window.matchMedia
      document.addEventListener('DOMContentLoaded', () => {
        const style = document.createElement('style')
        style.textContent = `:root {
          --manorama-segment-left-0: 0px;
          --manorama-segment-top-0: 0px;
          --manorama-segment-width-0: 680px;
          --manorama-segment-height-0: 900px;
          --manorama-segment-left-1: 760px;
          --manorama-segment-top-1: 0px;
          --manorama-segment-width-1: 680px;
          --manorama-segment-height-1: 900px;
        }`
        document.head.appendChild(style)
      })
    })
    await page.route(apiPattern, (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ...manifest, settings: { ...manifest.settings, defaultMode: 'spread' } }),
    }))
    await page.goto(`${nativeUrl}/?owner=fixture&slug=fold-fixture`, { waitUntil: 'domcontentloaded' })
    await expect(page.locator('[data-curtain]')).toBeVisible()
    await page.locator('[data-curtain]').click()
    await expect(page.locator('[data-diptych-stage]')).toBeVisible()
    await expect(page.locator('[data-diptych-frame]')).toHaveCount(2)
    const first = await page.locator('[data-diptych-frame="1"]').boundingBox()
    const second = await page.locator('[data-diptych-frame="2"]').boundingBox()
    expect(first).toMatchObject({ x: 8, y: 8, width: 664, height: 884 })
    expect(second).toMatchObject({ x: 768, y: 8, width: 604, height: 884 })
    await expect(page.locator('[data-diptych-frame="1"]')).toHaveAttribute('aria-current', 'true')
    await page.keyboard.press('ArrowRight')
    await expect(page.locator('[data-endcard]')).toHaveClass(/is-open/)
    await page.getByRole('button', { name: 'Rewind', exact: true }).click()
    await expect(page.locator('[data-endcard]')).not.toHaveClass(/is-open/)
    await expect(page.locator('[data-diptych-frame="1"]')).toHaveAttribute('data-image-id', 'fold-0')
  })

  test('aligns panes to physical segment origins despite safe-area insets', async ({ page }) => {
    await page.addInitScript(() => {
      Object.assign(window, {
        __MANORAMA_IOS_LAYOUT__: {
          viewport: { width: 1440, height: 900 },
          horizontalSizeClass: 'regular',
          verticalSizeClass: 'regular',
          verticalBarEdge: 'unspecified',
          safeAreaInsets: { top: 24, right: 16, bottom: 24, left: 16 },
          regions: [{ kind: 'division', active: true, frame: { x: 700, y: 0, width: 40, height: 900 } }],
        },
      })
      document.addEventListener('DOMContentLoaded', () => {
        const style = document.createElement('style')
        style.textContent = `:root {
          --native-safe-top: 24px;
          --native-safe-right: 16px;
          --native-safe-bottom: 24px;
          --native-safe-left: 16px;
        }`
        document.head.appendChild(style)
      })
    })
    await page.route(apiPattern, (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ...manifest, settings: { ...manifest.settings, defaultMode: 'spread' } }),
    }))
    await page.goto(`${nativeUrl}/?owner=fixture&slug=fold-fixture`, { waitUntil: 'domcontentloaded' })
    await expect(page.locator('[data-curtain]')).toBeVisible()
    await page.locator('[data-curtain]').click()
    await expect(page.locator('[data-diptych-stage]')).toBeVisible()

    // The hinge splits a 1440px screen into [0,700] and [740,1440] panes.
    // Safe-area insets belong to the control layer: they must not push the
    // photograph canvas off the physical pane origins.
    const first = await page.locator('[data-diptych-frame="1"]').boundingBox()
    const second = await page.locator('[data-diptych-frame="2"]').boundingBox()
    expect(first).toMatchObject({ x: 8, y: 8, width: 684, height: 884 })
    expect(second).toMatchObject({ x: 748, y: 8, width: 608, height: 884 })
  })

  test('steps accumulate from the pending fold destination within one task', async ({ page }) => {
    await openFoldFixture(page)
    const seq = page.locator('[data-chrome-position]')
    await page.evaluate(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }))
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }))
    })
    await expect(seq).toHaveAttribute('aria-label', seqLabel(5))
    await expect(page.locator('[data-diptych-frame="1"]')).toHaveAttribute('data-image-id', 'fold-4')
    await expect(page.locator('[data-diptych-frame="2"]')).toHaveAttribute('data-image-id', 'fold-5')
    await page.evaluate(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft' }))
    })
    await expect(seq).toHaveAttribute('aria-label', seqLabel(3))
    await page.evaluate(() => {
      const stage = document.querySelector('[data-stage]')
      stage?.dispatchEvent(new WheelEvent('wheel', { deltaY: 120, bubbles: true, cancelable: true }))
      stage?.dispatchEvent(new WheelEvent('wheel', { deltaY: 120, bubbles: true, cancelable: true }))
    })
    await expect(seq).toHaveAttribute('aria-label', seqLabel(5))
    await expect(page.locator('[data-endcard]')).toHaveClass(/is-open/)
  })

  for (const { deltaMode, deltaY } of [
    { deltaMode: 0, deltaY: 12 },
    { deltaMode: 1, deltaY: 1 },
    { deltaMode: 2, deltaY: 1 },
  ]) {
    test(`normalises wheel deltaMode ${deltaMode} before the fold step threshold`, async ({ page }) => {
      await openFoldFixture(page)
      const seq = page.locator('[data-chrome-position]')
      await page.evaluate(([mode, delta]) => {
        document.querySelector('[data-stage]')?.dispatchEvent(
          new WheelEvent('wheel', { deltaY: delta, deltaMode: mode, bubbles: true, cancelable: true }))
      }, [deltaMode, deltaY])
      await expect(seq).toHaveAttribute('aria-label', seqLabel(3))
      await page.evaluate(([mode, delta]) => {
        document.querySelector('[data-stage]')?.dispatchEvent(
          new WheelEvent('wheel', { deltaY: -delta, deltaMode: mode, bubbles: true, cancelable: true }))
      }, [deltaMode, deltaY])
      await expect(seq).toHaveAttribute('aria-label', seqLabel(1))
    })
  }

  test('accepts fold input immediately after an index commit', async ({ page }) => {
    await openFoldFixture(page)
    await page.evaluate(() => {
      const seq = document.querySelector('[data-chrome-position]')!
      const observer = new MutationObserver(() => {
        if (!seq.getAttribute('aria-label')?.startsWith('Photograph 3 of 6')) return
        observer.disconnect()
        document.querySelector('[data-stage]')!.dispatchEvent(new WheelEvent('wheel', { deltaY: 120, bubbles: true, cancelable: true }))
      })
      observer.observe(seq, { attributes: true, attributeFilter: ['aria-label'] })
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }))
    })
    await expect(page.locator('[data-chrome-position]')).toHaveAttribute('aria-label', seqLabel(5))
  })

  test('ignores a canceled fold gesture and steps once on a completed drag', async ({ page }) => {
    const pageErrors: string[] = []
    page.on('pageerror', (error) => pageErrors.push(String(error)))
    await openFoldFixture(page)
    const seq = page.locator('[data-chrome-position]')
    await page.evaluate(() => {
      document.querySelector('[data-stage]')?.addEventListener('pointerdown', (event) => {
        ;(window as unknown as { __foldPointerId?: number }).__foldPointerId = (event as PointerEvent).pointerId
      })
    })
    await page.mouse.move(500, 400)
    await page.mouse.down()
    await page.mouse.move(400, 400)
    const pointerId = await page.evaluate(
      () => (window as unknown as { __foldPointerId?: number }).__foldPointerId,
    )
    expect(typeof pointerId).toBe('number')
    await page.evaluate((id: number) => {
      document.querySelector('[data-stage]')?.dispatchEvent(
        new PointerEvent('pointercancel', { bubbles: true, pointerId: id, pointerType: 'mouse', clientX: 400, clientY: 400 }))
    }, pointerId as number)
    await page.mouse.up()
    await expect(seq).toHaveAttribute('aria-label', seqLabel(1))
    await page.mouse.move(500, 400)
    await page.mouse.down()
    await page.mouse.move(400, 400)
    await page.mouse.up()
    await expect(seq).toHaveAttribute('aria-label', seqLabel(3))
    expect(pageErrors).toEqual([])
  })

  for (const withVariant of [true, false]) {
    test(`shows the ${withVariant ? '256px variant' : 'placeholder'} while a HEIC source decodes, then swaps to the decoded blob`, async ({ page }) => {
      let releaseSource: () => void = () => undefined
      const sourceGate = new Promise<void>((resolve) => { releaseSource = resolve })
      const preview = svg('heic preview')
      const placeholder = svg('heic placeholder')
      const images: GalleryImage[] = [
        foldImage(0, {
          filename: 'fold-source.heic',
          src: '/fold-source.heic',
          placeholder,
          ...(withVariant ? { variants: [{ width: 256, src: preview, format: 'jpeg' }] } : {}),
        }),
        ...Array.from({ length: 5 }, (_, index) => foldImage(index + 1)),
      ]
      await page.route('**/fold-source.heic', async (route) => {
        await sourceGate
        await route.fulfill({
          status: 200,
          contentType: 'image/svg+xml',
          body: '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="900"><rect width="100%" height="100%" fill="#171817"/><text x="32" y="80" fill="#f3f0e8">decoded heic</text></svg>',
        })
      })
      await openFoldFixture(page, images)
      const first = page.locator('[data-diptych-frame="1"] img')
      await expect(first).toHaveAttribute('src', withVariant ? preview : placeholder)
      releaseSource()
      await expect(first).toHaveAttribute('src', /^blob:/)
      await expect.poll(() => first.evaluate((img) => (img as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
    })
  }

  test('a HEIC sliding out of One by one stays decoded until it has left', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    const images = [
      foldImage(0, { filename: 'leaving.heic', src: '/leaving.heic', placeholder: svg('leaving preview') }),
      ...Array.from({ length: 3 }, (_, index) => foldImage(index + 1)),
    ]
    await page.route('**/leaving.heic', (route) => route.fulfill({
      status: 200, contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="900"><rect width="100%" height="100%" fill="#171817"/></svg>',
    }))
    await page.route(apiPattern, (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ...manifest,
        manifest: { ...manifest.manifest, images },
        settings: { ...manifest.settings, defaultMode: 'single' },
      }),
    }))
    await page.goto(`${nativeUrl}/?owner=fixture&slug=fold-fixture`, { waitUntil: 'domcontentloaded' })
    await page.locator('[data-curtain]').click()
    const decoded = page.locator('[data-index="1"] img.frame-img')
    await expect(decoded).toHaveAttribute('src', /^blob:/)
    await page.addStyleTag({ content: '.viewer-track--single[data-slide] .viewer-frame { animation-play-state: paused; animation-delay: -100ms; }' })
    // Every frame of the slide, not one lucky sample.
    const seen = page.evaluate(() => new Promise<{ frames: number; lost: number }>((resolve) => {
      const out = { frames: 0, lost: 0 }
      const look = () => {
        const leaving = document.querySelector('.viewer-frame--leaving')
        if (leaving) { out.frames++; if (!leaving.querySelector('img.frame-img')) out.lost++ }
        else if (out.frames) { resolve(out); return }
        requestAnimationFrame(look)
      }
      look()
    }))
    await page.keyboard.press('ArrowRight')
    const result = await seen
    expect(result.frames).toBeGreaterThan(2)
    expect(result.lost).toBe(0)
    // Released once it has gone.
    await expect(decoded).toHaveCount(0)
  })

  test('keeps the raw wheel threshold in single mode on a one-segment shell', async ({ page }) => {
    const images = Array.from({ length: 6 }, (_, index) => foldImage(index))
    await page.route(apiPattern, (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ...manifest,
        manifest: { ...manifest.manifest, images },
        settings: { ...manifest.settings, defaultMode: 'single' },
      }),
    }))
    await page.goto(`${nativeUrl}/?owner=fixture&slug=fold-fixture`, { waitUntil: 'domcontentloaded' })
    await expect(page.locator('[data-curtain]')).toBeVisible()
    await page.locator('[data-curtain]').click()
    const seq = page.locator('[data-chrome-position]')
    await expect(seq).toHaveAttribute('aria-label', seqLabel(1))
    await expect(page.locator('[data-diptych-stage]')).toHaveCount(0)
    await page.evaluate(() => {
      document.querySelector('[data-stage]')?.dispatchEvent(
        new WheelEvent('wheel', { deltaY: 1, deltaMode: 1, bubbles: true, cancelable: true }))
    })
    await page.waitForTimeout(300)
    await expect(seq).toHaveAttribute('aria-label', seqLabel(1))
    await page.evaluate(() => {
      document.querySelector('[data-stage]')?.dispatchEvent(
        new WheelEvent('wheel', { deltaY: 9, deltaMode: 1, bubbles: true, cancelable: true }))
    })
    await expect(seq).toHaveAttribute('aria-label', seqLabel(2))
  })
})
