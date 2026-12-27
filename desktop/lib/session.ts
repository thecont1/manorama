import { pkceChallenge } from '../../app/lib/auth-flows'
import type { AuthProvider } from '../../app/lib/identity-repository'

/**
 * Desktop sign-in: PKCE in the webview, OAuth in the shell's auth surface
 * (the system browser under Tauri, the embedded sheet on macOS), and a
 * one-minute deep-link handoff exchanged at /api/auth/desktop/exchange.
 *
 * The Tauri seams (opener, deep-link events, the private store) are all
 * lazy `await import`s so every pure function in this file — verifier,
 * challenge, URL building, handoff parsing, the exchange request — runs in
 * `bun test` with no plugin mocks.
 */

export type { AuthProvider }

/** The scheme the OAuth callback redirects to — mirrors DESKTOP_CALLBACK in
 *  app/lib/desktop-auth.ts (kept local so the jose import stays server-side). */
export const DESKTOP_CALLBACK_URL = 'in.thecontrarian.manorama.desktop://auth/callback'

export const DESKTOP_AUTH_PROVIDERS: readonly AuthProvider[] = ['apple', 'google', 'dropbox']

const SESSION_FILE = 'session.json'

/** `tier` is the account's plan, answered by the exchange alongside the token.
 *  It is optional because a session persisted before the field existed is
 *  still a valid session — the account pane simply omits the plan sentence
 *  until the next sign-in rather than guessing Free. */
export type DesktopSession = { token: string; ownerSlug: string; tier?: 'free' | 'pro' }

const parseTier = (value: unknown): 'free' | 'pro' | undefined =>
  value === 'pro' || value === 'free' ? value : undefined

/** One place decides the session's shape, so the exchange and the stored file
 *  cannot disagree about which fields exist. */
const withTier = (
  token: string,
  ownerSlug: string,
  tier: unknown,
): DesktopSession => {
  const plan = parseTier(tier)
  return { token, ownerSlug, ...(plan ? { tier: plan } : {}) }
}

type PendingSignIn = { verifier: string; provider: AuthProvider; startedAt: number }

/** In-memory verifier for the in-flight flow. The handoff is purpose-bound
 *  to this challenge, so a verifier that only lives in RAM cannot be
 *  replayed after the app quits — a cold-start callback lands on the
 *  paste-the-link fallback with a fresh attempt. */
let pendingSignIn: PendingSignIn | null = null
/** Set while the native shell is scrubbing the auth sheet after sign-out;
 *  the next sign-in waits for that scrub rather than racing a remembered
 *  provider identity. */
let providerSessionWipe: Promise<void> | null = null

export const normalizeApiBase = (value: string): string => value.replace(/\/+$/, '')

export type DesktopSessionVerification = 'verified' | 'rejected' | 'unreachable'

type AccountProof = { status: 'verified'; ownerSlug: string } | { status: 'unreachable' | 'rejected' }

