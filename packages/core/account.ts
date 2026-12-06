/**
 * Platform-free account policy for manorama — validation and policy only.
 *
 * The Worker remains authoritative for enforcement (`app/lib/user-repository.ts`,
 * `app/lib/identity-repository.ts`, `app/lib/gallery-policy.ts`). Every
 * constant and rule below mirrors that server code exactly so native and web
 * UI can reason about the same contract without importing platform code. If
 * the server changes a limit, this module must change with it.
 */

export type AccountTier = 'free' | 'pro'

export type AuthProvider = 'dropbox' | 'google' | 'apple'

export const AUTH_PROVIDERS: readonly AuthProvider[] = ['dropbox', 'google', 'apple']

export type LinkedIdentity = {
  provider: AuthProvider
  subject: string
  accountId: string
  displayName?: string
  email?: string
}

/**
 * URL slugs — owner and gallery — share the same shape: lowercase letters,
 * numbers, and single hyphens, never leading/trailing/double hyphens. This
 * mirrors `OWNER_SLUG_PATTERN` in `app/lib/user-repository.ts` and the inline
 * gallery-slug check in `app/api.ts`. The server normalizes (trim + lowercase)
 * before validating; `normalizeSlug` is that same step.
 */
export const URL_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
export const OWNER_URL_SLUG_MIN = 3
export const OWNER_URL_SLUG_MAX = 48

export type SlugValidation =
  | { ok: true }
  | { ok: false; reason: 'empty' | 'length' | 'format'; message: string }

export const normalizeSlug = (value: string): string => value.trim().toLowerCase()

export const validateOwnerUrlSlug = (slug: string): SlugValidation => {
  const normalized = normalizeSlug(slug)
  if (!normalized) return { ok: false, reason: 'empty', message: 'Use 3-48 lowercase letters, numbers, and single hyphens' }
  if (normalized.length < OWNER_URL_SLUG_MIN || normalized.length > OWNER_URL_SLUG_MAX) {
    return { ok: false, reason: 'length', message: `Use ${OWNER_URL_SLUG_MIN}-${OWNER_URL_SLUG_MAX} lowercase letters, numbers, and single hyphens` }
  }
  if (!URL_SLUG_PATTERN.test(normalized)) {
    return { ok: false, reason: 'format', message: 'Use 3-48 lowercase letters, numbers, and single hyphens' }
  }
  return { ok: true }
}

export const validateGalleryUrlSlug = (slug: string): SlugValidation => {
  const normalized = normalizeSlug(slug)
  if (!normalized) return { ok: false, reason: 'empty', message: 'Use lowercase letters, numbers, and single hyphens for the gallery URL' }
  if (!URL_SLUG_PATTERN.test(normalized)) {
    return { ok: false, reason: 'format', message: 'Use lowercase letters, numbers, and single hyphens for the gallery URL' }
  }
  return { ok: true }
}

/**
 * Unlink policy — a local mirror of `unlinkIdentity` in
 * `app/lib/identity-repository.ts`. The last sign-in method can never be
 * removed: an account with zero identities would be unrecoverable. The server
 * enforces this atomically; this function lets the UI refuse before the round
 * trip and render the same failure as the API (409 last-identity / 404 not
 * found).
 */
export type UnlinkResult =
  | { ok: true; remaining: LinkedIdentity[] }
  | { ok: false; reason: 'last-identity'; message: string }
  | { ok: false; reason: 'unknown'; message: string }
  | { ok: false; reason: 'unsupported-provider'; message: string }

export const unlinkIdentityPolicy = (
  identities: readonly LinkedIdentity[],
  provider: string,
): UnlinkResult => {
  if (!AUTH_PROVIDERS.includes(provider as AuthProvider)) {
    return { ok: false, reason: 'unsupported-provider', message: 'That sign-in method was not found' }
  }
  const remaining = identities.filter((identity) => identity.provider !== provider)
  if (remaining.length === identities.length) {
    return { ok: false, reason: 'unknown', message: 'That sign-in method was not found' }
  }
  // Refuse only when this removal would leave zero identities — the same
  // guard as the server's `COUNT(*) > 1`, which counts the whole account, not
  // per provider.
  if (remaining.length === 0) {
    return { ok: false, reason: 'last-identity', message: 'The last sign-in method cannot be removed' }
  }
  return { ok: true, remaining }
}

export const FREE_GALLERY_LIMIT = 9
export const PAID_GALLERY_LIMIT = 99
export const GALLERY_READ_ONLY_MESSAGE = 'This gallery is read-only because your account is over its gallery limit. Upgrade to Visionary to make changes. Everyone can still view it.'

export const galleryLimit = (tier: AccountTier): number =>
  tier === 'pro' ? PAID_GALLERY_LIMIT : FREE_GALLERY_LIMIT

export const canCreateGallery = (tier: AccountTier, count: number, creating = 1): boolean => count + creating <= galleryLimit(tier)

export const galleryLimitMessage = (tier: AccountTier): string => tier === 'pro'
  ? 'Visionary accounts can have up to 99 galleries. Remove a gallery before adding another.'
  : 'Free accounts can have up to 9 galleries. Remove a gallery or upgrade to Visionary to add another.'

export const trialEndsAtFor = (createdAt: string | undefined): string | null => {
  if (!createdAt) return null
  const start = new Date(createdAt.replace(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})$/, '$1T$2Z'))
  if (!Number.isFinite(start.getTime())) return null
  const end = new Date(start)
  end.setUTCDate(1)
  end.setUTCMonth(end.getUTCMonth() + 1)
  const lastDay = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() + 1, 0)).getUTCDate()
  end.setUTCDate(Math.min(start.getUTCDate(), lastDay))
  return end.toISOString()
}

export const canUseCameraRoll = (
  tier: AccountTier,
  trialEndsAt: string | null | undefined,
  now = Date.now(),
): boolean => tier === 'pro' || Boolean(trialEndsAt && Date.parse(trialEndsAt) > now)

export type TierTransitionKind = 'upgrade' | 'downgrade' | 'no-change'

export type TierTransitionImpact = {
  from: AccountTier
  to: AccountTier
  kind: TierTransitionKind
  galleryLimitBefore: number
  galleryLimitAfter: number
  destructive: false
  note: string
}

export const tierTransitionImpact = (from: AccountTier, to: AccountTier): TierTransitionImpact => ({
  from,
  to,
  kind: from === to ? 'no-change' : to === 'pro' ? 'upgrade' : 'downgrade',
  galleryLimitBefore: galleryLimit(from),
  galleryLimitAfter: galleryLimit(to),
  destructive: false,
  note: from === to
    ? 'Tier unchanged.'
    : to === 'pro'
      ? 'Visionary restores control of every read-only gallery and includes up to 99 galleries across Cloud and Local.'
      : 'Your oldest 9 galleries stay editable; the rest become read-only. All galleries remain viewable and nothing is deleted. Camera Roll access ends at the next sync.',
})
