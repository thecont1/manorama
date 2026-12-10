import { jwtVerify, SignJWT } from 'jose'
import type { MiddlewareHandler } from 'hono'
import { getUserByAccountId, touchLastSeen, type UserRepositoryEnv } from './user-repository'
import { isMasterAccountId, type MasterAccountEnv } from './master-accounts'
import { activitySurfaceOf, noteAccountActivity } from './account-activity'

/**
 * Manorama's session layer. A Dropbox OAuth sign-in mints an HS256 JWT
 * (signed with HOST_API_JWT_SECRET) into the `manorama_session` cookie.
 * The token carries only the immutable account ID as `sub`;
 * everything user-visible (owner slug, tier) is loaded fresh from the
 * user repository on every request, so a slug or tier change applies
 * immediately without re-issuing cookies.
 *
 * The signing secret must be at least 32 bytes in UTF-8 — generate it
 * with a CSPRNG (e.g. `openssl rand -hex 32`). Shorter values are rejected
 * to prevent weak-key JWT signing.
 */

export const SESSION_COOKIE = 'manorama_session'
export const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60
export const NATIVE_HANDOFF_TTL_SECONDS = 60

/** Long-lived marker set after a successful OAuth callback so the landing
 * page can greet returning visitors with "Sign in" instead of the generic
 * "Sign Up or Sign In" copy. It is only a UX hint — never auth. */
export const RETURNING_COOKIE = 'manorama_returning'
export const RETURNING_TTL_SECONDS = 365 * 24 * 60 * 60

export type ManoramaSession = {
  /** Stable principal: the account ID, never an email. */
  id: `account:${string}`
  /** The raw account ID — the repository owner key. */
  accountId: string
  ownerSlug: string
  name: string
  email?: string
  tier: 'free' | 'pro'
}

export type SessionEnv = {
  HOST_API_JWT_SECRET?: string
  /** Legacy immutable account ID allowed to use the private operations console. */
  MASTER_ACCOUNT_ID?: string
  /** Immutable Dropbox subject allowed to use the private operations console. */
  MASTER_DROPBOX_SUBJECT?: string
} & UserRepositoryEnv & MasterAccountEnv

/** Hono env for routes that read the session variable and the session
 * bindings (secret + D1). */
export type HonoSessionEnv = {
  Variables: { manoramaSession: ManoramaSession }
  Bindings: SessionEnv
}

const MIN_SECRET_BYTES = 32

/** Encodes the signing secret, rejecting values whose UTF-8 encoding is
 *  shorter than 32 bytes. Both signing and verification use this gate so
 *  a weak secret fails consistently rather than silently. Exported for the
 *  sibling token minters in desktop-auth, which share the same key. */
export const sessionKey = (secret: string) => {
  const trimmed = secret.trim()
  const bytes = new TextEncoder().encode(trimmed)
  if (bytes.length < MIN_SECRET_BYTES) {
    throw new Error(`HOST_API_JWT_SECRET must be at least ${MIN_SECRET_BYTES} bytes`)
  }
  return bytes
}

/** Signs a session token for an account ID. `issuedAtSeconds` exists for
 *  tests that need a token from a fixed moment; production mints now. */
export const createSessionToken = (accountId: string, secret: string, issuedAtSeconds?: number) =>
  new SignJWT({ sub: accountId })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt(issuedAtSeconds)
    .setExpirationTime(`${SESSION_TTL_SECONDS}s`)
    .sign(sessionKey(secret))

/** A one-minute, purpose-bound token that is safe to carry through the native
 * custom URL scheme. It is exchanged for the normal bearer session over HTTPS;
 * the long-lived session token never appears in the deep link. */
export const createNativeHandoffToken = (accountId: string, secret: string) =>
  new SignJWT({ sub: accountId, typ: 'native-handoff' })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime(`${NATIVE_HANDOFF_TTL_SECONDS}s`)
    .sign(sessionKey(secret))

export const verifyNativeHandoffToken = async (token: string, secret: string) => {
  const { payload } = await jwtVerify(token, sessionKey(secret), { algorithms: ['HS256'] })
  if (payload.typ !== 'native-handoff') return null
  return typeof payload.sub === 'string' && payload.sub.length > 0 ? payload.sub : null
}

/** A one-minute, purpose-bound token that lets a client open an identity-link
 * flow in a browser that holds no manorama cookie. Minted only behind a live
 * bearer session, so the URL never carries the long-lived session token. */
export const createLinkHandoffToken = (accountId: string, secret: string) =>
  new SignJWT({ sub: accountId, typ: 'link-handoff' })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime(`${NATIVE_HANDOFF_TTL_SECONDS}s`)
    .sign(sessionKey(secret))

