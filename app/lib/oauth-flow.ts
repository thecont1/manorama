import type { Context } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import {
  AUTH_FLOW_TTL_SECONDS,
  consumeAuthFlow,
  createAuthFlow,
  pkceChallenge,
  randomBase64Url,
  type AuthFlow,
} from './auth-flows'
import { appleAuthorizeUrl, fetchAppleIdentity, type AppleAuthEnv } from './apple-auth'
import { createDesktopHandoffToken, DESKTOP_CALLBACK } from './desktop-auth'
import { dropboxAuthorizeUrl, fetchDropboxAccount, type DropboxOauthEnv } from './dropbox-oauth'
import { fetchGoogleIdentity, googleAuthorizeUrl, type GoogleAuthEnv } from './google-auth'
import {
  AccountDisabledError,
  deleteAppleOnboarding,
  readAppleOnboarding,
  findAccountByIdentity,
  IdentityConflictError,
  IdentityStorageUnavailableError,
  linkIdentity,
  upsertIdentitySignIn,
  type AuthProvider,
  type IdentityInput,
} from './identity-repository'
import type { OidcDependencies } from './oidc'
import {
  accessEnvOf,
  createNativeHandoffToken,
  createPendingAccountToken,
  createSessionToken,
  PENDING_ACCOUNT_TTL_SECONDS,
  resolveManoramaSession,
  verifyLinkHandoffToken,
  verifyPendingAccountToken,
  RETURNING_COOKIE,
  RETURNING_TTL_SECONDS,
  SESSION_COOKIE,
  SESSION_TTL_SECONDS,
} from './session'
import { appOriginOf, isSigninHost, sessionCookieDomain } from './signin-host'
import { setLastSeenLocation, type UserRecord } from './user-repository'
import { recordSignupAttribution } from './signup-attribution'
import { attributionFromCookie, attributionFromParams } from './attribution-cookie'
import { activitySurfaceOf, noteAccountActivity } from './account-activity'

/**
 * The shared halves of the /auth/{provider} routes. All three providers
 * run the same transaction: `startProviderAuth` opens an auth_flows row,
 * plants a verifier cookie in the browser, and redirects to the provider;
 * `finishProviderAuth` consumes the row (single-use, before any provider
 * call), demands the cookie back, verifies the identity, and lands on a
 * session cookie, a native/desktop handoff, or an error redirect. The
 * cookie is what keeps the state from being a bearer token an attacker
 * can hand to a victim's browser — Apple needs SameSite=None for its
 * cross-site form_post, the GET providers keep Lax.
 */

const NATIVE_CALLBACK = 'in.thecontrarian.manorama://auth/callback'

/** The browser-bound half of `state`: a random verifier in an HttpOnly
 *  cookie named for the flow, whose SHA-256 sits in the auth_flows row.
 *  The name carries the state so two sign-ins started in parallel tabs
 *  can never clobber each other's verifier. The value itself grants
 *  nothing — it only proves the callback came back through the same
 *  browser that asked for the redirect. */
export const stateCookieName = (state: string) => `manorama_oauth_${state}`

const STATE_PATTERN = /^[0-9a-f]{64}$/

/** Same byte-wise compare the webhooks use for HMACs. */
const constantTimeEqual = (expected: string, actual: string) => {
  if (expected.length !== actual.length) return false
  let diff = 0
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ actual.charCodeAt(i)
  return diff === 0
}

/** Demands the verifier cookie that belongs to this flow. `state` must be
 *  the trusted value from the consumed row (or the signed pending token),
 *  never the raw query parameter. A missing or wrong verifier is swept;
 *  a verified one is swept too unless `keepVerified` — the interstitial
 *  confirm POST still owes the same binding, and deleting it on the pause
 *  page's response would strand every first-time sign-in. */
const stateCookieMatches = async (
  c: Context,
  state: string | undefined,
  expectedHash: string | undefined,
  keepVerified = false,
) => {
  if (typeof state === 'string' && STATE_PATTERN.test(state)) {
    const verifier = getCookie(c)[stateCookieName(state)]
    const verified = Boolean(verifier && expectedHash
      && constantTimeEqual(await pkceChallenge(verifier!), expectedHash!))
    if (!(verified && keepVerified)) deleteCookie(c, stateCookieName(state), { path: '/auth' })
    return verified
  }
  return false
}

