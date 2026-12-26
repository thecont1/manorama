import { expect, test } from '@playwright/test'
import { openVault, unwrapSourceForVault } from '../app/lib/key-vault'
import { blockProductionApi, bridgePayload, installBridge } from './desktop-admin-fixture'

const desktopUrl = process.env.DESKTOP_URL
const PASSPHRASE = 'harbour lights'
const gallery = (n: number) => ({ id: `0123456789abcdef0123456789abcd0${n}`, slug: `sealed-${n}`, folder: `AbCdEf1${n}` })
const HELD = [gallery(1), gallery(2)]
const MISSING = gallery(3)
const keyless = (item: { folder: string }) => `https://mega.nz/folder/${item.folder}`
const keyed = (item: { folder: string }) => `${keyless(item)}#c2VjcmV0LWtleS1mb3ItdGVzdHM`

test.describe('the sync passphrase on the desktop', () => {
  test.skip(!desktopUrl, 'Requires the desktop bundle')
  test.use({ viewport: { width: 1280, height: 900 } })

  test('one entry in Settings shares every key this device holds, as ciphertext', async ({ page }) => {
    const server: { vault: any; keys: Record<string, any>; bodies: string[] } = { vault: null, keys: {}, bodies: [] }
    await blockProductionApi(page)
    await page.route('**/api/**', (route) => {
      const request = route.request()
      const { pathname } = new URL(request.url())
      const put = request.method() === 'PUT'
      if (put) server.bodies.push(request.postData() ?? '')
      const headers = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': '*' }
      const answer = (json: unknown) => route.fulfill({ json, headers })
      if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers })
      if (pathname === '/api/account/key-vault') {
        if (put) {
          if ((server.vault?.updatedAt ?? null) !== request.postDataJSON().expectedUpdatedAt) return route.fulfill({ status: 409, json: { vault: server.vault }, headers })
          server.vault = { ...request.postDataJSON(), updatedAt: `2026-12-26T00:00:0${server.bodies.length}.000Z` }
        }
        return answer({ vault: server.vault })
      }
      const slug = /^\/api\/galleries\/([^/]+)\/key$/.exec(pathname)?.[1]
      if (slug) {
        if (put) server.keys[slug] = { ...request.postDataJSON(), updatedAt: '2026-12-26T00:00:00.000Z' }
        return answer(put ? { ok: true } : { key: server.keys[slug] ?? null })
      }
      if (pathname === '/api/account') return answer({ ownerSlug: 'thecontrarian', tier: 'pro', galleryCount: 3 })
      if (pathname === '/api/galleries') return answer({ galleries: [...HELD, MISSING].map((item) => ({
        id: item.id, slug: item.slug, title: item.slug, caption: '', date: '', imageCount: 0, readOnly: false, manifestVersion: 2,
        sourceUrl: keyless(item), createdAt: null, pinnedAt: null, images: [], lastSourceCheckAt: new Date().toISOString(),
      })) })
      return answer({ galleries: [], devices: [], identities: [] })
    })
    await page.addInitScript(installBridge, bridgePayload)
    await page.addInitScript((keys) => {
      for (const [id, source] of keys) localStorage.setItem(`manorama.gallery-key.v1.${id}`, source!)
    }, HELD.map((item) => [item.id, keyed(item)]))
    await page.goto(desktopUrl!, { waitUntil: 'domcontentloaded' })
    await page.locator('.admin-heading-actions').getByRole('button', { name: 'Settings', exact: true }).click()

    const row = page.locator('.m-actionrow', { hasText: 'Sync passphrase' })
    await row.getByRole('button', { name: 'Turn on…' }).click()
    await page.locator('#m-unlock-passphrase').fill(PASSPHRASE)
    await page.getByRole('button', { name: 'Turn on sync' }).click()
    await expect(page.locator('#m-unlock-gallery-form')).toHaveCount(0)
    await expect(row.locator('.m-actionrow-value')).toHaveText('On')

    // The phone's side of it: the same passphrase opens exactly these keys.
    expect(Object.keys(server.keys).sort()).toEqual(HELD.map((item) => item.slug))
    const { expectedUpdatedAt: _expected, updatedAt: _updated, ...record } = server.vault
    const vaultKey = await openVault(PASSPHRASE, record)
    for (const item of HELD) expect(await unwrapSourceForVault(vaultKey, server.keys[item.slug], item.id)).toBe(keyed(item))
    for (const body of server.bodies) {
      for (const secret of [PASSPHRASE, 'c2VjcmV0LWtleS1mb3ItdGVzdHM', 'mega.nz']) expect(body).not.toContain(secret)
    }

    // A forgotten passphrase: a new one takes its place from the same row.
    const NEW = 'monsoon window'
    await row.getByRole('button', { name: 'Change…' }).click()
    const form = page.locator('#m-unlock-gallery-form')
    await expect(form).toContainText('you set on 26 December 2026 will stop working on every device')
    await expect(form).toContainText('2 of 3 gallery keys')
    await page.locator('#m-unlock-passphrase').fill(NEW)
    if (process.env.KEY_SYNC_SHOTS) await page.screenshot({ path: `${process.env.KEY_SYNC_SHOTS}/desktop-reset.png` })
    await page.getByRole('button', { name: 'Set new passphrase' }).click()
    await expect(form).toHaveCount(0)
    const { expectedUpdatedAt: _e, updatedAt: _u, ...replaced } = server.vault
    await expect(openVault(PASSPHRASE, replaced)).rejects.toThrow()
    const newKey = await openVault(NEW, replaced)
    for (const item of HELD) expect(await unwrapSourceForVault(newKey, server.keys[item.slug], item.id)).toBe(keyed(item))
    expect(server.bodies.join()).not.toContain(NEW)
  })
})
