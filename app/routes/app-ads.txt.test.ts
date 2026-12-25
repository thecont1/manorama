import { describe, expect, test } from 'bun:test'
import { Hono } from 'hono'
import { GET } from './app-ads.txt'

const app = new Hono()
app.get('/app-ads.txt', GET[0] as never)

describe('app-ads.txt', () => {
  test('the retired path no longer authorises any seller', async () => {
    const response = await app.request('/app-ads.txt')

    expect(response.status).toBe(410)
    expect(await response.text()).toBe('')
  })
})
