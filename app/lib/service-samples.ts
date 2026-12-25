import type { MiddlewareHandler } from 'hono'
import type { HonoSessionEnv, SessionEnv } from './session'
import { isMasterAccountId } from './master-accounts'

export const SAMPLE_INTERVAL = 20
export type ServiceBucket = 'free' | 'pro' | 'media' | 'shared'
export type ServiceSample = { bucket: ServiceBucket; samples: number; requests: number; firstDay: string }
type SampleEnv = SessionEnv & { SERVICE_SAMPLES?: string }

// Only classify routes. Never persist a URL, source, account, visitor, gallery,
// request body or IP. Media requests include prefetches and are not page views.
export const serviceBucket = (path: string, tier?: 'free' | 'pro'): ServiceBucket =>
  /^\/api\/(?:dropbox\/(?:thumbnail|file)|drive\/(?:thumbnail|file)|icloud\/(?:image|video)|gphotos\/image)$/.test(path)
    ? 'media' : tier ?? 'shared'

let lastSweep = ''
export async function recordServiceSample(env: SampleEnv, bucket: ServiceBucket, operator: boolean, now: number) {
  if (!env.DB) return
  const day = new Date(now).toISOString().slice(0, 10)
  await env.DB.prepare(`INSERT INTO service_samples (day,bucket,operator,samples,estimated_requests)
    VALUES (?, ?, ?, 1, ?) ON CONFLICT(day,bucket,operator) DO UPDATE SET
    samples = samples + 1, estimated_requests = estimated_requests + excluded.estimated_requests`)
    .bind(day, bucket, Number(operator), SAMPLE_INTERVAL).run()
  if (lastSweep !== day) {
    lastSweep = day
    await env.DB.prepare('DELETE FROM service_samples WHERE day < ?')
      .bind(new Date(now - 90 * 86400000).toISOString().slice(0, 10)).run()
  }
}

// Production opt-in only: staging shares the production D1 database.
// The sample is chosen before the handler, but a tier is read only after
// normal authentication. No additional authentication of public traffic.
export const sampleServiceTraffic: MiddlewareHandler<HonoSessionEnv & { Bindings: SampleEnv }> = async (c, next) => {
  const sample = c.env?.SERVICE_SAMPLES === '1' && c.env.DB && Math.random() < 1 / SAMPLE_INTERVAL
  await next()
  if (!sample || c.req.path === '/opman' || c.req.path.startsWith('/api/admin/')) return
  try {
    const session = c.get('manoramaSession')
    const bucket = serviceBucket(c.req.path, session?.tier)
    const now = Date.now()
    const ctx = c.executionCtx
    const env = c.env
    ctx.waitUntil((async () => {
      const operator = session ? await isMasterAccountId(session.accountId, env) : false
      await recordServiceSample(env, bucket, operator, now)
    })().catch(() => {}))
  } catch { /* Missing execution context must never change a response. */ }
}

export async function loadServiceSamples(env: SampleEnv | undefined, start: string, end: string, includeOperators: boolean): Promise<ServiceSample[] | null> {
  if (!env?.DB || env.SERVICE_SAMPLES !== '1') return null
  try {
    const rows = await env.DB.prepare(`SELECT bucket, SUM(samples) AS samples,
      SUM(estimated_requests) AS requests, MIN(day) AS firstDay FROM service_samples
      WHERE day BETWEEN ? AND ? AND (operator = 0 OR ? = 1) GROUP BY bucket`)
      .bind(start, end, Number(includeOperators)).all<ServiceSample>()
    return rows.results
  } catch { return null } // Older schema: the rest of opman remains usable.
}
