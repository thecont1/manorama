import type { GalleryManifest, GalleryMediaItem, ImageVariant, VideoCaptionTrack } from '../../app/lib/imagesource'
import type { GallerySettings } from '../../app/lib/gallery-settings'
import type { GallerySummary } from '../../app/lib/gallery-repository'
import type { AccountTier } from '../../packages/core/account'
import type { DeviceGallery } from '../../packages/core/device-gallery'
import type { Device, DeviceKind } from '../../packages/core/devices'
import { getSessionToken } from './session'
import { requireCreationAccess as checkCreationAccess } from '../../desktop/lib/account'

export const requireCreationAccess = async (apiBase: string, cameraRoll = false, fetcher: typeof fetch = fetch): Promise<void> => {
  const token = await getSessionToken()
  if (!token) throw new Error('Sign in to add a gallery')
  await checkCreationAccess(apiBase, token, cameraRoll, fetcher)
}

export type NativeGalleryResponse = {
  manifest: GalleryManifest
  settings: GallerySettings
}

export class NativeGalleryHttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
    this.name = 'NativeGalleryHttpError'
  }
}

export const normalizeApiBase = (value: string): string => value.replace(/\/+$/, '')

const absoluteUrl = (value: string, apiBase: string): string => {
  // An encrypted photograph has no address at all. Resolving an empty one
  // against the API base would hand the caller the site's own front page
  // where the original should have been — an empty address stays empty.
  if (!value) return value
  try {
    return new URL(value, `${normalizeApiBase(apiBase)}/`).toString()
  } catch {
    return value
  }
}

const rewriteVariant = (variant: ImageVariant, apiBase: string): ImageVariant => ({
  ...variant,
  src: absoluteUrl(variant.src, apiBase),
})

const rewriteItem = (item: GalleryMediaItem, apiBase: string): GalleryMediaItem => {
  const rewritten = {
    ...item,
    src: absoluteUrl(item.src, apiBase),
    variants: item.variants?.map((variant) => rewriteVariant(variant, apiBase)),
  }
  if (item.type !== 'video') return rewritten
  return {
    ...rewritten,
    poster: { ...item.poster, src: absoluteUrl(item.poster.src, apiBase) },
    sources: item.sources?.map((source) => ({ ...source, src: absoluteUrl(source.src, apiBase) })),
    captions: item.captions?.map((track: VideoCaptionTrack) => ({ ...track, src: absoluteUrl(track.src, apiBase) })),
  } as GalleryMediaItem
}

export const nativeManifest = (manifest: GalleryManifest, apiBase: string): GalleryManifest => ({
  ...manifest,
  images: manifest.images.map((item) => rewriteItem(item, apiBase)),
})

export const bearerHeaders = async (): Promise<{ Authorization: string } | undefined> => {
  const token = await getSessionToken()
  return token ? { Authorization: `Bearer ${token}` } : undefined
}

export const fetchGallery = async (
  apiBase: string,
  owner: string,
  slug: string,
  signal?: AbortSignal,
  options?: { includeHidden?: boolean },
): Promise<NativeGalleryResponse> => {
  const response = await fetch(
    `${normalizeApiBase(apiBase)}/api/gallery/${encodeURIComponent(owner)}/${encodeURIComponent(slug)}${options?.includeHidden ? '?includeHidden=1' : ''}`,
    { headers: await bearerHeaders(), signal },
  )
  const payload = await response.json().catch(() => ({})) as Partial<NativeGalleryResponse> & { error?: string }
  if (!response.ok) throw new NativeGalleryHttpError(response.status, payload.error || `Gallery request failed (${response.status})`)
  if (!payload.manifest || !payload.settings) throw new Error('Gallery response was incomplete')
  return {
    manifest: nativeManifest(payload.manifest, apiBase),
    settings: payload.settings,
  }
}

/** Create from the explicit Add sheet or the zero-click quick-add deep link.
 * The Worker remains the single scanner; ordinary creates may carry an
 * optional owner title, while quick-add keeps its server-side random name. */
