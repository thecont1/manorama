import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { Window } from 'happy-dom'
import approvedGround from './assets/gallery-ground'

/**
 * The background is deliberately inert and independent of the browser viewport.
 * These tests inspect the visitor-facing SVG rather than comparing the complete
 * HTML: useId-derived pattern and motif ids are allowed to differ between
 * renders, while the approved placements, motif metadata, and fixed tile
 * contract are not.
 */

const globals = globalThis as Record<string, unknown>
let previousWindow: unknown
let SeededDoodleBackground: (props: Record<string, unknown>) => unknown

beforeAll(async () => {
  const window = new Window({ width: 1440, height: 900, url: 'http://localhost/' })
  previousWindow = globals.window
  globals.window = window
  globals.document = window.document
  SeededDoodleBackground = (await import('./islands/SeededDoodleBackground')).default as typeof SeededDoodleBackground
})

afterAll(() => {
  globals.window = previousWindow
})

const render = (props: Record<string, unknown> = {}) => String(SeededDoodleBackground({ enabled: true, ...props }))

const inspect = (html: string) => {
  const parserWindow = new Window()
  parserWindow.document.body.innerHTML = html
  const svg = parserWindow.document.querySelector('svg')
  if (!svg) throw new Error('background did not render an SVG')
  const uses = Array.from(svg.querySelectorAll('use') as unknown as Element[])
  return { parserWindow, svg, uses }
}

const geometry = (uses: Element[]) => uses.map((use) => ({
  motifId: use.getAttribute('data-gallery-ground-motif') ?? '',
  placementId: use.getAttribute('data-gallery-ground-placement') ?? '',
  transform: use.getAttribute('transform') ?? '',
  strokeWidth: Number(use.getAttribute('stroke-width')),
}))

const sortedGeometry = (uses: Element[]) => geometry(uses).sort((a, b) =>
  `${a.placementId}:${a.motifId}:${a.transform}`.localeCompare(`${b.placementId}:${b.motifId}:${b.transform}`))

const sortedApprovedGeometry = () => [...approvedGround.groups].sort((a, b) =>
  `${a.placementId}:${a.motifId}:${a.transform}`.localeCompare(`${b.placementId}:${b.motifId}:${b.transform}`))

