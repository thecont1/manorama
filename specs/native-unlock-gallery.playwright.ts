import { expect, test, type Page } from '@playwright/test'
import { createVault, openVault, unwrapSourceForVault, wrapSourceForVault, type WrappedGalleryKey } from '../app/lib/key-vault'

const origin = process.env.NATIVE_GALLERY_URL
const STAMP = '2026-12-01T00:00:00.000Z'
const PASSPHRASE = 'harbour lights'
const COAST = { id: '0123456789abcdef0123456789abcde1', slug: 'coast', title: 'Coast', folder: 'AbCdEf12' }
const NIGHT = { id: '0123456789abcdef0123456789abcde2', slug: 'night', title: 'Night bus', folder: 'ZyXwVu98' }
const LOOSE = { id: '0123456789abcdef0123456789abcde3', slug: 'loose', title: 'Not synced', folder: 'QwErTy34' }
const keyless = (gallery: { folder: string }) => `https://mega.nz/folder/${gallery.folder}`
const keyed = (gallery: { folder: string }) => `${keyless(gallery)}#c2VjcmV0LWtleS1mb3ItdGVzdHM`

/** The Library with three encrypted galleries this device holds no key for.
 *  Two are synced to the owner's key vault; the server side of it is what a
 *  real one holds: ciphertext and key-derivation parameters. */
async function openLockedLibrary(page: Page) {
  const { vaultKey, record } = await createVault(PASSPHRASE)
  const wrapped: Record<string, WrappedGalleryKey> = {
    coast: await wrapSourceForVault(vaultKey, keyed(COAST), COAST.id),
    night: await wrapSourceForVault(vaultKey, keyed(NIGHT), NIGHT.id),
  }
  const galleries = [COAST, NIGHT, LOOSE].map((gallery) => ({
    id: gallery.id, slug: gallery.slug, title: gallery.title, caption: '', date: '', imageCount: 1, readOnly: false,
    manifestVersion: 2, sourceUrl: keyless(gallery), createdAt: null, pinnedAt: null,
    images: [{
      id: `mega-${gallery.slug}`, ref: 'node-1', filename: 'one.jpg', src: '', width: 4000, height: 3000, alt: '', c2pa: false, placeholder: '',
      media: { kind: 'encrypted', provider: 'mega', sourceKind: 'folder', sourceId: gallery.folder, nodeId: 'node-1' },
      contentVersion: 'a'.repeat(64),
    }],
  }))
  const writes: string[] = []
  const vault = { current: { ...record, updatedAt: STAMP } }
  await page.addInitScript(() => {
    Object.assign(window, { __demoBilling: { tier: 'free', isPro: false } })
    localStorage.setItem('capacitor-storage_manorama.session-token', 'wall-fixture')
    localStorage.setItem('capacitor-storage_manorama.owner-slug', 'fixture')
  })
  await page.route('**/api/**', (route) => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    if (request.method() !== 'GET' && /key(-vault)?$/.test(path)) writes.push(path)
    if (path === '/api/account') return route.fulfill({ json: { ownerSlug: 'fixture', tier: 'free', galleryCount: galleries.length } })
    if (path === '/api/galleries') return route.fulfill({ json: { galleries } })
    if (path === '/api/account/key-vault') {
      if (request.method() === 'PUT') vault.current = { ...request.postDataJSON(), updatedAt: '2026-12-26T00:00:00.000Z' }
      return route.fulfill({ json: { vault: vault.current } })
    }
    const slug = /^\/api\/galleries\/([^/]+)\/key$/.exec(path)?.[1]
    if (slug && request.method() === 'PUT') { wrapped[slug] = request.postDataJSON(); return route.fulfill({ json: { ok: true } }) }
    if (slug) return route.fulfill({ json: { key: wrapped[slug] ? { ...wrapped[slug], updatedAt: STAMP } : null } })
    return route.fulfill({ json: { galleries: [], devices: [], identities: [] } })
  })
  await page.goto(origin!, { waitUntil: 'domcontentloaded' })
  await expect(page.locator('#native-cloud-list [data-needs-key]')).toHaveCount(3)
  const share = async (gallery: typeof LOOSE) => { wrapped[gallery.slug] = await wrapSourceForVault(vaultKey, keyed(gallery), gallery.id) }
  return { writes, share, vault, wrapped }
}

const storedKeys = (page: Page) => page.evaluate(() =>
  Object.keys(localStorage).filter((key) => key.includes('manorama.gallery-key.v1.')).map((key) => key.slice(-1)).sort())
const tile = (page: Page, slug: string) => page.locator(`[data-lib-card="${slug}"] [data-lib-cover]`)