type ProviderEnv = DropboxOauthEnv & GoogleAuthEnv & AppleAuthEnv

const callbackUri = (provider: AuthProvider, requestUrl: string) =>
  new URL(`/auth/${provider}/callback`, requestUrl).toString()

const authorizeUrl = async (
  provider: AuthProvider,
  flow: { state: string; nonce: string; codeVerifier?: string },
  redirectUri: string,
  env: ProviderEnv,
): Promise<string> => {
  switch (provider) {
    case 'dropbox':
      return dropboxAuthorizeUrl(redirectUri, flow.state, env)
    case 'google':
      return googleAuthorizeUrl({
        redirectUri,
        state: flow.state,
        nonce: flow.nonce,
        codeChallenge: await pkceChallenge(flow.codeVerifier!),
      }, env)
    case 'apple':
      // Apple's authorize request uses response_mode form_post and no PKCE.
      return appleAuthorizeUrl({ redirectUri, state: flow.state, nonce: flow.nonce, codeChallenge: '' }, env)
  }
}

const fetchIdentity = async (
  provider: AuthProvider,
  flow: AuthFlow,
  exchange: { redirectUri: string; code: string; user?: unknown },
  env: ProviderEnv,
  deps: OidcDependencies,
): Promise<IdentityInput> => {
  switch (provider) {
    case 'dropbox': {
      const account = await fetchDropboxAccount(exchange.code, exchange.redirectUri, env, deps.fetch)
      const identity: IdentityInput = {
        provider: 'dropbox',
        subject: account.dropboxAccountId,
        displayName: account.displayName,
      }
      if (account.email) identity.email = account.email
      return identity
    }
    case 'google':
      return (await fetchGoogleIdentity({
        redirectUri: exchange.redirectUri,
        code: exchange.code,
        nonce: flow.nonce,
        codeVerifier: flow.codeVerifier ?? '',
      }, env, deps)).identity
    case 'apple':
      // Apple's refresh token is deliberately discarded here — there is no
      // encrypted revocation store yet, so keeping it would be all risk.
      return (await fetchAppleIdentity({
        redirectUri: exchange.redirectUri,
        code: exchange.code,
        nonce: flow.nonce,
        codeVerifier: '',
        user: exchange.user,
      }, env, deps)).identity
  }
}

/**
 * GET /auth/{provider}: opens a flow and redirects to the provider's
 * authorize endpoint. `?link=1` is resolved one level up in
 * providerAuthEntry — this only sees an explicit intent. `native`,
 * `code_challenge` and `next` are read from the query; a missing provider
 * configuration (and any validation failure) lands on the generic error
 * redirect rather than leaking which piece is absent.
 */
export const startProviderAuth = async (
  c: Context,
  provider: AuthProvider,
  intent: { intent: 'signin' | 'link'; accountId?: string; native?: '1' | 'desktop' } = { intent: 'signin' },
) => {
  const env = accessEnvOf(c)
  const requestUrl = new URL(c.req.url)
  const linking = intent.intent === 'link'
  // The verifier lives only in the browser's cookie jar and this hash —
  // the flow row never sees the verifier itself, so a leaked row (or a
  // callback URL) still cannot satisfy the check from another browser.
  const stateVerifier = randomBase64Url(32)
  // Attribution arrives two ways: explicit query params (the end-card CTA
  // can link straight at /auth/*) and the shared-domain cookie the landing
  // chooser sets when it sees ?via/?o/?utm_campaign. Query wins — it is
  // the more specific touch.
  const cookieTouch = attributionFromCookie(getCookie(c)['manorama_attr'])
  // One complete touch wins. Mixing a fresh query `via` with an older
  // cookie campaign would invent a combination neither touch actually made.
  const touch = attributionFromParams(requestUrl.searchParams) ?? cookieTouch
  const flow = await createAuthFlow({
    provider,
    intent: intent.intent,
    accountId: intent.accountId,
    // Web linking re-verifies the browser session at the callback, so a
    // query-string handoff is meaningless there — ignore rather than reject
    // it. A client link arrives pre-bound: caller passes native explicitly.
    native: linking ? intent.native ?? '' : c.req.query('native') ?? '',
    appChallenge: linking ? undefined : c.req.query('code_challenge'),
    next: c.req.query('next'),
    via: touch?.via,
    refOwnerSlug: touch?.ref,
    campaign: touch?.campaign,
    stateCookieHash: await pkceChallenge(stateVerifier),
  }, env).catch(() => null)
  if (!flow) return c.redirect('/?error=1')
  // Apple's callback is a cross-site POST (response_mode=form_post), which
  // only a SameSite=None cookie survives; the GET providers keep Lax.
  // None requires Secure, so an insecure dev origin stays Lax — Apple's
  // real callback needs HTTPS anyway.
  const secure = new URL(c.req.url).protocol === 'https:'
  setCookie(c, stateCookieName(flow.state), stateVerifier, {
    httpOnly: true,
    secure,
    sameSite: provider === 'apple' && secure ? 'None' : 'Lax',
    path: '/auth',
    // The cookie has to outlive the worst-case pause: a user who spends the
    // whole flow TTL authorizing still gets the full confirm window on the
    // interstitial, and the confirm step checks this same verifier.
    maxAge: AUTH_FLOW_TTL_SECONDS + PENDING_ACCOUNT_TTL_SECONDS,
  })
  const redirectUri = callbackUri(provider, c.req.url)
  try {
    return c.redirect(await authorizeUrl(provider, flow, redirectUri, env as ProviderEnv))
  } catch {
    return c.redirect('/?error=1')
  }
}

