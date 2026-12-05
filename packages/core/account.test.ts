import { describe, expect, test } from 'bun:test'
import {
  AUTH_PROVIDERS,
  canCreateGallery,
  canUseCameraRoll,
  FREE_GALLERY_LIMIT,
  PAID_GALLERY_LIMIT,
  GALLERY_READ_ONLY_MESSAGE,
  galleryLimit,
  galleryLimitMessage,
  trialEndsAtFor,
  normalizeSlug,
  tierTransitionImpact,
  unlinkIdentityPolicy,
  validateGalleryUrlSlug,
  validateOwnerUrlSlug,
  type LinkedIdentity,
  type UnlinkResult,
} from './account'

const identity = (provider: LinkedIdentity['provider'], index = 0): LinkedIdentity => ({
  provider,
  subject: `subject-${provider}-${index}`,
  accountId: 'acct_1',
})

const identities = (providers: readonly LinkedIdentity['provider'][]): LinkedIdentity[] =>
  providers.map((provider, index) => identity(provider, index))

describe('unlinkIdentityPolicy', () => {
  test('refuses to remove the last remaining provider, for every provider', () => {
    for (const provider of AUTH_PROVIDERS) {
      const linked = [identity(provider)]
      const result = unlinkIdentityPolicy(linked, provider)
      expect(result.ok).toBe(false)
      expect(result).toMatchObject({ reason: 'last-identity', message: 'The last sign-in method cannot be removed' })
    }
  })

  test('last-identity refusal leaves the identity list untouched', () => {
    const linked = [identity('apple')]
    const result = unlinkIdentityPolicy(linked, 'apple')
    expect(result.ok).toBe(false)
    expect(linked).toHaveLength(1)
    expect(linked[0].provider).toBe('apple')
  })

  test('removes one provider from several, preserving order of the rest', () => {
    const linked = identities(['dropbox', 'google', 'apple'])
    const result = unlinkIdentityPolicy(linked, 'google')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.remaining.map((item) => item.provider)).toEqual(['dropbox', 'apple'])
    expect(result.remaining[0].subject).toBe('subject-dropbox-0')
    expect(result.remaining[1].subject).toBe('subject-apple-2')
  })

  test('a duplicate unlink of an already-removed provider reports unknown', () => {
    const linked = identities(['dropbox', 'google'])
    const first = unlinkIdentityPolicy(linked, 'dropbox')
    expect(first.ok).toBe(true)
    if (!first.ok) return
    const second = unlinkIdentityPolicy(first.remaining, 'dropbox')
    expect(second.ok).toBe(false)
    expect(second).toMatchObject({ reason: 'unknown', message: 'That sign-in method was not found' })
  })

  test('an unknown provider that is not linked reports unknown', () => {
    const linked = identities(['dropbox', 'google'])
    const result = unlinkIdentityPolicy(linked, 'apple')
    expect(result.ok).toBe(false)
    expect(result).toMatchObject({ reason: 'unknown' })
  })

  test('an unsupported provider string is rejected before any identity check', () => {
    const linked = identities(['dropbox'])
    const result = unlinkIdentityPolicy(linked, 'github')
    expect(result.ok).toBe(false)
    expect(result).toMatchObject({ reason: 'unsupported-provider' })
  })

  test('an empty identity list reports unknown, not last-identity', () => {
    const result = unlinkIdentityPolicy([], 'dropbox')
    expect(result.ok).toBe(false)
    expect(result).toMatchObject({ reason: 'unknown' })
  })

  test('removing a provider from a two-identity account is allowed (server COUNT>1 rule)', () => {
    const linked = identities(['dropbox', 'apple'])
    const result = unlinkIdentityPolicy(linked, 'dropbox')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.remaining).toHaveLength(1)
    expect(result.remaining[0].provider).toBe('apple')
  })
})

