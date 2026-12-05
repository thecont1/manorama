import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'

describe('the permanent gallery Worker', () => {
  const appSource = readFileSync(new URL('./server.ts', import.meta.url), 'utf8')
  const wrangler = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8')

  test('serves the app without an expiry scheduler', () => {
    expect(appSource).toContain('export default app')
    expect(appSource).not.toContain('scheduled')
    expect(appSource).not.toContain('expirePipelineGalleries')
    expect(appSource).not.toContain('listExpiredPipelineGalleries')
    expect(appSource).not.toContain('deleteExpiredPipelineGallery')
    expect(appSource).not.toContain('gallery-expiry')
  })

  test('wrangler no longer schedules gallery deletion', () => {
    expect(wrangler).not.toMatch(/^\s*crons\s*=/m)
  })

  test('the sign-in host gate is mounted before the routes', () => {
    expect(appSource).toContain('signinHostGate')
    expect(appSource.indexOf('signinHostGate')).toBeLessThan(appSource.indexOf('createManoramaApi()'))
  })

  test('wrangler routes the sign-in subdomain and declares its host var', () => {
    expect(wrangler).toContain('signin.manorama.xyz')
    expect(wrangler).toContain('SIGNIN_HOST')
  })
})
