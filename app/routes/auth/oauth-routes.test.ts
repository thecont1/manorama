import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { getPlatformProxy } from 'wrangler'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { D1Database } from '@cloudflare/workers-types'
import { Hono } from 'hono'
import { createLocalJWKSet, exportJWK, exportPKCS8, generateKeyPair, SignJWT } from 'jose'
import type { JWTPayload } from 'jose'
import { createManoramaApi } from '../../api'
import {
  consumeAuthFlow,
  createAuthFlow,
  pkceChallenge,
  randomBase64Url,
  resetAuthFlowStore,
} from '../../lib/auth-flows'
import { DESKTOP_CALLBACK, verifyDesktopHandoffToken } from '../../lib/desktop-auth'
import { findAccountByIdentity, listIdentities, linkIdentity, upsertIdentitySignIn } from '../../lib/identity-repository'
import { finishProviderAuth, stateCookieName } from '../../lib/oauth-flow'
import { signupAttributionFor } from '../../lib/signup-attribution'
import type { OidcDependencies } from '../../lib/oidc'
import {
  createSessionToken,
  resolveManoramaSession,
  RETURNING_COOKIE,
  SESSION_COOKIE,
  verifyNativeHandoffToken,
} from '../../lib/session'
import { applySetCookie, TEST_SESSION_SECRET } from '../../lib/test-fixtures'
import { listUsersForAdmin, setLastSeenLocation } from '../../lib/user-repository'
import dropboxStartRoute from './dropbox'
import dropboxCallbackRoute from './dropbox/callback'
import googleStartRoute from './google'
import googleCallbackRoute from './google/callback'
import appleStartRoute from './apple'
import appleCallbackGet, { POST as appleCallbackPost } from './apple/callback'
import { POST as confirmAccountPost } from './confirm-account'

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url))

const applyMigration = async (db: D1Database, name: string) => {
  const sql = readFileSync(`${repoRoot}/migrations/${name}`, 'utf8')
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
  for (const statement of sql.split(';')) {
    const trimmed = statement.trim()
    if (trimmed) await db.prepare(trimmed).run()
  }
}

const GOOGLE_CLIENT_ID = 'test-google-client'
const APPLE_CLIENT_ID = 'com.manorama.signin'

const googleKeys = await generateKeyPair('RS256')
const googleJwk = { ...(await exportJWK(googleKeys.publicKey)), kid: 'g-key-1' }
const googleResolver = createLocalJWKSet({ keys: [googleJwk] })

const appleKeys = await generateKeyPair('RS256')
const appleJwk = { ...(await exportJWK(appleKeys.publicKey)), kid: 'a-key-1' }
const appleResolver = createLocalJWKSet({ keys: [appleJwk] })
const appleSecretKeys = await generateKeyPair('ES256', { extractable: true })
const APPLE_PRIVATE_KEY = await exportPKCS8(appleSecretKeys.privateKey)

const signJwt = (payload: Record<string, unknown>, key: CryptoKey, kid: string) =>
  new SignJWT(payload as JWTPayload).setProtectedHeader({ alg: 'RS256', kid }).sign(key)

const googleClaims = (nonce: string, overrides: Record<string, unknown> = {}) => ({
  iss: 'https://accounts.google.com',
  aud: GOOGLE_CLIENT_ID,
  sub: 'google-sub-1',
  nonce,
  exp: Math.floor(Date.now() / 1000) + 300,
  iat: Math.floor(Date.now() / 1000),
  email: 'g@manorama.xyz',
  email_verified: true,
  name: 'Google User',
  ...overrides,
})

const appleClaims = (nonce: string, overrides: Record<string, unknown> = {}) => ({
  iss: 'https://appleid.apple.com',
  aud: APPLE_CLIENT_ID,
  sub: 'apple-sub-1',
  nonce,
  exp: Math.floor(Date.now() / 1000) + 300,
  iat: Math.floor(Date.now() / 1000),
  email: 'a@privaterelay.appleid.com',
  email_verified: 'true',
  ...overrides,
})

/** A fetch that records calls and answers the token exchange with the
 *  supplied id_token; paired with a local JWKS resolver so no network is
 *  ever touched. */
const oidcDeps = (idToken: string, extra: Record<string, unknown> = {}) => {
  const calls: string[] = []
  const fetcher = (async (input: RequestInfo | URL) => {
    calls.push(typeof input === 'string' ? input : String(input))
    return new Response(JSON.stringify({ id_token: idToken, ...extra }), { status: 200 })
  }) as typeof fetch
  return { calls, fetcher }
}

const googleDeps = async (nonce: string, overrides: Record<string, unknown> = {}) => {
  const token = await signJwt(googleClaims(nonce, overrides), googleKeys.privateKey, 'g-key-1')
  const { calls, fetcher } = oidcDeps(token)
  return { calls, deps: { fetch: fetcher, keyResolver: googleResolver } satisfies OidcDependencies }
}

const appleDeps = async (nonce: string, overrides: Record<string, unknown> = {}) => {
  const token = await signJwt(appleClaims(nonce, overrides), appleKeys.privateKey, 'a-key-1')
  const { calls, fetcher } = oidcDeps(token)
  return { calls, deps: { fetch: fetcher, keyResolver: appleResolver } satisfies OidcDependencies }
}

let sharedD1: Awaited<ReturnType<typeof getPlatformProxy<{ DB: D1Database }>>> | null = null

beforeAll(async () => {
  sharedD1 = await getPlatformProxy<{ DB: D1Database }>({
    configPath: `${repoRoot}/wrangler.toml`,
    persist: false,
  })
  const db = sharedD1.env.DB
  await applyMigration(db, '0001_users_and_galleries.sql')
  await applyMigration(db, '0002_gallery_retention.sql')
  await applyMigration(db, '0005_provider_neutral_accounts.sql')
  await applyMigration(db, '0006_auth_flows.sql')
  await applyMigration(db, '0007_device_galleries.sql')
  await applyMigration(db, '0008_master_accounts_and_country.sql')
  await applyMigration(db, '0009_user_disabled.sql')
  await applyMigration(db, '0010_session_revocation.sql')
  await applyMigration(db, '0011_last_seen_location.sql')
  await applyMigration(db, '0013_gallery_identity_and_manifest_version.sql')
  await applyMigration(db, '0016_gallery_hidden.sql')
  await applyMigration(db, '0017_device_gallery_hidden.sql')
  await applyMigration(db, '0018_auth_flow_state_cookie.sql')
  await applyMigration(db, '0019_owner_slug_reservations.sql')
  await applyMigration(db, '0021_devices.sql')
  await applyMigration(db, '0027_account_tiers.sql')
  await applyMigration(db, '0028_account_activity_days.sql')
  await applyMigration(db, '0029_owner_events.sql')
  await applyMigration(db, '0030_signup_attribution.sql')
}, 15_000)

afterAll(async () => {
  await sharedD1?.dispose()
  sharedD1 = null
})

beforeEach(() => {
  resetAuthFlowStore()
})

const db = () => sharedD1!.env.DB

const env = (overrides: Record<string, unknown> = {}) => ({
  HOST_API_JWT_SECRET: TEST_SESSION_SECRET,
  DROPBOX_APP_KEY: 'test-key',
  DROPBOX_APP_SECRET: 'test-secret',
  GOOGLE_AUTH_CLIENT_ID: GOOGLE_CLIENT_ID,
  GOOGLE_AUTH_CLIENT_SECRET: 'test-google-secret',
  APPLE_CLIENT_ID,
  APPLE_TEAM_ID: 'TEAM12345',
  APPLE_KEY_ID: 'KEY12345',
  APPLE_PRIVATE_KEY,
  DB: db(),
  ...overrides,
})