describe('account-wide gallery caps', () => {
  test('Free gets 9 galleries and Visionary gets 99', () => {
    expect(FREE_GALLERY_LIMIT).toBe(9)
    expect(PAID_GALLERY_LIMIT).toBe(99)
    expect(galleryLimit('free')).toBe(9)
    expect(galleryLimit('pro')).toBe(99)
  })

  test('creation is permitted below the cap and refused at or above it', () => {
    for (const tier of ['free', 'pro'] as const) {
      const cap = galleryLimit(tier)
      for (let count = 0; count < cap; count++) expect(canCreateGallery(tier, count)).toBe(true)
      for (const count of [cap, cap + 1, 200]) expect(canCreateGallery(tier, count)).toBe(false)
    }
  })

  test('batch admission counts every requested gallery', () => {
    expect(canCreateGallery('free', 8)).toBe(true)
    expect(canCreateGallery('free', 8, 2)).toBe(false)
    expect(canCreateGallery('free', 0, 9)).toBe(true)
    expect(canCreateGallery('free', 0, 10)).toBe(false)
    expect(canCreateGallery('pro', 98, 1)).toBe(true)
    expect(canCreateGallery('pro', 98, 2)).toBe(false)
  })

  test('refusal copy explains the limit without an expiry or retention promise', () => {
    expect(galleryLimitMessage('free')).toContain('9 galleries')
    expect(galleryLimitMessage('free')).toContain('upgrade to Visionary')
    expect(galleryLimitMessage('pro')).toContain('99 galleries')
    expect(GALLERY_READ_ONLY_MESSAGE).toContain('read-only')
    expect(GALLERY_READ_ONLY_MESSAGE).toContain('Everyone can still view it')
    for (const message of [galleryLimitMessage('free'), galleryLimitMessage('pro'), GALLERY_READ_ONLY_MESSAGE]) {
      expect(message).not.toMatch(/temporary|retained|expires|30 days/i)
    }
  })
})

describe('Camera Roll sign-up trial', () => {
  test('adds a calendar month, clamps month ends, and preserves the UTC time', () => {
    for (const [start, end] of [
      ['2026-01-31T12:34:56.789Z', '2026-02-28T12:34:56.789Z'],
      ['2026-01-31 12:34:56', '2026-02-28T12:34:56.000Z'],
      ['2028-01-31T12:34:56.789Z', '2028-02-29T12:34:56.789Z'],
      ['2028-02-29T00:00:00.000Z', '2028-03-29T00:00:00.000Z'],
      ['2026-03-31T23:59:59.999Z', '2026-04-30T23:59:59.999Z'],
      ['2026-12-31T05:00:00.000Z', '2027-01-31T05:00:00.000Z'],
      ['2026-02-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z'],
      ['2026-10-15T12:00:00+02:00', '2026-11-15T10:00:00.000Z'],
    ]) expect(trialEndsAtFor(start)).toBe(end)
  })

  test('a missing or invalid anchor never creates a trial', () => {
    for (const start of [undefined, '', 'not-a-date']) expect(trialEndsAtFor(start)).toBeNull()
  })

  test('Free access ends exactly at the deadline, not one millisecond earlier', () => {
    const deadline = '2026-11-30T00:00:00.000Z'
    const now = Date.parse(deadline)
    expect(canUseCameraRoll('free', deadline, now - 1)).toBe(true)
    expect(canUseCameraRoll('free', deadline, now)).toBe(false)
    expect(canUseCameraRoll('free', deadline, now + 1)).toBe(false)
    for (const absent of [null, undefined, '', 'not-a-date']) expect(canUseCameraRoll('free', absent, now)).toBe(false)
  })

  test('Visionary access does not depend on a trial, including after re-upgrading', () => {
    for (const deadline of [null, undefined, 'not-a-date', '2000-01-01T00:00:00.000Z']) {
      expect(canUseCameraRoll('pro', deadline)).toBe(true)
    }
    expect(canUseCameraRoll('free', new Date(Date.now() + 60_000).toISOString())).toBe(true)
    expect(canUseCameraRoll('free', new Date(Date.now() - 60_000).toISOString())).toBe(false)
  })
})

