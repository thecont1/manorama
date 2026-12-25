import { expect, test } from 'bun:test'
import { getPlatformProxy } from 'wrangler'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { D1Database } from '@cloudflare/workers-types'
import { defaultWorkload, monthlyScenario, serviceCost } from './service-cost'
import { loadServiceSamples, recordServiceSample, serviceBucket } from './service-samples'
import { CostToServe } from '../components/ops/CostToServe'

test('marginal cost and shared monthly pools are distinct', () => {
  const cost = serviceCost(10000, 1e6, 30, defaultWorkload)
  expect(cost.total.toFixed(8)).toBe('0.00535000')
  expect(cost.cpuMs).toBe(50000)
  expect(cost.rowsRead).toBe(100000)
  expect(cost.rowsWritten).toBe(500)
  expect(monthlyScenario(0, 10000, 1, defaultWorkload)).toEqual({ pooled: 5, annualPerOwner: null })
  expect(monthlyScenario(1000, 10000, 1, defaultWorkload).pooled.toFixed(2)).toBe('5.40')
  expect(monthlyScenario(10000, 10000, 1, defaultWorkload).pooled.toFixed(2)).toBe('45.15')
  expect(monthlyScenario(50000, 10000, 1, defaultWorkload).pooled.toFixed(2)).toBe('235.15')
  expect(monthlyScenario(1, 1e6, 0, { cpu: 0, reads: 26000, writes: 51 }).pooled).toBe(7)
})

test('the panel shows no invented per-account cost without activity or samples', () => {
  const empty = { accounts: 0, active: 0, manifestBytes: 0, traffic: null }
  const html = String(CostToServe({ days: 28, usage: {
    available: false, start: '2026-12-01', end: '2026-12-28', free: empty, pro: empty, shared: null, media: null,
  } }))
  expect(html).toContain('Traffic sampling is unavailable')
  expect(html).toContain('N/A')
  expect(html).toContain('$5.40')
  expect(html).not.toMatch(/NaN|Infinity/)
})

test('D1 counters group by day and traffic class only and honour the operator switch', async () => {
  expect(serviceBucket('/api/account', 'free')).toBe('free')
  expect(serviceBucket('/api/galleries', 'pro')).toBe('pro')
  expect(serviceBucket('/api/drive/file')).toBe('media')
  expect(serviceBucket('/someone/private-name')).toBe('shared')
  const proxy = await getPlatformProxy<{ DB: D1Database }>({
    configPath: fileURLToPath(new URL('../../wrangler.toml', import.meta.url)), persist: false,
  })
  try {
    const env = { DB: proxy.env.DB, SERVICE_SAMPLES: '1' }
    const today = '2026-12-25'
    const now = Date.parse(today)
    expect(await loadServiceSamples(env, today, today, true)).toBeNull()
    const sql = readFileSync(new URL('../../migrations/0034_service_samples.sql', import.meta.url), 'utf8')
    await env.DB.prepare(sql).run()
    await Promise.all([false, true, false].map(op => recordServiceSample(env, 'free', op, now)))
    await recordServiceSample(env, 'pro', false, now - 86400000)
    expect(await loadServiceSamples(env, today, today, false)).toEqual([{ bucket: 'free', samples: 2, requests: 40, firstDay: today }])
    expect((await loadServiceSamples(env, today, today, true))?.[0]?.requests).toBe(60)
    expect(await loadServiceSamples({ DB: env.DB }, today, today, true)).toBeNull()
    const fields = await env.DB.prepare('PRAGMA table_info(service_samples)').all<{ name: string }>()
    expect(fields.results.map(r => r.name)).toEqual(['day', 'bucket', 'operator', 'samples', 'estimated_requests'])
  } finally { await proxy.dispose() }
}, 20000)
