import { describe, expect, test } from 'bun:test'
import { adFrameFor, isPlateActionable } from './ads'

describe('native ad policy', () => {
  test('the legacy response suppresses both tiers without a network adapter', async () => {
    for (const tier of ['free', 'pro'] as const) {
      await expect(adFrameFor({ tier, visible: false })).resolves.toBeNull()
    }
  })

  test('actionability requires both rest and centering', () => {
    expect(isPlateActionable(true, true)).toBe(false)
    expect(isPlateActionable(false, false)).toBe(false)
    expect(isPlateActionable(false, true)).toBe(true)
  })
})