/** The real route files, mounted the way honox serves them. */
const realApp = () => {
  const app = new Hono()
  app.get('/auth/dropbox', ...dropboxStartRoute)
  app.get('/auth/dropbox/callback', ...dropboxCallbackRoute)
  app.get('/auth/google', ...googleStartRoute)
  app.get('/auth/google/callback', ...googleCallbackRoute)
  app.get('/auth/apple', ...appleStartRoute)
  app.get('/auth/apple/callback', ...appleCallbackGet)
  app.post('/auth/apple/callback', ...appleCallbackPost)
  app.post('/auth/confirm-account', ...confirmAccountPost)
  return app
}

/** Callback routes with provider dependencies injected — same wiring as
 *  the real files, plus the OIDC fetch/keyResolver seam. */
const callbackApp = (deps: OidcDependencies) => {
  const field = (value: unknown) => (typeof value === 'string' ? value : undefined)
  const app = new Hono()
  app.get('/auth/google/callback', (c) => finishProviderAuth(c, 'google', {
    code: c.req.query('code'),
    state: c.req.query('state'),
    error: c.req.query('error'),
  }, deps))
  app.post('/auth/apple/callback', async (c) => {
    const form = await c.req.parseBody()
    return finishProviderAuth(c, 'apple', {
      code: field(form.code),
      state: field(form.state),
      error: field(form.error),
      user: form.user,
    }, deps)
  })
  app.post('/auth/confirm-account', ...confirmAccountPost)
  return app
}

const BASE = 'https://manorama.xyz'

/** A flow opened the way the routes open one: with a verifier hash stored
 *  on the row. Returns the flow plus the Cookie header the same browser
 *  sends back at the callback. */
const flowWithCookie = async (
  input: Parameters<typeof createAuthFlow>[0],
  flowEnv?: Parameters<typeof createAuthFlow>[1],
) => {
  const verifier = randomBase64Url(32)
  const flow = await createAuthFlow({ ...input, stateCookieHash: await pkceChallenge(verifier) },
    flowEnv === undefined ? { DB: db() } : flowEnv)
  return { ...flow, cookie: `${stateCookieName(flow.state)}=${verifier}` }
}

/** The verifier cookie a real start response planted — what a returning
 *  browser would send back. */
const stateCookieFrom = (response: Response) => {
  const cookies = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : [response.headers.get('Set-Cookie') ?? '']
  return (cookies.find((cookie) => cookie.startsWith('manorama_oauth_')) ?? '').split(';')[0]
}

/** Merges the state cookie with any session cookie a test already sends. */
const cookieHeader = (...cookies: Array<string | undefined>) =>
  cookies.filter((cookie) => cookie && cookie.includes('=')).join('; ')

/** A first-time identity pauses on the confirm page instead of signing in
 *  directly — this drives the form post the page itself would have made
 *  and returns the confirm step's response. The cookie goes through the
 *  jar: whatever the interstitial's Set-Cookie did to it is what the POST
 *  carries. */
const completePending = async (app: Hono, response: Response, stateCookie?: string) => {
  const html = response.status === 200 ? await response.text() : ''
  const token = /name="token" value="([^"]+)"/.exec(html)?.[1]
  if (!token) return response
  const jar = applySetCookie(stateCookie ?? '', response)
  return app.request(`${BASE}/auth/confirm-account`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      ...(jar ? { Cookie: jar } : {}),
    },
    body: `token=${encodeURIComponent(token)}`,
  }, env())
}

