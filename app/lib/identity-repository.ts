import type { D1Database } from '@cloudflare/workers-types'
import {
  getUserByAccountId,
  OWNER_SLUG_MAX,
  OWNER_SLUG_MIN,
  slugifyName,
  type UserRecord,
  type UserRepositoryEnv,
} from './user-repository'
import { randomGalleryName } from './gallery-name'

export type AuthProvider = 'dropbox' | 'google' | 'apple'

export type IdentityInput = {
  provider: AuthProvider
  subject: string
  displayName?: string
  email?: string
}

export type LinkedIdentity = {
  provider: AuthProvider
  subject: string
  accountId: string
  displayName?: string
  email?: string
}

export class IdentityConflictError extends Error {}
export class LastIdentityError extends Error {}
export class IdentityStorageUnavailableError extends Error {}
/** The master suspended the account — sign-in is refused while rows remain. */
export class AccountDisabledError extends Error {}

const PROVIDERS: readonly string[] = ['dropbox', 'google', 'apple']
const SUBJECT_MAX = 1024
const DISPLAY_NAME_MAX = 120

const requireDb = (env?: UserRepositoryEnv): D1Database => {
  if (!env?.DB) throw new IdentityStorageUnavailableError('Identity storage is not available')
  return env.DB
}

const checked = (identity: IdentityInput) => {
  if (!PROVIDERS.includes(identity.provider)) throw new Error('Unsupported identity provider')
  if (typeof identity.subject !== 'string' || !identity.subject.trim() || identity.subject.length > SUBJECT_MAX) {
    throw new Error('Invalid identity subject')
  }
  const displayName = identity.displayName?.trim().slice(0, DISPLAY_NAME_MAX) || undefined
  const email = identity.email?.trim() || undefined
  return { provider: identity.provider, subject: identity.subject, displayName, email }
}

const checkedProvider = (provider: AuthProvider) => {
  if (!PROVIDERS.includes(provider)) throw new Error('Unsupported identity provider')
  return provider
}

const identityAccountId = async (db: D1Database, provider: AuthProvider, subject: string) => {
  const row = await db
    .prepare('SELECT account_id FROM auth_identities WHERE provider = ? AND provider_subject = ?')
    .bind(provider, subject)
    .first<{ account_id: string }>()
  return row?.account_id ?? null
}

const refreshIdentityMetadata = async (
  db: D1Database,
  provider: AuthProvider,
  subject: string,
  input: { displayName?: string; email?: string },
) => {
  await db.prepare(
    `UPDATE auth_identities SET email = COALESCE(?, email), display_name = COALESCE(?, display_name), updated_at = datetime('now')
     WHERE provider = ? AND provider_subject = ?`,
  ).bind(input.email ?? null, input.displayName ?? null, provider, subject).run()
}

/** Onboarding rows outlive the native 404 by minutes, not days — the web
 *  round trip either completes promptly or the name was never owed. */
export const APPLE_ONBOARDING_TTL_MINUTES = 15

/** Stash the verified name Apple sent with the first native consent, keyed
 *  by the subject it belongs to. Only ever written for an identity no
 *  account knows — once the account exists the ordinary metadata refresh
 *  carries the name. Consumption is keyed by the same subject completing a
 *  full provider round trip, so nothing here is forgeable: the row only
 *  ever reaches the person the name describes. */
export const stashAppleOnboarding = async (
  subject: string,
  displayName: string,
  env: UserRepositoryEnv,
): Promise<void> => {
  const db = requireDb(env)
  const validated = checked({ provider: 'apple', subject, displayName })
  if (!validated.displayName) return
  await db.prepare(
    `INSERT INTO apple_onboarding (subject, display_name, expires_at)
     VALUES (?, ?, datetime('now', '+${APPLE_ONBOARDING_TTL_MINUTES} minutes'))
     ON CONFLICT (subject) DO UPDATE SET display_name = excluded.display_name, expires_at = excluded.expires_at`,
  ).bind(validated.subject, validated.displayName).run()
}

