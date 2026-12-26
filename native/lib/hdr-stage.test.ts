import { describe, expect, test } from 'bun:test'
import { createHdrStageController, hdrSheetClip, hdrStageAvailable, shouldUseNativeStage, type HdrStageBridge } from './hdr-stage'

const caps = { hdrDisplay: true, gainMapSupported: true, apiLevel: 34 }
const rect = { x: 0, y: 0, width: 100, height: 100 }

const stub = (over: Partial<HdrStageBridge> = {}) => {
  const calls: string[] = []
  const bridge: HdrStageBridge = {
    capabilities: async () => { calls.push('caps'); return caps },
    show: async () => { calls.push('show'); return { gainMap: true, width: 4000, height: 3000 } },
    hide: async () => { calls.push('hide') },
    ...over,
  }
  return { bridge, calls }
}

describe('hdr stage controller', () => {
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
