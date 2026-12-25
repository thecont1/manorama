import { beforeEach, describe, expect, test } from 'bun:test'
import { createManoramaApi } from './api'
import { resetAdSuppressionStore } from './lib/ads-visibility'
import { resetGalleryStore } from './lib/gallery-repository'
import { seedTestUser, sessionCookieFor, TEST_OWNER, TEST_SESSION_SECRET } from './lib/test-fixtures'
import { resetMasterAccountStore } from './lib/master-accounts'
import { resolveManoramaSession } from './lib/session'
import { getUserByAccountId, resetUserStore, setLastSeenLocation } from './lib/user-repository'

const env = {
  HOST_API_JWT_SECRET: TEST_SESSION_SECRET,
  MASTER_ACCOUNT_ID: TEST_OWNER.accountId,
}

beforeEach(async () => {
  resetUserStore()
  resetGalleryStore()
  resetAdSuppressionStore()
  resetMasterAccountStore()
  await seedTestUser()
})

describe('master operations API', () => {
  test('cost to serve is master-only and emits no identifying fields', async () => {
    const api = createManoramaApi()
    const other = await seedTestUser({ accountId: 'acct_cost', displayName: 'Sample Owner', email: 'cost@example.test' })
    const path = '/api/admin/metrics?range=7d'
    expect((await api.request(path, {}, env)).status).toBe(401)
    expect((await api.request(path, { headers: { Cookie: await sessionCookieFor(other.accountId) } }, env)).status).toBe(403)
    const res = await api.request(path, { headers: { Cookie: await sessionCookieFor(TEST_OWNER.accountId) } }, env)
    expect(res.status).toBe(200)
    const { service } = await res.json() as { service: Record<string, unknown> }
    expect(service).toMatchObject({ available: false, free: { accounts: 1, traffic: null } })
    expect(JSON.stringify(service)).not.toMatch(/acct_cost|Sample Owner|cost@example|accountId|ownerSlug|sourceUrl/)
  })

  test('returns account metadata only to the configured master account', async () => {
    const api = createManoramaApi()
    const anonymous = await api.request('/api/admin/overview', {}, env)
    expect(anonymous.status).toBe(401)

    const other = await seedTestUser({ accountId: 'acct_other', displayName: 'Other User', email: 'other@example.test' })
    const forbidden = await api.request('/api/admin/overview', {
      headers: { Cookie: await sessionCookieFor(other.accountId) },
    }, env)
    expect(forbidden.status).toBe(403)

    const allowed = await api.request('/api/admin/overview', {
      headers: { Cookie: await sessionCookieFor(TEST_OWNER.accountId) },
    }, env)
    expect(allowed.status).toBe(200)
    const body = await allowed.json() as { users: { users: { accountId: string; email?: string }[]; total: number } }
    const accountIds = body.users.users.map((user) => user.accountId)
    expect(accountIds[0]).toBe(TEST_OWNER.accountId)
    expect(accountIds).toContain(TEST_OWNER.accountId)
    expect(accountIds).toContain(other.accountId)
    expect(body.users.total).toBe(2)
    expect(JSON.stringify(body)).not.toContain('provider_subject')
  })

  test('keeps masters first, supports multiple masters, and filters by last-seen country', async () => {
    const api = createManoramaApi()
    const other = await seedTestUser({ accountId: 'acct_operator', displayName: 'Operator', email: 'operator@example.test' })
    const india = await seedTestUser({ accountId: 'acct_india', displayName: 'India User', email: 'india@example.test' })
    await setLastSeenLocation(other.accountId, 'DE')
    await setLastSeenLocation(india.accountId, 'IN')
    const headers = { Cookie: await sessionCookieFor(TEST_OWNER.accountId), 'Content-Type': 'application/json' }

    const grant = await api.request(`/api/admin/users/${other.accountId}/master`, {
      method: 'PUT', headers, body: JSON.stringify({ granted: true }),
    }, env)
    expect(grant.status).toBe(200)

    const overview = await api.request('/api/admin/overview', { headers }, env)
    const users = ((await overview.json()) as { users: { users: { accountId: string; isMaster: boolean }[] } }).users.users
    expect(users.slice(0, 2).every((user) => user.isMaster)).toBe(true)

    const filtered = await api.request('/api/admin/overview?country=IN', { headers }, env)
    const filteredUsers = ((await filtered.json()) as { users: { users: { accountId: string; lastSeenCountry?: string; lastSeenAt?: string }[]; total: number } }).users
    expect(filteredUsers.total).toBe(1)
    expect(filteredUsers.users[0]?.accountId).toBe(india.accountId)
    expect(filteredUsers.users[0]?.lastSeenCountry).toBe('IN')
    expect(filteredUsers.users[0]?.lastSeenAt).toBeTruthy()

    const revoke = await api.request(`/api/admin/users/${other.accountId}/master`, {
      method: 'PUT', headers, body: JSON.stringify({ granted: false }),
    }, env)
    expect(revoke.status).toBe(200)
    const selfRevoke = await api.request(`/api/admin/users/${TEST_OWNER.accountId}/master`, {
      method: 'PUT', headers, body: JSON.stringify({ granted: false }),
    }, env)
    expect(selfRevoke.status).toBe(409)
  })

  test('does not turn suppression storage failures into an empty overview', async () => {
    const api = createManoramaApi()
    const row = {
      account_id: TEST_OWNER.accountId,
      owner_slug: 'test-owner',
      display_name: TEST_OWNER.displayName,
      email: TEST_OWNER.email,
      tier: 'free',
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
      gallery_count: 0,
      device_gallery_count: 0,
      identity_count: 0,
    }
    const failingDb = {
      prepare(sql: string) {
        const statement = {
          bind: () => statement,
          first: async () => row,
          all: async () => {
            if (sql.includes('ad_suppressions')) throw new Error('d1 unavailable')
            return { results: [row] }
          },
        }
        return statement
      },
    }
    const response = await api.request('/api/admin/overview', {
      headers: { Cookie: await sessionCookieFor(TEST_OWNER.accountId) },
    }, { ...env, DB: failingDb as never })
    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({ error: 'The operations overview is temporarily unavailable' })
  })

  test('changes plans through the tier endpoint, masters only', async () => {
    const api = createManoramaApi()
    const headers = { Cookie: await sessionCookieFor(TEST_OWNER.accountId), 'Content-Type': 'application/json' }
    const other = await seedTestUser({ accountId: 'acct_plan', displayName: 'Plan User', email: undefined })
    const path = `/api/admin/users/${other.accountId}/tier`

    const anonymous = await api.request(path, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tier: 'pro' }),
    }, env)
    expect(anonymous.status).toBe(401)

    const nonMasterHeaders = { Cookie: await sessionCookieFor(other.accountId), 'Content-Type': 'application/json' }
    const forbidden = await api.request(path, {
      method: 'PUT', headers: nonMasterHeaders, body: JSON.stringify({ tier: 'pro' }),
    }, env)
    expect(forbidden.status).toBe(403)

    for (const body of [null, [], 42, 'pro', {}, { tier: 'visionary' }, { tier: 'master' }, { tier: 1 }]) {
      const malformed = await api.request(path, {
        method: 'PUT', headers, body: JSON.stringify(body),
      }, env)
      expect(malformed.status).toBe(400)
    }

    const missing = await api.request('/api/admin/users/acct_missing/tier', {
      method: 'PUT', headers, body: JSON.stringify({ tier: 'pro' }),
    }, env)
    expect(missing.status).toBe(404)

    const upgraded = await api.request(path, {
      method: 'PUT', headers, body: JSON.stringify({ tier: 'pro' }),
    }, env)
    expect(upgraded.status).toBe(200)
    expect(await upgraded.json()).toEqual({ ok: true, accountId: other.accountId, tier: 'pro' })
    expect((await getUserByAccountId(other.accountId))?.tier).toBe('pro')

    const downgraded = await api.request(path, {
      method: 'PUT', headers, body: JSON.stringify({ tier: 'free' }),
    }, env)
    expect(downgraded.status).toBe(200)
    expect((await getUserByAccountId(other.accountId))?.tier).toBe('free')
  })

  test('requires exact account ID confirmation and never deletes the master account', async () => {
    const api = createManoramaApi()
    const headers = { Cookie: await sessionCookieFor(TEST_OWNER.accountId), 'Content-Type': 'application/json' }
    const other = await seedTestUser({ accountId: 'acct_delete_me', displayName: 'Delete Me', email: undefined })
    const path = `/api/admin/users/${other.accountId}`

    const missingConfirmation = await api.request(path, { method: 'DELETE', headers, body: JSON.stringify({}) }, env)
    expect(missingConfirmation.status).toBe(400)

    for (const body of [null, [], 42, 'acct_delete_me', true, { confirmAccountId: 42 }]) {
      const malformed = await api.request(path, {
        method: 'DELETE',
        headers,
        body: JSON.stringify(body),
      }, env)
      expect(malformed.status).toBe(400)
    }

    const deleted = await api.request(path, { method: 'DELETE', headers, body: JSON.stringify({ confirmAccountId: other.accountId }) }, env)
    expect(deleted.status).toBe(200)
    expect((await api.request('/api/admin/overview', { headers }, env)).text()).resolves.not.toContain(other.accountId)

    const self = await api.request(`/api/admin/users/${TEST_OWNER.accountId}`, {
      method: 'DELETE',
      headers,
      body: JSON.stringify({ confirmAccountId: TEST_OWNER.accountId }),
    }, env)
    expect(self.status).toBe(409)
  })

  test('suspends sign-in without deleting the account and never disables a master', async () => {
    const api = createManoramaApi()
    const headers = { Cookie: await sessionCookieFor(TEST_OWNER.accountId), 'Content-Type': 'application/json' }
    const other = await seedTestUser({ accountId: 'acct_suspend_me', displayName: 'Suspend Me' })
    const otherCookie = await sessionCookieFor(other.accountId)
    const path = `/api/admin/users/${other.accountId}/disabled`

    const anonymous = await api.request(path, { method: 'PUT', body: JSON.stringify({ disabled: true }) }, env)
    expect(anonymous.status).toBe(401)

    const nonMasterHeaders = { Cookie: otherCookie, 'Content-Type': 'application/json' }
    const forbidden = await api.request(path, { method: 'PUT', headers: nonMasterHeaders, body: JSON.stringify({ disabled: true }) }, env)
    expect(forbidden.status).toBe(403)

    for (const body of [null, [], 42, 'true', {}, { disabled: 'yes' }, { disabled: 1 }]) {
      const malformed = await api.request(path, { method: 'PUT', headers, body: JSON.stringify(body) }, env)
      expect(malformed.status).toBe(400)
    }

    const missing = await api.request('/api/admin/users/acct_missing/disabled', {
      method: 'PUT', headers, body: JSON.stringify({ disabled: true }),
    }, env)
    expect(missing.status).toBe(404)

    // Suspending a master would strand everyone: the disabled account loses
    // every session at once, so nobody could switch it back on.
    const master = await api.request(`/api/admin/users/${TEST_OWNER.accountId}/disabled`, {
      method: 'PUT', headers, body: JSON.stringify({ disabled: true }),
    }, env)
    expect(master.status).toBe(409)

    const disabled = await api.request(path, {
      method: 'PUT', headers, body: JSON.stringify({ disabled: true }),
    }, env)
    expect(disabled.status).toBe(200)
    expect(await disabled.json()).toEqual({ ok: true, accountId: other.accountId, disabled: true })
    const suspended = await getUserByAccountId(other.accountId)
    expect(suspended?.disabledAt).toBeTruthy()
    // The account row itself is untouched — tier, name, galleries all stay.
    expect(suspended?.tier).toBe('free')
    expect(suspended?.displayName).toBe('Suspend Me')

    // The suspended member's previously minted session stops resolving at
    // once — the same cookie that worked a moment ago is now anonymous.
    const request = new Request('https://manorama.test/api/account', { headers: { Cookie: otherCookie } })
    expect(await resolveManoramaSession(request, env)).toBeNull()
    const kicked = await api.request('/api/admin/overview', { headers: nonMasterHeaders }, env)
    expect(kicked.status).toBe(401)

    const enabled = await api.request(path, {
      method: 'PUT', headers, body: JSON.stringify({ disabled: false }),
    }, env)
    expect(enabled.status).toBe(200)
    expect(await enabled.json()).toEqual({ ok: true, accountId: other.accountId, disabled: false })
    expect((await getUserByAccountId(other.accountId))?.disabledAt).toBeUndefined()

    // Re-enable must not resurrect sessions minted before the suspension: a
    // token stamped ten seconds ago predates the revocation marker, so it is
    // rejected outright — while a freshly minted cookie resolves as a live
    // (non-master) session, which on this endpoint means 403 rather than 401.
    const staleCookie = await sessionCookieFor(other.accountId, Math.floor(Date.now() / 1000) - 10)
    const resurrected = await api.request('/api/admin/overview', {
      headers: { Cookie: staleCookie, 'Content-Type': 'application/json' },
    }, env)
    expect(resurrected.status).toBe(401)
    const fresh = await api.request('/api/admin/overview', {
      headers: { Cookie: await sessionCookieFor(other.accountId), 'Content-Type': 'application/json' },
    }, env)
    expect(fresh.status).toBe(403)

    // Re-enabling an already-enabled account is a no-op: the revocation
    // marker must not move, or sessions minted since the enable would die.
    const revokedStamp = (await getUserByAccountId(other.accountId))?.sessionsRevokedAt
    expect(revokedStamp).toBeTruthy()
    const repeat = await api.request(path, {
      method: 'PUT', headers, body: JSON.stringify({ disabled: false }),
    }, env)
    expect(repeat.status).toBe(200)
    expect((await getUserByAccountId(other.accountId))?.sessionsRevokedAt).toBe(revokedStamp)
  })
})