export const verifyLinkHandoffToken = async (token: string, secret: string) => {
  const { payload } = await jwtVerify(token, sessionKey(secret), { algorithms: ['HS256'] }).catch(() => ({ payload: null }))
  if (payload?.typ !== 'link-handoff') return null
  return typeof payload.sub === 'string' && payload.sub.length > 0 ? payload.sub : null
}

/** Carries a provider identity that matched no account from the OAuth
 *  callback to the confirm step, so the "no account exists" page can finish
 *  the sign-in without a second provider round-trip. Five minutes: it only
 *  needs to survive the human pause on the interstitial. */
export const PENDING_ACCOUNT_TTL_SECONDS = 300

export type PendingAccount = {
  provider: 'dropbox' | 'google' | 'apple'
  subject: string
  name?: string | undefined
  email?: string | undefined
  next?: string | undefined
  native?: string | undefined
  appChallenge?: string | undefined
  /** The consumed flow's state and cookie hash — the confirm step still
   *  has to prove it rides in the browser that started the flow, and the
   *  auth_flows row it lived in is already gone. */
  state?: string | undefined
  stateCookieHash?: string | undefined
  /** Signup attribution riding the same signature as `next` — written to
   *  signup_attribution only if this confirm creates the account. */
  via?: string | undefined
  ref?: string | undefined
  campaign?: string | undefined
}