describe('provider start routes', () => {
  test('GET /auth/dropbox opens a signin flow and redirects to Dropbox', async () => {
    const response = await realApp().request(`${BASE}/auth/dropbox`, undefined, env())
    expect(response.status).toBe(302)
    const location = new URL(response.headers.get('Location')!)
    expect(`${location.origin}${location.pathname}`).toBe('https://www.dropbox.com/oauth2/authorize')
    expect(location.searchParams.get('client_id')).toBe('test-key')
    expect(location.searchParams.get('redirect_uri')).toBe(`${BASE}/auth/dropbox/callback`)
    expect(location.searchParams.get('response_type')).toBe('code')
    const state = location.searchParams.get('state')!
    expect(state).toMatch(/^[0-9a-f]{64}$/)
    // The row is persisted server-side: consume it directly to inspect.
    const flow = await db().prepare('SELECT * FROM auth_flows WHERE state = ?').bind(state).first<Record<string, unknown>>()
    expect(flow?.provider).toBe('dropbox')
    expect(flow?.intent).toBe('signin')
    expect(flow?.nonce).toMatch(/^[0-9a-f]{64}$/)
    expect(flow?.code_verifier).toBeNull()
    expect(flow?.native).toBe('')
  })

  test('GET /auth/google opens a PKCE flow and redirects to Google', async () => {
    const response = await realApp().request(`${BASE}/auth/google`, undefined, env())
    expect(response.status).toBe(302)
    const location = new URL(response.headers.get('Location')!)
    expect(`${location.origin}${location.pathname}`).toBe('https://accounts.google.com/o/oauth2/v2/auth')
    expect(location.searchParams.get('redirect_uri')).toBe(`${BASE}/auth/google/callback`)
    const state = location.searchParams.get('state')!
    const challenge = location.searchParams.get('code_challenge')!
    expect(challenge).toMatch(/^[A-Za-z0-9_-]{43}$/)
    const flow = await db().prepare('SELECT * FROM auth_flows WHERE state = ?').bind(state).first<{ code_verifier: string; nonce: string }>()
    expect(location.searchParams.get('nonce')).toBe(flow?.nonce)
    expect(await pkceChallenge(flow!.code_verifier)).toBe(challenge)
  })

  test('GET /auth/apple redirects to Apple with form_post', async () => {
    const response = await realApp().request(`${BASE}/auth/apple`, undefined, env())
    expect(response.status).toBe(302)
    const location = new URL(response.headers.get('Location')!)
    expect(`${location.origin}${location.pathname}`).toBe('https://appleid.apple.com/auth/authorize')
    expect(location.searchParams.get('response_mode')).toBe('form_post')
    expect(location.searchParams.get('state')).toMatch(/^[0-9a-f]{64}$/)
  })

  test('an unconfigured provider lands on the generic error redirect', async () => {
    const response = await realApp().request(`${BASE}/auth/google`, undefined, env({ GOOGLE_AUTH_CLIENT_ID: '', GOOGLE_AUTH_CLIENT_SECRET: '' }))
    expect(response.status).toBe(302)
    expect(response.headers.get('Location')).toBe('/?error=1')
  })

  test('native, next and the desktop challenge are stored on the flow row', async () => {
    const challenge = await pkceChallenge('v'.repeat(50))
    const app = realApp()
    const ios = await app.request(`${BASE}/auth/dropbox?native=1`, undefined, env())
    const iosState = new URL(ios.headers.get('Location')!).searchParams.get('state')!
    expect((await consumeAuthFlow(iosState, { DB: db() }))?.native).toBe('1')

    const desktop = await app.request(`${BASE}/auth/dropbox?native=desktop&code_challenge=${challenge}`, undefined, env())
    const desktopState = new URL(desktop.headers.get('Location')!).searchParams.get('state')!
    const desktopFlow = await consumeAuthFlow(desktopState, { DB: db() })
    expect(desktopFlow?.native).toBe('desktop')
    expect(desktopFlow?.appChallenge).toBe(challenge)

    const next = await app.request(`${BASE}/auth/dropbox?next=${encodeURIComponent(`${BASE}/return-here`)}`, undefined, env())
    const nextState = new URL(next.headers.get('Location')!).searchParams.get('state')!
    expect((await consumeAuthFlow(nextState, { DB: db() }))?.nextUrl).toBe(`${BASE}/return-here`)
  })

  test('a fresh query touch replaces the whole attribution cookie touch', async () => {
    const app = realApp()
    const cookieTouch = encodeURIComponent(JSON.stringify({ via: 'utm', campaign: 'old-campaign', ref: 'old-owner' }))
    const headers = { Cookie: `manorama_attr=${cookieTouch}` }
    const fresh = await app.request(`${BASE}/auth/dropbox?via=gallery&o=new-owner`, { headers }, env())
    expect(fresh.status).toBe(302)
    const freshState = new URL(fresh.headers.get('Location')!).searchParams.get('state')!
    const freshFlow = await db().prepare('SELECT via, ref_owner_slug, campaign FROM auth_flows WHERE state = ?')
      .bind(freshState).first<{ via: string; ref_owner_slug: string | null; campaign: string | null }>()
    expect(freshFlow).toEqual({ via: 'gallery', ref_owner_slug: 'new-owner', campaign: null })

    const fallback = await app.request(`${BASE}/auth/dropbox`, { headers }, env())
    const fallbackState = new URL(fallback.headers.get('Location')!).searchParams.get('state')!
    const fallbackFlow = await db().prepare('SELECT via, ref_owner_slug, campaign FROM auth_flows WHERE state = ?')
      .bind(fallbackState).first<{ via: string; ref_owner_slug: string | null; campaign: string | null }>()
    expect(fallbackFlow).toEqual({ via: 'utm', ref_owner_slug: 'old-owner', campaign: 'old-campaign' })
  })

  test('bad native values and a challenge without desktop are refused', async () => {
    const app = realApp()
    for (const query of ['native=bogus', 'native=desktop', `native=1&code_challenge=${'c'.repeat(43)}`]) {
      const response = await app.request(`${BASE}/auth/dropbox?${query}`, undefined, env())
      expect(response.status).toBe(302)
      expect(response.headers.get('Location')).toBe('/?error=1')
    }
  })

  test('?link=1 needs a session, then opens a link flow bound to that account', async () => {
    const app = realApp()
    const anon = await app.request(`${BASE}/auth/dropbox?link=1`, undefined, env())
    expect(anon.headers.get('Location')).toBe('/?error=1')

    const user = await upsertIdentitySignIn({ provider: 'dropbox', subject: 'dbid:LINKstarter', displayName: 'Link Starter' }, { DB: db() })
    const token = await createSessionToken(user.accountId, TEST_SESSION_SECRET)
    const linked = await app.request(`${BASE}/auth/google?link=1`, { headers: { Cookie: `${SESSION_COOKIE}=${token}` } }, env())
    expect(linked.status).toBe(302)
    const state = new URL(linked.headers.get('Location')!).searchParams.get('state')!
    const flow = await db().prepare('SELECT intent, account_id, native FROM auth_flows WHERE state = ?').bind(state).first<Record<string, unknown>>()
    expect(flow?.intent).toBe('link')
    expect(flow?.account_id).toBe(user.accountId)
    // Handoff params are meaningless on a link flow — ignored, not stored.
    const withNative = await app.request(`${BASE}/auth/google?link=1&native=1`, { headers: { Cookie: `${SESSION_COOKIE}=${token}` } }, env())
    const nativeState = new URL(withNative.headers.get('Location')!).searchParams.get('state')!
    expect((await consumeAuthFlow(nativeState, { DB: db() }))?.native).toBe('')
  })
})

describe('callback state handling', () => {
  test('an unknown state never reaches the provider and errors generically', async () => {
    const { calls, deps } = await googleDeps('nonce-any')
    const response = await callbackApp(deps).request(`${BASE}/auth/google/callback?code=x&state=bogus`, undefined, env())
    expect(response.status).toBe(302)
    expect(response.headers.get('Location')).toBe('/?error=1')
    expect(calls).toHaveLength(0)
  })

  test('a consumed state is single-use — the exchange is never attempted twice', async () => {
    const { state, nonce, cookie } = await flowWithCookie({ provider: 'google', intent: 'signin' })
    const { calls, deps } = await googleDeps(nonce)
    const app = callbackApp(deps)
    const first = await app.request(`${BASE}/auth/google/callback?code=ok&state=${state}`, { headers: { Cookie: cookie } }, env())
    expect(first.headers.get('Location')).not.toBe('/?error=1')
    const second = await app.request(`${BASE}/auth/google/callback?code=ok&state=${state}`, { headers: { Cookie: cookie } }, env())
    expect(second.headers.get('Location')).toBe('/?error=1')
    expect(calls).toHaveLength(1)
  })

  test('a flow consumed out-of-band cannot drive an exchange either', async () => {
    const { state, nonce } = await createAuthFlow({ provider: 'google', intent: 'signin' }, { DB: db() })
    expect((await consumeAuthFlow(state, { DB: db() }))?.nonce).toBe(nonce)
    const { calls, deps } = await googleDeps(nonce)
    const response = await callbackApp(deps).request(`${BASE}/auth/google/callback?code=ok&state=${state}`, undefined, env())
    expect(response.headers.get('Location')).toBe('/?error=1')
    expect(calls).toHaveLength(0)
  })

  test('oauth errors and a missing code consume the flow without a provider call', async () => {
    const app = realApp()
    const start = await app.request(`${BASE}/auth/google`, undefined, env())
    const state = new URL(start.headers.get('Location')!).searchParams.get('state')!
    const denied = await app.request(`${BASE}/auth/google/callback?error=access_denied&state=${state}`, undefined, env())
    expect(denied.headers.get('Location')).toBe('/?error=1')
    const replay = await app.request(`${BASE}/auth/google/callback?code=x&state=${state}`, undefined, env())
    expect(replay.headers.get('Location')).toBe('/?error=1')

    const start2 = await app.request(`${BASE}/auth/dropbox`, undefined, env())
    const state2 = new URL(start2.headers.get('Location')!).searchParams.get('state')!
    const noCode = await app.request(`${BASE}/auth/dropbox/callback?state=${state2}`, undefined, env())
    expect(noCode.headers.get('Location')).toBe('/?error=1')
  })

  test('a state minted for one provider cannot be spent on another', async () => {
    const { state, cookie } = await flowWithCookie({ provider: 'dropbox', intent: 'signin' })
    const { calls, deps } = await googleDeps('nonce-any')
    const response = await callbackApp(deps).request(`${BASE}/auth/google/callback?code=x&state=${state}`, { headers: { Cookie: cookie } }, env())
    expect(response.headers.get('Location')).toBe('/?error=1')
    expect(calls).toHaveLength(0)
  })

  test('a callback from the wrong browser fails before the provider call', async () => {
    const { state, nonce } = await flowWithCookie({ provider: 'google', intent: 'signin' })
    const { calls, deps } = await googleDeps(nonce)
    const app = callbackApp(deps)
    // No cookie at all, and a cookie minted for a different flow — both
    // must end on the generic error with the state already consumed.
    const missing = await app.request(`${BASE}/auth/google/callback?code=ok&state=${state}`, undefined, env())
    expect(missing.headers.get('Location')).toBe('/?error=1')
    expect(calls).toHaveLength(0)
    const { state: state2, cookie: cookie2 } = await flowWithCookie({ provider: 'google', intent: 'signin' })
    const { state: otherState, cookie: wrongCookie } = await flowWithCookie({ provider: 'google', intent: 'signin' })
    expect(state2).not.toBe(otherState)
    const wrong = await app.request(`${BASE}/auth/google/callback?code=ok&state=${state2}`, { headers: { Cookie: wrongCookie } }, env())
    expect(wrong.headers.get('Location')).toBe('/?error=1')
    expect(calls).toHaveLength(0)
    expect(cookie2).toContain(stateCookieName(state2))
  })

  test('a missing session secret fails closed', async () => {
    const { state, nonce, cookie } = await flowWithCookie({ provider: 'google', intent: 'signin' })
    const { calls, deps } = await googleDeps(nonce)
    const response = await callbackApp(deps).request(`${BASE}/auth/google/callback?code=ok&state=${state}`, { headers: { Cookie: cookie } }, env({ HOST_API_JWT_SECRET: '' }))
    expect(response.headers.get('Location')).toBe('/?error=1')
    expect(calls).toHaveLength(0)
  })
})