/** Read for the interstitial — deliberately NOT a delete. Account creation
 *  can fail after this read, and a row already consumed would lose the name
 *  to a transient fault the user can simply retry past; the delete belongs
 *  to the success path. Expired rows answer absent and are reaped here as
 *  they are the only rows reads can prove dead. */
export const readAppleOnboarding = async (
  subject: string,
  env: UserRepositoryEnv,
): Promise<string | null> => {
  const db = requireDb(env)
  const validated = checked({ provider: 'apple', subject })
  const row = await db.prepare(
    `SELECT display_name, (expires_at > datetime('now')) AS live FROM apple_onboarding WHERE subject = ?`,
  ).bind(validated.subject).first<{ display_name: string; live: number }>()
  if (!row) return null
  if (!row.live) {
    await db.prepare("DELETE FROM apple_onboarding WHERE subject = ? AND expires_at <= datetime('now')")
      .bind(validated.subject).run()
    return null
  }
  return row.display_name
}

/** The success-half of the read: once the account exists the stash can never
 *  serve again — a later sign-in for the subject finds the account and skips
 *  the interstitial entirely. Best-effort at the call site; a missed delete
 *  leaves a row that expires in minutes. */
export const deleteAppleOnboarding = async (
  subject: string,
  env: UserRepositoryEnv,
): Promise<void> => {
  const db = requireDb(env)
  const validated = checked({ provider: 'apple', subject })
  await db.prepare('DELETE FROM apple_onboarding WHERE subject = ?').bind(validated.subject).run()
}

export const findAccountByIdentity = async (
  provider: AuthProvider,
  subject: string,
  env: UserRepositoryEnv,
): Promise<UserRecord | null> => {
  const db = requireDb(env)
  const validated = checked({ provider, subject })
  const accountId = await identityAccountId(db, validated.provider, validated.subject)
  if (!accountId) return null
  return getUserByAccountId(accountId, env)
}

export const upsertIdentitySignIn = async (
  identity: IdentityInput,
  env: UserRepositoryEnv,
): Promise<UserRecord & { created?: boolean }> => {
  const db = requireDb(env)
  const { provider, subject, displayName, email } = checked(identity)
  const existingAccountId = await identityAccountId(db, provider, subject)
  if (existingAccountId) {
    await refreshIdentityMetadata(db, provider, subject, { displayName, email })
    const user = await getUserByAccountId(existingAccountId, env)
    if (user) {
      if (user.disabledAt) throw new AccountDisabledError('This account has been disabled')
      return user
    }
  }
  const initialName = displayName ?? 'Photographer'
  const slugified = slugifyName(initialName).replace(/-+$/, '')
  // Apple withholds the name on every consent after the first, so a missing
  // displayName mints a three-word slug — like a quick-add gallery — rather
  // than pinning the account to an endless run of photographer-N URLs.
  const slugBase = displayName
    ? (slugified.length >= OWNER_SLUG_MIN ? slugified : 'photographer')
    : randomGalleryName()
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const suffix = attempt === 0 ? '' : `-${attempt + 1}`
    const stem = slugBase.slice(0, OWNER_SLUG_MAX - suffix.length).replace(/-+$/, '')
    const ownerSlug = `${stem}${suffix}`
    const accountId = `acct_${crypto.randomUUID()}`
    try {
      const results = await db.batch([
        // The reservation check rides inside the INSERT so a rename or
        // delete that releases this slug cannot slip between a pre-check
        // and the write — a released slug is only ever reusable by the
        // account that released it, and a fresh acct_ has no history.
        db.prepare(
          `INSERT INTO users (account_id, owner_slug, display_name, email)
           SELECT ?, ?, ?, ?
           WHERE NOT EXISTS (SELECT 1 FROM owner_slug_reservations WHERE owner_slug = ?)`,
        ).bind(accountId, ownerSlug, initialName, email ?? null, ownerSlug),
        // Runs only when the user row actually landed — a refused slug
        // must not leave an orphan identity pointing at nothing.
        db.prepare(
          `INSERT INTO auth_identities (provider, provider_subject, account_id, email, display_name)
           SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM users WHERE account_id = ?)`,
        ).bind(provider, subject, accountId, email ?? null, displayName ?? null, accountId),
      ])
      // Zero rows: the slug is reserved by someone else's history.
      if (!results[0].meta.changes) continue
      const created = await getUserByAccountId(accountId, env)
      if (created) return { ...created, created: true }
    } catch (error) {
      if (!String(error).includes('UNIQUE')) throw error
      const winnerAccountId = await identityAccountId(db, provider, subject)
      if (winnerAccountId) {
        await refreshIdentityMetadata(db, provider, subject, { displayName, email })
        const winner = await getUserByAccountId(winnerAccountId, env)
        if (winner) {
          if (winner.disabledAt) throw new AccountDisabledError('This account has been disabled')
          return winner
        }
      }
    }
  }
  throw new Error('Could not allocate an owner slug')
}

