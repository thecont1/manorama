import { afterEach, describe, expect, test } from 'bun:test'
import {
  authenticateLibraryReset,
  beginDesktopSignIn,
  buildDesktopAuthUrl,
  clearSession,
  exchangeDesktopHandoff,
  generateCodeVerifier,
  handoffFromDeepLink,
  installDesktopAuth,
  normalizeApiBase,
  pkceChallenge,
  DESKTOP_AUTH_PROVIDERS,
  createDesktopSignInCompleter,
  verifyDesktopSession,
  proveOfflineSession,
  offlineSessionProofFromToken,
  matchesExpiredBoundToken,
} from './session' 

describe('verifyDesktopSession', () => {
  test('only an exact 200 can bind an untyped seven-day session', async () => {
    const now = Math.floor(Date.now() / 1000)
    const encode = (value: unknown) => btoa(JSON.stringify(value)).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_')
    const attempt = (extra = {}, status = 200, alg = 'HS256', ownerSlug = 'renamed') => {
      const token = [encode({ alg }), encode({ sub: 'account', iat: now, exp: now + 604800, ...extra }), 'a'.repeat(43)].join('.')
      const fetcher = (async () => Response.json({ ownerSlug }, { status })) as typeof fetch
      return proveOfflineSession('https://manorama.xyz', token, { fetcher })
    }
    expect(await attempt()).toMatchObject({ account: 'account', ownerSlug: 'renamed', exp: now + 604800 })
    for (const change of [{ sub: '' }, { typ: 'handoff' }, { exp: now + 604801 }, { iat: now - 1, exp: now },
      { iat: now, exp: now }, { iat: 0.5 }, { exp: '123' }]) expect(await attempt(change)).toBeNull()
    for (const status of [201, 401, 503]) expect(await attempt({}, status)).toBeNull()
    expect(await attempt({}, 200, 'none')).toBeNull()
    expect(await attempt({}, 200, 'HS256', ' ')).toBeNull()

    const token = [encode({ alg: 'HS256' }), encode({ sub: 'account', iat: now, exp: now + 604800 }), 'a'.repeat(43)].join('.')
    expect(await offlineSessionProofFromToken('https://manorama.xyz/', token, 'renamed'))
      .toMatchObject({ account: 'account', ownerSlug: 'renamed', origin: 'https://manorama.xyz' })
    expect(await offlineSessionProofFromToken('https://manorama.xyz/', token, ' ')).toBeNull()
  })
  test('checks the bearer token against the account endpoint', async () => {
    const calls: { url: string; init?: RequestInit }[] = []
    const fetcher = (async (url: string, init?: RequestInit) => {
      calls.push({ url, init })
      return new Response(JSON.stringify({ ownerSlug: 'thecontrarian' }), { status: 200 })
    }) as typeof fetch
    await expect(verifyDesktopSession('https://manorama.xyz/', 'token', { fetcher })).resolves.toBe('verified')
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe('https://manorama.xyz/api/account')
    expect(calls[0]!.init?.headers).toEqual({ Authorization: 'Bearer token' })
    expect(calls[0]!.init?.cache).toBe('no-store')
    expect(calls[0]!.init?.credentials).toBe('omit')
  })

  test('a 401 rejects the stored session; server and network failure are only unreachable', async () => {
    const rejected = (async () => new Response('{"error":"Authentication required"}', { status: 401 })) as typeof fetch
    await expect(verifyDesktopSession('https://manorama.xyz', 'expired', { fetcher: rejected })).resolves.toBe('rejected')

    const down = (async () => new Response('down', { status: 503 })) as typeof fetch
    await expect(verifyDesktopSession('https://manorama.xyz', 'token', { fetcher: down })).resolves.toBe('unreachable')

    const offline = (async () => { throw new TypeError('network down') }) as typeof fetch
    await expect(verifyDesktopSession('https://manorama.xyz', 'token', { fetcher: offline })).resolves.toBe('unreachable')

    const wrongBody = (async () => new Response('{}', { status: 200 })) as typeof fetch
    await expect(verifyDesktopSession('https://manorama.xyz', 'token', { fetcher: wrongBody })).resolves.toBe('unreachable')
  })

  test('a verification that never answers times out as unreachable', async () => {
    const hanging = (async () => new Promise<Response>(() => {})) as typeof fetch
    await expect(verifyDesktopSession('https://manorama.xyz', 'token', { fetcher: hanging, timeoutMs: 1 })).resolves.toBe('unreachable')
  })
})

