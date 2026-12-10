import type { Context } from 'hono'
import { setCookie } from 'hono/cookie'
import { isSignupVia, normalizeCampaign, normalizeReferrerSlug, type SignupVia } from './signup-attribution'
import { sessionCookieDomain } from './signin-host'

/**
 * The landing-touch cookie. Every sign-in door — the apex chooser, the
 * sign-in host chooser, provider links — can attribute a signup without
 * threading ?via/?o/?utm_campaign through every component: the page that
 * sees the params plants this cookie, and the OAuth start route reads it
 * back. Last touch wins; it lives for seven days. It carries only the
 * three attribution fields — never anything about the visitor.
 */

export const ATTRIBUTION_COOKIE = 'manorama_attr'
export const ATTRIBUTION_COOKIE_TTL_SECONDS = 7 * 24 * 60 * 60

export type AttributionTouch = { via: SignupVia; ref?: string; campaign?: string }

/** Reads ?via/?o/?utm_campaign off a landing or chooser URL. Returns null
 *  when none of the three is present — an unattributed visit must not
 *  overwrite a real touch. `via` defaults to 'gallery' when only `o`
 *  arrives (the end-card always sends both, but be forgiving), 'utm' when
 *  only a campaign does, and 'landing' for a bare recognised touch. */
export const attributionFromParams = (params: URLSearchParams): AttributionTouch | null => {
  const viaParam = params.get('via')
  const refParam = normalizeReferrerSlug(params.get('o'))
  const campaign = normalizeCampaign(params.get('utm_campaign'))
  if (!viaParam && !refParam && !campaign) return null
  const via: SignupVia = isSignupVia(viaParam)
    ? viaParam
    : refParam ? 'gallery' : campaign ? 'utm' : 'landing'
  return {
    via,
    ...(refParam ? { ref: refParam } : {}),
    ...(campaign ? { campaign } : {}),
  }
}

/** Reads the cookie back for the OAuth start route. Malformed JSON is no
 *  attribution, never an error. */
export const attributionFromCookie = (raw: string | undefined): AttributionTouch | null => {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as { via?: unknown; ref?: unknown; campaign?: unknown }
    if (!isSignupVia(parsed.via)) return null
    const ref = normalizeReferrerSlug(typeof parsed.ref === 'string' ? parsed.ref : null)
    const campaign = normalizeCampaign(typeof parsed.campaign === 'string' ? parsed.campaign : null)
    return { via: parsed.via, ...(ref ? { ref } : {}), ...(campaign ? { campaign } : {}) }
  } catch {
    return null
  }
}

/** Plants (or refreshes) the attribution cookie on a page response. The
 *  domain matches the session cookie's so the sign-in host sees the same
 *  touch; without SIGNIN_HOST it stays host-only, exactly like sessions. */
export const setAttributionCookie = (c: Context, touch: AttributionTouch): void => {
  const url = new URL(c.req.url)
  const domain = sessionCookieDomain(c.env)
  setCookie(c, ATTRIBUTION_COOKIE, JSON.stringify(touch), {
    httpOnly: true,
    secure: url.protocol === 'https:',
    sameSite: 'Lax',
    path: '/',
    maxAge: ATTRIBUTION_COOKIE_TTL_SECONDS,
    ...(domain ? { domain } : {}),
  })
}