export const createPendingAccountToken = (pending: PendingAccount, secret: string) =>
  new SignJWT({
    typ: 'pending-account',
    sub: pending.subject,
    provider: pending.provider,
    name: pending.name,
    email: pending.email,
    next: pending.next,
    native: pending.native,
    appChallenge: pending.appChallenge,
    state: pending.state,
    stateCookieHash: pending.stateCookieHash,
    via: pending.via,
    ref: pending.ref,
    campaign: pending.campaign,
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime(`${PENDING_ACCOUNT_TTL_SECONDS}s`)
    .sign(sessionKey(secret))

export const verifyPendingAccountToken = async (token: string, secret: string): Promise<PendingAccount | null> => {
  const { payload } = await jwtVerify(token, sessionKey(secret), { algorithms: ['HS256'] }).catch(() => ({ payload: null }))
  if (payload?.typ !== 'pending-account' || typeof payload.sub !== 'string' || !payload.sub) return null
  if (payload.provider !== 'dropbox' && payload.provider !== 'google' && payload.provider !== 'apple') return null
  const claim = (key: string) => {
    const value = payload[key]
    return typeof value === 'string' && value ? value : undefined
  }
  return {
    provider: payload.provider,
    subject: payload.sub,
    name: claim('name'),
    email: claim('email'),
    next: claim('next'),
    native: claim('native'),
    appChallenge: claim('appChallenge'),
    state: claim('state'),
    stateCookieHash: claim('stateCookieHash'),
    via: claim('via'),
    ref: claim('ref'),
    campaign: claim('campaign'),
  }
}

const verifySessionToken = async (token: string, secret: string) => {
  const { payload } = await jwtVerify(token, sessionKey(secret), { algorithms: ['HS256'] })
  if (payload.typ !== undefined) return null
  if (typeof payload.sub !== 'string' || payload.sub.length === 0) return null
  return { accountId: payload.sub, issuedAtMs: typeof payload.iat === 'number' ? payload.iat * 1000 : 0 }
}

const cookieValue = (request: Request, name: string) => {
  const cookie = request.headers.get('Cookie')
  if (!cookie) return undefined
  for (const part of cookie.split(';')) {
    const equals = part.indexOf('=')
    if (equals < 0) continue
    if (part.slice(0, equals).trim() === name) return part.slice(equals + 1).trim()
  }
  return undefined
}

const bearerValue = (request: Request) => {
  const authorization = request.headers.get('Authorization')
  if (!authorization) return undefined
  const match = authorization.match(/^Bearer[ \t]+(.+)/i)
  return match?.[1].trim() || undefined
}
/** process.env when the runtime has one (Node/vite dev); never carries
 *  anything on Workers, where c.env bindings are authoritative. */
const processEnv = () => (globalThis as typeof globalThis & {
  process?: { env?: Record<string, string | undefined> };
}).process?.env ?? {}

export const accessEnvOf = (c: { env: unknown }): SessionEnv => ({
  ...processEnv(),
  ...((c.env ?? {}) as SessionEnv),
})

/**
 * Resolves the signed-in user for a request, or null when the request
 * carries no trustworthy identity. Fail-closed by design: a missing
 * secret, missing cookie, invalid/expired token, or a deleted account
 * all resolve to null.
 */
export async function resolveManoramaSession(
  request: Request,
  env: SessionEnv,
): Promise<ManoramaSession | null> {
  const secret = env.HOST_API_JWT_SECRET?.trim()
  if (!secret) return null
  const token = request.headers.get('Authorization') !== null
    ? bearerValue(request)
    : cookieValue(request, SESSION_COOKIE)
  if (!token) return null
  let claims: { accountId: string; issuedAtMs: number } | null
  try {
    claims = await verifySessionToken(token, secret)
  } catch {
    return null
  }
  if (!claims) return null
  const user = await getUserByAccountId(claims.accountId, env)
  if (!user) return null
  // A suspended account loses every live session at once — resolution fails
  // closed here so no surface has to remember the check.
  if (user.disabledAt) return null
  // Re-enable doesn't resurrect tokens from before the suspension: anything
  // issued in an earlier second than the revocation stays dead. Tokens minted
  // in the revocation second itself are allowed — a <=1s ambiguity window.
  if (user.sessionsRevokedAt
    && Math.floor(claims.issuedAtMs / 1000) < Math.floor(Date.parse(user.sessionsRevokedAt) / 1000)) return null
  const session: ManoramaSession = {
    id: `account:${user.accountId}`,
    accountId: user.accountId,
    ownerSlug: user.ownerSlug,
    name: user.displayName,
    tier: user.tier,
  }
  if (user.email) session.email = user.email
  return session
}

/**
 * The management-API gate: resolves the session and refuses the request
 * with 401 JSON when there is none. On success the session is available
 * to later handlers as `c.get('manoramaSession')`. One boundary for the
 * whole route group — no per-handler auth checks.
 */
export const requireSession = (): MiddlewareHandler<HonoSessionEnv> =>
  async (c, next) => {
    const sessionEnv = accessEnvOf(c)
    const session = await resolveManoramaSession(c.req.raw, sessionEnv)
    if (!session) return c.json({ error: 'Authentication required' }, 401)
    c.set('manoramaSession', session)
    // Activity rides the call the app already makes — no beacon, no extra
    // request, no new data (cf geo arrives on every request anyway). One
    // write a day per account at most; it can never fail this request.
    // `executionCtx` is a throwing getter off-Workers — ask for it safely.
    const executionCtx = (() => { try { return c.executionCtx } catch { return undefined } })()
    touchLastSeen(session.accountId, (c.req.raw as { cf?: { country?: unknown } }).cf, sessionEnv, executionCtx)
    // The activity-day row rides the same call — INSERT OR IGNORE makes it
    // free, and the surface comes from the Origin the app already sends.
    noteAccountActivity(session.accountId, activitySurfaceOf(c.req.raw), sessionEnv, executionCtx)
    await next()
  }

/** Account reads that must never be cached by a browser, proxy or CDN. */
export const privateNoStore: MiddlewareHandler<HonoSessionEnv> = async (c, next) => {
  c.header('Cache-Control', 'private, no-store')
  await next()
}

/**
 * The device-token gate: a bearer session only. Cookie sessions are refused
 * here on purpose — a browser is never a device, so the surfaces that record
 * what a device holds must not accept one.
 */
export const requireBearerSession = (): MiddlewareHandler<HonoSessionEnv> =>
  async (c, next) => {
    const authorization = c.req.header('Authorization') ?? ''
    if (!/^Bearer[ \t]+\S+$/i.test(authorization)) return c.json({ error: 'Authentication required' }, 401)
    const headers = new Headers(c.req.raw.headers)
    headers.delete('Cookie')
    const session = await resolveManoramaSession(
      new Request(c.req.raw.url, { method: c.req.raw.method, headers }),
      accessEnvOf(c),
    )
    if (!session) return c.json({ error: 'Authentication required' }, 401)
    c.set('manoramaSession', session)
    const executionCtx = (() => { try { return c.executionCtx } catch { return undefined } })()
    noteAccountActivity(session.accountId, activitySurfaceOf(c.req.raw), accessEnvOf(c), executionCtx)
    await next()
  }

/** Master controls bind to an immutable provider subject, never to an editable
 * slug, display name, or password. The legacy account-ID binding remains only
 * so existing deployments do not lose access during the one-time migration.
 * Missing configuration or identity storage fails closed. */
export const isMasterAccount = async (session: Pick<ManoramaSession, 'accountId'>, env: SessionEnv): Promise<boolean> => {
  return isMasterAccountId(session.accountId, env)
}

export const requireMasterSession = (): MiddlewareHandler<HonoSessionEnv> =>
  async (c, next) => {
    const env = accessEnvOf(c)
    const session = await resolveManoramaSession(c.req.raw, env)
    if (!session) return c.json({ error: 'Authentication required' }, 401)
    if (!(await isMasterAccount(session, env))) return c.json({ error: 'Master access required' }, 403)
    c.set('manoramaSession', session)
    await next()
  }