/** The route-level entry for GET /auth/{provider}: `?link=1` upgrades to a
 *  link intent only when the caller already holds a valid session. A
 *  `?link={token}` value is the client handoff twin — minted behind a bearer
 *  session for one minute — for browsers that hold no manorama cookie. */
export const providerAuthEntry = async (c: Context, provider: AuthProvider) => {
  const link = c.req.query('link')
  if (link === '1') {
    const session = await resolveManoramaSession(c.req.raw, accessEnvOf(c))
    if (!session) return c.redirect('/?error=1')
    return startProviderAuth(c, provider, { intent: 'link', accountId: session.accountId })
  }
  if (link) {
    const secret = accessEnvOf(c).HOST_API_JWT_SECRET?.trim()
    const accountId = secret ? await verifyLinkHandoffToken(link, secret).catch(() => null) : null
    if (!accountId) return c.redirect('/?error=1')
    // native=desktop returns the ?linked= signal on the desktop scheme —
    // without it the result lands on the iOS scheme this app never hears.
    return startProviderAuth(c, provider, { intent: 'link', accountId, native: c.req.query('native') === 'desktop' ? 'desktop' : '1' })
  }
  return startProviderAuth(c, provider)
}

const finishFailure = (c: Context) => c.redirect('/?error=1')

/** The geo cf already computed for this request — the country code only.
 *  The edge datacenter code was dropped: it described the routing hop,
 *  not the owner. Empty in vite dev; never stored raw IPs. */
const requestGeo = (c: Context) => {
  const cf = (c.req.raw as { cf?: { country?: unknown } }).cf
  return { country: (cf?.country ?? '').toString().toUpperCase() }
}

/** The sign-in tail shared by the OAuth callback and the pending-account
 * confirm step: country, cookies, then the handoff/next/dashboard choice. */