export const createGalleryFromSource = async (
  apiBase: string,
  sourceUrl: string,
  options: { quick?: boolean; title?: string; caption?: string } = {},
  fetcher: typeof fetch = fetch,
): Promise<{ owner: string; slug: string }> => {
  const title = options.title?.trim()
  const caption = options.caption?.trim()
  const response = await fetcher(`${normalizeApiBase(apiBase)}/api/galleries`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(await bearerHeaders()) },
    body: JSON.stringify({
      url: sourceUrl,
      ...(options.quick ? { quick: true } : {}),
      ...(!options.quick && title ? { title } : {}),
      ...(!options.quick && caption ? { caption } : {}),
    }),
  })
  const payload = await response.json().catch(() => ({})) as { galleryUrl?: string; error?: string }
  const duplicateGallery = response.status === 409 && typeof payload.galleryUrl === 'string'
  if ((!response.ok && !duplicateGallery) || typeof payload.galleryUrl !== 'string') {
    throw new NativeGalleryHttpError(response.status, payload.error || 'That cloud folder could not be turned into a gallery')
  }
  const target = new URL(payload.galleryUrl, `${normalizeApiBase(apiBase)}/`)
  const parts = target.pathname.split('/').filter(Boolean)
  if (target.hostname !== new URL(`${normalizeApiBase(apiBase)}/`).hostname || parts.length !== 2) {
    throw new Error('The created gallery link was invalid')
  }
  return { owner: parts[0]!, slug: parts[1]! }
}

export const createGalleryFromQuickAdd = async (
  apiBase: string,
  sourceUrl: string,
  fetcher: typeof fetch = fetch,
): Promise<{ owner: string; slug: string }> =>
  createGalleryFromSource(apiBase, sourceUrl, { quick: true }, fetcher)

/** The keyless manifest shape the server accepts for encrypted sources. The
 * fragment/key never appears here — `sourceUrl` is the canonical keyless URL,
 * and every image carries only keyless media references. */
export type KeylessManifest = {
  provider: 'mega' | 'ente' | 'proton'
  sourceUrl: string
  title: string
  images: GalleryMediaItem[]
  truncated?: number
}

/** Create an encrypted-source gallery from a client-scanned manifest. The
 * manifest is the only body field — the keyed source URL is never POSTed. */
export const createGalleryFromManifest = async (
  apiBase: string,
  manifest: KeylessManifest,
  options: { quick?: boolean; title?: string; caption?: string } = {},
  fetcher: typeof fetch = fetch,
): Promise<{ owner: string; slug: string; galleryId: string }> => {
  const title = options.title?.trim()
  const caption = options.caption?.trim()
  const response = await fetcher(`${normalizeApiBase(apiBase)}/api/galleries`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(await bearerHeaders()) },
    body: JSON.stringify({
      manifest: {
        provider: manifest.provider,
        sourceUrl: manifest.sourceUrl,
        title: manifest.title,
        images: manifest.images,
        ...(manifest.truncated !== undefined ? { truncated: manifest.truncated } : {}),
      },
      ...(options.quick ? { quick: true } : {}),
      ...(!options.quick && title ? { title } : {}),
      ...(!options.quick && caption ? { caption } : {}),
    }),
  })
  const payload = await response.json().catch(() => ({})) as { galleryUrl?: string; gallery?: { id?: string }; error?: string }
  const duplicateGallery = response.status === 409 && typeof payload.galleryUrl === 'string'
  if ((!response.ok && !duplicateGallery) || typeof payload.galleryUrl !== 'string') {
    throw new NativeGalleryHttpError(response.status, payload.error || 'That cloud folder could not be turned into a gallery')
  }
  const target = new URL(payload.galleryUrl, `${normalizeApiBase(apiBase)}/`)
  const parts = target.pathname.split('/').filter(Boolean)
  if (target.hostname !== new URL(`${normalizeApiBase(apiBase)}/`).hostname || parts.length !== 2) {
    throw new Error('The created gallery link was invalid')
  }
  const galleryId = payload.gallery?.id
  if (!galleryId || !/^[0-9A-Za-z-]{16,64}$/.test(galleryId)) throw new Error('The created gallery identity was invalid')
  return { owner: parts[0]!, slug: parts[1]!, galleryId }
}

/** "Add to Library" for a gallery the member is viewing — the server copies
 *  the stored manifest into the caller's account (never re-scans the source).
 *  A 409 means a copy already exists; its galleryUrl resolves the same way,
 *  so both answers land on the member's own gallery. */