describe('google sign-in end to end', () => {
  test('a minted transaction pauses on the confirm page, then signs in and lands on the dashboard', async () => {
    const { state, nonce, cookie } = await flowWithCookie({ provider: 'google', intent: 'signin' })
    const { calls, deps } = await googleDeps(nonce, { sub: 'google-sub-e2e' })
    const app = callbackApp(deps)
    const callback = await app.request(`${BASE}/auth/google/callback?code=ok&state=${state}`, { headers: { Cookie: cookie } }, env())
    // First time this identity is seen: an interstitial, not a session.
    expect(callback.status).toBe(200)
    expect(callback.headers.get('Set-Cookie') ?? '').not.toContain(SESSION_COOKIE)
    const response = await completePending(app, callback, cookie)
    expect(response.status).toBe(302)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toBe('https://oauth2.googleapis.com/token')
    const cookies = response.headers.get('Set-Cookie') ?? ''
    expect(cookies).toContain(SESSION_COOKIE)
    expect(cookies).toContain(RETURNING_COOKIE)
    expect(cookies).toContain('HttpOnly')
    expect(cookies).toContain('Secure')
    const account = await findAccountByIdentity('google', 'google-sub-e2e', { DB: db() })
    expect(account?.displayName).toBe('Google User')
    expect(response.headers.get('Location')).toBe(`/${account!.ownerSlug}`)
    const sessionToken = /manorama_session=([^;]+)/.exec(cookies)?.[1]!
    const session = await resolveManoramaSession(
      new Request(`${BASE}/api/galleries`, { headers: { Cookie: `${SESSION_COOKIE}=${sessionToken}` } }),
      env(),
    )
    expect(session?.accountId).toBe(account!.accountId)
  })

  test('a same-origin next is honoured; a foreign one falls back to the dashboard', async () => {
    const runSignIn = async (flow: Awaited<ReturnType<typeof flowWithCookie>>, sub: string) => {
      const { deps } = await googleDeps(flow!.nonce, { sub })
      const app = callbackApp(deps)
      return completePending(app, await app.request(`${BASE}/auth/google/callback?code=ok&state=${flow!.state}`, { headers: { Cookie: flow!.cookie } }, env()), flow!.cookie)
    }

    const same = await flowWithCookie({ provider: 'google', intent: 'signin', next: `${BASE}/come/back` })
    const sameResponse = await runSignIn(same, 'google-sub-next1')
    expect(sameResponse.headers.get('Location')).toBe(`${BASE}/come/back`)

    const relative = await flowWithCookie({ provider: 'google', intent: 'signin', next: '/relative/path' })
    const relativeResponse = await runSignIn(relative, 'google-sub-next2')
    expect(relativeResponse.headers.get('Location')).toBe('/relative/path')

    const foreign = await flowWithCookie({ provider: 'google', intent: 'signin', next: 'https://evil.example.com/x' })
    const foreignResponse = await runSignIn(foreign, 'google-sub-next3')
    const account = await findAccountByIdentity('google', 'google-sub-next3', { DB: db() })
    expect(foreignResponse.headers.get('Location')).toBe(`/${account!.ownerSlug}`)
  })

  test('native=1 mints a session and redirects the handoff to the app scheme', async () => {
    const { state, nonce, cookie } = await flowWithCookie({ provider: 'google', intent: 'signin', native: '1' })
    const { deps } = await googleDeps(nonce, { sub: 'google-sub-native' })
    const app = callbackApp(deps)
    const response = await completePending(app, await app.request(`${BASE}/auth/google/callback?code=ok&state=${state}`, { headers: { Cookie: cookie } }, env()), cookie)
    const location = response.headers.get('Location')!
    expect(location).toMatch(/^in\.thecontrarian\.manorama:\/\/auth\/callback\?handoff=/)
    expect(response.headers.get('Set-Cookie')).toContain(SESSION_COOKIE)
    const handoff = decodeURIComponent(location.split('handoff=')[1])
    const account = await findAccountByIdentity('google', 'google-sub-native', { DB: db() })
    expect(await verifyNativeHandoffToken(handoff, TEST_SESSION_SECRET)).toBe(account!.accountId)
  })

  test('native=desktop binds the handoff to the app challenge', async () => {
    const verifier = 'd'.repeat(64)
    const appChallenge = await pkceChallenge(verifier)
    const { state, nonce, cookie } = await flowWithCookie(
      { provider: 'google', intent: 'signin', native: 'desktop', appChallenge },
    )
    const { deps } = await googleDeps(nonce, { sub: 'google-sub-desktop' })
    const app = callbackApp(deps)
    const response = await completePending(app, await app.request(`${BASE}/auth/google/callback?code=ok&state=${state}`, { headers: { Cookie: cookie } }, env()), cookie)
    const location = response.headers.get('Location')!
    expect(location).toMatch(new RegExp(`^${DESKTOP_CALLBACK.replace(/[.:]/g, '\\$&')}\\?handoff=`))
    const handoff = decodeURIComponent(location.split('handoff=')[1])
    const account = await findAccountByIdentity('google', 'google-sub-desktop', { DB: db() })
    expect(await verifyDesktopHandoffToken(handoff, TEST_SESSION_SECRET, verifier)).toBe(account!.accountId)
    expect(await verifyDesktopHandoffToken(handoff, TEST_SESSION_SECRET, 'x'.repeat(43))).toBeNull()
  })

  test('without D1 the callback answers a no-store 503, not a credential error', async () => {
    const { state, nonce, cookie } = await flowWithCookie({ provider: 'google', intent: 'signin' }, {})
    const { deps } = await googleDeps(nonce, { sub: 'google-sub-nodb' })
    const response = await callbackApp(deps).request(
      `${BASE}/auth/google/callback?code=ok&state=${state}`,
      { headers: { Cookie: cookie } },
      env({ DB: undefined }),
    )
    expect(response.status).toBe(503)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect(await response.text()).toBe('Sign-in is temporarily unavailable')
  })
})

