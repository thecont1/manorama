import { describe, expect, test } from 'bun:test'
import { createManoramaApi } from './api'

describe('legacy advertising clients', () => {
  const api = createManoramaApi()

  test('the public answer is explicitly false even without a working database', async () => {
    let queries = 0
    const DB = { prepare() { queries++; throw new Error('unavailable') } }
    for (const env of [{}, { DB: DB as never }]) {
      const response = await api.request('/api/ads/visibility', {}, env)
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ show: false })
    }
    expect(queries).toBe(0)
  })

  test('legacy controls cannot list or restore ads', async () => {
    for (const method of ['GET', 'PUT']) {
      const response = await api.request('/api/ads/suppressions', { method })
      expect(response.status).toBe(410)
    }
    expect(await (await api.request('/api/ads/visibility')).json()).toEqual({ show: false })
  })
})