export const checkDesktopAccount = async (
  apiBase: string,
  token: string,
  options: { fetcher?: typeof fetch; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<AccountProof> => {
  const fetcher = options.fetcher ?? fetch
  const controller = new AbortController()
  const abort = () => controller.abort()
  if (options.signal?.aborted || !token.trim()) return { status: 'unreachable' }
  options.signal?.addEventListener('abort', abort, { once: true })
  let timer: ReturnType<typeof setTimeout> | undefined
  const request = (async (): Promise<AccountProof> => {
    try {
      const response = await fetcher(`${normalizeApiBase(apiBase)}/api/account`, {
        headers: { Authorization: `Bearer ${token}` },
        cache: 'no-store',
        credentials: 'omit',
        redirect: 'error',
        signal: controller.signal,
      })
      if (controller.signal.aborted || response.redirected) return { status: 'unreachable' }
      if (response.status === 401) return { status: 'rejected' }
      if (response.status !== 200) return { status: 'unreachable' }
      const payload = await response.json().catch(() => ({})) as { ownerSlug?: unknown }
      return !controller.signal.aborted && typeof payload.ownerSlug === 'string' && payload.ownerSlug.trim()
        ? { status: 'verified', ownerSlug: payload.ownerSlug.trim() } : { status: 'unreachable' }
    } catch {
      return { status: 'unreachable' }
    }
  })()
  try {
    return await Promise.race([
      request,
      new Promise<AccountProof>((resolve) => {
        timer = setTimeout(() => {
          controller.abort()
          resolve({ status: 'unreachable' })
        }, options.timeoutMs ?? 8000)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
    options.signal?.removeEventListener('abort', abort)
    controller.abort()
  }
}

export const verifyDesktopSession = async (...args: Parameters<typeof checkDesktopAccount>): Promise<DesktopSessionVerification> =>
  (await checkDesktopAccount(...args)).status

/** Whether the account service answers at all, asked without a credential:
 *  a locally expired bearer must not travel just to learn that. */
export const accountServiceReachable = async (apiBase: string, timeoutMs = 8000): Promise<boolean> => {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(`${normalizeApiBase(apiBase)}/api/account`, {
      cache: 'no-store', credentials: 'omit', redirect: 'error', signal: controller.signal,
    })
    return response.status === 401 || response.status === 200
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}

/** Decode the already server-verified bearer into the offline grant's
 *  session proof. This helper performs no authentication itself: callers must
 *  first receive the exact `/api/account` 200 whose owner slug they pass here. */
export const offlineSessionProofFromToken = async (
  apiBase: string,
  token: string,
  ownerSlug: string,
) => {
  const parts = token.split('.')
  if (parts.length !== 3 || parts[2].length !== 43 || parts.some(p => !/^[A-Za-z0-9_-]+$/.test(p)) ||
      typeof ownerSlug !== 'string' || !ownerSlug.trim()) return null
  const decode = (segment: string) => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(
    Uint8Array.from(atob(segment.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0)),
  ))
  try {
    const header = decode(parts[0])
    const claims = decode(parts[1])
    const { sub, iat, exp } = claims
    const now = Math.floor(Date.now() / 1000)
    if (header.alg !== 'HS256' || 'typ' in claims || typeof sub !== 'string' || !sub.trim() ||
        !Number.isSafeInteger(iat) || !Number.isSafeInteger(exp) || iat < 0 || iat > now ||
        iat >= exp || exp - iat > 604800 || now >= exp) return null
    const fingerprint = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))
    return { account: sub as string, iat: iat as number, exp: exp as number, ownerSlug: ownerSlug.trim(),
      origin: new URL(apiBase).origin, fingerprint: btoa(String.fromCharCode(...new Uint8Array(fingerprint))) }
  } catch { return null }
}

/** A locally expired bearer proves nothing online — sending it only buys a
 *  certain 401, which the verification path correctly treats as a revocation
 *  signal. The offline grant is independent of the seven-day online token by
 *  design, so exactly one expired bearer is exempted from that trip: the
 *  token the authenticated native record was originally bound to, byte for
 *  byte. The match is a routing decision only — the fingerprint of the exact
 *  token bytes plus the original sub/iat claims against authenticated
 *  material — and the decoded claims never authorize anything online.
 *  Anything else expired (another account's, a rotated-in replacement, a
 *  forged lookalike) is not matched here: it follows the ordinary path and
 *  its server answer decides. */
export const matchesExpiredBoundToken = async (
  token: string,
  material: { fingerprint: string; account: string; iat: number } | null,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): Promise<boolean> => {
  if (!material) return false
  const parts = token.split('.')
  if (parts.length !== 3 || parts[2].length !== 43 || parts.some(p => !/^[A-Za-z0-9_-]+$/.test(p))) return false
  const decode = (segment: string) => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(
    Uint8Array.from(atob(segment.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0)),
  ))
  try {
    const header = decode(parts[0])
    const claims = decode(parts[1])
    const { sub, iat, exp } = claims
    if (header.alg !== 'HS256' || 'typ' in claims || typeof sub !== 'string' || !sub.trim() ||
        !Number.isSafeInteger(iat) || !Number.isSafeInteger(exp) || iat < 0 || iat > nowSeconds ||
        iat >= exp || exp - iat > 604800) return false
    // The exemption exists only for natural expiry — a still-valid token
    // must travel to the server like any other.
    if (nowSeconds < exp) return false
    if (sub !== material.account || iat !== material.iat) return false
    const fingerprint = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))
    return btoa(String.fromCharCode(...new Uint8Array(fingerprint))) === material.fingerprint
  } catch { return false }
}