export const adoptGallery = async (
  apiBase: string,
  owner: string,
  slug: string,
  fetcher: typeof fetch = fetch,
): Promise<{ owner: string; slug: string }> => {
  const response = await fetcher(`${normalizeApiBase(apiBase)}/api/galleries/adopt`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(await bearerHeaders()) },
    body: JSON.stringify({ owner, slug }),
  })
  const payload = await response.json().catch(() => ({})) as { galleryUrl?: string; error?: string }
  const duplicateGallery = response.status === 409 && typeof payload.galleryUrl === 'string'
  if ((!response.ok && !duplicateGallery) || typeof payload.galleryUrl !== 'string') {
    throw new NativeGalleryHttpError(response.status, payload.error || 'That gallery could not be added to your library')
  }
  const target = new URL(payload.galleryUrl, `${normalizeApiBase(apiBase)}/`)
  const parts = target.pathname.split('/').filter(Boolean)
  if (target.hostname !== new URL(`${normalizeApiBase(apiBase)}/`).hostname || parts.length !== 2) {
    throw new Error('The created gallery link was invalid')
  }
  return { owner: parts[0]!, slug: parts[1]! }
}

/** Dry-run a share link before the Add sheet offers metadata fields —
 *  same scan the create call will repeat, minus the gallery row. */
export const scanSourceUrl = async (
  apiBase: string,
  sourceUrl: string,
  fetcher: typeof fetch = fetch,
): Promise<{ title: string }> => {
  const response = await fetcher(`${normalizeApiBase(apiBase)}/api/galleries/scan`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(await bearerHeaders()) },
    body: JSON.stringify({ url: sourceUrl }),
  })
  const payload = await response.json().catch(() => ({})) as { scan?: { title?: string }; error?: string }
  if (!response.ok || !payload.scan) throw new Error(payload.error || 'That link could not be read')
  return { title: payload.scan.title ?? '' }
}

/** The signed-in account's own gallery summaries — the same rows the web
 *  dashboard lists, so the phone can offer them without a typed slug. */
export const fetchAccountGalleries = async (
  apiBase: string,
  signal?: AbortSignal,
): Promise<GallerySummary[]> => {
  const response = await fetch(`${normalizeApiBase(apiBase)}/api/galleries`, {
    headers: await bearerHeaders(),
    signal,
  })
  const payload = await response.json().catch(() => ({})) as { galleries?: GallerySummary[]; error?: string }
  if (!response.ok) throw new NativeGalleryHttpError(response.status, payload.error || `Gallery list request failed (${response.status})`)
  if (!Array.isArray(payload.galleries)) throw new Error('Gallery list response was incomplete')
  return payload.galleries.map((gallery) => ({
    ...gallery,
    ...(gallery.images ? { images: gallery.images.map((image) => ({
      ...image,
      src: absoluteUrl(image.src, apiBase),
      variants: image.variants?.map((variant) => rewriteVariant(variant, apiBase)),
      ...('type' in image && image.type === 'video' ? { poster: { ...image.poster, src: absoluteUrl(image.poster.src, apiBase) } } : {}),
    })) } : {}),
  }))
}

/** The private device catalogue the Mac publishes: metadata only, no paths
 *  or file lists, so it is safe to show on a signed-in phone. */
export const fetchDeviceGalleries = async (
  apiBase: string,
  signal?: AbortSignal,
): Promise<DeviceGallery[]> => {
  const response = await fetch(`${normalizeApiBase(apiBase)}/api/device-galleries`, {
    headers: await bearerHeaders(),
    signal,
  })
  const payload = await response.json().catch(() => ({})) as { galleries?: DeviceGallery[]; error?: string }
  if (!response.ok) throw new NativeGalleryHttpError(response.status, payload.error || `Device gallery list request failed (${response.status})`)
  if (!Array.isArray(payload.galleries)) throw new Error('Device gallery list response was incomplete')
  return payload.galleries
}

/** The account's device list — random ids, kinds, numbers and pill colours.
 *  The phone reads it so it can name the device a Local gallery lives on,
 *  and never sends a device name of its own. */