export const listIdentities = async (
  accountId: string,
  env: UserRepositoryEnv,
): Promise<LinkedIdentity[]> => {
  const db = requireDb(env)
  const rows = await db.prepare(
    'SELECT provider, provider_subject, email, display_name FROM auth_identities WHERE account_id = ? ORDER BY provider',
  ).bind(accountId).all<{ provider: string; provider_subject: string; email: string | null; display_name: string | null }>()
  return (rows.results ?? []).map((row) => ({
    provider: row.provider as AuthProvider,
    subject: row.provider_subject,
    accountId,
    ...(row.display_name ? { displayName: row.display_name } : {}),
    ...(row.email ? { email: row.email } : {}),
  }))
}

export const linkIdentity = async (
  accountId: string,
  identity: IdentityInput,
  env: UserRepositoryEnv,
): Promise<void> => {
  const db = requireDb(env)
  const { provider, subject, displayName, email } = checked(identity)
  const user = await getUserByAccountId(accountId, env)
  if (!user) throw new Error('Cannot link an identity to an unknown account')
  const boundAccountId = await identityAccountId(db, provider, subject)
  if (boundAccountId) {
    if (boundAccountId !== accountId) throw new IdentityConflictError('That identity is linked to a different account')
    await refreshIdentityMetadata(db, provider, subject, { displayName, email })
    return
  }
  try {
    await db.prepare(
      'INSERT INTO auth_identities (provider, provider_subject, account_id, email, display_name) VALUES (?, ?, ?, ?, ?)',
    ).bind(provider, subject, accountId, email ?? null, displayName ?? null).run()
  } catch (error) {
    if (!String(error).includes('UNIQUE')) throw error
    const racedAccountId = await identityAccountId(db, provider, subject)
    if (racedAccountId) {
      if (racedAccountId !== accountId) throw new IdentityConflictError('That identity is linked to a different account')
      await refreshIdentityMetadata(db, provider, subject, { displayName, email })
      return
    }
    throw new IdentityConflictError('That provider is already linked to this account')
  }
}

export const unlinkIdentity = async (
  accountId: string,
  provider: AuthProvider,
  env: UserRepositoryEnv,
): Promise<boolean> => {
  const db = requireDb(env)
  const checkedProviderName = checkedProvider(provider)
  const result = await db.prepare(
    `DELETE FROM auth_identities
     WHERE account_id = ? AND provider = ?
       AND (SELECT COUNT(*) FROM auth_identities WHERE account_id = ?) > 1`,
  ).bind(accountId, checkedProviderName, accountId).run()
  if ((result.meta.changes ?? 0) > 0) return true
  const stillBound = await db
    .prepare('SELECT 1 AS present FROM auth_identities WHERE account_id = ? AND provider = ?')
    .bind(accountId, checkedProviderName)
    .first()
  if (stillBound) throw new LastIdentityError('The last sign-in method cannot be removed')
  return false
}