describe('matchesExpiredBoundToken', () => {
  const encode = (value: unknown) => btoa(JSON.stringify(value)).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_')
  const tokenFor = (claims: Record<string, unknown>, alg = 'HS256') =>
    [encode({ alg }), encode(claims), 'a'.repeat(43)].join('.')
  const fingerprintOf = async (token: string) =>
    btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)))))

  test('the exact expired bound token matches by fingerprint and original claims', async () => {
    const now = Math.floor(Date.now() / 1000)
    // Day 8: the seven-day online token expired a day ago, inside the
    // thirty-day offline grant that was bound to it.
    const iat = now - 8 * 86400
    const token = tokenFor({ sub: 'account', iat, exp: iat + 604800 })
    const material = { fingerprint: await fingerprintOf(token), account: 'account', iat }
    expect(await matchesExpiredBoundToken(token, material, now)).toBe(true)
  })

  test('a still-valid token, another token, wrong claims and tampered structure never match', async () => {
    const now = Math.floor(Date.now() / 1000)
    const iat = now - 8 * 86400
    const token = tokenFor({ sub: 'account', iat, exp: iat + 604800 })
    const fingerprint = await fingerprintOf(token)
    const material = { fingerprint, account: 'account', iat }
    // valid token — must travel to the server, never bypass
    const valid = tokenFor({ sub: 'account', iat: now - 60, exp: now + 604739 })
    expect(await matchesExpiredBoundToken(valid, { fingerprint: await fingerprintOf(valid), account: 'account', iat: now - 60 }, now)).toBe(false)
    // same claims, different bytes — the fingerprint binds the exact token
    const other = tokenFor({ sub: 'account', iat, exp: iat + 604800 }, 'HS256') + ''
    const lookalike = tokenFor({ sub: 'account', iat, exp: iat + 604799 })
    expect(await matchesExpiredBoundToken(lookalike, material, now)).toBe(false)
    expect(other).not.toBe(lookalike)
    // claim drift against authenticated material
    expect(await matchesExpiredBoundToken(token, { fingerprint, account: 'other-account', iat }, now)).toBe(false)
    expect(await matchesExpiredBoundToken(token, { fingerprint, account: 'account', iat: iat - 1 }, now)).toBe(false)
    expect(await matchesExpiredBoundToken(token, { fingerprint: 'AAAA', account: 'account', iat }, now)).toBe(false)
    // structural rejections
    expect(await matchesExpiredBoundToken(token, null, now)).toBe(false)
    expect(await matchesExpiredBoundToken('not-a-token', material, now)).toBe(false)
    expect(await matchesExpiredBoundToken(tokenFor({ sub: 'account', iat, exp: iat + 604800, typ: 'handoff' }), material, now)).toBe(false)
    expect(await matchesExpiredBoundToken(tokenFor({ sub: 'other', iat, exp: iat + 604800 }), material, now)).toBe(false)
    // a token whose bindings match but which is not expired yet must not bypass
    const futureIat = now - 100
    const validBound = tokenFor({ sub: 'account', iat: futureIat, exp: now + 604700 - 100 })
    expect(await matchesExpiredBoundToken(validBound, { fingerprint: await fingerprintOf(validBound), account: 'account', iat: futureIat }, now)).toBe(false)
  })
})

describe('PKCE', () => {
  test('verifier is 43 base64url characters inside the RFC 7636 window', () => {
    for (let i = 0; i < 20; i++) {
      const verifier = generateCodeVerifier()
      expect(verifier).toMatch(/^[A-Za-z0-9._~-]{43,128}$/)
    }
    expect(new Set(Array.from({ length: 10 }, generateCodeVerifier)).size).toBe(10)
  })

  test('challenge matches the RFC 7636 S256 test vector', async () => {
    // From RFC 7636 appendix B — the same transform auth-flows.ts performs.
    const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'
    expect(await pkceChallenge(verifier)).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM')
  })

  test('verifier → challenge roundtrip is stable and b64url', async () => {
    const verifier = generateCodeVerifier()
    const challenge = await pkceChallenge(verifier)
    expect(challenge).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(challenge).not.toContain('+')
    expect(challenge).not.toContain('/')
    expect(challenge).not.toContain('=')
  })
})