const completeSignIn = async (
  c: Context,
  user: UserRecord,
  flow: Pick<AuthFlow, 'native' | 'nextUrl' | 'appChallenge'>,
  env: ReturnType<typeof accessEnvOf>,
  secret: string,
) => {
  const requestUrl = new URL(c.req.url)
  // On the sign-in host the browser must land back on the app host — a
  // relative redirect would keep it on signin.manorama.xyz, where the
  // host gate would bounce it anyway. `next` is therefore checked against
  // the app origin, and allowed values come back as absolute URLs.
  const onSigninHost = isSigninHost(requestUrl.hostname, env)
  const appOrigin = onSigninHost ? appOriginOf(env) : requestUrl.origin
  const geo = requestGeo(c)
  await setLastSeenLocation(user.accountId, geo.country, env).catch(() => {})
  // A completed sign-in is activity like any other — the OAuth callback is
  // a top-level navigation so the surface almost always reads 'web'; the
  // owner's real surfaces show up on their next API calls.
  const executionCtx = (() => { try { return c.executionCtx } catch { return undefined } })()
  noteAccountActivity(user.accountId, activitySurfaceOf(c.req.raw), env, executionCtx)
  const token = await createSessionToken(user.accountId, secret)
  const cookieDomain = sessionCookieDomain(env)
  const cookieOpts = {
    httpOnly: true,
    secure: requestUrl.protocol === 'https:',
    sameSite: 'Lax' as const,
    path: '/',
    // The apex and the sign-in host share one session: the cookie is set
    // on the subdomain but must reach manorama.xyz for the dashboard.
    ...(cookieDomain ? { domain: cookieDomain } : {}),
  }
  setCookie(c, SESSION_COOKIE, token, { ...cookieOpts, maxAge: SESSION_TTL_SECONDS })
  // Outlives the session: a signed-in-here-before hint for the landing CTA.
  setCookie(c, RETURNING_COOKIE, '1', { ...cookieOpts, maxAge: RETURNING_TTL_SECONDS })

  if (flow.native === '1') {
    const handoff = await createNativeHandoffToken(user.accountId, secret)
    return c.redirect(`${NATIVE_CALLBACK}?handoff=${encodeURIComponent(handoff)}`)
  }
  if (flow.native === 'desktop') {
    const handoff = await createDesktopHandoffToken(user.accountId, secret, flow.appChallenge ?? '')
    return c.redirect(`${DESKTOP_CALLBACK}?handoff=${encodeURIComponent(handoff)}`)
  }
  if (flow.nextUrl) {
    try {
      // Stored raw at create time; the same-origin check happens here,
      // at the only place the value can do harm. Path-relative URLs
      // resolve against the landing origin and always pass there.
      const target = new URL(flow.nextUrl, appOrigin)
      if (target.origin === appOrigin) {
        return c.redirect(onSigninHost ? target.toString() : flow.nextUrl)
      }
    } catch { /* fall through to the dashboard */ }
  }
  return c.redirect(onSigninHost ? `${appOrigin}/${user.ownerSlug}` : `/${user.ownerSlug}`)
}

const PROVIDER_LABEL: Record<AuthProvider, string> = { apple: 'Apple', dropbox: 'Dropbox', google: 'Google Drive' }

const esc = (value: string) => value
  .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;').replaceAll("'", '&#39;')

/** The pause page for a provider identity that maps to no manorama account.
 * Self-contained HTML — it renders before any route renderer is involved. */
const pendingAccountPage = async (
  c: Context,
  identity: IdentityInput,
  flow: AuthFlow,
  secret: string,
) => {
  const token = await createPendingAccountToken({
    provider: identity.provider,
    subject: identity.subject,
    name: identity.displayName,
    email: identity.email,
    next: flow.nextUrl,
    native: flow.native || undefined,
    appChallenge: flow.appChallenge,
    // The flow row is consumed — the confirm POST still owes the browser
    // binding, so the state and its cookie hash ride inside the signature.
    state: flow.state,
    stateCookieHash: flow.stateCookieHash,
    via: flow.via,
    ref: flow.refOwnerSlug,
    campaign: flow.campaign,
  }, secret)
  const provider = PROVIDER_LABEL[identity.provider]
  // Declining lands back where sign-in can be retried: the ops door keeps
  // its provider buttons anonymous, everywhere else it's the landing page.
  // On the sign-in host both targets live on the app host.
  const pageEnv = accessEnvOf(c)
  const declinePath = flow.nextUrl?.startsWith('/opman') ? flow.nextUrl : '/'
  const onSigninHost = isSigninHost(new URL(c.req.url).hostname, pageEnv)
  const decline = onSigninHost ? `${appOriginOf(pageEnv)}${declinePath}` : declinePath
  const logoSrc = onSigninHost ? `${appOriginOf(pageEnv)}/manorama-merged-logo.png` : '/manorama-merged-logo.png'
  c.header('Cache-Control', 'no-store')
  return c.html(`<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>manorama — new sign-in</title>
<style>
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
background:#111312;color:#e8e6e3;font-family:-apple-system,BlinkMacSystemFont,'SF Pro Text','Segoe UI',sans-serif}
.card{max-width:30rem;padding:2.5rem 2rem;text-align:center}
.card img{width:15rem;height:auto;margin-bottom:1.75rem;transform:translateX(-9.2%)}
h1{font-size:1.5rem;font-weight:600;margin:0 0 1rem}
p{color:#b9b5ae;line-height:1.55;margin:0 0 1rem;font-size:.95rem}
p.note{color:#8a867e;font-size:.85rem}
.actions{display:flex;flex-direction:column;gap:.75rem;margin-top:1.75rem}
.btn{display:block;border-radius:999px;min-height:52px;line-height:52px;text-align:center;
font-size:1rem;font-weight:600;text-decoration:none;cursor:pointer;border:none;width:100%;box-sizing:border-box}
.create{background:#e8e6e3;color:#111312}
.back{background:transparent;color:#b9b5ae;border:1px solid #3a3d3b}
</style></head><body><main class="card">
<img src="${logoSrc}" alt="manorama">
<h1>This ${esc(provider)} sign-in is new to manorama.</h1>
<p class="note">If you already keep galleries here, this probably isn&rsquo;t the sign-in you used
before &mdash; go back and pick the provider you signed in with last time.</p>
<div class="actions">
<form method="post" action="/auth/confirm-account">
<input type="hidden" name="token" value="${esc(token)}">
<button class="btn create" type="submit">Create a new account</button>
</form>
<a class="btn back" href="${esc(decline)}">Go back</a>
</div></main></body></html>`)
}