// The server establishes authenticity. Decode only the very same credential
// after a 200; never turn decoding into a substitute for verification.
export const proveOfflineSession = async (
  ...args: Parameters<typeof checkDesktopAccount>
) => {
  const [base, token] = args
  const proof = await checkDesktopAccount(...args)
  if (proof.status !== 'verified') return null
  return offlineSessionProofFromToken(base, token, proof.ownerSlug)
}

const randomBase64Url = (bytes: number): string => {
  const buffer = new Uint8Array(bytes)
  crypto.getRandomValues(buffer)
  return btoa(String.fromCharCode(...buffer))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
}

/** 32 bytes → 43 base64url chars: inside the RFC 7636 43–128 verifier window
 *  and matching the server's APP_CHALLENGE_PATTERN for the S256 it yields. */
export const generateCodeVerifier = (): string => randomBase64Url(32)

export { pkceChallenge }

export const buildDesktopAuthUrl = (provider: AuthProvider, apiBase: string, codeChallenge: string): string => {
  const origin = new URL(normalizeApiBase(apiBase))
  const local = origin.protocol === 'http:' && origin.port === '5173' && ['localhost', '127.0.0.1'].includes(origin.hostname)
  // A loopback test build uses an explicit development-account browser door,
  // not a pretend provider login. Production always uses real system OAuth.
  const url = new URL(local ? '/.dev-seed/desktop-login' : `/auth/${provider}`, `${normalizeApiBase(apiBase)}/`)
  url.searchParams.set('native', 'desktop')
  url.searchParams.set('code_challenge', codeChallenge)
  return url.toString()
}

/**
 * Extracts the handoff token from a deep link, or null for anything that is
 * not our scheme+host+path — an arbitrary in.thecontrarian.manorama.desktop://
 * URL must never reach the exchange.
 */
export const handoffFromDeepLink = (url: string): string | null => {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return null
  }
  if (parsed.protocol !== 'in.thecontrarian.manorama.desktop:') return null
  if (parsed.hostname !== 'auth' || parsed.pathname !== '/callback') return null
  const handoff = parsed.searchParams.get('handoff')?.trim()
  return handoff || null
}

/** A completed Connect flow lands back on our scheme as
 *  `in.thecontrarian.manorama.desktop://auth/callback?linked={provider}`
 *  or `?link=conflict` — no handoff, just the result the Settings surface
 *  reports. Mirrors native's linkResultFromUrl on the desktop scheme. */
export const linkResultFromDeepLink = (url: string): { kind: 'linked'; provider: string } | { kind: 'conflict' } | null => {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return null
  }
  if (parsed.protocol !== 'in.thecontrarian.manorama.desktop:') return null
  if (parsed.hostname !== 'auth' || parsed.pathname !== '/callback') return null
  if (parsed.searchParams.get('link') === 'conflict') return { kind: 'conflict' }
  const provider = parsed.searchParams.get('linked')?.trim()
  return provider ? { kind: 'linked', provider } : null
}

type ExchangeResponse = { token?: string; ownerSlug?: string; tier?: string; error?: string }

/**
 * POST {apiBase}/api/auth/desktop/exchange — the verifier proves this app
 * started the flow the handoff was minted for. Any failure maps to the
 * generic sign-in message; the server's 401 body is not user-copyable.
 */