describe('buildDesktopAuthUrl', () => {
  test('targets the provider auth route with the desktop handoff params', () => {
    for (const provider of DESKTOP_AUTH_PROVIDERS) {
      const url = buildDesktopAuthUrl(provider, 'https://manorama.xyz/', 'CHALLENGE_CHALLENGE_CHALLENGE_CHALLENGE_43')
      expect(url).toBe(`https://manorama.xyz/auth/${provider}?native=desktop&code_challenge=CHALLENGE_CHALLENGE_CHALLENGE_CHALLENGE_43`)
    }
    expect(normalizeApiBase('https://manorama.xyz///')).toBe('https://manorama.xyz')
  })
  test('uses the explicit seeded-account browser door only on approved loopback origins', () => {
    for (const origin of ['http://localhost:5173', 'http://127.0.0.1:5173']) {
      expect(new URL(buildDesktopAuthUrl('dropbox', origin, 'challenge')).pathname).toBe('/.dev-seed/desktop-login')
    }
    for (const origin of ['http://localhost:9999', 'https://localhost:5173', 'https://manorama.xyz']) {
      expect(new URL(buildDesktopAuthUrl('dropbox', origin, 'challenge')).pathname).toBe('/auth/dropbox')
    }
  })
})

describe('handoffFromDeepLink', () => {
  test('accepts only our scheme, host, and path', () => {
    expect(handoffFromDeepLink('in.thecontrarian.manorama.desktop://auth/callback?handoff=abc123')).toBe('abc123')
    expect(handoffFromDeepLink('https://manorama.xyz/auth/callback?handoff=abc')).toBeNull()
    expect(handoffFromDeepLink('in.thecontrarian.manorama.desktop://evil/callback?handoff=abc')).toBeNull()
    expect(handoffFromDeepLink('in.thecontrarian.manorama.desktop://auth/other?handoff=abc')).toBeNull()
    expect(handoffFromDeepLink('in.thecontrarian.manorama.desktop://auth/callback')).toBeNull()
    expect(handoffFromDeepLink('not a url')).toBeNull()
    expect(handoffFromDeepLink('in.thecontrarian.manorama.desktop://auth/callback.evil?handoff=abc')).toBeNull()
  })
})

describe('exchangeDesktopHandoff', () => {
  const captureFetch = (response: Response) => {
    const calls: { url: string; init?: RequestInit }[] = []
    const fetcher = (async (url: string, init?: RequestInit) => {
      calls.push({ url, init })
      return response
    }) as typeof fetch
    return { calls, fetcher }
  }

  test('POSTs handoffToken and codeVerifier to the desktop exchange', async () => {
    const { calls, fetcher } = captureFetch(
      new Response(JSON.stringify({ token: 'session-token', ownerSlug: 'owner' }), { status: 200 }),
    )
    const session = await exchangeDesktopHandoff('handoff-token', 'verifier-value', 'https://manorama.xyz/', fetcher)
    expect(session).toEqual({ token: 'session-token', ownerSlug: 'owner' })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe('https://manorama.xyz/api/auth/desktop/exchange')
    expect(calls[0]!.init?.method).toBe('POST')
    expect(JSON.parse(calls[0]!.init?.body as string)).toEqual({
      handoffToken: 'handoff-token',
      codeVerifier: 'verifier-value',
    })
    // Exactly these two fields — nothing else rides along.
    expect(Object.keys(JSON.parse(calls[0]!.init?.body as string)).sort()).toEqual(['codeVerifier', 'handoffToken'])
  })

  test('distinguishes rejected sign-in links from malformed exchange responses', async () => {
    const { fetcher: unauthorized } = captureFetch(new Response(JSON.stringify({ error: 'no' }), { status: 401 }))
    await expect(exchangeDesktopHandoff('h', 'v', 'https://manorama.xyz', unauthorized)).rejects.toThrow(
      'This sign-in link has expired or does not match this app. Start sign-in again in this window.',
    )
    const { fetcher: noToken } = captureFetch(new Response(JSON.stringify({ ownerSlug: 'x' }), { status: 200 }))
    await expect(exchangeDesktopHandoff('h', 'v', 'https://manorama.xyz', noToken)).rejects.toThrow(
      'Sign-in could not be completed. Please try again.',
    )
    const { fetcher: unavailable } = captureFetch(new Response('{}', { status: 503 }))
    await expect(exchangeDesktopHandoff('h', 'v', 'https://manorama.xyz', unavailable)).rejects.toThrow('temporarily unavailable')
  })

  test('carries the account plan when the exchange answers with one', async () => {
    const { fetcher } = captureFetch(
      new Response(JSON.stringify({ token: 'session-token', ownerSlug: 'owner', tier: 'pro' }), { status: 200 }),
    )
    expect(await exchangeDesktopHandoff('handoff-token', 'verifier-value', 'https://manorama.xyz', fetcher))
      .toEqual({ token: 'session-token', ownerSlug: 'owner', tier: 'pro' })
  })

  test('omits an absent or unrecognised plan rather than inventing one', async () => {
    // A server older than the field, and a value the app does not know, both
    // leave the account pane without a plan sentence — never with a wrong one.
    for (const tier of [undefined, 'platinum']) {
      const { fetcher } = captureFetch(
        new Response(JSON.stringify({ token: 'session-token', ownerSlug: 'owner', tier }), { status: 200 }),
      )
      expect(await exchangeDesktopHandoff('h', 'v', 'https://manorama.xyz', fetcher))
        .toEqual({ token: 'session-token', ownerSlug: 'owner' })
    }
  })
})

