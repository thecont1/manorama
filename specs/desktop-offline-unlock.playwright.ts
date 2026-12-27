import { expect, test, type Page } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import type { LibraryLockMaterial } from '../desktop/lib/library-lock-ipc'
import { snapshotPayload } from '../desktop/lib/offline-ownership'
import { sealSnapshot } from '../desktop/lib/offline-unlock'
import { blockProductionApi, bridgePayload, installBridge } from './desktop-admin-fixture'

const base = process.env.DESKTOP_URL ?? 'http://localhost:5175'
const localOrigin = new URL(base).origin
const encoded = (length: number, value: number) => Buffer.alloc(length, value).toString('base64')

/** A raw legacy-envelope stand-in. The active-gate cases never reach payload
 *  decryption because the native verifier rejects their wrong candidate first;
 *  startup only needs the exact digest pin to prove the file is the current one. */
const snapshotFixture = 'manorama offline snapshot fixture'
const snapshotDigest = 'F8p733Wa52Eh4u/veaQNIeayD5at8w5iZE7COJN8mhc='

const activeMaterial = (overrides: Partial<LibraryLockMaterial> = {}): LibraryLockMaterial => {
  const now = Math.floor(Date.now() / 1000) - 60
  return {
    slot: `account-${'a'.repeat(64)}-${'b'.repeat(64)}`,
    account: 'account',
    backend: 'macos-keychain',
    device: 'device',
    origin: 'https://manorama.xyz',
    state: 'active',
    digest: snapshotDigest,
    fingerprint: encoded(32, 4),
    iat: now,
    highestIat: now,
    exp: now + 3600,
    trustedAt: now,
    observedAt: now,
    failedAttempts: 0,
    nextAttemptAt: 0,
    passwordGeneration: 1,
    snapshotGeneration: 1,
    kdf: {
      alg: 'PBKDF2',
      dkLen: 32,
      hash: 'SHA-256',
      iterations: 600000,
      normalization: 'NFKC',
      salt: encoded(16, 5),
      version: 1,
    },
    ...overrides,
  }
}

const enrolledFiles = {
  'library-prefs.json': JSON.stringify({ version: 2, hidden: [], lockRequired: true }),
  'offline-library.json': snapshotFixture,
}

const watchExternal = async (page: Page) => {
  const external: string[] = []
  await page.route('**/*', route => {
    const url = new URL(route.request().url())
    if (url.origin === localOrigin) return route.continue()
    external.push(url.origin)
    return route.abort()
  })
  return external
}

const openActiveLock = async (page: Page, theme: 'dark' | 'light' = 'dark') => {
  const external = await watchExternal(page)
  await page.addInitScript(installBridge, {
    ...bridgePayload,
    inventory: 'protected' as const,
    lockMaterial: activeMaterial(),
    files: enrolledFiles,
  })
  await page.addInitScript((choice) => {
    try { localStorage.setItem('manorama:theme', choice) } catch { /* the dark default is enough for the fixture */ }
  }, theme)
  await page.goto(base)
  return external
}

const surfaces = [
  {
    name: 'protected inventory without a readable record',
    inventory: 'protected',
    heading: 'Library protection needs repair.',
    firstAction: 'Open full Library online',
  },
  {
    name: 'repair inventory',
    inventory: 'repair',
    heading: 'Library protection needs repair.',
    firstAction: 'Open full Library online',
  },
  {
    name: 'interrupted native update',
    inventory: 'protected',
    lockMaterialError: 'library-lock-pending',
    heading: 'Offline access needs recovery.',
    firstAction: 'Repair offline access',
  },
  {
    name: 'unavailable secure storage',
    inventory: 'unavailable',
    heading: 'Secure storage is unavailable.',
    firstAction: 'Open full Library online',
  },
] as const

for (const surface of surfaces) {
  test(`Library preflight stays local and axe-clean: ${surface.name}`, async ({ page }) => {
    const external = await watchExternal(page)
    await page.addInitScript(installBridge, {
      ...bridgePayload,
      inventory: surface.inventory,
      lockMaterialError: 'lockMaterialError' in surface ? surface.lockMaterialError : undefined,
    })
    await page.goto(base)

    const heading = page.getByRole('heading', { name: surface.heading, exact: true })
    await expect(heading).toBeVisible()
    await expect(heading).toBeFocused()
    expect((await new AxeBuilder({ page }).include('main').analyze()).violations).toEqual([])
    await expect(page.locator('[data-gallery-card], .admin-page, video')).toHaveCount(0)

    await page.keyboard.press('Tab')
    await expect(page.getByRole('button', { name: surface.firstAction, exact: true })).toBeFocused()
    expect(external).toEqual([])
  })
}