export const fetchDevices = async (apiBase: string, signal?: AbortSignal): Promise<Device[]> => {
  const response = await fetch(`${normalizeApiBase(apiBase)}/api/devices`, {
    headers: await bearerHeaders(),
    signal,
  })
  const payload = await response.json().catch(() => ({})) as { devices?: Device[]; error?: string }
  if (!response.ok) throw new NativeGalleryHttpError(response.status, payload.error || `Device list request failed (${response.status})`)
  if (!Array.isArray(payload.devices)) throw new Error('Device list response was incomplete')
  return payload.devices
}

/** Records this phone against the account. Only the bearer token is
 *  accepted, so a browser session can never register as a device. */
export const registerDevice = async (apiBase: string, id: string, kind: DeviceKind): Promise<Device> => {
  const response = await fetch(`${normalizeApiBase(apiBase)}/api/devices/${encodeURIComponent(id)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', ...(await bearerHeaders()) },
    body: JSON.stringify({ kind }),
  })
  const payload = await response.json().catch(() => ({})) as { device?: Device; error?: string }
  if (!response.ok || !payload.device) {
    throw new NativeGalleryHttpError(response.status, payload.error || 'This device could not be added')
  }
  return payload.device
}

/** Forgets a device and every Local gallery row it published. A 404 means it
 *  was already gone. */
export const forgetDevice = async (apiBase: string, id: string): Promise<void> => {
  const response = await fetch(`${normalizeApiBase(apiBase)}/api/devices/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    headers: await bearerHeaders(),
  })
  if (response.status === 404) return
  if (!response.ok) {
    const payload = await response.json().catch(() => ({})) as { error?: string }
    throw new NativeGalleryHttpError(response.status, payload.error || 'That device could not be forgotten')
  }
}

/** Removes one synced mirror row. The server refuses read-only rows — they
 *  leave only with the device that published them — and the folder on the
 *  owning device is never touched. A 404 means it was already gone. */
export const deleteDeviceGallery = async (apiBase: string, id: string): Promise<void> => {
  const response = await fetch(`${normalizeApiBase(apiBase)}/api/device-galleries/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    headers: await bearerHeaders(),
  })
  if (response.status === 404) return
  if (!response.ok) {
    const payload = await response.json().catch(() => ({})) as { error?: string }
    throw new NativeGalleryHttpError(response.status, payload.error || 'That gallery could not be removed')
  }
}

/** Deletes the signed-in account and every Manorama row it owns. `confirm`
 *  must repeat the account's URL name — the same gate the web dashboard
 *  shows — so the app sends the slug it already holds rather than asking
 *  the owner to type it again. Local session state is the caller's job:
 *  this only reports that the D1 rows are gone. */
export const deleteAccount = async (apiBase: string, confirm: string): Promise<void> => {
  const response = await fetch(`${normalizeApiBase(apiBase)}/api/account`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json', ...(await bearerHeaders()) },
    body: JSON.stringify({ confirm }),
  })
  const payload = await response.json().catch(() => ({})) as { error?: string }
  if (!response.ok) throw new NativeGalleryHttpError(response.status, payload.error || `Account deletion failed (${response.status})`)
}

export type AccountIdentity = { provider: string; displayName?: string; email?: string }

/** The account's sign-in methods — the same list the web dashboard shows.
 *  The greeting needs only a first name, so the caller picks a displayName. */
export const fetchAccountIdentities = async (
  apiBase: string,
  signal?: AbortSignal,
): Promise<AccountIdentity[]> => {
  const response = await fetch(`${normalizeApiBase(apiBase)}/api/account/identities`, {
    headers: await bearerHeaders(),
    signal,
  })
  const payload = await response.json().catch(() => ({})) as { identities?: AccountIdentity[]; error?: string }
  if (!response.ok) throw new NativeGalleryHttpError(response.status, payload.error || `Identity list request failed (${response.status})`)
  return Array.isArray(payload.identities) ? payload.identities : []
}

export const unlinkAccountIdentity = async (apiBase: string, provider: string): Promise<void> => {
  const response = await fetch(`${normalizeApiBase(apiBase)}/api/account/identities/${encodeURIComponent(provider)}`, {
    method: 'DELETE',
    headers: await bearerHeaders(),
  })
  const payload = await response.json().catch(() => ({})) as { error?: string }
  if (!response.ok) throw new NativeGalleryHttpError(response.status, payload.error || 'That sign-in method could not be removed')
}

/** The gallery editor's one write: the running order of a gallery's
 *  photographs, as image ids, plus the owner-hidden key set. The server
 *  reorders against the gallery's own manifest and answers with the stored
 *  summary, exactly as the web dashboard's strip editor does. */
export const updateGalleryOrder = async (apiBase: string, slug: string, order: readonly string[], hidden?: readonly string[]): Promise<void> => {
  const response = await fetch(`${normalizeApiBase(apiBase)}/api/galleries/${encodeURIComponent(slug)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', ...(await bearerHeaders()) },
    body: JSON.stringify(hidden ? { order, hidden: [...hidden] } : { order }),
  })
  if (!response.ok) {
    const payload = await response.json().catch(() => ({})) as { error?: string }
    throw new NativeGalleryHttpError(response.status, payload.error || 'That order could not be saved')
  }
}
/** Metadata edits share the web handler's trimming, smart-quote and length
 * rules. The response is the stored summary, not an optimistic local echo. */