describe('desktop sign-in callback completion', () => {
  const url = 'in.thecontrarian.manorama.desktop://auth/callback?handoff=one'
  const session = { token: 'bearer', ownerSlug: 'mahesh' }

  test('concurrent and replayed deliveries exchange and persist exactly once', async () => {
    let pending: { verifier: string; provider: 'dropbox'; startedAt: number } | null = { verifier: 'secret-verifier', provider: 'dropbox', startedAt: 1 }
    let exchanges = 0
    let stores = 0
    const complete = createDesktopSignInCompleter({
      pending: () => pending,
      exchange: async (_handoff, verifier) => { expect(verifier).toBe('secret-verifier'); exchanges++; await Promise.resolve(); return session },
      store: async () => { stores++ },
      consume: () => { pending = null },
    })
    const first = complete(url, 'https://manorama.xyz')
    expect(complete(url, 'https://manorama.xyz/')).toBe(first)
    expect(await first).toEqual(session)
    expect(await complete(url, 'https://manorama.xyz')).toEqual(session)
    expect(exchanges).toBe(1)
    expect(stores).toBe(1)
    expect(pending).toBeNull()
  })

  test('storage failure keeps the verifier and a retry can complete', async () => {
    let pending: { verifier: string; provider: 'dropbox'; startedAt: number } | null = { verifier: 'v', provider: 'dropbox', startedAt: 1 }
    let stores = 0
    const complete = createDesktopSignInCompleter({
      pending: () => pending,
      exchange: async () => session,
      store: async () => { if (++stores === 1) throw new Error('Disk unavailable') },
      consume: () => { pending = null },
    })
    await expect(complete(url, 'https://manorama.xyz')).rejects.toThrow('Disk unavailable')
    expect(pending).not.toBeNull()
    expect(await complete(url, 'https://manorama.xyz')).toEqual(session)
    expect(pending).toBeNull()
  })

  test('a cold callback asks for a new app-initiated flow without exchanging', async () => {
    let exchanges = 0
    const complete = createDesktopSignInCompleter({
      pending: () => null,
      exchange: async () => { exchanges++; return session },
      store: async () => {}, consume: () => {},
    })
    await expect(complete(url, 'https://manorama.xyz')).rejects.toThrow('Start sign-in in this app window first')
    expect(exchanges).toBe(0)
  })

  test('invalidation discards a late callback before persistence and clears replay', async () => {
    const flow = { verifier: 'v', provider: 'dropbox' as const, startedAt: 1 }
    let stores = 0
    const complete = createDesktopSignInCompleter({
      pending: () => flow, exchange: async () => session,
      store: async () => { stores++ }, consume: () => {},
    })
    const first = complete(url, 'https://manorama.xyz')
    complete.invalidate()
    await expect(first).rejects.toThrow('cancelled')
    expect(stores).toBe(0)
    await complete(url, 'https://manorama.xyz')
    expect(stores).toBe(1)
  })

  test('completion of an old flow cannot consume the newer verifier', async () => {
    const old = { verifier: 'old', provider: 'dropbox' as const, startedAt: 1 }
    const newer = { verifier: 'new', provider: 'google' as const, startedAt: 2 }
    let pending: typeof old | typeof newer | null = old
    let resolve!: (value: typeof session) => void
    const complete = createDesktopSignInCompleter({
      pending: () => pending,
      exchange: () => new Promise(done => { resolve = done }),
      store: async () => {},
      consume: flow => { if (pending === flow) pending = null },
    })
    const work = complete(url, 'https://manorama.xyz')
    pending = newer
    resolve(session)
    await work
    expect(pending).toBe(newer)
  })
})

