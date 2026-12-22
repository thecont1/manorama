import { expect, test } from 'bun:test'
import { sealSnapshot, openSnapshot, clockGuard, migrateLegacy, attemptQueue } from './offline-unlock'
import { hashPassword } from './library-prefs'
import { eligible } from './offline-library'

const binding = { account: 'owner', device: 'device', origin: 'https://manorama.xyz', passwordGeneration: 1, snapshotGeneration: 1 }
const password = 'Ａ' + 'é'.repeat(400)

test('NFKC, long paste, fresh salt/nonce and authenticated, identity-bound snapshots', async () => {
  const data = 'private synthetic title'
  const sealed = await sealSnapshot(password, binding, data)
  const refresh = await sealSnapshot(password, binding, data, sealed.spec)
  expect(refresh.verifier).toBe(sealed.verifier)
  expect(refresh.envelope).not.toBe(sealed.envelope)
  expect(sealed.envelope).not.toContain(data)
  expect(sealed.envelope).not.toContain(sealed.verifier)
  expect(await openSnapshot(password.normalize('NFKC'), binding, sealed)).toBe(data)
  const rotated = await sealSnapshot(password, binding, data)
  expect(rotated.spec.salt).not.toBe(sealed.spec.salt)
  expect(rotated.verifier).not.toBe(sealed.verifier)
  await expect(sealSnapshot('😀'.repeat(3), binding, data)).rejects.toThrow()
  await expect(openSnapshot(password, binding, { ...sealed, envelope: sealed.envelope + ' ' })).rejects.toThrow('repair')
  await expect(openSnapshot(password, binding, { ...sealed, spec: { ...sealed.spec, iterations: 1 as 600000 } })).rejects.toThrow('policy')
  await expect(openSnapshot(password + 'x', binding, sealed)).rejects.toThrow('Incorrect')
  for (const change of [{ account: 'other' }, { device: 'other' }, { origin: 'https://other.invalid' },
    { passwordGeneration: 2 }, { snapshotGeneration: 2 }]) {
    await expect(openSnapshot(password, { ...binding, ...change }, sealed)).rejects.toThrow()
  }
}, 20000)

test('interrupted upgrade never activates both verifiers, even if the old file survives', async () => {
  const before = JSON.stringify({ version: 1, extra: 42, hiddenPassword: { salt: 'ab', hash: await hashPassword('short', 'ab') } })
  for (const stop of ['begin', 'password', 'envelope', 'readback', 'prefs', 'activate', 'success']) {
    let prefs = before
    let pending = false
    let active = false
    let staged = ''
    let digest = ''
    const fail = (point: string) => { if (stop === point) throw Error('interrupted') }
    const store: Parameters<typeof migrateLegacy>[0] = {
      readPrefs: async () => prefs,
      begin: async () => { pending = true; fail('begin') },
      stagePassword: async (_, value) => { digest = value.digest; fail('password') },
      stageEnvelope: async envelope => { staged = envelope; fail('envelope') },
      verifyStaged: async (_, expected) => digest === expected,
      readEnvelope: async () => stop === 'readback' ? '' : staged,
      replacePrefs: async (expected, text) => { expect(expected).toBe(prefs); prefs = text; fail('prefs') },
      activate: async () => {
        expect(JSON.parse(prefs)).toEqual({ version: 2, lockRequired: true, hidden: [], extra: 42 })
        fail('activate')
        active = true
        pending = false
      },
    }
    await expect(migrateLegacy(store, '', password, binding, '[]')).rejects.toThrow()
    await expect(migrateLegacy(store, 'short', 'abc', binding, '[]')).rejects.toThrow()
    expect(pending).toBe(false)
    const work = migrateLegacy(store, 'short', password, binding, '[]')
    if (stop === 'success') await work
    else await expect(work).rejects.toThrow()
    expect(active).toBe(stop === 'success')
    expect(pending).toBe(!active)
    expect(prefs).not.toContain('verifier')
  }
}, 20000)

test('one queue serializes Hidden and Library attempts and rereads after restart', async () => {
  let time = 100
  let revision = 0
  let failedAttempts = 0
  let nextAttemptAt = 0
  const store = {
    read: async () => ({ revision: String(revision), failedAttempts, nextAttemptAt }),
    finish: async (expected: string, success: boolean, now: number) => {
      expect(expected).toBe(String(revision++))
      failedAttempts = success ? 0 : failedAttempts + 1
      nextAttemptAt = success ? 0 : now + Math.min(2 ** failedAttempts, 60)
    },
  }
  const attempt = attemptQueue(store, () => time)
  let runs = 0
  const wrong = async () => { runs++; return false }
  const results = await Promise.allSettled([attempt(wrong), attempt(wrong)])
  expect(results.map(r => r.status)).toEqual(['fulfilled', 'rejected'])
  expect(runs).toBe(1)
  const restart = attemptQueue(store, () => time)
  await expect(restart(wrong)).rejects.toThrow('later')
  for (const delay of [2, 4, 8, 16, 32, 60, 60]) {
    expect(nextAttemptAt - time).toBe(delay)
    time = nextAttemptAt
    await restart(wrong)
  }
  time = nextAttemptAt
  expect(await restart(async () => true)).toBe(true)
  expect(nextAttemptAt).toBe(0)
  const failed = attemptQueue({ ...store, finish: async () => {} }, () => time)
  await expect(failed(async () => true)).rejects.toThrow('unavailable')
})

test('thirty-day expiry, issuance high-water and wall rollback during a process', () => {
  let now = 100000
  let elapsed = 0
  const check = clockGuard(() => now, () => elapsed)
  const grant = { iat: 90, highestIat: 90, trustedAt: 95, observedAt: 100, exp: 110 }
  expect(check(grant)).toBe(true)
  expect(check({ ...grant, highestIat: 91 })).toBe(false)
  expect(check({ ...grant, observedAt: 101 })).toBe(false)
  expect(check({ ...grant, exp: 604_890 })).toBe(true)
  expect(check({ ...grant, exp: 604_891 })).toBe(false)
  expect(check({ ...grant, exp: 2_592_095 })).toBe(true)
  expect(check({ ...grant, exp: 2_592_094 })).toBe(false)
  expect(check({ ...grant, exp: 2_592_096 })).toBe(false)
  elapsed = 3000
  expect(check(grant)).toBe(false)
  now = 109999
  expect(check(grant)).toBe(true)
  now++
  expect(check(grant)).toBe(false)
})

test('eligibility excludes missing or ambiguous custody, not renamed slugs', () => {
  const row = { account: 'owner', id: 'stable', kind: 'cloud' as const, sourceDigest: 'a'.repeat(64), hidden: false, slug: 'old' }
  const current = { ...row, slug: 'new', confirmed: true, complete: true }
  expect(eligible('owner', [row], [current])).toEqual([row])
  expect(eligible('owner', [row], [current, current])).toEqual([])
  for (const change of [{ id: '' }, { account: 'other' }, { hidden: true }, { complete: false },
    { sourceDigest: 'b'.repeat(64) }, { id: 'reused', slug: 'old' }, { confirmed: false }]) {
    expect(eligible('owner', [row], [{ ...current, ...change }])).toEqual([])
  }
})
