import { describe, expect, test } from 'bun:test'
import { networkConstrained, parseNetworkConstraint } from './network-status'

describe('parseNetworkConstraint', () => {
  test('accepts only a well-formed bridge answer', () => {
    expect(parseNetworkConstraint({ metered: true, constrained: false })).toEqual({ metered: true, constrained: false })
    expect(parseNetworkConstraint({ metered: 'yes' })).toBeUndefined()
    expect(parseNetworkConstraint({})).toBeUndefined()
    expect(parseNetworkConstraint(null)).toBeUndefined()
    expect(parseNetworkConstraint([])).toBeUndefined()
  })
})

describe('networkConstrained', () => {
  test('a metered bridge answer constrains the connection', async () => {
    expect(await networkConstrained({ getStatus: async () => ({ metered: true, constrained: false }) })).toBe(true)
    expect(await networkConstrained({ getStatus: async () => ({ metered: false, constrained: true }) })).toBe(true)
    expect(await networkConstrained({ getStatus: async () => ({ metered: false, constrained: false }) })).toBe(false)
  })

  test('a broken bridge fails open to unmetered', async () => {
    expect(await networkConstrained({ getStatus: async () => { throw new Error('missing plugin') } })).toBe(false)
    expect(await networkConstrained({ getStatus: async () => 'garbage' })).toBe(false)
  })

  test('the browser saveData flag constrains when nothing native answers', async () => {
    const nav = navigator as { connection?: { saveData?: boolean } }
    const prior = nav.connection
    nav.connection = { saveData: true }
    try {
      expect(await networkConstrained()).toBe(true)
    } finally {
      if (prior === undefined) delete nav.connection
      else nav.connection = prior
    }
  })

  test('no platform answer at all means the platform cannot report a constraint', async () => {
    expect(await networkConstrained()).toBe(false)
  })
})