const terminalGrantSurfaces = [
  {
    name: 'expired grant',
    material: () => {
      const now = Math.floor(Date.now() / 1000)
      const started = now - 7200
      return activeMaterial({ iat: started, highestIat: started, exp: now - 3600, trustedAt: started, observedAt: now - 3600 })
    },
    copy: 'Offline viewing ended on',
  },
  {
    name: 'revoked grant',
    material: () => activeMaterial({ state: 'revoked' }),
    copy: 'Offline viewing is off for this device',
  },
  {
    name: 'clock rollback',
    material: () => {
      const now = Math.floor(Date.now() / 1000)
      return activeMaterial({ exp: now + 7200, observedAt: now + 3600 })
    },
    copy: 'The clock on this device moved backwards',
  },
] as const

for (const surface of terminalGrantSurfaces) {
  test(`terminal Library grant state stays local and axe-clean: ${surface.name}`, async ({ page }) => {
    const external = await watchExternal(page)
    await page.addInitScript(installBridge, {
      ...bridgePayload,
      inventory: 'protected' as const,
      lockMaterial: surface.material(),
      files: enrolledFiles,
    })
    await page.goto(base)

    const heading = page.getByRole('heading', { name: 'manorama', exact: true })
    await expect(heading).toBeVisible()
    await expect(heading).toBeFocused()
    await expect(page.locator('.library-lock-panel')).toContainText(surface.copy)
    await expect(page.getByLabel('Library password')).toHaveCount(0)
    expect((await new AxeBuilder({ page }).include('main').analyze()).violations).toEqual([])
    await page.keyboard.press('Tab')
    await expect(page.getByRole('button', { name: 'Open full Library online', exact: true })).toBeFocused()
    expect(external).toEqual([])
  })
}

for (const surface of [
  {
    name: 'missing snapshot',
    files: { 'library-prefs.json': JSON.stringify({ version: 2, hidden: [], lockRequired: true }) },
  },
  {
    name: 'changed snapshot',
    files: { ...enrolledFiles, 'offline-library.json': 'bytes another generation wrote' },
  },
] as const) {
  test(`snapshot inconsistency explains the bounded repair without a password gate: ${surface.name}`, async ({ page }) => {
    const external = await watchExternal(page)
    await page.addInitScript(installBridge, {
      ...bridgePayload,
      inventory: 'protected' as const,
      lockMaterial: activeMaterial(),
      files: surface.files,
    })
    await page.goto(base)

    const heading = page.getByRole('heading', { name: 'Offline viewing needs repair.', exact: true })
    await expect(heading).toBeVisible()
    await expect(heading).toBeFocused()
    await expect(page.locator('.library-lock-panel')).toContainText('cannot open the offline gallery list')
    await expect(page.locator('.library-lock-panel')).toContainText('Your online Library is unaffected')
    await expect(page.locator('.library-lock-panel')).toContainText('Rebuild offline Library…')
    await expect(page.getByLabel('Library password')).toHaveCount(0)
    expect((await new AxeBuilder({ page }).include('main').analyze()).violations).toEqual([])
    await page.keyboard.press('Tab')
    await expect(page.getByRole('button', { name: 'Open full Library online', exact: true })).toBeFocused()
    expect(external).toEqual([])
  })
}

for (const theme of ['dark', 'light'] as const) {
  test(`active Library password gate is axe-clean and keyboard-first (${theme})`, async ({ page }) => {
    const external = await openActiveLock(page, theme)
    if (theme === 'light') await expect(page.locator('html')).toHaveClass(/light/)
    else await expect(page.locator('html')).not.toHaveClass(/light/)

    const input = page.getByLabel('Library password')
    const unlock = page.getByRole('button', { name: 'Open Library', exact: true })
    const online = page.getByRole('button', { name: 'Open full Library online', exact: true })
    await expect(page.getByRole('heading', { name: 'manorama', exact: true })).toBeVisible()
    await expect(online).toBeHidden()
    await expect(page.locator('.library-lock-panel')).not.toContainText('Offline Library')
    await expect(input).toBeFocused()
    await expect(input).toHaveAttribute('type', 'password')
    await expect(input).toHaveAttribute('autocomplete', 'current-password')
    await expect(input).toHaveAttribute('required', '')
    await expect(page.locator('[data-gallery-card], .admin-page, video')).toHaveCount(0)
    expect((await new AxeBuilder({ page }).include('main').analyze()).violations).toEqual([])

    await page.keyboard.press('Tab')
    await expect(page.locator('.library-recovery summary')).toBeFocused()
    await page.keyboard.press('Enter')
    await page.keyboard.press('Tab')
    await expect(online).toBeFocused()
    await page.keyboard.press('Shift+Tab')
    await page.keyboard.press('Enter')
    await page.keyboard.press('Shift+Tab')
    await expect(input).toBeFocused()
    await input.fill('wrong library password')
    await expect(unlock).toBeEnabled()
    await page.keyboard.press('Tab')
    await expect(unlock).toBeFocused()
    await page.keyboard.press('Enter')
    const error = page.getByRole('alert')
    await expect(error).toContainText('does not match the Library password')
    await expect(input).toBeFocused()
    await expect(input).toHaveAttribute('aria-describedby', 'library-lock-error')
    expect(external).toEqual([])
  })
}