export const updateGalleryMetadata = async (
  apiBase: string,
  slug: string,
  input: { title?: string; caption?: string },
): Promise<GallerySummary> => {
  const response = await fetch(`${normalizeApiBase(apiBase)}/api/galleries/${encodeURIComponent(slug)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', ...(await bearerHeaders()) },
    body: JSON.stringify(input),
  })
  const payload = await response.json().catch(() => ({})) as { gallery?: GallerySummary; error?: string }
  if (!response.ok || !payload.gallery) throw new NativeGalleryHttpError(response.status, payload.error || 'That metadata could not be saved')
  return payload.gallery
}

/** The caption under a gallery's title, retained for the existing card path. */
export const updateGalleryCaption = async (apiBase: string, slug: string, caption: string): Promise<string> =>
  (await updateGalleryMetadata(apiBase, slug, { caption })).caption ?? ''

/** The probe endpoint's answer — 'device' means only a key-holding shell
 *  can list the source; this device runs the compare and reports the
 *  verdict back via { reported }. */
export type GalleryProbeResult = {
  status: 'changed' | 'unchanged' | 'unknown' | 'device' | 'skipped'
  reason?: string
  lastSourceCheckAt?: string | null
}

/** POST {apiBase}/api/galleries/{slug}/probe — the once-a-day metadata
 *  check behind Library-load freshness (#208). A non-200 or shapeless
 *  answer returns null — callers treat that like 'unknown' and move on. */
export const probeAccountGallery = async (
  apiBase: string,
  slug: string,
  body: { force?: boolean; reported?: 'changed' | 'unchanged' | 'unknown' } = {},
): Promise<GalleryProbeResult | null> => {
  const response = await fetch(`${normalizeApiBase(apiBase)}/api/galleries/${encodeURIComponent(slug)}/probe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(await bearerHeaders()) },
    body: JSON.stringify(body),
  })
  const payload = await response.json().catch(() => null) as ({ status?: string } & Omit<GalleryProbeResult, 'status'>) | null
  if (!response.ok || !payload) return null
  const status = payload.status
  return status === 'changed' || status === 'unchanged' || status === 'unknown' || status === 'device' || status === 'skipped'
    ? { ...payload, status }
    : null
}

export const refreshGallery = async (apiBase: string, slug: string): Promise<GallerySummary> => {
  const response = await fetch(`${normalizeApiBase(apiBase)}/api/galleries/${encodeURIComponent(slug)}/refresh`, {
    method: 'POST',
    headers: await bearerHeaders(),
  })
  const payload = await response.json().catch(() => ({})) as { gallery?: GallerySummary; error?: string }
  if (!response.ok || !payload.gallery) throw new NativeGalleryHttpError(response.status, payload.error || 'The folder could not be read again')
  return payload.gallery
}

/** Client-driven refresh for encrypted sources (D3): the device re-scans,
 * and only the keyless manifest is submitted. The key never reaches the
 * server, and a server-side refresh of an encrypted gallery is impossible. */