describe('URL slug validation', () => {
  test('valid owner slugs pass', () => {
    for (const slug of ['abc', 'mahesh-v', 'mahesh-v2', 'a-b-c', 'x'.repeat(48)]) {
      expect(validateOwnerUrlSlug(slug)).toEqual({ ok: true })
    }
  })

  test('owner slugs reject spaces and underscore separators after normalization', () => {
    for (const slug of ['a b', 'a_b', 'a b-c']) {
      expect(validateOwnerUrlSlug(slug)).toMatchObject({ ok: false, reason: 'format' })
    }
  })

  test('owner slugs accept uppercase input because normalization lowercases it', () => {
    for (const slug of ['ABC', 'Mahesh', 'A-B']) {
      expect(validateOwnerUrlSlug(slug)).toEqual({ ok: true })
    }
  })

  test('owner slugs reject double or edge hyphens', () => {
    for (const slug of ['a--b', '-ab', 'ab-', 'a--', '--ab']) {
      expect(validateOwnerUrlSlug(slug)).toMatchObject({ ok: false, reason: 'format' })
    }
  })

  test('owner slugs reject out-of-range length', () => {
    expect(validateOwnerUrlSlug('ab')).toMatchObject({ ok: false, reason: 'length' })
    expect(validateOwnerUrlSlug('x'.repeat(49))).toMatchObject({ ok: false, reason: 'length' })
    expect(validateOwnerUrlSlug('')).toMatchObject({ ok: false, reason: 'empty' })
    expect(validateOwnerUrlSlug('   ')).toMatchObject({ ok: false, reason: 'empty' })
  })

  test('owner slug messages carry the server copy', () => {
    for (const slug of ['ab', 'a--b', '']) {
      const result = validateOwnerUrlSlug(slug)
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.message).toContain('lowercase letters, numbers, and single hyphens')
    }
  })

  test('gallery slugs accept the same pattern without a minimum length', () => {
    for (const slug of ['a', 'ab', 'coast', 'mixed-album', 'a-b-c']) {
      expect(validateGalleryUrlSlug(slug)).toEqual({ ok: true })
    }
    for (const slug of ['a--b', '-a', 'a-', 'a b', 'a_b', '']) {
      expect(validateGalleryUrlSlug(slug)).toMatchObject({ ok: false })
    }
    // Uppercase is normalized to lowercase first, exactly like the server.
    expect(validateGalleryUrlSlug('A')).toEqual({ ok: true })
  })

  test('gallery slug messages match the API copy', () => {
    const result = validateGalleryUrlSlug('Not A Valid Slug')
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.message).toBe('Use lowercase letters, numbers, and single hyphens for the gallery URL')
  })

  test('normalizeSlug matches the server trim+lowercase step', () => {
    expect(normalizeSlug('  Mahesh-V ')).toBe('mahesh-v')
    expect(normalizeSlug('COAST')).toBe('coast')
  })
})

describe('tier transitions', () => {
  test('upgrade restores control without destroying anything', () => {
    const impact = tierTransitionImpact('free', 'pro')
    expect(impact).toMatchObject({ from: 'free', to: 'pro', kind: 'upgrade', galleryLimitBefore: 9, galleryLimitAfter: 99, destructive: false })
    expect(impact.note).toContain('every read-only gallery')
  })

  test('downgrade narrows the cap but preserves every public gallery', () => {
    const impact = tierTransitionImpact('pro', 'free')
    expect(impact).toMatchObject({ from: 'pro', to: 'free', kind: 'downgrade', galleryLimitBefore: 99, galleryLimitAfter: 9, destructive: false })
    expect(impact.note).toContain('oldest 9')
    expect(impact.note).toContain('read-only')
    expect(impact.note).toContain('nothing is deleted')
    expect(impact.note).toContain('Camera Roll')
    expect(impact.note).not.toContain('30 days')
  })

  test('same tier is no-change', () => {
    for (const tier of ['free', 'pro'] as const) {
      const impact = tierTransitionImpact(tier, tier)
      expect(impact.kind).toBe('no-change')
      expect(impact.galleryLimitBefore).toBe(galleryLimit(tier))
      expect(impact.galleryLimitBefore).toBe(impact.galleryLimitAfter)
      expect(impact.destructive).toBe(false)
    }
  })
})
