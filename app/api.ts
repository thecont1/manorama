import { Hono, type Context, type MiddlewareHandler } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { deleteCookie } from 'hono/cookie'
import { SourceFetchError, isVideoItem, stillSourceOf, MAX_GALLERY_ITEMS, type GalleryMediaItem } from './lib/imagesource'
import { fetchDropboxFile, fetchDropboxThumbnail } from './lib/dropbox-public'
import { fetchDriveFile, fetchDriveThumbnail } from './lib/gdrive-public'
import { fetchICloudCkImage, fetchICloudCkVideo, fetchICloudImage, fetchICloudVideo, isAlbumToken } from './lib/icloud-shared'
import { canonicalGPhotosUrl, extractGPhotosShare, fetchGPhotosImage, resolveGPhotosShare } from './lib/gphotos-shared'
import { canonicalSourceMatches, detectSource, scanSource, UNRECOGNIZED_LINK_MESSAGE } from './lib/sources'
import { localSourcesEnabled, serveLocalMedia } from './lib/local-source'
import { assertAccountGalleryCreation, countGalleries, createGalleryWithinLimit, deleteGallery, getGallery, getStoredGallery, listGalleries, markGallerySourceChecked, setGalleryHidden, setGalleryPinned, setGalleryPositions, toLibrarySummaries, toSummary, updateGalleryHidden, updateGalleryImages, updateGalleryMetadata, updateGalleryOrder, updateGalleryRecord, updateGallerySlug, type GalleryEnv, type GalleryRecord } from './lib/gallery-repository'
import { assertGalleryEditable, GalleryPolicyError, galleryLimitError } from './lib/gallery-policy'
import { galleryLimit, trialEndsAtFor } from '../packages/core/account'
import { createLinkHandoffToken, createSessionToken, privateNoStore, requireMasterSession, requireSession, resolveManoramaSession, SESSION_COOKIE, type HonoSessionEnv, verifyNativeHandoffToken } from './lib/session'
import { deleteAccount, getUserByAccountId, listUsersForAdmin, OwnerSlugError, setUserDisabled, setUserTier, updateOwnerSlug, getUserByOwnerSlug } from './lib/user-repository'
import { configuredMasterAccountId, grantMasterAccount, isMasterAccountId, revokeMasterAccount } from './lib/master-accounts'
import { ogCardResponse, ogItemKey } from './lib/og-card'
import { randomGalleryName } from './lib/gallery-name'
import { defaultGallerySettings } from './lib/gallery-settings'
import { adSuppressionFor, clearAdSuppression, listAdSuppressions, setAdSuppression, type AdSuppressionKind } from './lib/ads-visibility'
import { createDeviceGalleryApi } from './device-gallery-api'
import { createDeviceApi } from './device-api'
import { getGalleryKey, getOwnerVault, putGalleryKey, putOwnerVault } from './lib/key-vault-repository'
import { createDesktopHandoffToken, isDesktopChallenge, verifyDesktopHandoffToken } from './lib/desktop-auth'
import { AccountDisabledError, findAccountByIdentity, LastIdentityError, listIdentities, stashAppleOnboarding, unlinkIdentity, upsertIdentitySignIn, type AuthProvider } from './lib/identity-repository'
import { PROXY_RESPONSE_CSP } from './lib/security-headers'
import { ENCRYPTED_MANIFEST_VERSION, encryptedGalleryGate, isEncryptedSourceUrl, keylessSourceUrl } from '../packages/core/encrypted-source'
import { stripLegacyDeliveryCapabilities } from './lib/encrypted-public'
import { validateEncryptedManifest, type EncryptedManifestInput } from './lib/encrypted-manifest'
import { mergeMigratedImages } from './lib/encrypted-migration'
import { probeSource } from './lib/source-probe'
import { sourceCheckDue } from './lib/source-freshness'
import { isAppOrigin } from './lib/app-origin'
import { sessionCookieDomain } from './lib/signin-host'
import { verifyNativeAppleIdentity } from './lib/apple-auth'
import { boundedName } from './lib/oidc'
import { listOpsAccounts, loadOpsAccountDetail, loadOpsMetrics, type OpsAccountQuery } from './lib/admin-metrics'
import { eventProviderFor, noteOwnerEvent } from './lib/owner-events'
import { sourceErrorClass } from './lib/source-errors'

type RequestBody = { url?: string; manifest?: unknown; order?: string[]; quick?: boolean; title?: string; caption?: string }

export type RuntimeEnv = {
  DOWNLOADS?: R2Bucket
  AIRTABLE_PAT?: string
  AIRTABLE_BASE_ID?: string
  AIRTABLE_GALLERIES_TABLE?: string
  DROPBOX_APP_KEY?: string
  DROPBOX_APP_SECRET?: string
  GOOGLE_DRIVE_API_KEY?: string
  HOST_API_JWT_SECRET?: string
  MASTER_DROPBOX_SUBJECT?: string
  MASTER_ACCOUNT_ID?: string
  PUBLIC_HOST?: string
  PERPLEXITY_API_KEY?: string
  PERPLEXITY_ORCHESTRATOR_MODEL?: string
  REVENUECAT_WEBHOOK_AUTH?: string
  REVENUECAT_WEBHOOK_SIGNING_SECRET?: string
}

const envOf = (c: { env: unknown }) => c.env as RuntimeEnv

/** The public address of a gallery. Quick-add redirects the visitor here
 *  the moment a create succeeds (or is found to already exist). */
const galleryUrlFor = (ownerSlug: string, slug: string) => `/${ownerSlug}/${slug}`

/** Every "this link already produced a gallery" exit shares one reply shape
 *  so the sites cannot drift. Quick-add revisits answer 200 — a browser
 *  logs any 4xx fetch as a console error even when the page handles it —
 *  while every other caller keeps the 409 the dashboard flows rely on. */
const duplicateGalleryReply = (quick: boolean | undefined, ownerSlug: string, gallery: GalleryRecord | undefined) => {
  const found = gallery ? { gallery: toSummary(gallery), galleryUrl: galleryUrlFor(ownerSlug, gallery.slug) } : {}
  return quick === true
    ? { status: 200 as const, body: { existing: true as const, ...found } }
    : { status: 409 as const, body: { error: 'A gallery from that link already exists', ...found } }
}
const dbEnv = (c: { env: unknown }) => c.env as GalleryEnv

/** Identical in-flight requests for the same thumbnail share one upstream
 *  call — every caller gets `clone()` of the settled response, so nobody
 *  consumes the stored one. Thumbnail-sized routes only: clone() buffers
 *  the body for the slowest reader, so originals and video never use it.
 *  Cache-Control stays `private` — invariant 1 keeps provider bytes out of
 *  any shared cache; this dedupe lives inside the isolate instead. */
const inFlight = new Map<string, Promise<Response>>()
const coalesce = (key: string, run: () => Promise<Response>): Promise<Response> => {
  const pending = inFlight.get(key)
  if (pending) return pending.then((response) => response.clone())
  const promise = run().finally(() => inFlight.delete(key))
  inFlight.set(key, promise)
  return promise.then((response) => response.clone())
}

/** Decodes a MEGA proxy key; malformed base64url decodes to null. */

const slugify = (value: string) => value
  .normalize('NFKD')
  .replace(/[\u0300-\u036f]/g, '')
  .toLowerCase()
  .replace(/[^a-z0-9]+/g, '-')
  .replace(/^-+|-+$/g, '')
  .slice(0, 48) || 'gallery'

// Pins remain a display choice even for read-only galleries.
const applyGalleryPin = async (accountId: string, gallery: GalleryRecord, pinned: boolean, env: GalleryEnv | undefined) =>
  setGalleryPinned(accountId, gallery.slug, pinned, env)

// Missing galleries continue to the handler so it can return 404.
const requireEditableGallery = (): MiddlewareHandler<HonoSessionEnv> =>
  async (c, next) => {
    const session = c.get('manoramaSession')
    try {
      const gallery = await getStoredGallery(session.accountId, c.req.param('slug') ?? '', dbEnv(c))
      if (gallery) assertGalleryEditable(gallery)
    } catch (error) {
      if (error instanceof GalleryPolicyError) return c.json({ code: error.code, error: error.message }, 403)
      return c.json({ error: 'That gallery is temporarily unavailable' }, 503)
    }
    await next()
  }

/** Typographic quotes on save: straight quotes typed into the editor come
 *  out curly. Other special characters already pass through untouched. */