/** POST /auth/confirm-account — the interstitial's create button. The
 * token proves the identity came out of a real provider round-trip; on
 * success the shared sign-in tail mints the session and redirects. */
export const confirmPendingAccount = async (c: Context) => {
  const env = accessEnvOf(c)
  const secret = env.HOST_API_JWT_SECRET?.trim()
  const form = await c.req.parseBody().catch(() => null)
  const token = secret && form && typeof form.token === 'string'
    ? await verifyPendingAccountToken(form.token, secret).catch(() => null)
    : null
  if (!token) return finishFailure(c)
  // The pending token proves the identity; the state cookie still has to
  // prove this is the browser that ran the flow. Without it a forwarded
  // confirm could mint the attacker's fresh account in a victim's jar.
  if (!(await stateCookieMatches(c, token.state, token.stateCookieHash))) return finishFailure(c)
  try {
    // A first consent that happened in the native sheet delivered the name
    // to the desktop endpoint, not this flow — Apple never sends it twice,
    // so the stashed copy fills the gap the web round trip cannot. The
    // token's own name wins wherever the consent still carried one, and a
    // stash fault must not hold account creation hostage.
    const stashedName = token.provider === 'apple' && !token.name
      ? await readAppleOnboarding(token.subject, env).catch(() => null)
      : null
    const user = await upsertIdentitySignIn({
      provider: token.provider,
      subject: token.subject,
      displayName: token.name ?? stashedName ?? undefined,
      email: token.email,
    }, env)
    // Only creation's success retires the stash — deleting it any earlier
    // would lose the name to a transient fault the user retries past, and a
    // missed delete costs nothing but a row that expires in minutes.
    if (token.provider === 'apple') {
      await deleteAppleOnboarding(token.subject, env).catch(() => undefined)
    }
    // The pending-confirm path only runs for an identity no account knew,
    // but a raced second confirm can arrive after the first created it.
    // Only the call that inserted the user row may write attribution;
    // INSERT OR IGNORE is a second belt, not the decision.
    if (user.created && (token.via || token.ref || token.campaign)) {
      await recordSignupAttribution({
        accountId: user.accountId,
        via: token.via,
        campaign: token.campaign,
        referrerSlug: token.ref,
      }, env).catch(() => null)
    }
    return completeSignIn(c, user, {
      native: token.native === '1' || token.native === 'desktop' ? token.native : '',
      nextUrl: token.next,
      appChallenge: token.appChallenge,
    }, env, secret!)
  } catch (error) {
    if (error instanceof IdentityStorageUnavailableError) {
      c.header('Cache-Control', 'no-store')
      return c.text('Sign-in is temporarily unavailable', 503)
    }
    if (error instanceof AccountDisabledError) {
      c.header('Cache-Control', 'no-store')
      return c.text('This account has been disabled. Contact the manorama operator if that looks wrong.', 403)
    }
    return finishFailure(c)
  }
}

/**
 * The provider callback. The state row is consumed first — before the
 * error/code checks and before any network call — so a replayed, expired,
 * or foreign-provider state can never reach the token exchange. `deps`
 * lets tests inject the fetch and JWKS resolver; production routes omit it.
 */