export const exchangeDesktopHandoff = async (
  handoffToken: string,
  codeVerifier: string,
  apiBase: string,
  fetcher: typeof fetch = fetch,
): Promise<DesktopSession> => {
  const response = await fetcher(`${normalizeApiBase(apiBase)}/api/auth/desktop/exchange`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ handoffToken, codeVerifier }),
  })
  const payload = (await response.json().catch(() => ({}))) as ExchangeResponse
  if (!response.ok || typeof payload.token !== 'string' || !payload.token) {
    if (response.status === 401) throw new Error('This sign-in link has expired or does not match this app. Start sign-in again in this window.')
    if (response.status >= 500) throw new Error('Sign-in is temporarily unavailable. Please try again shortly.')
    throw new Error('Sign-in could not be completed. Please try again.')
  }
  return withTier(
    payload.token,
    typeof payload.ownerSlug === 'string' ? payload.ownerSlug : '',
    payload.tier,
  )
}

// --- Tauri seams (lazy imports: never evaluated by tests) ---

const invoke = async <T>(command: string, args?: Record<string, unknown>): Promise<T> =>
  (await import('@tauri-apps/api/core')).invoke<T>(command, args)

const forgetProviderSession = (): void => {
  providerSessionWipe = invoke('auth_forget_provider_session').then(
    () => undefined,
    () => undefined,
  )
}

export const getSession = async (): Promise<DesktopSession | null> => {
  try {
    const contents = await invoke<string | null>('read_private_file', { name: SESSION_FILE })
    if (!contents) return null
    const parsed = JSON.parse(contents) as Partial<DesktopSession>
    return typeof parsed.token === 'string' && parsed.token.trim()
      ? withTier(parsed.token, typeof parsed.ownerSlug === 'string' ? parsed.ownerSlug : '', parsed.tier)
      : null
  } catch {
    return null
  }
}

/** Exported so the account read can persist a tier change it observes —
 * a downgrade must reach the next launch, not just this one. */
let sessionIO = Promise.resolve()
const serializeSession = (work: () => Promise<void>) => {
  const result = sessionIO.then(work)
  sessionIO = result.catch(() => {})
  return result
}
export const storeSession = (session: DesktopSession): Promise<void> =>
  serializeSession(() => invoke<void>('write_private_file', { name: SESSION_FILE, contents: JSON.stringify(session) }))

export const clearSession = async (options: { beforeDelete?: () => Promise<void> } = {}): Promise<void> => {
  // Invalidation and the provider-sheet wipe begin synchronously, before the
  // first await: a fast relaunch of sign-in can never slip through merely
  // because local maintenance is slow. The file operation itself is enqueued
  // in sessionIO at the same moment, so a later store can never be deleted by
  // this older sign-out. `beforeDelete` runs inside that serialized slot —
  // offline revocation can therefore be proven before the credential vanishes
  // without reopening the race.
  forgetProviderSession()
  pendingSignIn = null
  completeDesktopSignIn.invalidate()
  cancelLibraryReset(new DOMException('Aborted', 'AbortError'))
  await serializeSession(async () => {
    await options.beforeDelete?.()
    await invoke('delete_private_file', { name: SESSION_FILE })
    if (await invoke('read_private_file', { name: SESSION_FILE }) !== null) throw Error('Sign-out could not be confirmed')
  })
}

/**
 * Starts a sign-in: holds the verifier in memory and hands the URL to the
 * SYSTEM browser via the opener plugin. In-webview OAuth is forbidden — the
 * app never sees provider credentials.
 */
export const beginDesktopSignIn = async (provider: AuthProvider, apiBase: string): Promise<void> => {
  completeDesktopSignIn.invalidate()
  pendingSignIn = null
  cancelLibraryReset(new DOMException('Aborted', 'AbortError'))
  if (providerSessionWipe) await providerSessionWipe
  const verifier = generateCodeVerifier()
  const challenge = await pkceChallenge(verifier)
  pendingSignIn = { verifier, provider, startedAt: Date.now() }
  const { openUrl } = await import('@tauri-apps/plugin-opener')
  try {
    await openUrl(buildDesktopAuthUrl(provider, apiBase, challenge))
  } catch {
    pendingSignIn = null
    throw new Error('The browser could not open. Please try sign-in again from this app.')
  }
}

