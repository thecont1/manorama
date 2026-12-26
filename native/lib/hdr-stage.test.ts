import { describe, expect, test } from 'bun:test'
import { createHdrStageController, hdrFollow, hdrSheetClip, hdrStageAvailable, shouldUseNativeStage, type HdrStageBridge } from './hdr-stage'

const caps = { hdrDisplay: true, gainMapSupported: true, apiLevel: 34 }
const rect = { x: 0, y: 0, width: 100, height: 100 }

const stub = (over: Partial<HdrStageBridge> = {}) => {
  const calls: string[] = []
  const bridge: HdrStageBridge = {
    capabilities: async () => { calls.push('caps'); return caps },
    show: async () => { calls.push('show'); return { gainMap: true, width: 4000, height: 3000 } },
    prepare: async ({ urls }) => { calls.push(`prepare ${urls.join()}`) },
    move: async ({ x, y }) => { calls.push(`move ${x},${y}`) },
    dim: async () => { calls.push('dim') },
    hide: async () => { calls.push('hide') },
    ...over,
  }
  return { bridge, calls }
}

describe('hdr stage controller', () => {
  test('the native photograph rides along while only its position changes', () => {
    const view = { width: 400, height: 800 }
    const at = (x: number, y = 0) => ({ ...rect, x, y })
    expect(hdrFollow(rect, rect, rect, view, true)).toBe('hold')
    expect(hdrFollow(rect, rect, at(-40), view, true)).toBe('move')
    // Compared against the last position sent, not the one it was shown at.
    expect(hdrFollow(rect, at(-40), at(-40), view, true)).toBe('hold')
    // Out of sight in any direction: the swap back cannot be seen.
    expect(hdrFollow(rect, at(-40), at(-100), view, true)).toBe('drop')
    expect(hdrFollow(rect, rect, at(400), view, true)).toBe('drop')
    expect(hdrFollow(rect, rect, at(0, 800), view, true)).toBe('drop')
    // Resized, removed, or moved by the page without script.
    expect(hdrFollow(rect, rect, { ...rect, width: 120 }, view, true)).toBe('drop')
    expect(hdrFollow(rect, rect, null, view, true)).toBe('drop')
    expect(hdrFollow(rect, rect, at(0, 12), view, false)).toBe('drop')
    expect(hdrFollow(rect, rect, rect, view, false)).toBe('hold')
  })
  test('neighbours are warmed once each, two at a time, and only where the stage is in use', async () => {
    const { bridge, calls } = stub()
    const c = createHdrStageController({ bridge, platform: 'android' })
    // Capabilities not yet known: nothing to warm for.
    c.prepare(['a'])
    await c.capabilities()
    c.prepare(['a', 'b', 'c'])
    c.prepare(['a', 'c', ''])
    c.prepare(['a', 'b'])
    expect(calls).toEqual(['caps', 'prepare a,b', 'prepare c'])
    const ios = stub()
    const other = createHdrStageController({ bridge: ios.bridge, platform: 'ios' })
    await other.capabilities()
    other.prepare(['a'])
    expect(ios.calls).toEqual([])
  })
  test('moving and dimming reach the plugin only while a photograph is shown', async () => {
    const { bridge, calls } = stub()
    const c = createHdrStageController({ bridge, platform: 'android' })
    c.move(10, 0)
    await c.dim()
    expect(calls).toEqual([])
    expect(await c.show('k', 'u', rect)).toBe(true)
    c.move(12, 3)
    await c.dim()
    await c.hide(true)
    c.move(20, 0)
    expect(calls).toEqual(['caps', 'show', 'move 12,3', 'dim', 'hide'])
  })
  test('the blur source follows the sheet across letterboxes and disappears off the photo', () => {
    expect(hdrSheetClip(rect, { x: -10, y: 25, width: 90, height: 100 }))
      .toBe('inset(25px 20px -25px -10px round var(--m-radius-sheet))')
    expect(hdrSheetClip(rect, { ...rect, y: 100 })).toBe('')
  })
  test('non-Android never touches the plugin', async () => {
    const { bridge, calls } = stub()
    const c = createHdrStageController({ bridge, platform: 'ios' })
    expect(await c.show('k', 'u', rect)).toBe(false)
    await c.hide()
    expect(calls).toEqual([])
    expect(hdrStageAvailable('ios')).toBe(false)
    expect(hdrStageAvailable('android')).toBe(true)
  })
  test('Android without gain-map support stays on the web img', async () => {
    const { bridge, calls } = stub({ capabilities: async () => ({ ...caps, gainMapSupported: false }) })
    const c = createHdrStageController({ bridge, platform: 'android' })
    expect(await c.show('k', 'u', rect)).toBe(false)
    expect(calls).toEqual([])
    expect(shouldUseNativeStage('android', { ...caps, gainMapSupported: false })).toBe(false)
  })
  test('a gain-mapped frame is shown natively once', async () => {
    const { bridge, calls } = stub()
    const c = createHdrStageController({ bridge, platform: 'android' })
    expect(await c.show('k', 'u', rect)).toBe(true)
    expect(await c.show('k', 'u', rect)).toBe(true)
    expect(c.isShowing()).toBe(true)
    expect(calls).toEqual(['caps', 'show'])
  })
  test('a file without a gain map is hidden again', async () => {
    const { bridge, calls } = stub({ show: async () => ({ gainMap: false, width: 1, height: 1 }) })
    const c = createHdrStageController({ bridge, platform: 'android' })
    expect(await c.show('k', 'u', rect)).toBe(false)
    expect(c.isShowing()).toBe(false)
    expect(calls).toEqual(['caps', 'hide'])
  })
  test('a plugin error falls back to the web img', async () => {
    const { bridge, calls } = stub({ show: async () => { throw new Error('boom') } })
    const c = createHdrStageController({ bridge, platform: 'android' })
    expect(await c.show('k', 'u', rect)).toBe(false)
    expect(c.isShowing()).toBe(false)
    expect(calls).toEqual(['caps', 'hide'])
  })
  test('capabilities failure falls back', async () => {
    const { bridge } = stub({ capabilities: async () => { throw new Error('no plugin') } })
    const c = createHdrStageController({ bridge, platform: 'android' })
    expect(await c.show('k', 'u', rect)).toBe(false)
  })
})
describe('hdr stage cancellation', () => {
  test('motion requests a painted handoff; leaving the viewer tears down immediately', async () => {
    const moving: boolean[] = []
    const { bridge } = stub({ hide: async (options) => { moving.push(!!options?.moving) } })
    const c = createHdrStageController({ bridge, platform: 'android' })
    await c.show('first', 'u', rect)
    await c.hide(true)
    expect(c.isShowing()).toBe(false)
    await c.show('next', 'v', rect)
    await c.hide()
    expect(moving).toEqual([true, false])
  })
  test('a hide during the capabilities wait never reaches the plugin', async () => {
    let resolveCaps: (c: typeof caps) => void = () => {}
    const calls: string[] = []
    const bridge: HdrStageBridge = {
      capabilities: () => new Promise((r) => { resolveCaps = r }),
      show: async () => { calls.push('show'); return { gainMap: true, width: 1, height: 1 } },
      prepare: async () => {},
      move: async () => {},
      dim: async () => {},
      hide: async () => { calls.push('hide') },
    }
    const c = createHdrStageController({ bridge, platform: 'android' })
    const pending = c.show('k', 'u', rect)
    await c.hide()
    resolveCaps(caps)
    expect(await pending).toBe(false)
    expect(calls).toEqual(['hide'])
  })
  test('a superseded show does not hide the newer surface', async () => {
    const calls: string[] = []
    const resolvers: Array<(v: { gainMap: boolean; width: number; height: number }) => void> = []
    const bridge: HdrStageBridge = {
      capabilities: async () => caps,
      show: () => { calls.push('show'); return new Promise((r) => { resolvers.push(r) }) },
      prepare: async () => {},
      move: async () => {},
      dim: async () => {},
      hide: async () => { calls.push('hide') },
    }
    const c = createHdrStageController({ bridge, platform: 'android' })
    const first = c.show('a', 'u', rect)
    while (resolvers.length < 1) await new Promise((r) => setTimeout(r, 0))
    await c.hide()
    const second = c.show('b', 'u', rect)
    while (resolvers.length < 2) await new Promise((r) => setTimeout(r, 0))
    resolvers.forEach((r) => r({ gainMap: true, width: 1, height: 1 }))
    expect(await first).toBe(false)
    expect(await second).toBe(true)
    expect(calls.filter((x) => x === 'hide')).toHaveLength(1)
    expect(c.isShowing()).toBe(true)
  })
  test('hide clears busy so the next show proceeds', async () => {
    const resolvers: Array<(v: { gainMap: boolean; width: number; height: number }) => void> = []
    const bridge: HdrStageBridge = {
      capabilities: async () => caps,
      show: () => new Promise((r) => { resolvers.push(r) }),
      prepare: async () => {},
      move: async () => {},
      dim: async () => {},
      hide: async () => {},
    }
    const c = createHdrStageController({ bridge, platform: 'android' })
    const first = c.show('a', 'u', rect)
    while (resolvers.length < 1) await new Promise((r) => setTimeout(r, 0))
    await c.hide()
    const second = c.show('b', 'u', rect)
    while (resolvers.length < 2) await new Promise((r) => setTimeout(r, 0))
    resolvers.forEach((r) => r({ gainMap: true, width: 1, height: 1 }))
    await first
    expect(await second).toBe(true)
  })
})