export const finishProviderAuth = async (
  c: Context,
  provider: AuthProvider,
  params: { code?: string | undefined; state?: string | undefined; error?: string | undefined; user?: unknown },
  deps: OidcDependencies = {},
) => {
  const env = accessEnvOf(c)
  const flow = params.state ? await consumeAuthFlow(params.state, env).catch(() => null) : null
  if (!flow || flow.provider !== provider) return finishFailure(c)
  // The state alone proves nothing about whose browser this is — the
  // verifier cookie it was bound to has to be in the jar too. That is
  // what turns an attacker-forwarded callback URL into a dead end. A
  // verified cookie is kept: this flow may yet pause on the interstitial,
  // whose confirm POST re-checks the same binding.
  if (!(await stateCookieMatches(c, flow.state, flow.stateCookieHash, true))) return finishFailure(c)
  if (params.error || !params.code) {
    deleteCookie(c, stateCookieName(flow.state), { path: '/auth' })
    return finishFailure(c)
  }
  const secret = env.HOST_API_JWT_SECRET?.trim()
  if (!secret) return finishFailure(c)

  // Web link returns land on the app host even when the flow ran on the
  // sign-in host — a relative redirect would strand the browser on the
  // subdomain, where the host gate would bounce it anyway.
  const onSigninHost = isSigninHost(new URL(c.req.url).hostname, env)
  const webLanding = (path: string) => (onSigninHost ? `${appOriginOf(env)}${path}` : path)

  // A web link flow must still belong to the browser that started it — check
  // the session before spending the authorization code. A client link flow
  // was pre-bound by its link handoff and returns through the custom scheme.
  let linkSessionAccount: { accountId: string; ownerSlug: string } | null = null
  const nativeLink = flow.intent === 'link' && (flow.native === '1' || flow.native === 'desktop')
  const linkCallback = flow.native === 'desktop' ? DESKTOP_CALLBACK : NATIVE_CALLBACK
  if (flow.intent === 'link' && !nativeLink) {
    const session = await resolveManoramaSession(c.req.raw, env)
    if (!session || session.accountId !== flow.accountId) return finishFailure(c)
    linkSessionAccount = session
  }

  try {
    const identity = await fetchIdentity(provider, flow, {
      redirectUri: callbackUri(provider, c.req.url),
      code: params.code,
      user: params.user,
    }, env as ProviderEnv, deps)

    if (flow.intent === 'link') {
      // Every link return is terminal for this flow — the verifier's only
      // reason to linger is the sign-in pause below.
      deleteCookie(c, stateCookieName(flow.state), { path: '/auth' })
      try {
        await linkIdentity(flow.accountId!, identity, env)
      } catch (error) {
        if (error instanceof IdentityConflictError) {
          return c.redirect(nativeLink ? `${linkCallback}?link=conflict` : webLanding(`/${linkSessionAccount!.ownerSlug}?link=conflict`))
        }
        throw error
      }
      const geo = requestGeo(c)
      await setLastSeenLocation(flow.accountId!, geo.country, env).catch(() => {})
      return c.redirect(nativeLink ? `${linkCallback}?linked=${provider}` : webLanding(`/${linkSessionAccount!.ownerSlug}?linked=${provider}`))
    }

    // A first-time provider identity used to mint an empty account on the
    // spot — the person landed in an empty dashboard and thought their
    // galleries were gone. Pause instead: confirm creation, or go back and
    // pick the provider the existing account already knows.
    const existing = await findAccountByIdentity(identity.provider, identity.subject, env)
    if (!existing) return pendingAccountPage(c, identity, flow, secret)
    const user = await upsertIdentitySignIn(identity, env)
    // Sign-in completed without a pause — the verifier's keep reason is
    // gone, so it leaves with the session's arrival rather than its maxAge.
    deleteCookie(c, stateCookieName(flow.state), { path: '/auth' })
    return completeSignIn(c, user, flow, env, secret)
  } catch (error) {
    if (error instanceof IdentityStorageUnavailableError) {
      c.header('Cache-Control', 'no-store')
      return c.text('Sign-in is temporarily unavailable', 503)
    }
    if (error instanceof AccountDisabledError) {
      c.header('Cache-Control', 'no-store')
      return c.text('This account has been disabled. Contact the manorama operator if that looks wrong.', 403)
    }
    return finishFailure(c)
  }
}