describe('SeededDoodleBackground markup', () => {
  test('renders an inert CSS-sized SVG with the fixed approved tile contract', () => {
    const { svg } = inspect(render())
    expect(svg.getAttribute('aria-hidden')).toBe('true')
    expect(svg.getAttribute('role')).toBe('presentation')
    expect(svg.getAttribute('focusable')).toBe('false')
    expect(svg.hasAttribute('data-doodle-bg')).toBe(true)
    expect(svg.getAttribute('data-doodle-seed')).toBe('81226')
    expect(svg.getAttribute('data-doodle-count')).toBe('700')
    expect(svg.getAttribute('data-doodle-artwork')).toBe('woven-photographic-field-v1')
    expect(svg.getAttribute('width')).toBe('100%')
    expect(svg.getAttribute('height')).toBe('100%')
    expect(svg.getAttribute('viewBox')).toBeNull()
    expect(svg.getAttribute('preserveAspectRatio')).toBeNull()
  })

  test('repeats the artwork at half size, matching the 512px wall tile', () => {
    const { svg } = inspect(render())
    const pattern = svg.querySelector('pattern')
    expect(pattern).not.toBeNull()
    expect(pattern!.getAttribute('patternUnits')).toBe('userSpaceOnUse')
    expect(pattern!.getAttribute('patternContentUnits')).toBe('userSpaceOnUse')
    expect(pattern!.getAttribute('width')).toBe('1024')
    expect(pattern!.getAttribute('height')).toBe('1024')
    expect(pattern!.getAttribute('patternTransform')).toBe('scale(0.5)')
    expect(pattern!.getAttribute('viewBox')).toBeNull()
    expect(pattern!.querySelectorAll('[data-gallery-ground-motif]')).toHaveLength(approvedGround.groups.length)
    expect(svg.querySelector('[data-gallery-ground-scale]')).toBeNull()

    const id = pattern!.getAttribute('id')
    expect(id).toBeTruthy()
    const fills = Array.from(svg.querySelectorAll('[fill]')).map((element) => element.getAttribute('fill'))
    expect(fills).toContain(`url(#${id})`)
    expect(svg.querySelectorAll('symbol')).toHaveLength(0)
  })

  test('every placement is a wrapped use of a locally defined motif, with exact baked transforms', () => {
    const { svg, uses } = inspect(render())
    expect(uses).toHaveLength(approvedGround.groups.length)
    expect(sortedGeometry(uses)).toEqual(sortedApprovedGeometry())
    expect(new Set(uses.map(use => use.getAttribute('data-gallery-ground-placement'))).size).toBe(700)
    expect(new Set(uses.map(use => use.getAttribute('data-gallery-ground-motif'))).size).toBe(50)
    const defs = svg.querySelector('defs')!
    const motifGroups = Array.from(defs.querySelectorAll('g'))
    expect(motifGroups).toHaveLength(50)
    for (const use of uses) {
      const href = use.getAttribute('href')!
      expect(href.startsWith('#')).toBe(true)
      const target = svg.querySelector(`[id="${href.slice(1)}"]`)
      expect(target).not.toBeNull()
      expect(target!.querySelectorAll('path').length).toBeGreaterThan(0)
    }
  })

  test('retains currentColor round monoline strokes painting at 1.25px without non-scaling strokes', () => {
    const { svg, uses } = inspect(render())
    const paths = Array.from(svg.querySelectorAll('path'))
    expect(paths.length).toBeGreaterThan(0)
    for (const path of paths) {
      expect(path.getAttribute('fill')).toBe('none')
      expect(path.getAttribute('stroke')).toBe('currentColor')
      expect(path.getAttribute('stroke-width')).toBeNull()
      expect(path.getAttribute('stroke-linecap')).toBe('round')
      expect(path.getAttribute('stroke-linejoin')).toBe('round')
      expect(path.getAttribute('vector-effect')).toBeNull()
    }
    for (const use of uses) {
      const scale = Number(/scale\(([\d.]+)\)/.exec(use.getAttribute('transform')!)![1])
      expect(Math.abs(Number(use.getAttribute('stroke-width')) * scale - approvedGround.strokeWidth)).toBeLessThan(0.001)
    }
    expect(svg.querySelectorAll('filter')).toHaveLength(0)
    expect(svg.querySelectorAll('feGaussianBlur')).toHaveLength(0)
    expect(svg.querySelectorAll('image')).toHaveLength(0)
    expect(svg.querySelectorAll('foreignObject')).toHaveLength(0)
  })

  test('does not let URL, history-like props, or icon-budget props alter the baked artwork', () => {
    const baseline = sortedGeometry(inspect(render({ url: '/mahesh/kashi' })).uses)
    expect(sortedGeometry(inspect(render({ url: '/mahesh/goa', maxIcons: 1 })).uses)).toEqual(baseline)
    expect(sortedGeometry(inspect(render({ url: '/another/gallery?mode=single' })).uses)).toEqual(baseline)
  })

  test('renders nothing at all when disabled', () => {
    expect(SeededDoodleBackground({ enabled: false })).toBeNull()
  })

  test('pattern and motif ids may differ, but each instance is locally wired to the same geometry', () => {
    const first = inspect(render())
    const second = inspect(render())
    const firstId = first.svg.querySelector('pattern')?.getAttribute('id')
    const secondId = second.svg.querySelector('pattern')?.getAttribute('id')
    expect(firstId).toBeTruthy()
    expect(secondId).toBeTruthy()
    expect(firstId).not.toBe(secondId)
    expect(first.svg.querySelector(`[fill="url(#${firstId})"]`)).not.toBeNull()
    expect(second.svg.querySelector(`[fill="url(#${secondId})"]`)).not.toBeNull()
    for (const use of first.uses) expect(use.getAttribute('href')!.startsWith(`#${firstId}-`)).toBe(true)
    for (const use of second.uses) expect(use.getAttribute('href')!.startsWith(`#${secondId}-`)).toBe(true)
    expect(sortedGeometry(first.uses)).toEqual(sortedGeometry(second.uses))
  })

  test('carries no pointer-grabbing attributes', () => {
    const { svg } = inspect(render())
    expect(svg.outerHTML).not.toContain('onclick')
    expect(svg.outerHTML).not.toContain('tabindex')
  })
})