describe('authenticateLibraryReset', () => {
  const base = 'https://manorama.xyz'
  const callbackUrl = (handoff: string) => `in.thecontrarian.manorama.desktop://auth/callback?handoff=${handoff}`

  type Harness = {
    openedUrls: string[]
    files: Map<string, string>
    invokeLog: string[]
    emit: (event: string, payload: unknown) => void
    exchangeCalls: { url: string; body: Record<string, unknown> }[]
    restore: () => void
  }

  /** A miniature of the shell's IPC surface: the real opener, deep-link and
   *  event plugin modules run against it, so the interception under test is
   *  the production wiring rather than a mock of itself. */
  const installHarness = (exchangeResponse: () => Response | Promise<Response>): Harness => {
    const openedUrls: string[] = []
    const files = new Map<string, string>()
    const invokeLog: string[] = []
    const exchangeCalls: { url: string; body: Record<string, unknown> }[] = []
    const eventHandlers = new Map<string, Set<number>>()
    const eventCallbacks = new Map<number, (payload: unknown) => void>()
    let nextCallback = 1
    const previousWindow = (globalThis as Record<string, unknown>).window
    const previousFetch = globalThis.fetch
    ;(globalThis as Record<string, unknown>).window = {
      __TAURI_INTERNALS__: {
        invoke: async (command: string, args?: Record<string, unknown>) => {
          invokeLog.push(command)
          if (command === 'plugin:opener|open_url') { openedUrls.push(String(args?.url)); return null }
          if (command === 'plugin:event|listen') {
            const event = String(args?.event ?? '')
            const handler = Number(args?.handler)
            let set = eventHandlers.get(event)
            if (!set) { set = new Set(); eventHandlers.set(event, set) }
            set.add(handler)
            return null
          }
          if (command === 'plugin:event|unlisten') {
            const event = String(args?.event ?? '')
            const handler = Number(args?.handler ?? args?.eventId)
            eventHandlers.get(event)?.delete(handler)
            return null
          }
          if (command === 'plugin:deep-link|get_current') return null
          if (command === 'write_private_file') { files.set(String(args?.name), String(args?.contents)); return null }
          if (command === 'read_private_file') return files.get(String(args?.name)) ?? null
          if (command === 'delete_private_file') { files.delete(String(args?.name)); return null }
          if (command === 'auth_forget_provider_session') return null
          return null
        },
        transformCallback: (callback?: (payload: unknown) => void) => {
          const id = nextCallback++
          if (callback) eventCallbacks.set(id, callback)
          return id
        },
      },
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
    }
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const href = String(url)
      if (href.includes('/api/auth/desktop/exchange')) {
        exchangeCalls.push({ url: href, body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> })
        return exchangeResponse()
      }
      return new Response(JSON.stringify({ error: 'unauthenticated' }), { status: 401 })
    }) as typeof fetch
    return {
      openedUrls, files, invokeLog, exchangeCalls,
      emit: (event, payload) => {
        for (const id of eventHandlers.get(event) ?? []) eventCallbacks.get(id)?.({ event, id, payload })
      },
      restore: () => {
        if (previousWindow === undefined) delete (globalThis as Record<string, unknown>).window
        else (globalThis as Record<string, unknown>).window = previousWindow
        globalThis.fetch = previousFetch
      },
    }
  }

  const flush = async (rounds = 6) => {
    for (let i = 0; i < rounds; i++) await new Promise((resolve) => setTimeout(resolve, 0))
  }

  let harness: Harness | null = null
  let uninstall: (() => Promise<void>) | null = null
  let signedIn: { token: string; ownerSlug: string }[] = []
  let errors: string[] = []

  afterEach(async () => {
    if (uninstall) await uninstall().catch(() => undefined)
    uninstall = null
    // Module state is shared across the whole test process: no ceremony,
    // no pending sign-in and no completer epoch may leak into other files.
    await clearSession().catch(() => undefined)
    harness?.restore()
    harness = null
    signedIn = []
    errors = []
  })

  const install = (response?: () => Response) => {
    harness = installHarness(response ?? (() => new Response(
      JSON.stringify({ token: 'proof-token', ownerSlug: 'mahesh' }), { status: 200 },
    )))
    signedIn = []
    errors = []
    return installDesktopAuth(base, (session) => { signedIn.push(session) }, (message) => { errors.push(message) })
      .then((un) => { uninstall = un })
  }

  test('a pending ceremony consumes the handoff — never an ordinary sign-in, never a stored session', async () => {
    await install()
    const proof = authenticateLibraryReset('dropbox', base, new AbortController().signal)
    await flush()
    expect(harness!.openedUrls).toHaveLength(1)
    // The proof must be interactive: the provider-session wipe is initiated
    // by the ceremony itself — and it is ordered before the browser opens,
    // so the auth sheet cannot complete out of a cached session.
    const wipeIndex = harness!.invokeLog.indexOf('auth_forget_provider_session')
    const openIndex = harness!.invokeLog.indexOf('plugin:opener|open_url')
    expect(wipeIndex).toBeGreaterThanOrEqual(0)
    expect(openIndex).toBeGreaterThan(wipeIndex)
    harness!.emit('manorama://deep-link', callbackUrl('ceremony-handoff'))
    const session = await proof
    expect(session).toEqual({ token: 'proof-token', ownerSlug: 'mahesh' })
    // The exchange ran exactly once, with a verifier the ceremony generated —
    // and nothing else: no ordinary completion, no persistence.
    expect(harness!.exchangeCalls).toHaveLength(1)
    expect(harness!.exchangeCalls[0]!.body.handoffToken).toBe('ceremony-handoff')
    expect(typeof harness!.exchangeCalls[0]!.body.codeVerifier).toBe('string')
    expect(String(harness!.exchangeCalls[0]!.body.codeVerifier)).toHaveLength(43)
    expect(signedIn).toEqual([])
    expect(harness!.files.has('session.json')).toBe(false)
    expect(errors).toEqual([])
  })

  test('an ordinary sign-in still completes when no ceremony is pending', async () => {
    await install()
    await beginDesktopSignIn('dropbox', base)
    expect(harness!.openedUrls).toHaveLength(1)
    harness!.emit('manorama://deep-link', callbackUrl('ordinary-handoff'))
    await flush()
    expect(signedIn).toEqual([{ token: 'proof-token', ownerSlug: 'mahesh' }])
    expect(harness!.files.has('session.json')).toBe(true)
    expect(errors).toEqual([])
  })

  test('consumption is once: duplicates and late foreign handoffs never exchange again', async () => {
    await install()
    const proof = authenticateLibraryReset('dropbox', base, new AbortController().signal)
    await flush()
    harness!.emit('manorama://deep-link', callbackUrl('ceremony-handoff'))
    harness!.emit('manorama://deep-link', callbackUrl('ceremony-handoff'))
    await proof
    harness!.emit('manorama://deep-link', callbackUrl('foreign-handoff'))
    await flush()
    expect(harness!.exchangeCalls).toHaveLength(1)
    expect(harness!.exchangeCalls[0]!.body.handoffToken).toBe('ceremony-handoff')
    // The foreign link fell through to the ordinary path, which refused it —
    // it did not borrow the settled ceremony.
    expect(signedIn).toEqual([])
  })

  test('aborting the ceremony rejects it, and a late handoff cannot complete it', async () => {
    await install()
    const control = new AbortController()
    const proof = authenticateLibraryReset('dropbox', base, control.signal)
    await flush()
    // Observe the rejection synchronously — before the cause lands. An
    // expect().rejects chain binds too late here: the cancellation rejects
    // the ceremony inside the triggering call itself, and an unobserved
    // rejection in that gap fails the run independently of the assertion.
    const observed = proof.then(
      () => { throw new Error('the ceremony unexpectedly resolved') },
      (error: unknown) => error,
    )
    control.abort()
    expect(((await observed) as Error).name).toBe('AbortError')
    harness!.emit('manorama://deep-link', callbackUrl('late-handoff'))
    await flush()
    expect(harness!.exchangeCalls).toHaveLength(0)
    expect(signedIn).toEqual([])
    // The ordinary path saw the orphaned link and said so — the failure is
    // visible rather than silently swallowed.
    expect(errors.some((message) => message.includes('Start sign-in in this app window first'))).toBe(true)
  })

  test('starting an ordinary sign-in cancels a pending ceremony', async () => {
    await install()
    const proof = authenticateLibraryReset('dropbox', base, new AbortController().signal)
    await flush()
    expect(harness!.openedUrls).toHaveLength(1)
    const observed = proof.then(
      () => { throw new Error('the ceremony unexpectedly resolved') },
      (error: unknown) => error,
    )
    await beginDesktopSignIn('dropbox', base)
    expect(((await observed) as Error).name).toBe('AbortError')
    expect(harness!.openedUrls).toHaveLength(2)
    // The ceremony's handoff now belongs to no-one: it reaches the ordinary
    // path, which holds the NEW verifier and refuses nothing — but the
    // ceremony itself never resolves.
    harness!.emit('manorama://deep-link', callbackUrl('after-cancel'))
    await flush()
    expect(signedIn).toEqual([{ token: 'proof-token', ownerSlug: 'mahesh' }])
  })

  test('signing out cancels a pending ceremony', async () => {
    await install()
    const proof = authenticateLibraryReset('dropbox', base, new AbortController().signal)
    await flush()
    const observed = proof.then(
      () => { throw new Error('the ceremony unexpectedly resolved') },
      (error: unknown) => error,
    )
    await clearSession()
    expect(((await observed) as Error).name).toBe('AbortError')
  })

  test('starting the ceremony invalidates a pending ordinary sign-in', async () => {
    await install()
    await beginDesktopSignIn('dropbox', base)
    const proof = authenticateLibraryReset('dropbox', base, new AbortController().signal)
    await flush()
    // The ceremony now owns the only live verifier. Its handoff must not
    // persist a session or signal an ordinary sign-in — even though an
    // ordinary flow was mid-flight when the ceremony began.
    harness!.emit('manorama://deep-link', callbackUrl('shared-handoff'))
    await proof
    expect(signedIn).toEqual([])
    expect(harness!.files.has('session.json')).toBe(false)
    expect(harness!.exchangeCalls).toHaveLength(1)
  })

  test('a handoff delivered before the listener was ready still reaches the ceremony', async () => {
    // Cold-start race coverage: installDesktopAuth reads getCurrent() after
    // mounting its listeners. Emission through the cold-start channel is the
    // same deliver() either way — this pins the channel wiring itself.
    await install()
    const proof = authenticateLibraryReset('dropbox', base, new AbortController().signal)
    await flush()
    harness!.emit('deep-link://new-url', [callbackUrl('cold-handoff')])
    const session = await proof
    expect(session.token).toBe('proof-token')
    expect(harness!.exchangeCalls).toHaveLength(1)
    expect(signedIn).toEqual([])
  })

  test('a failed browser launch rejects the start without an unobserved ceremony rejection', async () => {
    harness = installHarness(() => new Response('{}', { status: 200 }))
    // Break the opener before anything starts.
    const internals = (globalThis as Record<string, unknown>).window as { __TAURI_INTERNALS__: { invoke: unknown } }
    const original = internals.__TAURI_INTERNALS__.invoke
    internals.__TAURI_INTERNALS__.invoke = async (command: string) => {
      if (command === 'plugin:opener|open_url') throw new Error('no browser')
      return (original as (cmd: string) => Promise<unknown>)(command)
    }
    await expect(authenticateLibraryReset('dropbox', base, new AbortController().signal))
      .rejects.toThrow('The browser could not open. Please try again.')
    await flush()
    expect(errors).toEqual([])
    // Restore the first harness BEFORE installing over the reference: a
    // second install captures the first harness's fake window as its own
    // "previous", and afterEach restoring only the latest would leak the
    // fake globals into every file that runs after this one.
    harness?.restore()
    await install()
  })

  test('a stale browser-launch failure never cancels the newer ceremony', async () => {
    await install()
    // Park the first ceremony inside the opener. Starting its replacement
    // finalizes the first registration immediately, but the stale async
    // continuation only wakes when that opener call later fails — after the
    // replacement has become the globally pending ceremony.
    const internals = (globalThis as Record<string, unknown>).window as {
      __TAURI_INTERNALS__: { invoke: (command: string, args?: Record<string, unknown>) => Promise<unknown> }
    }
    const original = internals.__TAURI_INTERNALS__.invoke
    let openerCalls = 0
    let rejectFirstOpen!: (reason: Error) => void
    const firstOpen = new Promise<null>((_resolve, reject) => { rejectFirstOpen = reject })
    internals.__TAURI_INTERNALS__.invoke = async (command: string, args?: Record<string, unknown>) => {
      if (command === 'plugin:opener|open_url') {
        openerCalls += 1
        if (openerCalls === 1) return firstOpen
        return null
      }
      return original(command, args)
    }

    const stale = authenticateLibraryReset('dropbox', base, new AbortController().signal)
    await flush()
    expect(openerCalls).toBe(1)
    const staleObserved = stale.then(
      () => { throw new Error('the stale ceremony unexpectedly resolved') },
      (error: unknown) => error,
    )

    const fresh = authenticateLibraryReset('dropbox', base, new AbortController().signal)
    await flush()
    expect(openerCalls).toBe(2)

    rejectFirstOpen(new Error('no browser'))
    await flush()
    expect(((await staleObserved) as Error).message).toBe('The browser could not open. Please try again.')

    // The regression asserted here is precise: before the fix, the stale
    // catch called the global cancel path and rejected this newer pending
    // ceremony, so the handoff below could never complete it.
    harness!.emit('manorama://deep-link', callbackUrl('newer-handoff'))
    const session = await fresh
    expect(session.token).toBe('proof-token')
    expect(harness!.exchangeCalls).toHaveLength(1)
    expect(harness!.exchangeCalls[0]!.body.handoffToken).toBe('newer-handoff')
  })

  test('a sign-out during the pre-registration window never opens the browser', async () => {
    await install()
    // The ceremony suspends at the provider-wipe await before anything is
    // registered. clearSession cancels synchronously in the same macrotask,
    // so this is deterministically the generation-only window: nothing
    // registered, yet the cancel must still kill the ceremony.
    const proof = authenticateLibraryReset('dropbox', base, new AbortController().signal)
    const observed = proof.then(
      () => { throw new Error('the ceremony unexpectedly resolved') },
      (error: unknown) => error,
    )
    void clearSession()
    expect(((await observed) as Error).name).toBe('AbortError')
    await flush()
    expect(harness!.openedUrls).toHaveLength(0)
    expect(harness!.exchangeCalls).toHaveLength(0)
  })

  test('an abort landing in the opener-import window never opens the browser', async () => {
    await install()
    // The signal's aborted reads map exactly onto the ceremony's checks:
    // the start-of-ceremony refusal, the pre-registration generation check,
    // the post-registration gap check — and the pre-openUrl check, where
    // this abort finally becomes visible. No timer is involved, so the
    // window is exercised deterministically.
    let reads = 0
    const listeners = new Set<() => void>()
    const signal = {
      get aborted() { reads += 1; return reads >= 4 },
      addEventListener: (_type: string, fn: () => void) => { listeners.add(fn) },
      removeEventListener: (_type: string, fn: () => void) => { listeners.delete(fn) },
    } as unknown as AbortSignal
    const proof = authenticateLibraryReset('dropbox', base, signal)
    const observed = proof.then(
      () => { throw new Error('the ceremony unexpectedly resolved') },
      (error: unknown) => error,
    )
    expect(((await observed) as Error).name).toBe('AbortError')
    await flush()
    expect(reads).toBeGreaterThanOrEqual(4)
    expect(harness!.openedUrls).toHaveLength(0)
    expect(harness!.exchangeCalls).toHaveLength(0)
  })

  test('an abort during the handoff exchange rejects the ceremony and discards the late result', async () => {
    let releaseExchange!: (response: Response) => void
    const exchangeGate = new Promise<Response>((resolve) => { releaseExchange = resolve })
    harness = installHarness(() => exchangeGate)
    signedIn = []
    errors = []
    uninstall = await installDesktopAuth(base, (session) => { signedIn.push(session) }, (message) => { errors.push(message) })
    const control = new AbortController()
    const proof = authenticateLibraryReset('dropbox', base, control.signal)
    await flush()
    expect(harness!.openedUrls).toHaveLength(1)
    harness!.emit('manorama://deep-link', callbackUrl('ceremony-handoff'))
    await flush()
    // The exchange is in flight and unsettled — the abort must still reach
    // the ceremony, exactly as one landing before the callback does.
    expect(harness!.exchangeCalls).toHaveLength(1)
    const observed = proof.then(
      () => { throw new Error('the ceremony unexpectedly resolved') },
      (error: unknown) => error,
    )
    control.abort()
    expect(((await observed) as Error).name).toBe('AbortError')
    // The exchange now answers successfully — far too late. Its result is
    // discarded with the settled ceremony: no resolution, no stored session,
    // no ordinary sign-in.
    releaseExchange(new Response(JSON.stringify({ token: 'proof-token', ownerSlug: 'mahesh' }), { status: 200 }))
    await flush()
    expect(signedIn).toEqual([])
    expect(harness!.files.has('session.json')).toBe(false)
  })

  test('an abort landing before listener registration never opens the browser', async () => {
    await install()
    const control = new AbortController()
    // Abort in the microtask gap: the signal is live but not yet observed
    // when the ceremony registers — the round trip must not start.
    const proof = authenticateLibraryReset('dropbox', base, control.signal)
    const observed = proof.then(
      () => { throw new Error('the ceremony unexpectedly resolved') },
      (error: unknown) => error,
    )
    control.abort()
    expect(((await observed) as Error).name).toBe('AbortError')
    expect(harness!.openedUrls).toHaveLength(0)
  })
})