/** The OS, the deep-link plugin and a pasted callback can deliver the same
 * URL concurrently. They must share a completion, not race a cleared verifier
 * and overwrite a successful account with a spurious sign-in error. */
export const createDesktopSignInCompleter = (dependencies: {
  pending: () => PendingSignIn | null
  exchange: typeof exchangeDesktopHandoff
  store: (session: DesktopSession) => Promise<void>
  consume: (pending: PendingSignIn) => void
}) => {
  const completions = new Map<string, Promise<DesktopSession>>()
  let epoch = 0
  const complete = (url: string, apiBase: string): Promise<DesktopSession> => {
    const handoff = handoffFromDeepLink(url)
    if (!handoff) return Promise.reject(new Error('That is not a manorama sign-in link. Start sign-in from this app.'))
    const key = `${normalizeApiBase(apiBase)}:${handoff}`
    const existing = completions.get(key)
    if (existing) return existing
    const pending = dependencies.pending()
    const run = epoch
    if (!pending) return Promise.reject(new Error('Start sign-in in this app window first, then return to the same window. If the app restarted, start again.'))
    const completion = (async () => {
      try {
        const session = await dependencies.exchange(handoff, pending.verifier, apiBase)
        if (run !== epoch) throw Error('Sign-in was cancelled')
        // The verifier is retained until persistence succeeds, so a disk
        // failure does not make a retry indistinguishable from a foreign link.
        await dependencies.store(session)
        if (run !== epoch) throw Error('Sign-in was cancelled')
        dependencies.consume(pending)
        return session
      } catch (reason) {
        if (run === epoch) completions.delete(key)
        throw reason
      }
    })()
    completions.set(key, completion)
    // Only a small session-local replay window is needed; never persist the
    // handoff or verifier. Pending work is not evicted.
    void completion.then(() => {
      if (completions.size > 8) completions.delete(completions.keys().next().value!)
    }, () => {})
    return completion
  }
  return Object.assign(complete, { invalidate() { epoch++; completions.clear() } })
}

export const completeDesktopSignIn = createDesktopSignInCompleter({
  pending: () => pendingSignIn,
  exchange: exchangeDesktopHandoff,
  store: storeSession,
  consume: (pending) => { if (pendingSignIn === pending) pendingSignIn = null },
})

// --- Proof-only Library-reset authentication ---

/** Resetting a forgotten Library password cannot reuse the ordinary sign-in
 *  session: it needs an interactive provider ceremony performed while the
 *  sheet waits, bound to nothing else. This pending ceremony is deliberately
 *  separate from `pendingSignIn` — its exchange never persists a session,
 *  never signals an ordinary sign-in, and is invalidated by starting one. */
type PendingLibraryReset = {
  verifier: string
  resolve: (session: DesktopSession) => void
  reject: (reason: unknown) => void
  timer: ReturnType<typeof setTimeout>
  signal: AbortSignal
  onAbort: () => void
  /** A handoff has been claimed and its exchange is in flight — exactly
   *  one exchange per ceremony, but the ceremony is not settled yet: the
   *  abort listener and timer stay live until the exchange lands. */
  claimed: boolean
  settled: boolean
}
let pendingLibraryReset: PendingLibraryReset | null = null

const LIBRARY_RESET_TIMEOUT_MS = 5 * 60 * 1000

const finalizeLibraryReset = (pending: PendingLibraryReset): boolean => {
  if (pending.settled) return false
  pending.settled = true
  if (pendingLibraryReset === pending) pendingLibraryReset = null
  clearTimeout(pending.timer)
  pending.signal.removeEventListener('abort', pending.onAbort)
  return true
}

// Advanced by every cancellation — even one that finds nothing registered.
// authenticateLibraryReset awaits the provider wipe and the PKCE round trip
// before the ceremony exists, and a cancel landing in that window must
// still kill it: the generation is captured before the first await and
// re-checked before registration and again before the browser opens.
let libraryResetGeneration = 0
let libraryResetCancelReason: unknown = new DOMException('Aborted', 'AbortError')