export const refreshGalleryWithManifest = async (
  apiBase: string,
  slug: string,
  manifest: KeylessManifest,
): Promise<GallerySummary> => {
  const response = await fetch(`${normalizeApiBase(apiBase)}/api/galleries/${encodeURIComponent(slug)}/refresh`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(await bearerHeaders()) },
    body: JSON.stringify({
      manifest: {
        provider: manifest.provider,
        sourceUrl: manifest.sourceUrl,
        title: manifest.title,
        images: manifest.images,
        ...(manifest.truncated !== undefined ? { truncated: manifest.truncated } : {}),
      },
    }),
  })
  const payload = await response.json().catch(() => ({})) as { gallery?: GallerySummary; error?: string }
  if (!response.ok || !payload.gallery) throw new NativeGalleryHttpError(response.status, payload.error || 'The folder could not be read again')
  return payload.gallery
}

export const deleteGallery = async (apiBase: string, slug: string): Promise<void> => {
  const response = await fetch(`${normalizeApiBase(apiBase)}/api/galleries/${encodeURIComponent(slug)}`, {
    method: 'DELETE',
    headers: await bearerHeaders(),
  })
  const payload = await response.json().catch(() => ({})) as { error?: string }
  if (!response.ok) throw new NativeGalleryHttpError(response.status, payload.error || 'The gallery could not be removed')
}

/** Conceals a gallery in the collapsed Hidden galleries section. */
export const setGalleryHidden = async (apiBase: string, slug: string, hidden: boolean): Promise<void> => {
  const response = await fetch(`${normalizeApiBase(apiBase)}/api/galleries/${encodeURIComponent(slug)}/hide`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', ...(await bearerHeaders()) },
    body: JSON.stringify({ hidden }),
  })
  const payload = await response.json().catch(() => ({})) as { error?: string }
  if (!response.ok) throw new NativeGalleryHttpError(response.status, payload.error || 'The gallery could not be hidden')
}
/** The dashboard's custom-URL edit: PATCHes the owner slug and answers the
 *  slug the server actually stored, lowercased and normalised. */
export const renameOwnerSlug = async (apiBase: string, ownerSlug: string): Promise<string> => {
  const response = await fetch(`${normalizeApiBase(apiBase)}/api/account`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', ...(await bearerHeaders()) },
    body: JSON.stringify({ ownerSlug }),
  })
  const payload = await response.json().catch(() => ({})) as { ownerSlug?: string; error?: string }
  if (!response.ok || !payload.ownerSlug) throw new NativeGalleryHttpError(response.status, payload.error || 'That URL could not be saved')
  return payload.ownerSlug
}

/** Recovers the account's URL name when secure storage lost it — the
 *  delete flow needs it as the server-side confirmation. */
export const fetchAccountOwnerSlug = async (apiBase: string): Promise<string | undefined> => {
  const response = await fetch(`${normalizeApiBase(apiBase)}/api/account`, {
    headers: await bearerHeaders(),
  })
  const payload = await response.json().catch(() => ({})) as { ownerSlug?: unknown; accountRecovery?: unknown }
  const recovery = response.status === 503 && payload.accountRecovery === true
  const slug = (response.ok || recovery) && typeof payload.ownerSlug === 'string' ? payload.ownerSlug.trim() : ''
  return slug || undefined
}

/** The account-record tier — web purchases and support grants live in D1
 *  and never mint a RevenueCat entitlement, so the store alone cannot speak
 *  for them. The server omits the field when its account lookup fails, and
 *  undefined means the same here: unanswered, not free — the caller keeps
 *  its other tier source rather than demoting the session. */
export type NativeAccount = { tier?: AccountTier; trialEndsAt: string | null; galleryCount: number; galleryLimit: number }
export const fetchAccountProfile = async (apiBase: string, signal?: AbortSignal): Promise<NativeAccount> => {
  const response = await fetch(`${normalizeApiBase(apiBase)}/api/account`, {
    headers: await bearerHeaders(),
    signal,
  })
  const payload = await response.json().catch(() => ({})) as Partial<NativeAccount> & { error?: string }
  if (!response.ok) throw new NativeGalleryHttpError(response.status, payload.error || `Account request failed (${response.status})`)
  return {
    tier: payload.tier === 'pro' || payload.tier === 'free' ? payload.tier : undefined,
    trialEndsAt: typeof payload.trialEndsAt === 'string' ? payload.trialEndsAt : null,
    galleryCount: typeof payload.galleryCount === 'number' ? payload.galleryCount : 0,
    galleryLimit: typeof payload.galleryLimit === 'number' ? payload.galleryLimit : payload.tier === 'pro' ? 99 : 9,
  }
}