describe('dropbox sign-in end to end on the real routes', () => {
  const originalFetch = globalThis.fetch

  const mockDropboxFetch = (accountId: string, email?: string) => {
    const calls: string[] = []
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : String(input)
      calls.push(url)
      if (url === 'https://api.dropbox.com/oauth2/token') {
        return new Response(JSON.stringify({ access_token: 'mock-access-token' }), { status: 200 })
      }
      if (url === 'https://api.dropboxapi.com/2/users/get_current_account') {
        return new Response(JSON.stringify({
          account_id: accountId,
          email,
          email_verified: Boolean(email),
          name: { display_name: 'Dropbox User' },
        }), { status: 200 })
      }
      return new Response('unexpected fetch', { status: 500 })
    }) as typeof fetch
    return calls
  }

  test('start-to-callback signs in through a transaction bound to the browser', async () => {
    const calls = mockDropboxFetch('dbid:E2Edropbox', 'e2e@manorama.xyz')
    const app = realApp()
    try {
      const start = await app.request(`${BASE}/auth/dropbox?next=${encodeURIComponent(`${BASE}/welcome`)}`, undefined, env())
      // The start plants exactly one cookie: the HttpOnly state verifier.
      const stateCookie = stateCookieFrom(start)
      expect(stateCookie).toContain('manorama_oauth_')
      const setCookie = start.headers.get('Set-Cookie') ?? ''
      expect(setCookie).toContain('HttpOnly')
      expect(setCookie).toContain('Secure')
      expect(setCookie).toContain('SameSite=Lax')
      expect(setCookie).toContain('Path=/auth')
      const state = new URL(start.headers.get('Location')!).searchParams.get('state')!
      expect(stateCookie).toContain(stateCookieName(state))
      // A callback without the cookie — the login-CSRF shape — dies early.
      const noCookie = await app.request(`${BASE}/auth/dropbox/callback?code=abc&state=${state}`, undefined, env())
      expect(noCookie.headers.get('Location')).toBe('/?error=1')
      expect(calls).toHaveLength(0)
      // The honest browser round-trip carries it back.
      const start2 = await app.request(`${BASE}/auth/dropbox?next=${encodeURIComponent(`${BASE}/welcome`)}`, undefined, env())
      const cookie2 = stateCookieFrom(start2)
      const state2 = new URL(start2.headers.get('Location')!).searchParams.get('state')!
      const callback = await app.request(`${BASE}/auth/dropbox/callback?code=abc&state=${state2}`, { headers: { Cookie: cookie2 } }, env())
      expect(callback.status).toBe(200)
      expect(callback.headers.get('Set-Cookie') ?? '').not.toContain(SESSION_COOKIE)
      const signedIn = await completePending(app, callback, cookie2)
      expect(signedIn.status).toBe(302)
      expect(signedIn.headers.get('Location')).toBe(`${BASE}/welcome`)
      expect(signedIn.headers.get('Set-Cookie')).toContain(SESSION_COOKIE)
      expect(calls).toEqual([
        'https://api.dropbox.com/oauth2/token',
        'https://api.dropboxapi.com/2/users/get_current_account',
      ])
      const account = await findAccountByIdentity('dropbox', 'dbid:E2Edropbox', { DB: db() })
      expect(account?.email).toBe('e2e@manorama.xyz')
      // Replaying the same state fails closed with no further fetches.
      calls.length = 0
      const replay = await app.request(`${BASE}/auth/dropbox/callback?code=abc&state=${state2}`, { headers: { Cookie: cookie2 } }, env())
      expect(replay.headers.get('Location')).toBe('/?error=1')
      expect(calls).toHaveLength(0)
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test('native=desktop binds the handoff to the app challenge on the real routes', async () => {
    const calls = mockDropboxFetch('dbid:E2Edesktop', 'desktop@manorama.xyz')
    const app = realApp()
    try {
      const verifier = 'v'.repeat(50)
      const challenge = await pkceChallenge(verifier)
      const start = await app.request(`${BASE}/auth/dropbox?native=desktop&code_challenge=${challenge}`, undefined, env())
      const state = new URL(start.headers.get('Location')!).searchParams.get('state')!
      const stateCookie = stateCookieFrom(start)
      const callback = await app.request(`${BASE}/auth/dropbox/callback?code=abc&state=${state}`, { headers: { Cookie: stateCookie } }, env())
      const signedIn = await completePending(app, callback, stateCookie)
      const location = signedIn.headers.get('Location')!
      expect(location).toMatch(new RegExp(`^${DESKTOP_CALLBACK.replace(/[.:]/g, '\\$&')}\\?handoff=`))
      const handoff = decodeURIComponent(location.split('handoff=')[1])
      const account = await findAccountByIdentity('dropbox', 'dbid:E2Edesktop', { DB: db() })
      expect(await verifyDesktopHandoffToken(handoff, TEST_SESSION_SECRET, verifier)).toBe(account!.accountId)
      expect(await verifyDesktopHandoffToken(handoff, TEST_SESSION_SECRET, 'x'.repeat(43))).toBeNull()
      // The browser session is still minted alongside the handoff.
      expect(signedIn.headers.get('Set-Cookie')).toContain(SESSION_COOKIE)
      expect(calls).toEqual([
        'https://api.dropbox.com/oauth2/token',
        'https://api.dropboxapi.com/2/users/get_current_account',
      ])
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})

describe('apple sign-in via form_post', () => {
  test('POST parses the form, takes the one-time user name, and signs in', async () => {
    const { state, nonce, cookie } = await flowWithCookie({ provider: 'apple', intent: 'signin' })
    const { calls, deps } = await appleDeps(nonce, { sub: 'apple-sub-e2e' })
    const body = new URLSearchParams({
      code: 'apple-code-1',
      state,
      user: JSON.stringify({ name: { firstName: 'Ada', lastName: 'Lovelace' }, email: 'spoofed@evil.example' }),
    })
    const app = callbackApp(deps)
    const callback = await app.request(`${BASE}/auth/apple/callback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie },
      body: body.toString(),
    }, env())
    expect(callback.status).toBe(200)
    const response = await completePending(app, callback, cookie)
    expect(response.status).toBe(302)
    expect(calls).toEqual(['https://appleid.apple.com/auth/token'])
    const account = await findAccountByIdentity('apple', 'apple-sub-e2e', { DB: db() })
    // The display name comes from the user JSON; the email only from the
    // verified ID token claim — never from the spoofable user payload.
    expect(account?.displayName).toBe('Ada Lovelace')
    expect(account?.email).toBe('a@privaterelay.appleid.com')
    expect(response.headers.get('Location')).toBe(`/${account!.ownerSlug}`)
    expect(response.headers.get('Set-Cookie')).toContain(SESSION_COOKIE)
  })

  test('the real POST route is wired the same way and GET refuses', async () => {
    const get = await realApp().request(`${BASE}/auth/apple/callback?code=x&state=y`, undefined, env())
    expect(get.headers.get('Location')).toBe('/?error=1')
    const badState = await realApp().request(`${BASE}/auth/apple/callback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'code=x&state=bogus',
    }, env())
    expect(badState.headers.get('Location')).toBe('/?error=1')
  })
})

describe('the link flow', () => {
  const seedAccount = async (subject: string, displayName: string) =>
    upsertIdentitySignIn({ provider: 'dropbox', subject, displayName }, { DB: db() })

  const sessionCookie = async (accountId: string) =>
    `${SESSION_COOKIE}=${await createSessionToken(accountId, TEST_SESSION_SECRET)}`

  test('a valid session links the provider identity and reports it in the redirect', async () => {
    const user = await seedAccount('dbid:LINKhappy', 'Link Happy')
    const { state, nonce, cookie } = await flowWithCookie(
      { provider: 'google', intent: 'link', accountId: user.accountId },
    )
    const { deps } = await googleDeps(nonce, { sub: 'goog-link-happy' })
    const response = await callbackApp(deps).request(
      `${BASE}/auth/google/callback?code=ok&state=${state}`,
      { headers: { Cookie: cookieHeader(await sessionCookie(user.accountId), cookie) } },
      env(),
    )
    expect(response.headers.get('Location')).toBe(`/${user.ownerSlug}?linked=google`)
    const identities = await listIdentities(user.accountId, { DB: db() })
    expect(identities.map((row) => `${row.provider}:${row.subject}`).sort())
      .toEqual(['dropbox:dbid:LINKhappy', 'google:goog-link-happy'])
    expect((await findAccountByIdentity('google', 'goog-link-happy', { DB: db() }))?.accountId).toBe(user.accountId)
  })

  test('a session for a different account fails before the provider is called', async () => {
    const owner = await seedAccount('dbid:LINKowner', 'Link Owner')
    const intruder = await seedAccount('dbid:LINKother', 'Link Other')
    const { state, nonce, cookie } = await flowWithCookie(
      { provider: 'google', intent: 'link', accountId: owner.accountId },
    )
    const { calls, deps } = await googleDeps(nonce, { sub: 'goog-link-nope' })
    const response = await callbackApp(deps).request(
      `${BASE}/auth/google/callback?code=ok&state=${state}`,
      { headers: { Cookie: cookieHeader(await sessionCookie(intruder.accountId), cookie) } },
      env(),
    )
    expect(response.headers.get('Location')).toBe('/?error=1')
    expect(calls).toHaveLength(0)
    // And nothing was linked.
    expect(await findAccountByIdentity('google', 'goog-link-nope', { DB: db() })).toBeNull()
  })

  test('a missing session rejects the link callback', async () => {
    const owner = await seedAccount('dbid:LINKanon', 'Link Anon')
    const { state, nonce, cookie } = await flowWithCookie(
      { provider: 'google', intent: 'link', accountId: owner.accountId },
    )
    const { calls, deps } = await googleDeps(nonce, { sub: 'goog-link-anon' })
    const response = await callbackApp(deps).request(
      `${BASE}/auth/google/callback?code=ok&state=${state}`,
      { headers: { Cookie: cookie } },
      env(),
    )
    expect(response.headers.get('Location')).toBe('/?error=1')
    expect(calls).toHaveLength(0)
  })

  test('a desktop link flow reports ?linked on the desktop scheme', async () => {
    const user = await seedAccount('dbid:LINKmac', 'Link Mac')
    const { state, nonce, cookie } = await flowWithCookie(
      { provider: 'google', intent: 'link', accountId: user.accountId, native: 'desktop' },
    )
    const { deps } = await googleDeps(nonce, { sub: 'goog-link-mac' })
    // The handoff pre-binds the account, so the callback needs no session
    // cookie — it still carries the browser verifier back though.
    const response = await callbackApp(deps).request(
      `${BASE}/auth/google/callback?code=ok&state=${state}`,
      { headers: { Cookie: cookie } },
      env(),
    )
    expect(response.headers.get('Location')).toBe('in.thecontrarian.manorama.desktop://auth/callback?linked=google')
    expect((await listIdentities(user.accountId, { DB: db() })).map((row) => row.provider).sort())
      .toEqual(['dropbox', 'google'])
  })

  test('a subject already bound elsewhere reports ?link=conflict', async () => {
    const holder = await seedAccount('dbid:LINKholder', 'Link Holder')
    await linkIdentity(holder.accountId, { provider: 'google', subject: 'goog-taken' }, { DB: db() })
    const aspirant = await seedAccount('dbid:LINKaspirant', 'Link Aspirant')
    const { state, nonce, cookie } = await flowWithCookie(
      { provider: 'google', intent: 'link', accountId: aspirant.accountId },
    )
    const { deps } = await googleDeps(nonce, { sub: 'goog-taken' })
    const response = await callbackApp(deps).request(
      `${BASE}/auth/google/callback?code=ok&state=${state}`,
      { headers: { Cookie: cookieHeader(await sessionCookie(aspirant.accountId), cookie) } },
      env(),
    )
    expect(response.headers.get('Location')).toBe(`/${aspirant.ownerSlug}?link=conflict`)
    expect((await listIdentities(aspirant.accountId, { DB: db() })).map((row) => row.provider)).toEqual(['dropbox'])
  })
})

describe('account identity endpoints', () => {
  const api = createManoramaApi()
  const authed = async (accountId: string) => ({
    Cookie: `${SESSION_COOKIE}=${await createSessionToken(accountId, TEST_SESSION_SECRET)}`,
  })

  test('GET lists the linked methods without provider subjects; 401 when signed out', async () => {
    expect((await api.request('/api/account/identities', undefined, env())).status).toBe(401)
    const user = await upsertIdentitySignIn(
      { provider: 'dropbox', subject: 'dbid:LISTme', displayName: 'List Me', email: 'list@manorama.xyz' },
      { DB: db() },
    )
    await linkIdentity(user.accountId, { provider: 'apple', subject: 'apple-list-me', displayName: 'Listy' }, { DB: db() })
    const response = await api.request('/api/account/identities', { headers: await authed(user.accountId) }, env())
    expect(response.status).toBe(200)
    const payload = await response.json() as { identities: Record<string, unknown>[] }
    expect(payload.identities).toEqual([
      { provider: 'apple', displayName: 'Listy' },
      { provider: 'dropbox', displayName: 'List Me', email: 'list@manorama.xyz' },
    ])
    expect(JSON.stringify(payload)).not.toContain('dbid:LISTme')
    expect(JSON.stringify(payload)).not.toContain('apple-list-me')
  })

  test('DELETE removes a secondary method, 404s on an absent one, 409s on the last', async () => {
    const user = await upsertIdentitySignIn({ provider: 'dropbox', subject: 'dbid:UNLINKme', displayName: 'Unlink Me' }, { DB: db() })
    const headers = await authed(user.accountId)
    const missing = await api.request('/api/account/identities/google', { method: 'DELETE', headers }, env())
    expect(missing.status).toBe(404)
    const last = await api.request('/api/account/identities/dropbox', { method: 'DELETE', headers }, env())
    expect(last.status).toBe(409)
    expect(await last.json()).toEqual({ error: 'last-identity' })
    await linkIdentity(user.accountId, { provider: 'google', subject: 'goog-unlink-me' }, { DB: db() })
    const removed = await api.request('/api/account/identities/google', { method: 'DELETE', headers }, env())
    expect(removed.status).toBe(200)
    expect(await removed.json()).toEqual({ ok: true })
    expect((await listIdentities(user.accountId, { DB: db() })).map((row) => row.provider)).toEqual(['dropbox'])
  })

  test('DELETE validates the provider name and needs a session', async () => {
    const user = await upsertIdentitySignIn({ provider: 'dropbox', subject: 'dbid:VALprovider', displayName: 'Val Provider' }, { DB: db() })
    const bogus = await api.request('/api/account/identities/vimeo', { method: 'DELETE', headers: await authed(user.accountId) }, env())
    expect(bogus.status).toBe(404)
    const anon = await api.request('/api/account/identities/dropbox', { method: 'DELETE' }, env())
    expect(anon.status).toBe(401)
  })
})

describe('the first-time-account interstitial', () => {
  const runGoogleCallback = async (sub: string, flowInput: Parameters<typeof createAuthFlow>[0] = { provider: 'google', intent: 'signin' }) => {
    const flow = await flowWithCookie(flowInput!)
    const { deps } = await googleDeps(flow!.nonce, { sub })
    const app = callbackApp(deps)
    const response = await app.request(`${BASE}/auth/google/callback?code=ok&state=${flow!.state}`, { headers: { Cookie: flow.cookie } }, env())
    return { app, response, cookie: flow.cookie }
  }

  test('a never-seen identity gets the confirm page, not an account', async () => {
    const { response } = await runGoogleCallback('google-sub-first1')
    expect(response.status).toBe(200)
    expect(response.headers.get('Cache-Control')).toBe('no-store')
    expect(response.headers.get('Set-Cookie') ?? '').not.toContain(SESSION_COOKIE)
    const html = await response.text()
    expect(html).toContain('This Google Drive sign-in is new to manorama')
    expect(html).toContain('action="/auth/confirm-account"')
    expect(html).toContain('name="token"')
    expect(html).toContain('>Go back</a>')
    // Nothing is created until the person says so.
    expect(await findAccountByIdentity('google', 'google-sub-first1', { DB: db() })).toBeNull()
  })

  test('a next=/opman flow sends decliners back to the ops door', async () => {
    const { response } = await runGoogleCallback('google-sub-first2', { provider: 'google', intent: 'signin', next: '/opman' })
    const html = await response.text()
    expect(html).toContain('href="/opman"')
  })

  test('a missing or forged confirm token never creates an account', async () => {
    const app = callbackApp({})
    const missing = await app.request(`${BASE}/auth/confirm-account`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: '',
    }, env())
    expect(missing.headers.get('Location')).toBe('/?error=1')
    const forged = await app.request(`${BASE}/auth/confirm-account`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'token=definitely.not.signed',
    }, env())
    expect(forged.headers.get('Location')).toBe('/?error=1')
  })

  test('a known identity skips the interstitial entirely — sign-in stays one hop', async () => {
    await upsertIdentitySignIn({ provider: 'google', subject: 'google-sub-regular', displayName: 'Regular' }, { DB: db() })
    const { response } = await runGoogleCallback('google-sub-regular')
    expect(response.status).toBe(302)
    expect(response.headers.get('Set-Cookie')).toContain(SESSION_COOKIE)
    const account = await findAccountByIdentity('google', 'google-sub-regular', { DB: db() })
    expect(response.headers.get('Location')).toBe(`/${account!.ownerSlug}`)
  })

  test('a newly created account carries the pending touch into signup attribution', async () => {
    const first = await runGoogleCallback('google-sub-attr-new', {
      provider: 'google', intent: 'signin', via: 'utm', campaign: 'spring-launch',
    })
    expect(first.response.status).toBe(200)
    const confirmed = await completePending(first.app, first.response, first.cookie)
    expect(confirmed.status).toBe(302)
    const account = await findAccountByIdentity('google', 'google-sub-attr-new', { DB: db() })
    const attribution = await signupAttributionFor(account!.accountId, { DB: db() })
    expect(attribution?.via).toBe('utm')
    expect(attribution?.campaign).toBe('spring-launch')
  })

  test('a raced confirmation landing on an existing account does not backfill attribution', async () => {
    const first = await runGoogleCallback('google-sub-attr-race', {
      provider: 'google', intent: 'signin', via: 'utm', campaign: 'raced-campaign',
    })
    expect(first.response.status).toBe(200)
    // A parallel first sign-in won the race before this confirm arrived —
    // the upsert inside the confirm finds the row instead of creating it.
    await upsertIdentitySignIn({ provider: 'google', subject: 'google-sub-attr-race', displayName: 'Raced' }, { DB: db() })
    const confirmed = await completePending(first.app, first.response, first.cookie)
    expect(confirmed.status).toBe(302)
    const account = await findAccountByIdentity('google', 'google-sub-attr-race', { DB: db() })
    expect(await signupAttributionFor(account!.accountId, { DB: db() })).toBeNull()
  })

  test('a second sign-in after confirming goes straight through', async () => {
    const first = await runGoogleCallback('google-sub-second')
    const confirmed = await completePending(first.app, first.response, first.cookie)
    expect(confirmed.status).toBe(302)
    const { response: second } = await runGoogleCallback('google-sub-second')
    expect(second.status).toBe(302)
    expect(second.headers.get('Set-Cookie')).toContain(SESSION_COOKIE)
  })

  test('the admin overview reports the account\u2019s original provider', async () => {
    const { app, response, cookie } = await runGoogleCallback('google-sub-primary')
    await completePending(app, response, cookie)
    const googleAccount = await findAccountByIdentity('google', 'google-sub-primary', { DB: db() })
    await upsertIdentitySignIn({ provider: 'dropbox', subject: 'dbid:PRIMARY', displayName: 'Dbx Primary' }, { DB: db() })
    const dropboxAccount = await findAccountByIdentity('dropbox', 'dbid:PRIMARY', { DB: db() })
    const { users } = await listUsersForAdmin({ DB: db() })
    expect(users.find((u) => u.accountId === googleAccount!.accountId)?.primaryProvider).toBe('google')
    expect(users.find((u) => u.accountId === dropboxAccount!.accountId)?.primaryProvider).toBe('dropbox')
  })

  test('the admin overview reports gallery, source and device activity — never source URLs', async () => {
    const dbi = db()
    await dbi.prepare(`INSERT INTO users (account_id, owner_slug, display_name, tier) VALUES ('acct_ops_stats', 'ops-stats', 'Ops Stats', 'free')`).run()
    await dbi.prepare(`INSERT INTO galleries (slug, owner_id, title, source_url, images_json, created_at, read_only, hidden_at)
      VALUES ('g1', 'acct_ops_stats', 'Trip', 'https://www.dropbox.com/scl/fo/abc123/xyz789?rlkey=secret1',
        '[{"name":"a.jpg"},{"name":"b.jpg"},{"name":"c.jpg"}]', '2026-11-01 10:00:00', 0, NULL)`).run()
    await dbi.prepare(`INSERT INTO galleries (slug, owner_id, title, images_json, created_at, read_only)
      VALUES ('g2', 'acct_ops_stats', 'Read-only', '[]', '2026-11-20 09:00:00', 1)`).run()
    await dbi.prepare(`INSERT INTO galleries (slug, owner_id, title, images_json, created_at, read_only, hidden_at)
      VALUES ('g3', 'acct_ops_stats', 'Hidden', '[]', '2026-11-10 09:00:00', 0, '2026-11-11 00:00:00')`).run()
    const seenAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString()
    await dbi.prepare(`INSERT INTO devices (owner_id, id, kind, ordinal, colour, first_seen_at, last_seen_at) VALUES
      ('acct_ops_stats', 'dev-1', 'iphone', 1, 0, ?, ?),
      ('acct_ops_stats', 'dev-2', 'mac', 1, 1, ?, ?),
      ('acct_ops_stats', 'dev-old', 'ipad', 1, 2, ?, ?)`).bind(
      seenAgo(10), seenAgo(2),
      seenAgo(10), seenAgo(2),
      seenAgo(400), seenAgo(400),
    ).run()

    const { users } = await listUsersForAdmin({ DB: dbi })
    const user = users.find((u) => u.accountId === 'acct_ops_stats')
    expect(user?.galleryCount).toBe(3)
    expect(user?.localGalleryCount).toBe(0)
    expect(user?.readOnlyGalleryCount).toBe(1)
    expect(user?.hiddenGalleryCount).toBe(1)
    expect(user?.mediaCount).toBe(3)
    expect(user?.latestGalleryAt).toBe('2026-11-20 09:00:00')
    expect(user?.sources).toEqual([{ provider: 'dropbox', count: 1 }])
    expect(user?.devices).toEqual([{ kind: 'mac', count: 1 }, { kind: 'iphone', count: 1 }])
    expect(JSON.stringify(user)).not.toContain('scl/fo')
    expect(JSON.stringify(user)).not.toContain('rlkey')
  })

  test('a throttled last-seen write carrying a country lands on D1', async () => {
    const dbi = db()
    await dbi.prepare(`INSERT INTO users (account_id, owner_slug, display_name, tier) VALUES ('acct_seen_d1', 'seen-d1', 'Seen D1', 'free')`).run()
    const d1Env = { DB: dbi }
    // Country + throttle together: the guarded UPDATE must bind account_id
    // between the SET and guard placeholders — a mis-ordered bind silently
    // matches zero rows.
    expect(await setLastSeenLocation('acct_seen_d1', 'DE', d1Env, 60_000)).toBe(true)
    const row = await dbi.prepare(`SELECT last_seen_country FROM users WHERE account_id = 'acct_seen_d1'`).first<{ last_seen_country: string }>()
    expect(row?.last_seen_country).toBe('DE')
    // The fresh stamp then refuses the next write inside the interval.
    expect(await setLastSeenLocation('acct_seen_d1', 'FR', d1Env, 60_000)).toBe(false)
    const kept = await dbi.prepare(`SELECT last_seen_country FROM users WHERE account_id = 'acct_seen_d1'`).first<{ last_seen_country: string }>()
    expect(kept?.last_seen_country).toBe('DE')
  })
})

describe('the dedicated sign-in host', () => {
  const SIGNIN = 'https://signin.manorama.xyz'
  const signinEnv = () => env({ SIGNIN_HOST: 'signin.manorama.xyz', PUBLIC_HOST: 'manorama.xyz' })

  /** completePending, but the confirm POST stays on the sign-in host —
   *  which is where the interstitial's relative form action sends it. */
  const completePendingOnSignin = async (app: Hono, response: Response, stateCookie?: string) => {
    const html = response.status === 200 ? await response.text() : ''
    const token = /name="token" value="([^"]+)"/.exec(html)?.[1]
    if (!token) return response
    const jar = applySetCookie(stateCookie ?? '', response)
    return app.request(`${SIGNIN}/auth/confirm-account`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        ...(jar ? { Cookie: jar } : {}),
      },
      body: `token=${encodeURIComponent(token)}`,
    }, signinEnv())
  }

  const runSignIn = async (flowInput: Parameters<typeof flowWithCookie>[0], sub: string) => {
    const flow = await flowWithCookie(flowInput)
    const { deps } = await googleDeps(flow!.nonce, { sub })
    const app = callbackApp(deps)
    const callback = await app.request(`${SIGNIN}/auth/google/callback?code=ok&state=${flow!.state}`, { headers: { Cookie: flow!.cookie } }, signinEnv())
    return { app, callback, cookie: flow!.cookie }
  }

  test('the start route builds provider redirect URIs on the sign-in host', async () => {
    const response = await realApp().request(`${SIGNIN}/auth/dropbox`, undefined, signinEnv())
    expect(response.status).toBe(302)
    const location = new URL(response.headers.get('Location')!)
    expect(location.searchParams.get('redirect_uri')).toBe(`${SIGNIN}/auth/dropbox/callback`)
  })

  test('a completed sign-in sets Domain cookies and lands on the app host', async () => {
    const { app, callback, cookie: stateCookie } = await runSignIn({ provider: 'google', intent: 'signin' }, 'google-sub-signin1')
    const response = await completePendingOnSignin(app, callback, stateCookie)
    expect(response.status).toBe(302)
    const cookies = response.headers.get('Set-Cookie') ?? ''
    expect(cookies).toContain(SESSION_COOKIE)
    expect(cookies).toContain(RETURNING_COOKIE)
    // The session must reach the apex dashboard — the cookie is scoped
    // to the shared domain, not to the sign-in host alone.
    expect(cookies).toContain('Domain=manorama.xyz')
    const account = await findAccountByIdentity('google', 'google-sub-signin1', { DB: db() })
    expect(response.headers.get('Location')).toBe(`https://manorama.xyz/${account!.ownerSlug}`)
  })

  test('next is honoured against the app origin, never the sign-in host', async () => {
    const absolute = await runSignIn(
      { provider: 'google', intent: 'signin', next: 'https://manorama.xyz/welcome' },
      'google-sub-signin2',
    )
    const absoluteResponse = await completePendingOnSignin(absolute.app, absolute.callback, absolute.cookie)
    expect(absoluteResponse.headers.get('Location')).toBe('https://manorama.xyz/welcome')

    const relative = await runSignIn(
      { provider: 'google', intent: 'signin', next: '/relative/path' },
      'google-sub-signin3',
    )
    const relativeResponse = await completePendingOnSignin(relative.app, relative.callback, relative.cookie)
    expect(relativeResponse.headers.get('Location')).toBe('https://manorama.xyz/relative/path')

    // A next pointing back at the sign-in host is foreign — the landing
    // check measures against the app origin only.
    const foreign = await runSignIn(
      { provider: 'google', intent: 'signin', next: `${SIGNIN}/elsewhere` },
      'google-sub-signin4',
    )
    const foreignResponse = await completePendingOnSignin(foreign.app, foreign.callback, foreign.cookie)
    const account = await findAccountByIdentity('google', 'google-sub-signin4', { DB: db() })
    expect(foreignResponse.headers.get('Location')).toBe(`https://manorama.xyz/${account!.ownerSlug}`)
  })

  test('a web link flow reports ?linked on the app host', async () => {
    const user = await upsertIdentitySignIn(
      { provider: 'dropbox', subject: 'dbid:LINKsignin', displayName: 'Link Signin' },
      { DB: db() },
    )
    const { state, nonce, cookie } = await flowWithCookie({ provider: 'google', intent: 'link', accountId: user.accountId })
    const { deps } = await googleDeps(nonce, { sub: 'goog-link-signin' })
    const sessionToken = await createSessionToken(user.accountId, TEST_SESSION_SECRET)
    const response = await callbackApp(deps).request(
      `${SIGNIN}/auth/google/callback?code=ok&state=${state}`,
      { headers: { Cookie: cookieHeader(`${SESSION_COOKIE}=${sessionToken}`, cookie) } },
      signinEnv(),
    )
    expect(response.headers.get('Location')).toBe(`https://manorama.xyz/${user.ownerSlug}?linked=google`)
  })

  test('the interstitial points back at the app host when it ran on the sign-in host', async () => {
    const { callback } = await runSignIn({ provider: 'google', intent: 'signin', next: '/opman' }, 'google-sub-signin5')
    const html = await callback.text()
    expect(html).toContain('src="https://manorama.xyz/manorama-merged-logo.png"')
    expect(html).toContain('href="https://manorama.xyz/opman"')
    // The confirm form stays relative — it posts back to this same host.
    expect(html).toContain('action="/auth/confirm-account"')
  })
})
