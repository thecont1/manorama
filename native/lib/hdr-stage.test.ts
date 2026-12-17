import { describe, expect, test } from 'bun:test'
import { createHdrStageController, hdrStageAvailable, shouldUseNativeStage, type HdrStageBridge } from './hdr-stage'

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