test.describe('unlocking encrypted galleries in the phone app', () => {
  test.skip(!origin, 'Requires the native fixture')
  test.use({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 })

  test('one sync passphrase entry on a locked tile unlocks every synced gallery, in the app', async ({ page, context }) => {
    const { writes } = await openLockedLibrary(page)
    await expect(tile(page, 'coast')).toHaveAttribute('aria-label', 'Unlock Coast')

    await tile(page, 'coast').click()
    const form = page.locator('#m-unlock-gallery-form')
    await expect(form).toHaveAttribute('data-unlock-step', 'passphrase')
    await expect(page.getByRole('heading', { name: 'Unlock “Coast”' })).toBeVisible()
    // The whole sheet stays on the screen, with finger-sized controls.
    // (Polled: the sheet rises into place.)
    await expect.poll(async () => {
      const box = await page.locator('.m-sheet').boundingBox()
      return box ? box.y >= 0 && box.y + box.height <= 844 : false
    }).toBe(true)
    for (const control of ['#m-unlock-passphrase', '.m-password-eye', '.native-unlock-other >> nth=0', '.native-unlock-other >> nth=1', '.m-sheet .m-btn--primary']) {
      expect((await page.locator(control).boundingBox())!.height, control).toBeGreaterThanOrEqual(44)
    }

    await page.locator('#m-unlock-passphrase').fill('harbor lights')
    await page.getByRole('button', { name: 'Unlock', exact: true }).click()
    await expect(page.locator('#m-unlock-problem')).toHaveText('That passphrase did not unlock your galleries.')
    expect(await storedKeys(page)).toEqual([])

    await page.locator('#m-unlock-passphrase').fill(PASSPHRASE)
    await page.getByRole('button', { name: 'Unlock', exact: true }).click()
    await expect(form).toHaveCount(0)
    await expect(page.locator('.admin-toast')).toHaveText(/^2 galleries unlocked on /)

    // Both synced galleries are in this device's custody; the third is not.
    expect(await storedKeys(page)).toEqual(['1', '2'])
    // It never left the app, and nothing but reads reached the key routes.
    expect(context.pages()).toHaveLength(1)
    expect(new URL(page.url()).origin).toBe(new URL(origin!).origin)
    expect(writes).toEqual([])
  })

  test('a gallery that is not synced points to its own device, and moves on when the key arrives', async ({ page }) => {
    const { share } = await openLockedLibrary(page)
    await tile(page, 'loose').click()
    const form = page.locator('#m-unlock-gallery-form')
    await expect(form).toHaveAttribute('data-unlock-step', 'elsewhere')
    await expect(form).toContainText('turn on Sync passphrase')
    // Nothing to submit until there is something to enter.
    await expect(form.locator('input')).toHaveCount(0)
    await expect(page.locator('.m-sheet .m-btn--primary')).toHaveCount(0)

    // The owner turns sync on at the other device; this screen follows.
    await share(LOOSE)
    await expect(form).toHaveAttribute('data-unlock-step', 'passphrase')
    await page.locator('#m-unlock-passphrase').fill(PASSPHRASE)
    await page.getByRole('button', { name: 'Unlock', exact: true }).click()
    await expect(form).toHaveCount(0)
    expect(await storedKeys(page)).toEqual(['1', '2', '3'])
  })

  test('a gallery that is not synced asks for its own link and refuses the wrong one', async ({ page, context }) => {
    await openLockedLibrary(page)
    await tile(page, 'loose').click()
    const form = page.locator('#m-unlock-gallery-form')
    await page.getByRole('button', { name: 'Paste the gallery’s link instead' }).click()
    await expect(form).toHaveAttribute('data-unlock-step', 'link')
    // No passphrase route is offered for a key the vault does not hold.
    await expect(page.locator('.native-unlock-other')).toHaveCount(0)

    await page.locator('#m-unlock-link').fill(keyless(LOOSE))
    await page.getByRole('button', { name: 'Unlock', exact: true }).click()
    await expect(page.locator('#m-unlock-problem')).toHaveText('That is not the full link. It needs the key that follows the # mark.')

    await page.locator('#m-unlock-link').fill(keyed(COAST))
    await page.getByRole('button', { name: 'Unlock', exact: true }).click()
    await expect(page.locator('#m-unlock-problem')).toHaveText('That link opens a different album than this gallery.')
    expect(await storedKeys(page)).toEqual([])

    await page.keyboard.press('Escape')
    await expect(form).toHaveCount(0)
    await expect(page.locator('#native-cloud-list [data-needs-key]')).toHaveCount(3)
    expect(context.pages()).toHaveLength(1)
  })

  test('a forgotten passphrase is replaced from Settings on a phone that holds keys', async ({ page }) => {
    const { vault, wrapped } = await openLockedLibrary(page)
    const form = page.locator('#m-unlock-gallery-form')
    const shot = async (name: string) => {
      if (!process.env.KEY_SYNC_SHOTS) return
      await page.waitForTimeout(500)
      await page.screenshot({ path: `${process.env.KEY_SYNC_SHOTS}/${name}.png` })
    }
    // This phone cannot open the gallery, so it can only say where to go.
    await tile(page, 'coast').click()
    await shot('phone-passphrase')
    await page.getByRole('button', { name: 'Forgot your passphrase?' }).click()
    await expect(form).toHaveAttribute('data-unlock-step', 'forgot')
    await expect(form).toContainText('choose a new one on a device that already opens your encrypted galleries')
    await expect(form.locator('input')).toHaveCount(0)
    await shot('phone-forgot')
    await page.getByRole('button', { name: 'Enter your sync passphrase' }).click()
    await page.locator('#m-unlock-passphrase').fill(PASSPHRASE)
    await page.getByRole('button', { name: 'Unlock', exact: true }).click()
    await expect(form).toHaveCount(0)

    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    await page.locator('.m-actionrow', { hasText: 'Sync passphrase' }).click()
    await expect(form).toHaveAttribute('data-unlock-step', 'reset')
    await expect(form).toContainText('you set on 1 December 2026 will stop working on every device')
    await expect(form).toContainText('2 of 3 gallery keys')
    await page.locator('#m-unlock-passphrase').fill('monsoon window')
    await shot('phone-reset')
    await page.getByRole('button', { name: 'Set new passphrase' }).click()
    await expect(form).toHaveCount(0)
    const key = await openVault('monsoon window', vault.current)
    for (const item of [COAST, NIGHT]) expect(await unwrapSourceForVault(key, wrapped[item.slug]!, item.id)).toBe(keyed(item))
    expect(wrapped.loose).toBeUndefined()
  })
})