const cancelLibraryReset = (reason: unknown) => {
  libraryResetGeneration += 1
  libraryResetCancelReason = reason
  const pending = pendingLibraryReset
  if (pending && finalizeLibraryReset(pending)) pending.reject(reason)
}

/** One proof-only PKCE ceremony: same browser door as ordinary sign-in, but
 *  the verifier is held apart, the handoff is intercepted before the ordinary
 *  completion path, the exchanged session is never stored, and the promise
 *  resolves only with the interactive result — abort, a replaced ceremony or
 *  five minutes without a callback all end it. */
export const authenticateLibraryReset = async (
  provider: AuthProvider,
  apiBase: string,
  signal: AbortSignal,
): Promise<DesktopSession> => {
  if (signal.aborted) throw new DOMException('Aborted', 'AbortError')
  // Never concurrent with an ordinary sign-in: starting this ceremony
  // invalidates a pending ordinary flow, exactly as an ordinary start or a
  // sign-out below cancels this one.
  completeDesktopSignIn.invalidate()
  pendingSignIn = null
  cancelLibraryReset(new DOMException('Aborted', 'AbortError'))
  // The proof must be interactive, and the ceremony begins while the user
  // is still signed in — no sign-out has wiped the provider session for it.
  // Where the shell keeps one (the macOS auth sheet's cookies), forgetting
  // it here is what forces the provider to ask again rather than silently
  // completing a cached session. The wipe is fire-and-forget by design —
  // shells without the command simply reject it into the void — but the
  // round trip below must wait for it to land first.
  forgetProviderSession()
  const generation = libraryResetGeneration
  if (providerSessionWipe) await providerSessionWipe
  const verifier = generateCodeVerifier()
  const challenge = await pkceChallenge(verifier)
  // A cancel during the wipe or the PKCE await found nothing registered —
  // the generation is the only evidence it ever happened. Reject through a
  // settled-abort-shaped failure: no listener, no timer, no browser.
  if (libraryResetGeneration !== generation || signal.aborted) {
    throw libraryResetCancelReason instanceof DOMException ? libraryResetCancelReason : new DOMException('Aborted', 'AbortError')
  }
  let pending!: PendingLibraryReset
  const completion = new Promise<DesktopSession>((resolve, reject) => {
    const timer = setTimeout(() => {
      cancelLibraryReset(new Error('The sign-in took too long. Please try again.'))
    }, LIBRARY_RESET_TIMEOUT_MS)
    const onAbort = () => cancelLibraryReset(new DOMException('Aborted', 'AbortError'))
    signal.addEventListener('abort', onAbort)
    pending = { verifier, resolve, reject, timer, signal, onAbort, claimed: false, settled: false }
    pendingLibraryReset = pending
  })
  // Settle only THIS ceremony once it exists. A stale continuation that
  // observes a generation move must never call cancelLibraryReset itself:
  // that global cancellation belongs to whoever advanced the generation —
  // often a newer ceremony — and repeating it here would reject that newer
  // pending reset as well.
  const settleThis = (reason: unknown): void => {
    if (finalizeLibraryReset(pending)) pending.reject(reason)
  }
  // The outer call is still awaiting the opener when an abort or replacement
  // can settle this promise. Until the outer function returns and adopts it,
  // no caller-attached handler exists on the inner promise itself.
  completion.catch(() => undefined)
  // The abort can land in the gap before listener registration — never open
  // a browser round trip for a ceremony the caller already walked away from.
  if (signal.aborted) {
    // Reject through the ceremony promise itself — a bare throw here would
    // strand the rejected completion unobserved.
    settleThis(new DOMException('Aborted', 'AbortError'))
    return completion
  }
  const { openUrl } = await import('@tauri-apps/plugin-opener')
  // The import itself is an await: a cancel landing here — or the abort
  // listener's cancel resolving the ceremony already — must stop the
  // browser round trip too. When the generation moved, the cancel that moved
  // it already settled this ceremony if it was registered; if it somehow was
  // not, settleThis finishes only this promise and leaves newer global state
  // alone.
  if (libraryResetGeneration !== generation || signal.aborted) {
    settleThis(new DOMException('Aborted', 'AbortError'))
    throw new DOMException('Aborted', 'AbortError')
  }
  try {
    await openUrl(buildDesktopAuthUrl(provider, apiBase, challenge))
  } catch {
    settleThis(new DOMException('Aborted', 'AbortError'))
    throw new Error('The browser could not open. Please try again.')
  }
  return completion
}