const smartQuotes = (text: string) =>
  text
    .replace(/(^|[\s([{<])'/g, '$1\u2018')
    .replace(/'/g, '\u2019')
    .replace(/(^|[\s([{<])"/g, '$1\u201C')
    .replace(/"/g, '\u201D')

/** The share URL is the only secret these galleries have, and the failure
 *  log samples at 100% — mask the capability-bearing query values before a
 *  reference reaches it. */
const redactReference = (reference: string) =>
  reference.replace(/(rlkey|k|resourcekey)=[^&\s]+/g, '$1=…')

/** Maps a provider fetch failure to a proxy response: 404 only for a
 *  confirmed missing asset, 503 for missing configuration and retryable
 *  or upstream 5xx failures, otherwise the upstream status is retained. */
const proxyFailure = (c: Context, provider: string, reference: string, error: unknown) => {
  const status = error instanceof SourceFetchError ? error.status : undefined
  console.error('image proxy failure', { provider, reference: redactReference(reference), status: status ?? null, error })
  if (status === 404) return c.json({ error: `That ${provider} is unavailable` }, 404)
  if (status === undefined || status === 429 || status >= 500) return c.json({ error: `That ${provider} is temporarily unavailable` }, 503)
  return c.json({ error: `That ${provider} is unavailable` }, status as 400)
}

/** Magic-byte image sniffing for proxy responses. Byte 4 'ftyp' covers
 *  the ISO-BMFF family (avif/avis/heic/heix/mif1/msf1 brands). */
const sniffImageType = (bytes: Uint8Array) => {
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return 'image/jpeg'
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[8] === 0x57 && bytes[9] === 0x45) return 'image/webp'
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return 'image/png'
  if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
    const brand = String.fromCharCode(...bytes.subarray(8, 12))
    if (brand === 'avif' || brand === 'avis') return 'image/avif'
    if (brand === 'heic' || brand === 'heix' || brand === 'mif1' || brand === 'msf1') return 'image/heic'
  }
  return null
}

/** The media types a proxy route may serve. Anything else upstream claims
 *  — text/html, image/svg+xml — is untrusted: same-origin scriptable
 *  documents would ride the session cookie. */
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/avif', 'image/heic', 'image/heif', 'image/gif'])
const MEDIA_TYPES = new Set([...IMAGE_TYPES, 'video/mp4', 'video/quicktime'])

/** Pins the outgoing Content-Type: the sniffed image type wins, else the
 *  upstream media type when allowlisted, else octet-stream. */
const proxyContentType = (sniffed: string | null, upstream: string | null, allowed: Set<string>) => {
  if (sniffed) return sniffed
  const mediaType = upstream?.split(';', 1)[0]?.trim().toLowerCase()
  return mediaType && allowed.has(mediaType) ? mediaType : 'application/octet-stream'
}

/** Streams a provider media response through the proxy. A 206 keeps its
 *  status, Content-Range and Content-Length so the browser's media stack
 *  can seek; Accept-Ranges is echoed only when the provider advertised it
 *  (a 206 is itself that advertisement). Provider content endpoints label
 *  image bytes application/octet-stream (Dropbox shared-link files always
 *  do, decrypted MEGA originals carry none), and a labelled type is not
 *  proof either — Drive reports a shared .html as text/html — so the first
 *  chunk is sniffed whenever the body starts at byte 0 and the outgoing
 *  Content-Type is pinned by the allowlist. The chunk is re-emitted ahead
 *  of the remaining stream; no tee, so no copy buffers. */
const streamMediaResponse = async (response: Response, cacheControl: string) => {
  const headers = new Headers()
  let body: ReadableStream | null = response.body
  const status = response.status === 206 ? 206 : 200
  const contentRange = response.headers.get('Content-Range')
  // Magic bytes only exist at the start of the file — a 206 window that
  // begins later has nothing to sniff.
  const sniffs = status === 200 || !contentRange || /^bytes 0-/.test(contentRange)
  let sniffed: string | null = null
  if (body && sniffs) {
    const reader = body.getReader()
    const { value: first, done } = await reader.read()
    sniffed = (first && sniffImageType(first)) ?? null
    body = new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          if (first) controller.enqueue(first)
          while (!done) {
            const { value, done: finished } = await reader.read()
            if (finished) break
            controller.enqueue(value)
          }
          controller.close()
        } catch (error) {
          controller.error(error)
        } finally {
          reader.releaseLock()
        }
      },
      cancel(reason) {
        return reader.cancel(reason)
      },
    })
  }
  headers.set('Content-Type', proxyContentType(sniffed, response.headers.get('Content-Type'), MEDIA_TYPES))
  headers.set('Cache-Control', cacheControl)
  headers.set('X-Content-Type-Options', 'nosniff')
  // <img> loads ignore CSP; a direct navigation to a proxy URL gets an
  // opaque origin — belt and braces for anything the allowlist misses.
  headers.set('Content-Security-Policy', PROXY_RESPONSE_CSP)
  const acceptRanges = response.headers.get('Accept-Ranges')
  if (acceptRanges || status === 206) headers.set('Accept-Ranges', acceptRanges ?? 'bytes')
  if (contentRange) headers.set('Content-Range', contentRange)
  const contentLength = response.headers.get('Content-Length')
  if (contentLength) headers.set('Content-Length', contentLength)
  return new Response(body, { status, headers })
}

/**
 * The gallery management API as one route group. Every /api/galleries and
 * /api/account operation is gated by the Dropbox session at the group
 * boundary; each handler scopes its reads and writes to the signed-in
 * owner. The Dropbox image proxy stays public because public gallery
 * pages load their images through it.
 */
export const createManoramaApi = () => {
  const api = new Hono<HonoSessionEnv>()

  api.use('/api/*', async (c, next) => {
    const origin = c.req.header('Origin')
    // https://localhost is the Android WebView origin under Capacitor's default
    // androidScheme; it is the same trust class as the capacitor:// and tauri://
    // shell origins — API calls authenticate with an explicit bearer token, so
    // allowing it grants nothing an ambient-cookie origin could exploit.
    // manorama://localhost is the SwiftUI shell's origin: the native Mac shell
    // serves the app's own bundle from there and calls this API with the same
    // explicit bearer token. The downloads host applies the same isAppOrigin
    // rule so the shells' update check can read latest.json.
    const allowed = isAppOrigin(origin)
    if (allowed) {
      c.header('Access-Control-Allow-Origin', origin!)
      c.header('Access-Control-Allow-Headers', 'Authorization, Content-Type')
      c.header('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS')
    }
    c.header('Vary', 'Origin')
    if (c.req.method === 'OPTIONS') {
      if (allowed) c.header('Access-Control-Max-Age', '3600')
      return c.body(null, 204)
    }
    await next()
    // Every API response — JSON errors included — goes out nosniffed.
    c.res.headers.set('X-Content-Type-Options', 'nosniff')
    // The context headers above only reach responses composed through
    // c.json()/c.body(). Routes that return a raw Response — the streaming
    // media proxies — would otherwise answer a native-shell fetch() with no
    // allow-origin at all, which the WebView reports as a plain "Load failed".
    // Vary applies to every response: a cacheable media 200 must vary on
    // Origin whether or not this particular Origin was allowed.
    if (allowed && origin) {
      c.res.headers.set('Access-Control-Allow-Origin', origin)
      c.res.headers.set('Access-Control-Allow-Headers', 'Authorization, Content-Type')
      c.res.headers.set('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS')
    }
    const vary = c.res.headers.get('Vary') ?? ''
    if (!vary.split(',').some((value) => value.trim().toLowerCase() === 'origin')) {
      c.res.headers.append('Vary', 'Origin')
    }
  })
  api.route('/', createDeviceGalleryApi())
  api.route('/', createDeviceApi())
  /** Exchanges the one-minute deep-link handoff for the normal seven-day
   * bearer session. The handoff is purpose-bound and never accepted as an API
   * bearer token itself. */
  api.post('/api/auth/native/exchange', bodyLimit({ maxSize: 8 * 1024 }), async (c) => {
    c.header('Cache-Control', 'no-store')
    const payload: unknown = await c.req.json().catch(() => null)
    const rawToken = payload !== null && typeof payload === 'object' ? (payload as Record<string, unknown>).handoffToken : undefined
    const handoffToken = typeof rawToken === 'string' ? rawToken.trim() : ''
    const secret = envOf(c).HOST_API_JWT_SECRET?.trim()
    if (!handoffToken || !secret) return c.json({ error: 'Authentication could not be completed' }, 401)
    let accountId: string | null = null
    try {
      accountId = await verifyNativeHandoffToken(handoffToken, secret)
    } catch {
      return c.json({ error: 'That sign-in link has expired' }, 401)
    }
    if (!accountId) return c.json({ error: 'That sign-in link is invalid' }, 401)
    const user = await getUserByAccountId(accountId, dbEnv(c))
    if (!user) return c.json({ error: 'That account is no longer available' }, 401)
    const token = await createSessionToken(user.accountId, secret)
    return c.json({ token, ownerSlug: user.ownerSlug })
  })
  /** The desktop (Tauri) twin of the native exchange: the handoff carries
   * the app's PKCE code_challenge and is only redeemable by whoever holds
   * the matching verifier, so the deep link alone is worthless. */
  api.post('/api/auth/desktop/exchange', bodyLimit({ maxSize: 8192 }), async (c) => {
    c.header('Cache-Control', 'no-store')
    const payload: unknown = await c.req.json().catch(() => null)
    const body = payload !== null && typeof payload === 'object' && !Array.isArray(payload)
      ? payload as Record<string, unknown>
      : {}
    const handoffToken = body.handoffToken
    const codeVerifier = body.codeVerifier
    const secret = envOf(c).HOST_API_JWT_SECRET?.trim()
    if (typeof handoffToken !== 'string' || typeof codeVerifier !== 'string' || !secret) {
      return c.json({ error: 'Authentication could not be completed' }, 401)
    }
    const accountId = await verifyDesktopHandoffToken(handoffToken, secret, codeVerifier)
    if (!accountId) return c.json({ error: 'Authentication could not be completed' }, 401)
    const user = await getUserByAccountId(accountId, dbEnv(c))
    if (!user) return c.json({ error: 'Authentication could not be completed' }, 401)
    const token = await createSessionToken(user.accountId, secret)
    // The plan rides along with the session so the Mac app's account surface
    // can state it the way the web dashboard and iOS already do. It is the
    // account's own record — never a claim the client supplies.
    return c.json({ token, ownerSlug: user.ownerSlug, tier: user.tier })
  })
  /** The native Sign in with Apple exchange: the macOS shell runs
   * ASAuthorizationController itself and posts the identity token here.
   * The token proves the Apple subject; a known account gets a desktop
   * handoff bound to the app's PKCE challenge, so the shell feeds the
   * existing deep-link exchange and the web layer never learns the flow
   * was native. An unknown identity answers 404 — a first-time sign-in
   * falls back to the in-app web flow, whose interstitial owns account
   * creation. */
  api.post('/api/auth/native/apple', bodyLimit({ maxSize: 8 * 1024 }), async (c) => {
    c.header('Cache-Control', 'no-store')
    const payload: unknown = await c.req.json().catch(() => null)
    const body = payload !== null && typeof payload === 'object' && !Array.isArray(payload)
      ? payload as Record<string, unknown>
      : {}
    const identityToken = typeof body.identityToken === 'string' ? body.identityToken : ''
    const nonce = typeof body.nonce === 'string' ? body.nonce : ''
    const codeChallenge = typeof body.codeChallenge === 'string' ? body.codeChallenge : ''
    const secret = envOf(c).HOST_API_JWT_SECRET?.trim()
    if (!identityToken || !nonce || !secret || !isDesktopChallenge(codeChallenge)) {
      return c.json({ error: 'Authentication could not be completed' }, 401)
    }
    const verified = await verifyNativeAppleIdentity({ identityToken, nonce })
    if (!verified) return c.json({ error: 'Authentication could not be completed' }, 401)
    // The credential's own email and name fill what the token omits —
    // Apple sends them only on the first consent. The token's verified
    // email always wins over the client-supplied one.
    if (!verified.email && typeof body.email === 'string' && body.email.trim().length <= 320) {
      verified.email = body.email.trim()
    }
    const displayName = boundedName(body.fullName)
    if (displayName) verified.displayName = displayName
    const existing = await findAccountByIdentity('apple', verified.subject, dbEnv(c))
    if (!existing) {
      // The name rode the first consent this far — losing it here would
      // force the web round trip that follows to mint a random-slug account,
      // because Apple never sends it twice. Best-effort: a failed stash
      // must not hold up the fallback the user is waiting on.
      if (verified.displayName) {
        await stashAppleOnboarding(verified.subject, verified.displayName, dbEnv(c)).catch(() => undefined)
      }
      return c.json({ error: 'unknown-identity' }, 404)
    }
    let user
    try {
      user = await upsertIdentitySignIn(verified, dbEnv(c))
    } catch (error) {
      if (error instanceof AccountDisabledError) {
        return c.json({ error: 'This account has been disabled' }, 401)
      }
      throw error
    }
    const handoff = await createDesktopHandoffToken(user.accountId, secret, codeChallenge)
    return c.json({ handoffToken: handoff })
  })
  api.get('/api/gallery/:owner/:slug', async (c) => {
    const user = await getUserByOwnerSlug(c.req.param('owner'), dbEnv(c))
    if (!user) return c.json({ error: 'That gallery was not found' }, 404)
    const gallery = await getGallery(user.accountId, c.req.param('slug'), dbEnv(c))
    if (!gallery) return c.json({ error: 'That gallery was not found' }, 404)
    // Hidden items stay out of the published manifest. The gallery editor
    // asks for them back with ?includeHidden=1, answered only for the
    // owner's own session — never for a member or visitor who could not
    // unhide anything anyway.
    let includeHidden = false
    if (c.req.query('includeHidden') === '1') {
      try {
        includeHidden = (await resolveManoramaSession(c.req.raw, envOf(c)))?.accountId === user.accountId
      } catch {
        includeHidden = false
      }
    }
    const images = includeHidden ? gallery.images : gallery.images.filter((image) => !image.hidden)
    // Encrypted sources publish the keyless form only: the stored row may
    // still hold a legacy fragment the native client must never receive.
    // Legacy rows can also carry per-item `k=` delivery URLs — stripped for
    // every viewer except the owner holding the named migration exception.
    const encrypted = Boolean(gallery.sourceUrl && isEncryptedSourceUrl(gallery.sourceUrl))
    let manifestImages = images
    if (encrypted) {
      const session = await resolveManoramaSession(c.req.raw, envOf(c)).catch(() => null)
      const gate = encryptedGalleryGate({
        sourceUrl: gallery.sourceUrl!, viewerOwner: session?.accountId === user.accountId,
        keyRetiredAt: gallery.keyRetiredAt, manifestVersion: gallery.manifestVersion,
      })
      manifestImages = gate.legacySourceUrl ? images : images.map(stripLegacyDeliveryCapabilities)
    }
    const manifest = {
      slug: gallery.slug, title: gallery.title, caption: gallery.caption, date: gallery.date, images: manifestImages,
      ...(encrypted ? { sourceUrl: keylessSourceUrl(gallery.sourceUrl!) } : {}),
    }
    return c.json({ manifest, settings: defaultGallerySettings(gallery) })
  })
  // Public: the native shell asks before composing plates. Geo-IP comes from
  // Cloudflare's request metadata — the viewer's region is answered, never
  // persisted (invariant 1 covers bytes; the same spirit covers this).
  api.get('/api/ads/visibility', async (c) => {
    const region = ((c.req.raw as { cf?: { country?: string } }).cf?.country ?? '').toUpperCase()
    const day = new Date().toISOString().slice(0, 10)
    // A missing ad_suppressions table (migration not yet run) means the same
    // thing as an empty one: nothing is suppressed.
    const suppressedBy = await adSuppressionFor(day, region, dbEnv(c)).catch(() => null)
    return c.json({ show: suppressedBy === null, day, region, suppressedBy })
  })
  // Ad suppression is site-wide state. A normal gallery owner must not be
  // able to change it for every viewer; only the configured master account
  // can read or write this switch.
  api.use('/api/ads/suppressions', requireMasterSession())
  api.use('/api/ads/suppressions/*', requireMasterSession())
  api.get('/api/ads/suppressions', async (c) => {
    return c.json({ suppressions: await listAdSuppressions(dbEnv(c)).catch(() => []) })
  })
  api.put('/api/ads/suppressions', async (c) => {
    const body = await c.req.json<{ kind?: string; value?: string; suppressed?: boolean }>()
      .catch((): { kind?: string; value?: string; suppressed?: boolean } => ({}))
    const kind = body.kind === 'region' ? 'region' : body.kind === 'day' ? 'day' : null
    const value = (body.value ?? '').trim()
    if (!kind) return c.json({ error: 'A suppression needs kind (day|region)' }, 400)
    if (kind === 'day' && !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      return c.json({ error: 'Day suppressions take a YYYY-MM-DD value' }, 400)
    }
    if (kind === 'region' && !/^[A-Z]{2}$/.test(value.toUpperCase())) {
      return c.json({ error: 'Region suppressions take an ISO-3166 alpha-2 code' }, 400)
    }
    const normalized = kind === 'region' ? value.toUpperCase() : value
    if (body.suppressed === false) await clearAdSuppression(kind, normalized, dbEnv(c))
    else await setAdSuppression(kind, normalized, dbEnv(c))
    return c.json({ ok: true })
  })
  // Private operations console API. It returns account metadata and counts,
  // never image bytes, source URLs, or provider subjects.
  api.use('/api/admin/*', privateNoStore, requireMasterSession())
  api.get('/api/admin/overview', async (c) => {
    try {
      const country = (c.req.query('country') ?? '').trim().toUpperCase()
      if (country && !/^[A-Z]{2}$/.test(country)) return c.json({ error: 'Country filter must be an ISO-3166 alpha-2 code' }, 400)
      const bootstrapAccountId = await configuredMasterAccountId(dbEnv(c))
      return c.json({
        users: await listUsersForAdmin(dbEnv(c), { country, bootstrapAccountId: bootstrapAccountId ?? undefined }),
        suppressions: await listAdSuppressions(dbEnv(c)),
      })
    } catch {
      return c.json({ error: 'The operations overview is temporarily unavailable' }, 503)
    }
  })
  /** Pre-computed aggregates for the ops console — every panel folds from
   *  this one payload. Operators are excluded unless includeOperators=1. */
  api.get('/api/admin/metrics', async (c) => {
    try {
      const range = c.req.query('range') ?? '28d'
      const rangeDays = range === '7d' ? 7 : range === '90d' ? 90 : 28
      const includeOperators = ['1', 'true'].includes((c.req.query('includeOperators') ?? '').toLowerCase())
      const bootstrapAccountId = await configuredMasterAccountId(dbEnv(c))
      return c.json(await loadOpsMetrics(dbEnv(c), {
        rangeDays, includeOperators, bootstrapAccountId: bootstrapAccountId ?? '',
      }))
    } catch {
      return c.json({ error: 'The operations metrics are temporarily unavailable' }, 503)
    }
  })
  /** Server-paginated account directory. Filters arrive as query params;
   *  `metric` reuses the console's flag names for drill-through. */
  api.get('/api/admin/accounts', async (c) => {
    try {
      const num = (key: string): number | undefined => {
        const raw = c.req.query(key)
        if (raw === undefined || raw === '') return undefined
        const parsed = Number(raw)
        return Number.isFinite(parsed) ? parsed : undefined
      }
      const flag = (key: string) => ['1', 'true'].includes((c.req.query(key) ?? '').toLowerCase())
      const pick = <T extends string>(key: string, allowed: readonly T[]): T | undefined => {
        const raw = c.req.query(key)
        return allowed.includes(raw as T) ? raw as T : undefined
      }
      const query: OpsAccountQuery = {
        q: c.req.query('q')?.trim() || undefined,
        tier: pick('tier', ['free', 'pro', 'master'] as const),
        disabled: pick('disabled', ['yes', 'no'] as const),
        country: (() => {
          const raw = c.req.query('country')?.trim() ?? ''
          if (!raw) return undefined
          return raw.toLowerCase() === '__none__' ? '__none__' : raw.toUpperCase()
        })(),
        device: pick('device', ['yes', 'no'] as const),
        source: c.req.query('source')?.trim() || undefined,
        cap: pick('cap', ['near', 'at'] as const),
        createdWithinDays: num('createdWithin'),
        lastSeenWithinDays: num('lastSeenWithin'),
        lastSeenNever: flag('lastSeenNever') ? true : undefined,
        metric: c.req.query('metric')?.trim() || undefined,
        rangeDays: num('range'),
        sort: pick('sort', ['created', 'lastSeen', 'name', 'galleries'] as const),
        dir: pick('dir', ['asc', 'desc'] as const),
        cursor: c.req.query('cursor') || undefined,
        limit: num('limit'),
        includeOperators: flag('includeOperators'),
      }
      const bootstrapAccountId = await configuredMasterAccountId(dbEnv(c))
      return c.json(await listOpsAccounts(dbEnv(c), query, { bootstrapAccountId: bootstrapAccountId ?? '' }))
    } catch {
      return c.json({ error: 'The account directory is temporarily unavailable' }, 503)
    }
  })
  /** One account's drill-down: the directory row plus its owner-event and
   *  activity-day timelines for the drawer. */
  api.get('/api/admin/accounts/:accountId', async (c) => {
    try {
      const accountId = c.req.param('accountId').trim()
      if (!accountId) return c.json({ error: 'That account was not found' }, 404)
      const bootstrapAccountId = await configuredMasterAccountId(dbEnv(c))
      const detail = await loadOpsAccountDetail(accountId, dbEnv(c), bootstrapAccountId ?? '')
      if (!detail.account) return c.json({ error: 'That account was not found' }, 404)
      return c.json(detail)
    } catch {
      return c.json({ error: 'The account detail is temporarily unavailable' }, 503)
    }
  })
  api.put('/api/admin/users/:accountId/master', async (c) => {
    const accountId = c.req.param('accountId').trim()
    const payload = await c.req.json().catch(() => null) as unknown
    const granted = payload !== null && typeof payload === 'object' && !Array.isArray(payload)
      ? (payload as { granted?: unknown }).granted
      : undefined
    if (typeof granted !== 'boolean') return c.json({ error: 'Provide granted as a boolean' }, 400)
    if (!(await getUserByAccountId(accountId, dbEnv(c)))) return c.json({ error: 'That account was not found' }, 404)
    const session = c.get('manoramaSession')
    if (!granted) {
      const bootstrap = await configuredMasterAccountId(dbEnv(c))
      if (accountId === bootstrap) return c.json({ error: 'The configured bootstrap master cannot be revoked' }, 409)
      if (accountId === session.accountId) return c.json({ error: 'You cannot revoke your own master access' }, 409)
      await revokeMasterAccount(accountId, dbEnv(c))
    } else {
      await grantMasterAccount(accountId, session.accountId, dbEnv(c))
    }
    return c.json({ ok: true, accountId, isMaster: granted || await isMasterAccountId(accountId, dbEnv(c)) })
  })
  // Tier and gallery flags must move together through the billing seam.
  api.put('/api/admin/users/:accountId/tier', async (c) => {
    const accountId = c.req.param('accountId').trim()
    const payload = await c.req.json().catch(() => null) as unknown
    const tier = payload !== null && typeof payload === 'object' && !Array.isArray(payload)
      ? (payload as { tier?: unknown }).tier
      : undefined
    if (tier !== 'free' && tier !== 'pro') return c.json({ error: 'Provide tier as free or pro' }, 400)
    if (!(await getUserByAccountId(accountId, dbEnv(c)))) return c.json({ error: 'That account was not found' }, 404)
    const updated = await setUserTier(accountId, tier, dbEnv(c))
    if (!updated) return c.json({ error: 'That plan could not be changed' }, 503)
    return c.json({ ok: true, accountId, tier: updated.tier })
  })
  /** Disabling suspends sign-in without touching the account's data — the
   *  reversible alternative to deletion. Master accounts can never be
   *  suspended: a disabled master loses every session at once and nobody
   *  would be left to switch it back on. */
  api.put('/api/admin/users/:accountId/disabled', async (c) => {
    const accountId = c.req.param('accountId').trim()
    const payload = await c.req.json().catch(() => null) as unknown
    const disabled = payload !== null && typeof payload === 'object' && !Array.isArray(payload)
      ? (payload as { disabled?: unknown }).disabled
      : undefined
    if (typeof disabled !== 'boolean') return c.json({ error: 'Provide disabled as a boolean' }, 400)
    if (!(await getUserByAccountId(accountId, dbEnv(c)))) return c.json({ error: 'That account was not found' }, 404)
    if (disabled && await isMasterAccountId(accountId, dbEnv(c))) {
      return c.json({ error: 'Master accounts cannot be disabled' }, 409)
    }
    const updated = await setUserDisabled(accountId, disabled, dbEnv(c))
    if (!updated) return c.json({ error: 'That account could not be updated' }, 503)
    return c.json({ ok: true, accountId, disabled: Boolean(updated.disabledAt) })
  })
  api.delete('/api/admin/users/:accountId', async (c) => {
    const accountId = c.req.param('accountId').trim()
    const session = c.get('manoramaSession')
    if (!accountId) return c.json({ error: 'That account was not found' }, 404)
    if (accountId === session.accountId) return c.json({ error: 'The master account cannot be deleted from this console' }, 409)
    const payload = await c.req.json().catch(() => null) as unknown
    const confirmAccountId = payload !== null && typeof payload === 'object' && !Array.isArray(payload)
      && typeof (payload as { confirmAccountId?: unknown }).confirmAccountId === 'string'
      ? (payload as { confirmAccountId: string }).confirmAccountId.trim()
      : null
    if (confirmAccountId !== accountId) {
      return c.json({ error: 'Type the exact account ID to confirm deletion' }, 400)
    }
    if (!(await getUserByAccountId(accountId, dbEnv(c)))) return c.json({ error: 'That account was not found' }, 404)
    try {
      await deleteAccount(accountId, dbEnv(c))
      return c.json({ ok: true, accountId })
    } catch {
      return c.json({ error: 'That account could not be deleted' }, 503)
    }
  })
  // Session-gated JSON is owner-private: it must declare a cache policy or a
  // shared browser profile is free to reuse one account's answer for the next.
  api.use('/api/galleries', privateNoStore, requireSession())
  api.use('/api/galleries/*', privateNoStore, requireSession())
  api.use('/api/library', privateNoStore, requireSession())
  api.use('/api/library/*', privateNoStore, requireSession())
  api.use('/api/account', privateNoStore, requireSession())
  api.use('/api/account/*', privateNoStore, requireSession())

  /** Owner-side lifecycle ping from the dashboard share/copy handlers.
   *  The kind enum is the whole payload — provider and detail are never
   *  client-supplied, so this endpoint cannot be used to write anything
   *  but a link_shared row. */
  api.post('/api/account/events', async (c) => {
    const session = c.get('manoramaSession')
    const parsed = await c.req.json<unknown>().catch(() => null)
    const payload = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as { kind?: unknown } : {}
    if (payload.kind !== 'link_shared') return c.json({ error: 'Unsupported event kind' }, 400)
    const executionCtx = (() => { try { return c.executionCtx } catch { return undefined } })()
    noteOwnerEvent({ accountId: session.accountId, kind: 'link_shared' }, dbEnv(c), executionCtx)
    return c.json({ ok: true })
  })

  /** Mints the one-minute link handoff a client browser needs to open
   * `/auth/{provider}?link={token}` — the in-app browser holds no manorama
   * cookie, so the link intent binds to this session's account instead. */
  api.post('/api/account/link-handoff', async (c) => {
    c.header('Cache-Control', 'no-store')
    const session = c.get('manoramaSession')
    const secret = envOf(c).HOST_API_JWT_SECRET?.trim()
    if (!secret) return c.json({ error: 'Linking is temporarily unavailable' }, 503)
    return c.json({ linkToken: await createLinkHandoffToken(session.accountId, secret) })
  })

  /* Key escrow. These routes move ciphertext and KDF parameters only — the
   * sync passphrase, the vault key, and gallery source links are wrapped and
   * unwrapped on the client and never appear in a request. */

  api.get('/api/account/key-vault', async (c) => {
    const session = c.get('manoramaSession')
    try {
      return c.json({ vault: await getOwnerVault(session.accountId, dbEnv(c)) })
    } catch {
      return c.json({ error: 'The key vault is temporarily unavailable' }, 503)
    }
  })

  api.put('/api/account/key-vault', bodyLimit({ maxSize: 4 * 1024 }), async (c) => {
    const session = c.get('manoramaSession')
    const payload = await c.req.json().catch(() => null) as Record<string, unknown> | null
    const kdfSalt = typeof payload?.kdfSalt === 'string' ? payload.kdfSalt : ''
    const kdfIterations = typeof payload?.kdfIterations === 'number' ? payload.kdfIterations : 0
    const wrappedVk = typeof payload?.wrappedVk === 'string' ? payload.wrappedVk : ''
    const vkNonce = typeof payload?.vkNonce === 'string' ? payload.vkNonce : ''
    // The compare-and-swap token: null means create-only, a stored
    // updatedAt means replace-if-unchanged. A MISSING field is a pre-CAS
    // client — the server does the read half of read-modify-write for it
    // (refusing outright would brick escrow on builds already installed).
    // CAS is an honest-race guard, not authorization, so filling in the
    // current stamp costs nothing: anyone could GET it anyway.
    const expectedUpdatedAt = payload?.expectedUpdatedAt
    if (payload?.version !== 1 || !kdfSalt || kdfSalt.length > 64
      || kdfIterations < 100_000 || kdfIterations > 10_000_000
      || !wrappedVk || wrappedVk.length > 256 || !vkNonce || vkNonce.length > 64
      || (expectedUpdatedAt !== undefined && expectedUpdatedAt !== null && typeof expectedUpdatedAt !== 'string')) {
      return c.json({ error: 'That key vault payload is not valid' }, 400)
    }
    try {
      const expected = expectedUpdatedAt === undefined
        ? (await getOwnerVault(session.accountId, dbEnv(c)))?.updatedAt ?? null
        : expectedUpdatedAt as string | null
      const stored = await putOwnerVault(
        session.accountId,
        { kdfSalt, kdfIterations, wrappedVk, vkNonce, version: 1 },
        expected,
        dbEnv(c),
      )
      if (!stored) {
        // Lost the race — hand back the surviving record so the client can
        // adopt it instead of re-blind-writing over it.
        return c.json({ error: 'conflict', vault: await getOwnerVault(session.accountId, dbEnv(c)) }, 409)
      }
      return c.json({ vault: stored })
    } catch {
      return c.json({ error: 'The key vault could not be saved' }, 503)
    }
  })

  api.get('/api/galleries/:slug/key', async (c) => {
    const session = c.get('manoramaSession')
    try {
      const gallery = await getStoredGallery(session.accountId, c.req.param('slug'), dbEnv(c))
      if (!gallery?.id) return c.json({ error: 'That gallery was not found' }, 404)
      return c.json({ key: await getGalleryKey(session.accountId, gallery.id, dbEnv(c)) })
    } catch {
      return c.json({ error: 'That gallery is temporarily unavailable' }, 503)
    }
  })

  api.put('/api/galleries/:slug/key', bodyLimit({ maxSize: 4 * 1024 }), requireEditableGallery(), async (c) => {
    const session = c.get('manoramaSession')
    const payload = await c.req.json().catch(() => null) as Record<string, unknown> | null
    const wrappedSource = typeof payload?.wrappedSource === 'string' ? payload.wrappedSource : ''
    const nonce = typeof payload?.nonce === 'string' ? payload.nonce : ''
    const expectedUpdatedAt = payload?.expectedUpdatedAt
    if (!wrappedSource || wrappedSource.length > 2048 || !nonce || nonce.length > 64
      || (expectedUpdatedAt !== undefined && expectedUpdatedAt !== null && typeof expectedUpdatedAt !== 'string')) {
      return c.json({ error: 'That gallery key payload is not valid' }, 400)
    }
    try {
      const gallery = await getStoredGallery(session.accountId, c.req.param('slug'), dbEnv(c))
      if (!gallery?.id) return c.json({ error: 'That gallery was not found' }, 404)
      // Same legacy bridge as the vault PUT: a missing token means a
      // pre-CAS build, so the server reads the stamp it should guard on.
      const expected = expectedUpdatedAt === undefined
        ? (await getGalleryKey(session.accountId, gallery.id, dbEnv(c)))?.updatedAt ?? null
        : expectedUpdatedAt as string | null
      const stored = await putGalleryKey(
        session.accountId, gallery.id, { wrappedSource, nonce }, expected, dbEnv(c),
      )
      if (!stored) {
        const latest = await getStoredGallery(session.accountId, gallery.slug, dbEnv(c))
        if (latest) assertGalleryEditable(latest)
        return c.json({ error: 'conflict', key: await getGalleryKey(session.accountId, gallery.id, dbEnv(c)) }, 409)
      }
      return c.json({ ok: true, key: stored })
    } catch (error) {
      if (error instanceof GalleryPolicyError) return c.json({ code: error.code, error: error.message }, 403)
      return c.json({ error: 'That gallery key could not be saved' }, 503)
    }
  })

  api.get('/api/galleries', async (c) => {
    const session = c.get('manoramaSession')
    try {
      const galleries = await listGalleries(session.accountId, dbEnv(c))
      return c.json({ galleries: galleries.map(toSummary) })
    } catch {
      return c.json({ error: 'The gallery list is temporarily unavailable' }, 503)
    }
  })

  // The lean list the web Library renders from: the same summaries, but
  // strip galleries carry only a rail preview and compact ones only a
  // cover — the native/desktop surfaces keep reading /api/galleries.
  api.get('/api/library', async (c) => {
    const session = c.get('manoramaSession')
    try {
      const [user, galleries] = await Promise.all([
        getUserByAccountId(session.accountId, dbEnv(c)),
        listGalleries(session.accountId, dbEnv(c)),
      ])
      return c.json({ galleries: toLibrarySummaries(galleries, user?.tier ?? 'free') })
    } catch {
      return c.json({ error: 'The library is temporarily unavailable' }, 503)
    }
  })

  /** The Library's drag reorder: one positions map covering every card
   *  in the section the owner arranged. Ranks are per-section — a pinned
   *  gallery's rank orders the strip section only, since its home card
   *  keeps arrival order and takes no rank of its own. */
  api.put('/api/library/order', bodyLimit({ maxSize: 64 * 1024 }), async (c) => {
    const session = c.get('manoramaSession')
    const payload = await c.req.json<{ positions?: Record<string, unknown> }>().catch(() => null)
    const positions = payload?.positions
    if (!positions || typeof positions !== 'object' || Array.isArray(positions)) {
      return c.json({ error: 'Provide a positions map to update' }, 400)
    }
    const entries = Object.entries(positions)
      .filter(([slug, position]) => slug.length <= 200 && typeof position === 'number' && Number.isFinite(position))
      .slice(0, 1000)
    if (!entries.length) return c.json({ error: 'Provide at least one gallery position' }, 400)
    try {
      await setGalleryPositions(session.accountId, Object.fromEntries(entries) as Record<string, number>, dbEnv(c))
      return c.json({ ok: true })
    } catch (error) {
      if (error instanceof GalleryPolicyError) return c.json({ code: error.code, error: error.message }, 403)
      return c.json({ error: 'The library order could not be saved' }, 503)
    }
  })

  api.get('/api/galleries/:slug', async (c) => {
    const session = c.get('manoramaSession')
    try {
      const gallery = await getGallery(session.accountId, c.req.param('slug'), dbEnv(c))
      if (!gallery) return c.json({ error: 'That gallery was not found' }, 404)
      return c.json({ gallery: toSummary(gallery) })
    } catch {
      return c.json({ error: 'That gallery is temporarily unavailable' }, 503)
    }
  })

  api.post('/api/galleries/creation-access', bodyLimit({ maxSize: 1024 }), async (c) => {
    const session = c.get('manoramaSession')
    const payload = await c.req.json<{ cameraRoll?: boolean; count?: number }>().catch(() => null)
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)
      || (payload.cameraRoll !== undefined && typeof payload.cameraRoll !== 'boolean')
      || (payload.count !== undefined && (!Number.isInteger(payload.count) || payload.count < 1 || payload.count > 99))) {
      return c.json({ error: 'Provide a valid gallery creation request' }, 400)
    }
    try {
      await assertAccountGalleryCreation(session.accountId, dbEnv(c), { cameraRoll: payload.cameraRoll, count: payload.count })
      return c.json({ ok: true })
    } catch (error) {
      if (error instanceof GalleryPolicyError) return c.json({ code: error.code, error: error.message }, 403)
      return c.json({ error: 'Your gallery allowance is temporarily unavailable' }, 503)
    }
  })

  api.post('/api/galleries/scan', bodyLimit({ maxSize: 8 * 1024 }), async (c) => {
    const session = c.get('manoramaSession')
    const payload = await c.req.json<RequestBody>().catch((): RequestBody => ({}))
    if (!payload.url?.trim()) return c.json({ error: UNRECOGNIZED_LINK_MESSAGE }, 400)
    if (isEncryptedSourceUrl(payload.url)) return c.json({ code: 'CLIENT_SCAN_REQUIRED', error: 'Encrypted sources are scanned on your device, never by the server' }, 422)
    try {
      const scan = await scanSource(payload.url, envOf(c))
      return c.json({ scan })
    } catch (error) {
      const executionCtx = (() => { try { return c.executionCtx } catch { return undefined } })()
      noteOwnerEvent({
        accountId: session.accountId, kind: 'source_scan_failed',
        provider: eventProviderFor(payload.url), detail: sourceErrorClass(error),
      }, dbEnv(c), executionCtx)
      return c.json({ error: error instanceof Error ? error.message : 'That link could not be scanned' }, 422)
    }
  })

  api.post('/api/galleries', bodyLimit({ maxSize: 8 * 1024 * 1024 }), async (c) => {
    const session = c.get('manoramaSession')
    const payload = await c.req.json<RequestBody>().catch((): RequestBody => ({}))
    try {
      const submitted = payload.manifest === undefined ? null : validateEncryptedManifest(payload.manifest)
      const sourceInput = submitted?.sourceUrl ?? payload.url?.trim()
      if (!sourceInput) return c.json({ error: UNRECOGNIZED_LINK_MESSAGE }, 400)
      if (!submitted && isEncryptedSourceUrl(sourceInput)) return c.json({ code: 'CLIENT_SCAN_REQUIRED', error: 'Encrypted sources are scanned on your device, never by the server' }, 422)
      // Quick-add revisit fast path: when the pasted link canonicalizes to
      // a gallery this owner already has, reopen it WITHOUT re-scanning
      // the provider. Without this a revisit pays a full album scan just
      // to be told 409 — and a provider hiccup would turn a known-good
      // link into a 422 instead of a redirect.
      const galleries = await listGalleries(session.accountId, dbEnv(c))
      const existingBefore = galleries
        .find((item) => item.sourceUrl && canonicalSourceMatches(item.sourceUrl, sourceInput))
      if (existingBefore) {
        const reply = duplicateGalleryReply(payload.quick, session.ownerSlug, existingBefore)
        return c.json(reply.body, reply.status)
      }
      // A photos.app.goo.gl link carries no album identity until Google
      // resolves it. Resolve that identity before the cap so pasting the
      // original short link still reopens the gallery it already created;
      // a genuinely new album remains subject to the allowance below.
      let scanInput = sourceInput
      if (!submitted && extractGPhotosShare(sourceInput)?.kind === 'short') {
        try {
          const resolved = await resolveGPhotosShare(sourceInput, (input, init) =>
            fetch(input, { ...init, signal: init?.signal ?? AbortSignal.timeout(20_000) }))
          scanInput = canonicalGPhotosUrl(resolved.albumId, resolved.key)
          const resolvedMatch = galleries
            .find((item) => item.sourceUrl && canonicalSourceMatches(item.sourceUrl, scanInput))
          if (resolvedMatch) {
            const reply = duplicateGalleryReply(payload.quick, session.ownerSlug, resolvedMatch)
            return c.json(reply.body, reply.status)
          }
        } catch {
          // Resolution failures are indistinguishable from a new link for
          // allowance purposes: enforce the cap first, then let scanSource
          // report the provider failure for an account with room.
        }
      }
      const executionCtx = (() => { try { return c.executionCtx } catch { return undefined } })()
      await assertAccountGalleryCreation(session.accountId, dbEnv(c), {
        onLimit: () => noteOwnerEvent({ accountId: session.accountId, kind: 'cap_reached', detail: 'limit' }, dbEnv(c), executionCtx),
      })
      const scan: EncryptedManifestInput | Awaited<ReturnType<typeof scanSource>> = submitted ?? await scanSource(scanInput, envOf(c)).catch((error) => {
        noteOwnerEvent({
          accountId: session.accountId, kind: 'source_scan_failed',
          provider: eventProviderFor(scanInput), detail: sourceErrorClass(error),
        }, dbEnv(c), executionCtx)
        throw error
      })
      const sourceUrlMatch = galleries.find((item) => item.sourceUrl === scan.sourceUrl)
      // A revisit to /<share-url> must reopen the gallery that link already
      // produced, so the 409 carries the existing gallery and its address.
      if (sourceUrlMatch) {
        const reply = duplicateGalleryReply(payload.quick, session.ownerSlug, sourceUrlMatch)
        return c.json(reply.body, reply.status)
      }
      // Same admission as refresh: a budget-cut scan returns a partial
      // listing, and persisting it would drop source items the scan
      // never reached — so the create is refused and nothing is written.
      // `truncated` is the deliberate gallery cap and still creates with
      // its note; submitted encrypted manifests carry `truncated` with
      // different semantics and never reach this check.
      if ('partial' in scan && scan.partial) return c.json({ error: 'That album could not be read completely — try again' }, 422)
      const orderedImages = payload.order?.length
        ? (() => {
            const seen = new Set<string>()
            const uniqueOrder: string[] = []
            for (const key of payload.order!) {
              if (!seen.has(key)) { seen.add(key); uniqueOrder.push(key) }
            }
            return uniqueOrder.flatMap((key) => scan.images.filter((image) => (image.ref ?? image.filename) === key))
              .concat(scan.images.filter((image) => !seen.has(image.ref ?? image.filename)))
          })()
        : scan.images
      // Quick-add (the manorama.xyz/<share-url> shortcut) names the
      // gallery itself: three random hyphenated words, which also makes
      // the slug read like the title. An ordinary create may carry one
      // optional owner-chosen title; blank falls back to the scanned name.
      const requestedTitle = typeof payload.title === 'string'
        ? smartQuotes(payload.title.trim().slice(0, 120))
        : ''
      const title = payload.quick ? randomGalleryName() : requestedTitle || smartQuotes(scan.title)
      const baseSlug = slugify(title)
      let slug = baseSlug
      let suffix = 2
      while (galleries.some((item) => item.slug === slug)) {
        slug = `${baseSlug}-${suffix}`
        suffix += 1
      }
      // Retry if a concurrent create grabbed the same slug.
      // The caption rides the same smartQuotes/length policy as the PATCH
      // metadata path — create is just an earlier chance to set it.
      const caption = typeof payload.caption === 'string' ? smartQuotes(payload.caption.trim().slice(0, 500)) : ''
      for (let attempt = 0; ; attempt++) {
        const result = await createGalleryWithinLimit(session.accountId, {
          slug,
          title,
          caption,
          date: '',
          sourceUrl: scan.sourceUrl,
          manifestVersion: submitted ? 2 : 1,
          createdAt: new Date().toISOString(),
          images: orderedImages,
        }, dbEnv(c), executionCtx)
        if (result.ok) return c.json({
          gallery: toSummary(result.gallery),
          galleryUrl: galleryUrlFor(session.ownerSlug, result.gallery.slug),
          // Set when the source album held more than the gallery cap —
          // the total is a lower bound ("at least N"), since listing
          // stops at the cap. Quick-add shows the note before redirecting
          // so truncation is never silent.
          ...(scan.truncated ? { truncated: { kept: orderedImages.length, total: scan.truncated } } : {}),
        }, 201)
        if (result.reason === 'limit') {
          const user = await getUserByAccountId(session.accountId, dbEnv(c))
          const error = galleryLimitError(user?.tier ?? 'free')
          return c.json({ code: error.code, error: error.message, dashboardUrl: `/${session.ownerSlug}` }, 403)
        }
        if (result.reason === 'duplicate-source') {
          // Lost the race to a concurrent create of the same link — resolve
          // the winner so this caller still gets somewhere to go.
          const existing = (await listGalleries(session.accountId, dbEnv(c))).find((item) => item.sourceUrl === scan.sourceUrl)
          const reply = duplicateGalleryReply(payload.quick, session.ownerSlug, existing)
          return c.json(reply.body, reply.status)
        }
        if (attempt > 50) return c.json({ error: 'That gallery could not be added' }, 422)
        slug = `${baseSlug}-${suffix}`
        suffix += 1
      }
    } catch (error) {
      if (error instanceof GalleryPolicyError) return c.json({ code: error.code, error: error.message, ...(error.code === 'GALLERY_LIMIT' ? { dashboardUrl: `/${session.ownerSlug}` } : {}) }, error.code === 'MANIFEST_TOO_LARGE' ? 422 : 403)
      return c.json({ error: error instanceof Error ? error.message : 'That gallery could not be added' }, 422)
    }
  })

  /** "Add to Library" — a signed-in member's own copy of a gallery they are
   *  viewing. The stored manifest is copied (not re-scanned): no provider
   *  call to fail, the copy is exactly what the member saw, and the owner's
   *  hidden items stay hidden for them too — only the visible subset moves.
   *  `sourceUrl` rides along inside the member's own row so their copy can
   *  refresh and the duplicate-source guard still fires; it never leaves
   *  the server on this path. */
  api.post('/api/galleries/adopt', async (c) => {
    const session = c.get('manoramaSession')
    const payload = await c.req.json<{ owner?: string; slug?: string }>().catch((): { owner?: string; slug?: string } => ({}))
    const owner = typeof payload.owner === 'string' ? payload.owner.trim() : ''
    const wanted = typeof payload.slug === 'string' ? payload.slug.trim() : ''
    if (!owner || !wanted) return c.json({ error: 'That gallery was not found' }, 404)
    try {
      const sourceUser = await getUserByOwnerSlug(owner, dbEnv(c))
      if (!sourceUser) return c.json({ error: 'That gallery was not found' }, 404)
      if (sourceUser.accountId === session.accountId) {
        return c.json({ error: 'That gallery is already in your library' }, 400)
      }
      const source = await getGallery(sourceUser.accountId, wanted, dbEnv(c))
      if (!source) return c.json({ error: 'That gallery was not found' }, 404)
      const galleries = await listGalleries(session.accountId, dbEnv(c))
      const existing = source.sourceUrl
        ? galleries.find((item) => item.sourceUrl && canonicalSourceMatches(item.sourceUrl, source.sourceUrl!))
        : undefined
      if (existing) return c.json({
        error: 'A gallery from that link already exists',
        gallery: toSummary(existing),
        galleryUrl: galleryUrlFor(session.ownerSlug, existing.slug),
      }, 409)
      const images = source.images.filter((image) => !image.hidden)
      const baseSlug = slugify(source.title) || 'gallery'
      let slug = baseSlug
      let suffix = 2
      while (galleries.some((item) => item.slug === slug)) {
        slug = `${baseSlug}-${suffix}`
        suffix += 1
      }
      const executionCtx = (() => { try { return c.executionCtx } catch { return undefined } })()
      for (let attempt = 0; ; attempt++) {
        const result = await createGalleryWithinLimit(session.accountId, {
          slug,
          title: source.title,
          caption: source.caption,
          date: source.date,
          sourceUrl: source.sourceUrl,
          manifestVersion: source.manifestVersion,
          createdAt: new Date().toISOString(),
          images,
        }, dbEnv(c), executionCtx)
        if (result.ok) return c.json({
          gallery: toSummary(result.gallery),
          galleryUrl: galleryUrlFor(session.ownerSlug, result.gallery.slug),
        }, 201)
        if (result.reason === 'limit') {
          const user = await getUserByAccountId(session.accountId, dbEnv(c))
          const error = galleryLimitError(user?.tier ?? 'free')
          return c.json({ code: error.code, error: error.message, dashboardUrl: `/${session.ownerSlug}` }, 403)
        }
        if (result.reason === 'duplicate-source') {
          const winner = (await listGalleries(session.accountId, dbEnv(c)))
            .find((item) => item.sourceUrl === source.sourceUrl)
          return c.json({
            error: 'A gallery from that link already exists',
            ...(winner ? { gallery: toSummary(winner), galleryUrl: galleryUrlFor(session.ownerSlug, winner.slug) } : {}),
          }, 409)
        }
        if (attempt > 50) return c.json({ error: 'That gallery could not be added' }, 422)
        slug = `${baseSlug}-${suffix}`
        suffix += 1
      }
    } catch (error) {
      if (error instanceof GalleryPolicyError) return c.json({ code: error.code, error: error.message, ...(error.code === 'GALLERY_LIMIT' ? { dashboardUrl: `/${session.ownerSlug}` } : {}) }, 403)
      return c.json({ error: 'That gallery could not be added' }, 422)
    }
  })

  api.patch('/api/galleries/:slug', requireEditableGallery(), async (c) => {
    const session = c.get('manoramaSession')
    // Body `slug` is intentionally not read: the URL slug is the resource
    // identity; a rename arrives only as `newSlug`.
    // `pinned` is deliberately not read here: a pin is display, never an
    // edit, so it lives only on the dedicated /pin route — the one path
    // whose answer cannot depend on the gallery's read-only state.
    const payload = await c.req.json<{ title?: string; caption?: string; order?: string[]; hidden?: string[]; newSlug?: string }>().catch((): { title?: string; caption?: string; order?: string[]; hidden?: string[]; newSlug?: string } => ({}))
    const title = typeof payload.title === 'string' ? smartQuotes(payload.title.trim().slice(0, 120)) : undefined
    const caption = typeof payload.caption === 'string' ? smartQuotes(payload.caption.trim().slice(0, 500)) : undefined
    const order = Array.isArray(payload.order) ? payload.order.filter((item): item is string => typeof item === 'string').slice(0, MAX_GALLERY_ITEMS) : undefined
    const hidden = Array.isArray(payload.hidden) ? payload.hidden.filter((item): item is string => typeof item === 'string').slice(0, MAX_GALLERY_ITEMS) : undefined
    const nextSlug = typeof payload.newSlug === 'string' ? payload.newSlug.trim().toLowerCase() : undefined
    if (title !== undefined && !title) return c.json({ error: 'A gallery title cannot be empty' }, 400)
    if (nextSlug !== undefined && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(nextSlug)) return c.json({ error: 'Use lowercase letters, numbers, and single hyphens for the gallery URL' }, 400)
    if (title === undefined && caption === undefined && !order && !hidden && nextSlug === undefined) return c.json({ error: 'Provide a gallery URL, metadata, or an image order to update' }, 400)
    try {
      let gallery = nextSlug !== undefined ? await updateGallerySlug(session.accountId, c.req.param('slug'), nextSlug, dbEnv(c)) : await getGallery(session.accountId, c.req.param('slug'), dbEnv(c))
      if (!gallery) return c.json({ error: 'That gallery was not found' }, 404)
      if (order) gallery = await updateGalleryOrder(session.accountId, gallery.slug, order, dbEnv(c))
      if (!gallery) return c.json({ error: 'That gallery was not found' }, 404)
      if (hidden) gallery = await updateGalleryHidden(session.accountId, gallery.slug, hidden, dbEnv(c))
      if (!gallery) return c.json({ error: 'That gallery was not found' }, 404)
      if (title !== undefined || caption !== undefined) gallery = await updateGalleryMetadata(session.accountId, gallery.slug, { title, caption }, dbEnv(c))
      if (!gallery) return c.json({ error: 'That gallery was not found' }, 404)
      return c.json({ gallery: toSummary(gallery) })
    } catch (error) {
      if (error instanceof GalleryPolicyError) return c.json({ code: error.code, error: error.message }, 403)
      return c.json({ error: error instanceof Error ? error.message : 'That gallery could not be updated' }, 422)
    }
  })

  // Pinning does not change a gallery's read-only state.
  api.patch('/api/galleries/:slug/pin', async (c) => {
    const session = c.get('manoramaSession')
    const payload = await c.req.json<{ pinned?: boolean }>().catch((): { pinned?: boolean } => ({}))
    const pinned = typeof payload.pinned === 'boolean' ? payload.pinned : undefined
    if (pinned === undefined) return c.json({ error: 'Provide a pin state to update' }, 400)
    try {
      const stored = await getStoredGallery(session.accountId, c.req.param('slug'), dbEnv(c))
      if (!stored) return c.json({ error: 'That gallery was not found' }, 404)
      const gallery = await applyGalleryPin(session.accountId, stored, pinned, dbEnv(c))
      if (!gallery) return c.json({ error: 'That gallery was not found' }, 404)
      return c.json({ gallery: toSummary(gallery) })
    } catch (error) {
      if (error instanceof GalleryPolicyError) return c.json({ code: error.code, error: error.message }, 403)
      return c.json({ error: error instanceof Error ? error.message : 'That gallery could not be pinned' }, 422)
    }
  })

  api.patch('/api/galleries/:slug/hide', requireEditableGallery(), async (c) => {
    const session = c.get('manoramaSession')
    const payload = await c.req.json<{ hidden?: boolean }>().catch((): { hidden?: boolean } => ({}))
    const hidden = typeof payload.hidden === 'boolean' ? payload.hidden : undefined
    if (hidden === undefined) return c.json({ error: 'Provide a hidden state to update' }, 400)
    try {
      const stored = await getStoredGallery(session.accountId, c.req.param('slug'), dbEnv(c))
      if (!stored) return c.json({ error: 'That gallery was not found' }, 404)
      const gallery = await setGalleryHidden(session.accountId, stored.slug, hidden, dbEnv(c))
      if (!gallery) return c.json({ error: 'That gallery was not found' }, 404)
      return c.json({ gallery: toSummary(gallery) })
    } catch (error) {
      if (error instanceof GalleryPolicyError) return c.json({ code: error.code, error: error.message }, 403)
      return c.json({ error: error instanceof Error ? error.message : 'That gallery could not be hidden' }, 422)
    }
  })

  api.delete('/api/galleries/:slug', requireEditableGallery(), async (c) => {
    const session = c.get('manoramaSession')
    try {
      const executionCtx = (() => { try { return c.executionCtx } catch { return undefined } })()
      const deleted = await deleteGallery(session.accountId, c.req.param('slug'), dbEnv(c), executionCtx)
      if (!deleted) return c.json({ error: 'That gallery cannot be deleted' }, 404)
      return c.json({ ok: true })
    } catch (error) {
      if (error instanceof GalleryPolicyError) return c.json({ code: error.code, error: error.message }, 403)
      return c.json({ error: 'That gallery could not be deleted' }, 503)
    }
  })

  /** The cheap change probe behind Library-load freshness. One POST lists
   *  the gallery's provider source metadata-only and compares it with the
   *  stored manifest: 'changed' means the client should run the full
   *  refresh; 'unchanged' and the throttle stamps the check so the next
   *  Library load skips the source entirely. 'unknown' is the honest
   *  failure mode — an incomplete listing or a manifest too old to carry
   *  per-item change tokens — and still stamps the check (the provider
   *  call was spent either way; 'legacy-manifest' additionally invites a
   *  refresh, which writes the token baseline). Encrypted sources answer
   *  'device': only a shell holding the key can list them, and it reports
   *  its verdict back via { reported: 'changed' | 'unchanged' | 'unknown' }.
   *  { force: true } bypasses the 24-hour throttle for a manual check. */
  api.post('/api/galleries/:slug/probe', bodyLimit({ maxSize: 16 * 1024 }), requireEditableGallery(), async (c) => {
    const session = c.get('manoramaSession')
    const payload = await c.req.json<{ force?: boolean; reported?: string }>().catch((): { force?: boolean; reported?: string } => ({}))
    try {
      const gallery = await getGallery(session.accountId, c.req.param('slug'), dbEnv(c))
      if (!gallery) return c.json({ error: 'That gallery was not found' }, 404)
      if (!gallery.sourceUrl) return c.json({ status: 'skipped', reason: 'no-source' })
      const reported = payload.reported === 'changed' || payload.reported === 'unchanged' || payload.reported === 'unknown' ? payload.reported : null
      if (reported) {
        const checked = await markGallerySourceChecked(session.accountId, gallery.slug, dbEnv(c))
        return c.json({ status: 'device', recorded: reported, lastSourceCheckAt: checked?.lastSourceCheckAt ?? null })
      }
      const provider = detectSource(gallery.sourceUrl)
      // Encrypted sources answer 'device' WITHOUT stamping the check — no
      // provider call was spent, and an un-keyed device must not suppress
      // another device's listing. The reported verdict is what stamps it.
      if (provider === 'mega' || provider === 'ente' || provider === 'proton') {
        return c.json({ status: 'device', reason: 'encrypted-source' })
      }
      if (provider !== 'dropbox' && provider !== 'gdrive' && provider !== 'icloud' && provider !== 'gphotos') {
        return c.json({ status: 'skipped', reason: provider === 'local' ? 'local-source' : 'unrecognized-source' })
      }
      if (!payload.force && !sourceCheckDue(gallery.lastSourceCheckAt)) {
        return c.json({ status: 'skipped', reason: 'recent', lastSourceCheckAt: gallery.lastSourceCheckAt })
      }
      // Stamp before listing: a failed probe still spent the provider
      // call the throttle exists to limit.
      const checked = await markGallerySourceChecked(session.accountId, gallery.slug, dbEnv(c))
      const executionCtx = (() => { try { return c.executionCtx } catch { return undefined } })()
      const outcome = await probeSource(gallery, envOf(c)).catch((error) => {
        noteOwnerEvent({
          accountId: session.accountId, kind: 'source_scan_failed',
          provider: eventProviderFor(gallery.sourceUrl), detail: sourceErrorClass(error),
        }, dbEnv(c), executionCtx)
        throw error
      })
      return c.json({ ...outcome, lastSourceCheckAt: checked?.lastSourceCheckAt ?? null })
    } catch (error) {
      if (error instanceof GalleryPolicyError) return c.json({ code: error.code, error: error.message }, 403)
      return c.json({ status: 'unknown', reason: error instanceof Error ? error.message : 'listing-incomplete' })
    }
  })

  api.post('/api/galleries/:slug/refresh', bodyLimit({ maxSize: 8 * 1024 * 1024 }), requireEditableGallery(), async (c) => {
    const session = c.get('manoramaSession')
    const payload = await c.req.json<RequestBody>().catch((): RequestBody => ({}))
    try {
      const gallery = await getGallery(session.accountId, c.req.param('slug'), dbEnv(c))
      if (!gallery) return c.json({ error: 'That gallery was not found' }, 404)
      if (!gallery.sourceUrl) return c.json({ error: 'Only link-sourced galleries can be refreshed' }, 400)
      const encrypted = gallery.manifestVersion === 2 || isEncryptedSourceUrl(gallery.sourceUrl)
      if (encrypted && payload.manifest === undefined) return c.json({ code: 'CLIENT_SCAN_REQUIRED', error: 'Encrypted refresh requires a manifest scanned on your device' }, 400)
      const submitted = payload.manifest === undefined ? null : validateEncryptedManifest(payload.manifest)
      if (submitted && !canonicalSourceMatches(gallery.sourceUrl, submitted.sourceUrl)) return c.json({ error: 'Refresh source identity does not match this gallery' }, 400)
      const executionCtx = (() => { try { return c.executionCtx } catch { return undefined } })()
      const scan: EncryptedManifestInput | Awaited<ReturnType<typeof scanSource>> = submitted ?? await scanSource(gallery.sourceUrl, envOf(c)).catch((error) => {
        noteOwnerEvent({
          accountId: session.accountId, kind: 'source_scan_failed',
          provider: eventProviderFor(gallery.sourceUrl), detail: sourceErrorClass(error),
        }, dbEnv(c), executionCtx)
        throw error
      })
      // A budget-cut scan returns a partial listing — persisting it would
      // drop source items the scan never reached, so the refresh is
      // rejected and the gallery keeps its existing images. A submitted
      // manifest carries the same admission as `truncated`; the migrate
      // endpoint uses the identical refusal.
      if ('partial' in scan && scan.partial) return c.json({ error: 'That album could not be read completely — try again' }, 422)
      if (submitted?.truncated !== undefined) {
        return c.json({ code: 'PARTIAL_SCAN', error: 'That folder could not be read completely — try again before refreshing' }, 422)
      }
      // Retained images keep the owner's ordering but pick up fresh
      // scanner metadata and source references; images removed from the
      // source drop out, newly discovered ones append at the end.
      const scanByKey = new Map(scan.images.map((image) => [image.ref ?? image.filename, image]))
      const keptKeys = new Set(gallery.images.map((image) => image.ref ?? image.filename))
      const retained = gallery.images.flatMap((image) => {
        const fresh = scanByKey.get(image.ref ?? image.filename)
        // The hidden flag is owner state, not provider state — the fresh
        // record inherits it or the flag would silently drop on refresh.
        return fresh ? [{ ...fresh, ...(image.hidden ? { hidden: true as const } : {}) }] : []
      })
      const refreshed = retained.concat(scan.images.filter((image) => !keptKeys.has(image.ref ?? image.filename)))
      // Persist only the refreshed images, not the stale gallery metadata
      // read before the scan — a concurrent metadata change is preserved.
      // A client-scanned manifest also promotes the stored version: its
      // keyless media refs can never render through the legacy path again.
      // A refresh is itself a source read. The stamp rides the same guarded
      // manifest write so a demotion cannot split a committed refresh from a
      // refused timestamp.
      const refreshedAt = new Date().toISOString()
      const updated = await updateGalleryImages(session.accountId, gallery.slug, refreshed, dbEnv(c), submitted ? ENCRYPTED_MANIFEST_VERSION : undefined, refreshedAt)
      if (!updated) return c.json({ error: 'That gallery was not found' }, 404)
      return c.json({ gallery: toSummary(updated) })
    } catch (error) {
      if (error instanceof GalleryPolicyError) return c.json({ code: error.code, error: error.message }, error.code === 'MANIFEST_TOO_LARGE' ? 422 : 403)
      return c.json({ error: error instanceof Error ? error.message : 'That gallery could not be refreshed' }, 422)
    }
  })

  api.post('/api/galleries/:slug/migrate', bodyLimit({ maxSize: 8 * 1024 * 1024 }), requireEditableGallery(), async (c) => {
    const session = c.get('manoramaSession')
    const payload = await c.req.json<{ manifest?: unknown; deviceId?: string; optOut?: boolean }>().catch((): { manifest?: unknown; deviceId?: string; optOut?: boolean } => ({}))
    try {
      const gallery = await getGallery(session.accountId, c.req.param('slug'), dbEnv(c))
      if (!gallery?.sourceUrl || !isEncryptedSourceUrl(gallery.sourceUrl)) return c.json({ error: 'Only encrypted source galleries can migrate' }, 400)
      if (typeof payload.deviceId !== 'string' || !/^[0-9A-Za-z-]{8,128}$/.test(payload.deviceId)) return c.json({ error: 'Provide a valid non-secret device id' }, 400)
      const submitted = validateEncryptedManifest(payload.manifest)
      if (!canonicalSourceMatches(gallery.sourceUrl, submitted.sourceUrl)) return c.json({ error: 'Migration source identity does not match this gallery' }, 400)
      // A truncated listing would silently delete the items the scan never
      // reached, and the key retires in the same request — no second chance.
      if (submitted.truncated !== undefined) {
        return c.json({ code: 'PARTIAL_SCAN', error: 'That folder could not be read completely — try again before removing the server key' }, 422)
      }
      // The migration_devices write is compare-and-swap: a concurrent
      // device migrating the same gallery lands between our read and write.
      // On a miss, re-read, rebuild the union, and retry — never report a
      // stale write as verified.
      let updated: Awaited<ReturnType<typeof updateGalleryRecord>> = null
      let verifiedDevices: string[] = []
      let keyRetired = false
      for (let attempt = 0; attempt < 3 && !updated; attempt += 1) {
        const current = await getGallery(session.accountId, c.req.param('slug'), dbEnv(c))
        if (!current) return c.json({ error: 'That gallery was not found' }, 404)
        verifiedDevices = [...new Set([...(current.migrationDevices ?? []), payload.deviceId])]
        if (current.keyRetiredAt) {
          return c.json({ gallery: toSummary(current), verifiedDevices: verifiedDevices.length, keyRetired: true })
        }
        keyRetired = payload.optOut === true || verifiedDevices.length >= 2
        const images = mergeMigratedImages(current.images, submitted.images)
        updated = await updateGalleryRecord(session.accountId, {
          ...current,
          images,
          manifestVersion: 2,
          sourceUrl: keyRetired ? submitted.sourceUrl : current.sourceUrl,
          migrationDevices: verifiedDevices,
          keyRetiredAt: keyRetired ? new Date().toISOString() : null,
        }, dbEnv(c), { migrationDevices: current.migrationDevices ?? [] })
      }
      if (!updated) return c.json({ error: 'Another device updated this gallery first — try again' }, 409)
      return c.json({
        gallery: toSummary(updated),
        verifiedDevices: verifiedDevices.length,
        keyRetired,
        ...(keyRetired ? { warning: 'The server key was removed. Manorama cannot recover it; keep the full gallery link.' } : {}),
      })
    } catch (error) {
      if (error instanceof GalleryPolicyError) return c.json({ code: error.code, error: error.message }, error.code === 'MANIFEST_TOO_LARGE' ? 422 : 403)
      return c.json({ error: error instanceof Error ? error.message : 'That gallery could not be migrated' }, 400)
    }
  })

  /** Changes the signed-in owner's URL segment. Galleries follow the
   * account, so every public gallery address updates with it. */
  api.patch('/api/account', async (c) => {
    const session = c.get('manoramaSession')
    const payload = await c.req.json<{ ownerSlug?: string }>().catch((): { ownerSlug?: string } => ({}))
    if (typeof payload.ownerSlug !== 'string') return c.json({ error: 'Provide a new URL' }, 400)
    try {
      const user = await updateOwnerSlug(session.accountId, payload.ownerSlug, dbEnv(c))
      return c.json({ ownerSlug: user.ownerSlug })
    } catch (error) {
      if (error instanceof OwnerSlugError) return c.json({ error: error.message }, 422)
      return c.json({ error: 'That URL could not be changed' }, 503)
    }
  })

  /** Deletes the signed-in account and every Manorama row it owns in one
   *  batch. App Review 5.1.1(v) requires a self-serve path inside the app;
   *  the typed URL name keeps a stray tap from wiping an account, and
   *  nothing at any provider is ever touched. */
  api.delete('/api/account', async (c) => {
    const session = c.get('manoramaSession')
    const payload: unknown = await c.req.json().catch(() => null)
    const confirm = payload !== null && typeof payload === 'object' && !Array.isArray(payload)
      ? (payload as Record<string, unknown>).confirm
      : undefined
    if (typeof confirm !== 'string' || confirm.trim() !== session.ownerSlug) {
      return c.json({ error: 'Type your URL name to confirm' }, 400)
    }
    try {
      const deleted = await deleteAccount(session.accountId, dbEnv(c))
      if (!deleted) return c.json({ error: 'That account was not found' }, 404)
    } catch {
      return c.json({ error: 'Your account could not be deleted right now' }, 503)
    }
    // Same teardown as /auth/logout so the web session dies with the account.
    // The Domain attribute must match how the cookie was set on the
    // sign-in host, or the apex-scoped cookie survives the deletion.
    const cookieDomain = sessionCookieDomain(envOf(c))
    deleteCookie(c, SESSION_COOKIE, { path: '/', ...(cookieDomain ? { domain: cookieDomain } : {}) })
    return c.json({ ok: true })
  })

  /** The account's own URL name, straight from the session — the native
   *  delete flow fetches it to recover a wiped secure store, since the
   *  DELETE below needs it as the typed confirmation. */
  api.get('/api/account', async (c) => {
    const session = c.get('manoramaSession')
    try {
      const user = await getUserByAccountId(session.accountId, dbEnv(c))
      try {
        const galleryCount = await countGalleries(session.accountId, dbEnv(c))
        const tier = user?.tier ?? 'free'
        return c.json({
          ownerSlug: session.ownerSlug,
          tier,
          trialEndsAt: user?.cameraRollTrialRevokedAt ? null : trialEndsAtFor(user?.createdAt),
          galleryCount,
          galleryLimit: galleryLimit(tier),
        })
      } catch {
        // Name recovery must not depend on gallery storage. This is still a
        // 503 so full-profile clients fail closed instead of reading a made-up count.
        return c.json({ ownerSlug: session.ownerSlug, accountRecovery: true, error: 'Your account is temporarily unavailable' }, 503)
      }
    } catch {
      return c.json({ error: 'Your account is temporarily unavailable' }, 503)
    }
  })

  /** The sign-in methods bound to the account. Provider subjects never
   *  leave the server — the list is only what the UI shows. */
  api.get('/api/account/identities', async (c) => {
    const session = c.get('manoramaSession')
    const identities = await listIdentities(session.accountId, dbEnv(c))
      .then((rows) => rows.map((row) => ({
        provider: row.provider,
        ...(row.displayName ? { displayName: row.displayName } : {}),
        ...(row.email ? { email: row.email } : {}),
      })))
      .catch(() => null)
    if (!identities) return c.json({ error: 'The sign-in methods are temporarily unavailable' }, 503)
    return c.json({ identities })
  })

  api.delete('/api/account/identities/:provider', async (c) => {
    const session = c.get('manoramaSession')
    const provider = c.req.param('provider')
    if (provider !== 'dropbox' && provider !== 'google' && provider !== 'apple') {
      return c.json({ error: 'That sign-in method was not found' }, 404)
    }
    try {
      const removed = await unlinkIdentity(session.accountId, provider as AuthProvider, dbEnv(c))
      if (!removed) return c.json({ error: 'That sign-in method was not found' }, 404)
      return c.json({ ok: true })
    } catch (error) {
      if (error instanceof LastIdentityError) return c.json({ error: 'last-identity' }, 409)
      return c.json({ error: 'That sign-in method could not be removed' }, 503)
    }
  })

  // Public image proxies: public gallery pages load source images through
  // these routes, so they are intentionally NOT behind the session.
  api.get('/api/dropbox/thumbnail', async (c) => {
    const sourceUrl = c.req.query('sourceUrl')
    const filename = c.req.query('filename')
    const sizeParam = c.req.query('size')
    // Manifests stored while the proxy emitted w2048h2048 — a size Dropbox
    // never offered — still arrive; map them onto the real largest box.
    const requested = sizeParam === 'w2048h2048' ? 'w2048h1536' : sizeParam
    const size = requested === 'w2048h1536' || requested === 'w1024h768' ? requested : 'w256h256' as const
    // Dropbox offers HEIC renditions only up to w1024h768; clamp so stored
    // galleries with larger preview URLs keep working.
    const effectiveSize = filename && /\.hei[cf]$/i.test(filename) && size === 'w2048h1536' ? 'w1024h768' as const : size
    if (!sourceUrl || !filename) return c.json({ error: 'Missing Dropbox image reference' }, 400)
    try {
      return await coalesce(c.req.url, async () => streamMediaResponse(await fetchDropboxThumbnail(sourceUrl, filename, envOf(c), effectiveSize), 'private, max-age=300'))
    } catch (error) {
      return proxyFailure(c, 'Dropbox thumbnail', `${filename} in ${sourceUrl}`, error)
    }
  })

  api.get('/api/dropbox/file', async (c) => {
    const sourceUrl = c.req.query('sourceUrl')
    const filename = c.req.query('filename')
    if (!sourceUrl || !filename) return c.json({ error: 'Missing Dropbox image reference' }, 400)
    try {
      return streamMediaResponse(await fetchDropboxFile(sourceUrl, filename, envOf(c), c.req.header('Range')), 'private, no-store')
    } catch (error) {
      return proxyFailure(c, 'Dropbox image', `${filename} in ${sourceUrl}`, error)
    }
  })

  api.get('/api/drive/thumbnail', async (c) => {
    const id = c.req.query('id')
    const resourceKey = c.req.query('rk')
    const size = c.req.query('size') === 'w2048' ? 'w2048' as const : 'w256' as const
    if (!id) return c.json({ error: 'Missing Google Drive image reference' }, 400)
    try {
      return await coalesce(c.req.url, async () => streamMediaResponse(await fetchDriveThumbnail(id, envOf(c), size, fetch, resourceKey), 'private, max-age=300'))
    } catch (error) {
      return proxyFailure(c, 'Google Drive thumbnail', id, error)
    }
  })

  api.get('/api/drive/file', async (c) => {
    const id = c.req.query('id')
    const resourceKey = c.req.query('rk')
    if (!id) return c.json({ error: 'Missing Google Drive image reference' }, 400)
    try {
      return streamMediaResponse(await fetchDriveFile(id, envOf(c), fetch, resourceKey, c.req.header('Range')), 'private, no-store')
    } catch (error) {
      return proxyFailure(c, 'Google Drive image', id, error)
    }
  })

  api.get('/api/icloud/image', async (c) => {
    const album = c.req.query('album')
    const photo = c.req.query('photo')
    const checksum = c.req.query('c')
    const cloudkit = c.req.query('v') === 'ck'
    // The lib checks below are the authority; failing fast here saves the
    // upstream round-trip a malformed token would cost. CloudKit shares
    // reference a record name plus a res* field instead of guid+checksum.
    const photoOk = cloudkit ? /^[A-Za-z0-9_+\/=-]{1,128}$/.test(photo ?? '') : /^[A-Za-z0-9-]+$/.test(photo ?? '')
    const refOk = cloudkit ? /^res[A-Za-z0-9]+Res$/.test(checksum ?? '') : /^[A-Za-z0-9_-]+$/.test(checksum ?? '')
    if (!album || !photo || !checksum || !isAlbumToken(album) || !photoOk || !refOk) {
      return c.json({ error: 'Missing iCloud image reference' }, 400)
    }
    try {
      const media = cloudkit ? await fetchICloudCkImage(album, photo, checksum) : await fetchICloudImage(album, photo, checksum)
      return streamMediaResponse(media, 'private, max-age=300')
    } catch (error) {
      // The album token is the share link's only credential — log a prefix.
      return proxyFailure(c, 'iCloud image', `${photo} in ${album.slice(0, 6)}…`, error)
    }
  })

  /** Video derivatives, Range-forwarded so seeking costs a slice rather
   *  than the whole clip. Public like the image proxies — a gallery page
   *  is public, and the derivative URL is as sensitive as the album link
   *  itself. Never cached: asset URLs expire. */
  api.get('/api/icloud/video', async (c) => {
    const album = c.req.query('album')
    const photo = c.req.query('photo')
    const checksum = c.req.query('c')
    const cloudkit = c.req.query('v') === 'ck'
    const photoOk = cloudkit ? /^[A-Za-z0-9_+\/=-]{1,128}$/.test(photo ?? '') : /^[A-Za-z0-9-]+$/.test(photo ?? '')
    const refOk = cloudkit ? /^res[A-Za-z0-9]+Res$/.test(checksum ?? '') : /^[A-Za-z0-9_-]+$/.test(checksum ?? '')
    if (!album || !photo || !checksum || !isAlbumToken(album) || !photoOk || !refOk) {
      return c.json({ error: 'Missing iCloud video reference' }, 400)
    }
    try {
      const range = c.req.header('Range')
      const media = cloudkit ? await fetchICloudCkVideo(album, photo, checksum, range) : await fetchICloudVideo(album, photo, checksum, range)
      return streamMediaResponse(media, 'private, no-store')
    } catch (error) {
      return proxyFailure(c, 'iCloud video', `${photo} in ${album.slice(0, 6)}…`, error)
    }
  })

  /** Google Photos renditions. `u` is the lh3 base URL the share page
   *  emitted and `r` the scaling rendition — fetchGPhotosImage validates
   *  both (strict lh3 host, w/h dims only) so this route can never become
   *  an open fetcher. Public like the other image proxies: the rendition
   *  URL names an asset in a public album, no credential of ours rides it. */
  api.get('/api/gphotos/image', async (c) => {
    const u = c.req.query('u')
    const r = c.req.query('r')
    if (!u || !r) return c.json({ error: 'Missing Google Photos image reference' }, 400)
    try {
      // Await the stream build too: a first-chunk read failure has to land
      // in proxyFailure's mapping, not escape as an unhandled rejection.
      return await streamMediaResponse(await fetchGPhotosImage(u, r, fetch), 'private, max-age=300')
    } catch (error) {
      // The tail identifies which asset failed without echoing a complete
      // working media URL into the sampled failure log.
      return proxyFailure(c, 'Google Photos image', `…${u.slice(-24)}`, error)
    }
  })

  /**
   * Dev-only local-folder media. Registered unconditionally so the route
   * table is identical across environments; the flag check inside makes it
   * a 404 outside `bun run dev`, and serveLocalMedia confines reads to
   * directories scanned this session anyway.
   */
  api.get('/api/local/file', async (c) => {
    if (!localSourcesEnabled()) return c.json({ error: 'That file is unavailable' }, 404)
    return serveLocalMedia(new URL(c.req.url), c.req.header('Range') ?? null)
  })

  /**
   * Per-gallery Open Graph card. Public by necessity: crawlers carry no
   * cookies, exactly like the image proxies above. `?i=` is the first
   * item's key — it participates in the cache key only, so a reorder
   * busts the edge cache without a purge.
   *
   * Every failure — unknown owner, missing gallery, empty gallery, a
   * compositor fault — redirects to the static card so a crawler is
   * never handed an error page where an image belongs.
   */
  api.get('/api/og/:owner/:slug', async (c) => {
    // The compositor's input bytes must be selected by the pinned public
    // host, not by whatever Host header reached the Worker.
    const baseUrl = envOf(c).PUBLIC_HOST ? `https://${envOf(c).PUBLIC_HOST}/` : c.req.url
    const fallback = () => c.redirect(new URL('/og-image.png', baseUrl).toString(), 302)
    const noStore = (response: Response) => {
      const res = new Response(response.body, response)
      res.headers.set('Cache-Control', 'no-store')
      return res
    }
    try {
      const user = await getUserByOwnerSlug(c.req.param('owner'), dbEnv(c))
      if (!user) return noStore(fallback())
      const gallery = await getGallery(user.accountId, c.req.param('slug'), dbEnv(c))
      // Static encrypted-source cards never enter source selection. This also
      // covers legacy MEGA rows and stale `?i=` bookmarks from before M7.
      if (gallery?.sourceUrl && isEncryptedSourceUrl(gallery.sourceUrl)) return fallback()
      const first = gallery?.images?.find((image) => !image.hidden) as GalleryMediaItem | undefined
      if (!first) return noStore(fallback())
      // `?i=` only keys the edge cache — the card never depends on it.
      // Any supplied value that is not the item's own key is normalised
      // to the canonical URL, so arbitrary i's collapse to one cache
      // entry instead of multiplying compositor work.
      const canonical = ogItemKey(first)
      const supplied = c.req.query('i')
      if (supplied !== undefined && supplied !== canonical) {
        const url = new URL(c.req.path, baseUrl)
        url.searchParams.set('i', canonical)
        return c.redirect(url.toString(), 302)
      }
      return ogCardResponse(first, baseUrl)
    } catch (error) {
      console.error('og card failure', { path: c.req.path, error })
      return noStore(fallback())
    }
  })

  return api
}