test('the active Library lock keeps every control reachable at narrow and zoomed sizes', async ({ page }) => {
  await openActiveLock(page)
  await page.getByLabel('Library password').fill('correct library password')
  await page.locator('.library-recovery summary').click()
  await expect(page.locator('.library-recovery button')).toBeVisible()

  for (const size of [
    { width: 360, height: 320 },
    { width: 760, height: 500 },
    { width: 1440, height: 900 },
  ]) {
    await page.setViewportSize(size)
    await expect.poll(() => page.evaluate(() => {
      const panel = document.querySelector('.library-lock-panel')
      if (!(panel instanceof HTMLElement)) return false
      const rect = panel.getBoundingClientRect()
      return rect.left >= -1 && rect.right <= window.innerWidth + 1 && panel.scrollWidth <= panel.clientWidth + 1
    })).toBe(true)

    const geometry = await page.evaluate(() => {
      const shell = document.querySelector('.library-lock-shell')
      const panel = document.querySelector('.library-lock-panel')
      if (!(shell instanceof HTMLElement) || !(panel instanceof HTMLElement)) return null
      const heading = panel.querySelector('h1')
      const buttons = [...panel.querySelectorAll('button')]
      const last = buttons[buttons.length - 1]
      if (!heading || !last) return null
      shell.scrollTop = 0
      const headingTop = heading.getBoundingClientRect().top
      shell.scrollTop = shell.scrollHeight - shell.clientHeight
      const action = last.getBoundingClientRect()
      return {
        headingTop,
        actionTop: action.top,
        actionBottom: action.bottom,
        innerHeight: window.innerHeight,
        shellTop: shell.getBoundingClientRect().top,
        scrollTop: shell.scrollTop,
        scrollHeight: shell.scrollHeight,
        clientHeight: shell.clientHeight,
      }
    })
    expect(geometry).not.toBeNull()
    expect(geometry!.shellTop).toBeGreaterThanOrEqual(28)
    expect(geometry!.headingTop).toBeGreaterThanOrEqual(geometry!.shellTop)
    expect(geometry!.actionTop).toBeGreaterThanOrEqual(geometry!.shellTop)
    expect(geometry!.actionBottom).toBeLessThanOrEqual(geometry!.innerHeight + 1)
    if (geometry!.scrollHeight > geometry!.clientHeight) expect(geometry!.scrollTop).toBeGreaterThan(0)
  }
})

test('Lock Library keeps its place when Sync Library opens the full Library', async ({ page }) => {
  const password = 'correct library password'
  const sealed = await sealSnapshot(password, {
    account: 'account', device: 'device', origin: 'https://manorama.xyz', passwordGeneration: 1, snapshotGeneration: 1,
  }, snapshotPayload([]))
  await blockProductionApi(page)
  let connected = false
  await page.route('https://manorama.xyz/api/account', (route) => connected ? route.fallback() : route.abort('internetdisconnected'))
  await page.addInitScript(installBridge, {
    ...bridgePayload,
    inventory: 'protected' as const,
    lockMaterial: activeMaterial({ digest: sealed.digest, kdf: sealed.spec }),
    lockVerifier: sealed.verifier,
    files: { ...enrolledFiles, 'offline-library.json': sealed.envelope },
    events: {
      status: { configured: true, label: 'Synthetic Camera Roll', isAvailable: true, lastIndexedAt: null, eventCount: 0 },
      clusters: [],
    },
  })
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(base)
  await page.getByLabel('Library password').fill(password)
  await page.keyboard.press('Enter')

  const lock = page.getByRole('button', { name: 'Lock Library', exact: true })
  const sync = page.getByRole('button', { name: 'Sync Library', exact: true })
  await expect(sync).toBeVisible()
  await expect(page.getByRole('button', { name: 'Camera Roll', exact: true })).toBeDisabled()
  await page.evaluate(() => document.fonts.ready)
  const saved = (await lock.boundingBox())!
  expect((await sync.boundingBox())!.x).toBeGreaterThan(saved.x + saved.width)

  connected = true
  await sync.click()
  await expect(page.locator('[data-admin-ready]')).toBeVisible()
  await expect(sync).toHaveCount(0)
  await expect.poll(async () => {
    const full = (await lock.boundingBox())!
    return [full.x - saved.x, full.y - saved.y].map(Math.round)
  }).toEqual([0, 0])
  const vault = await page.locator('.lib-vault-tracker').boundingBox()
  if (vault) expect(vault.y - (saved.y + saved.height)).toBeGreaterThanOrEqual(24)
})