/** The deep-link interception point. While a proof-only ceremony waits it
 *  claims every handoff: the first callback consumes the ceremony outright,
 *  so duplicates, late arrivals and foreign links never borrow a later
 *  attempt, and the exchange runs only with the ceremony's own verifier —
 *  nothing is persisted and no ordinary sign-in is signalled. Results
 *  landing after the ceremony settled are dropped with it. */
const deliverLibraryResetHandoff = (url: string, apiBase: string): boolean => {
  const pending = pendingLibraryReset
  if (!pending) return false
  const handoff = handoffFromDeepLink(url)
  if (!handoff) return false
  // Claim and settlement stay separate: the first handoff starts exactly
  // one exchange, but the ceremony keeps its abort listener and timer
  // until that exchange lands. A cancel mid-exchange still rejects, and
  // the late result — success or failure — is discarded with the ceremony.
  if (pending.claimed || pending.settled) return true
  pending.claimed = true
  void exchangeDesktopHandoff(handoff, pending.verifier, apiBase).then(
    (session) => { if (finalizeLibraryReset(pending)) pending.resolve(session) },
    (reason) => { if (finalizeLibraryReset(pending)) pending.reject(reason) },
  )
  return true
}

/**
 * Wires deep-link delivery: the plugin's onOpenUrl for the already-running
 * instance, plus the app's own event for cold-start launch URLs forwarded
 * by the Rust setup. Both land on the same handler.
 *
 * Dev-build note: on macOS a `tauri dev` binary carries no .app bundle, so
 * LaunchServices cannot route the scheme to it — the paste-the-link
 * fallback in the UI is the supported path until a bundled build exists.
 */
export const installDesktopAuth = async (
  apiBase: string,
  onSignedIn: (session: DesktopSession) => void,
  onError: (message: string) => void,
  onOtherUrl?: (url: string) => void,
  stage?: (deliver: () => void) => void,
): Promise<() => Promise<void>> => {
  const deliveries = new Set<string>()
  const handle = (url: string) => stage ? stage(() => deliver(url)) : deliver(url)
  const deliver = (url: string) => {
    // Non-handoff URLs on our scheme — provider OAuth redirects under
    // //oauth/* — route to the caller's handler rather than erroring a
    // sign-in that was never theirs to complete.
    if (!handoffFromDeepLink(url)) {
      onOtherUrl?.(url)
      return
    }
    if (deliveries.has(url)) return
    deliveries.add(url)
    // A pending proof-only reset ceremony claims the handoff first; it never
    // reaches — and never completes — the ordinary sign-in path.
    if (deliverLibraryResetHandoff(url, apiBase)) return
    void completeDesktopSignIn(url, apiBase).then(onSignedIn).catch((reason: unknown) => {
      deliveries.delete(url)
      onError(reason instanceof Error && reason.message.trim() ? reason.message : 'Sign-in could not be completed. Please try again.')
    })
  }
  const { onOpenUrl, getCurrent } = await import('@tauri-apps/plugin-deep-link')
  const unlistenDeepLink = await onOpenUrl((urls) => {
    for (const url of urls) handle(url)
  })
  const { listen } = await import('@tauri-apps/api/event')
  const unlistenColdStart = await listen<string>('manorama://deep-link', (event) => handle(event.payload))
  // Rust setup can emit before this hydrated listener mounts. Reading the
  // current URLs after installation closes that race; delivery is deduped.
  for (const url of await getCurrent().catch(() => null) ?? []) handle(url)
  return async () => {
    unlistenDeepLink()
    unlistenColdStart()
  }
}
