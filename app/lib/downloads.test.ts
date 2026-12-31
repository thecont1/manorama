import { describe, expect, test } from 'bun:test'
import { detectDownloadPlatform, handleDownloads, isDownloadHost, type DownloadsEnv } from './downloads'

const MANIFEST = {
  version: '0.3.0',
  released: '2026-11-12',
  assets: {
    mac: 'v0.3.0/manorama_0.3.0_aarch64.dmg',
    windows: 'v0.3.0/manorama_0.3.0_x64-setup.exe',
    linux: 'v0.3.0/manorama_0.3.0_amd64.AppImage',
    all: ['v0.3.0/manorama_0.3.0_aarch64.dmg'],
  },
}

const HISTORY = {
  generated: '2026-11-14',
  repo: 'https://github.com/thecont1/manorama',
  releases: [
    {
      version: '0.3.0',
      tag: 'v0.3.0',
      date: '2026-11-12',
      commits: 154,
      highlights: [
        { sha: 'abc1234', subject: 'feat(viewer): add the curtain', url: 'https://github.com/thecont1/manorama/commit/abc1234' },
      ],
    },
    { version: '0.2.5', tag: 'v0.2.5', date: '2026-11-06', commits: 426, highlights: [] },
  ],
}

const fakeObject = (key: string, body: string, contentType = 'application/octet-stream', httpEtag = '"etag"') => ({
  key,
  size: body.length,
  httpEtag,
  body: new Response(body).body!,
  httpMetadata: { contentType },
  writeHttpMetadata(headers: Headers) {
    if (contentType) headers.set('content-type', contentType)
  },
  async json() {
    return JSON.parse(body)
  },
})

const fakeBucket = (objects: Record<string, ReturnType<typeof fakeObject>>) =>
  ({
    get: async (key: string) => objects[key] ?? null,
    head: async (key: string) => objects[key] ?? null,
    list: async ({ prefix = '', delimiter }: { prefix?: string; delimiter?: string } = {}) => {
      const keys = Object.keys(objects).filter((key) => key.startsWith(prefix))
      if (delimiter) {
        const prefixes = new Set<string>()
        const direct: unknown[] = []
        for (const key of keys) {
          const rest = key.slice(prefix.length)
          const cut = rest.indexOf(delimiter)
          if (cut === -1) direct.push(objects[key])
          else prefixes.add(`${prefix}${rest.slice(0, cut + 1)}`)
        }
        return { objects: direct, delimitedPrefixes: [...prefixes], truncated: false }
      }
      return {
        objects: keys.map((key) => ({ ...objects[key], uploaded: new Date('2026-11-14T00:00:00Z') })),
        truncated: false,
      }
    },
  }) as unknown as R2Bucket

const envWith = (objects: Record<string, ReturnType<typeof fakeObject>>): DownloadsEnv => ({
  DOWNLOADS: fakeBucket(objects),
})

const req = (path: string, method = 'GET') =>
  new Request(`https://downloads.manorama.xyz${path}`, { method })

describe('isDownloadHost', () => {
  test('matches only the downloads hostname', () => {
    expect(isDownloadHost('downloads.manorama.xyz')).toBe(true)
    expect(isDownloadHost('manorama.xyz')).toBe(false)
    expect(isDownloadHost('downloads.manorama.xyz.evil.com')).toBe(false)
  })
})

describe('detectDownloadPlatform', () => {
  // The shapes real browsers report for navigator.userAgentData. Chromium on
  // Android is a mobile browser, so mobile=true — the probe must read the
  // platform, not the form factor.
  test('Android Chromium resolves android even though mobile is true', () => {
    expect(detectDownloadPlatform('Mozilla/5.0 (Linux; Android 14; Pixel 8)', { platform: 'Android', mobile: true })).toBe('android')
    expect(detectDownloadPlatform('Mozilla/5.0 (Linux; Android 14; SM-X710)', { platform: 'Android', mobile: false })).toBe('android')
  })

  test('desktop Chromium platforms resolve their own buttons', () => {
    expect(detectDownloadPlatform('', { platform: 'macOS', mobile: false })).toBe('mac')
    expect(detectDownloadPlatform('', { platform: 'Windows', mobile: false })).toBe('windows')
    expect(detectDownloadPlatform('', { platform: 'Linux', mobile: false })).toBe('linux')
  })

  test('an iPad masquerading as macOS still resolves ios', () => {
    // iPadOS in desktop mode claims macOS; mobile=true is the tell. That is
    // the only form-factor override — never a platform override.
    expect(detectDownloadPlatform('', { platform: 'macOS', mobile: true })).toBe('ios')
    expect(detectDownloadPlatform('', { platform: 'iOS', mobile: true })).toBe('ios')
  })

  test('the UA-string fallback covers browsers without userAgentData', () => {
    expect(detectDownloadPlatform('Mozilla/5.0 (Android 14; Mobile; rv:130.0) Gecko/130.0 Firefox/130.0', undefined)).toBe('android')
    expect(detectDownloadPlatform('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15', undefined)).toBe('ios')
    expect(detectDownloadPlatform('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15', null)).toBe('mac')
    expect(detectDownloadPlatform('Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:130.0) Gecko/20100101 Firefox/130.0', null)).toBe('windows')
    expect(detectDownloadPlatform('Mozilla/5.0 (X11; Linux x86_64; rv:130.0) Gecko/20100101 Firefox/130.0', null)).toBe('linux')
    expect(detectDownloadPlatform('Mozilla/5.0 (unknown)', null)).toBeNull()
  })
})

describe('handleDownloads', () => {
  const objects = {
    'latest.json': fakeObject('latest.json', JSON.stringify(MANIFEST), 'application/json'),
    'v0.3.0/manorama_0.3.0_aarch64.dmg': fakeObject(
      'v0.3.0/manorama_0.3.0_aarch64.dmg',
      'dmg-bytes',
      'application/x-apple-diskimage',
    ),
  }
  const env = envWith(objects)

  test('503 without the bucket binding', async () => {
    const res = await handleDownloads(req('/mac'), {})
    expect(res.status).toBe(503)
  })

  test('405 on non-GET/HEAD', async () => {
    const res = await handleDownloads(req('/mac', 'POST'), env)
    expect(res.status).toBe(405)
  })

  test('index page lists the current release', async () => {
    const res = await handleDownloads(req('/'), env)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/html')
    const body = await res.text()
    expect(body).toContain('0.3.0')
    expect(body).toContain('/v0.3.0/manorama_0.3.0_aarch64.dmg?etag=etag')
  })

  test('index page keeps the full release history, newest first', async () => {
    const env = envWith({
      'latest.json': objects['latest.json'],
      'history.json': fakeObject('history.json', JSON.stringify(HISTORY), 'application/json'),
      'v0.3.0/manorama_0.3.0_aarch64.dmg': objects['v0.3.0/manorama_0.3.0_aarch64.dmg'],
      'v0.3.0/manorama_0.3.0_x64-setup.exe': fakeObject('v0.3.0/manorama_0.3.0_x64-setup.exe', 'exe', 'application/octet-stream'),
      'v0.2.5/manorama_0.2.5_aarch64.dmg': fakeObject('v0.2.5/manorama_0.2.5_aarch64.dmg', 'old-dmg', 'application/x-apple-diskimage'),
    })
    const body = await (await handleDownloads(req('/'), env)).text()
    expect(body).toContain('Release history')
    expect(body.indexOf('v0.3.0')).toBeLessThan(body.indexOf('v0.2.5'))
    // File links belong to the latest release only — the older row keeps
    // its notes and version page, never an installer URL.
    expect(body).toContain('/v0.2.5')
    expect(body).not.toContain('manorama_0.2.5_aarch64.dmg')
    expect(body).toContain('latest')
  })

  test('latest release offers installers but never support artifacts', async () => {
    const env = envWith({
      'latest.json': objects['latest.json'],
      'history.json': fakeObject('history.json', JSON.stringify(HISTORY), 'application/json'),
      'v0.3.0/manorama_0.3.0_aarch64.dmg': objects['v0.3.0/manorama_0.3.0_aarch64.dmg'],
      'v0.3.0/manorama_0.3.0_x64-setup.exe': fakeObject('v0.3.0/manorama_0.3.0_x64-setup.exe', 'exe', 'application/octet-stream'),
      'v0.3.0/roll-lab-overture-divisions.mp02.gz': fakeObject('v0.3.0/roll-lab-overture-divisions.mp02.gz', 'derivative', 'application/gzip'),
    })
    const body = await (await handleDownloads(req('/'), env)).text()
    expect(body).toContain('/v0.3.0/manorama_0.3.0_aarch64.dmg?etag=etag')
    expect(body).toContain('/v0.3.0/manorama_0.3.0_x64-setup.exe?etag=etag')
    expect(body).not.toContain('/v0.3.0/roll-lab-overture-divisions.mp02.gz')
    const direct = await handleDownloads(req('/v0.3.0/roll-lab-overture-divisions.mp02.gz'), env)
    expect(direct.status).toBe(200)
    expect(await direct.text()).toBe('derivative')
  })

  test('history notes render commits and highlight links', async () => {
    const env = envWith({
      'latest.json': objects['latest.json'],
      'history.json': fakeObject('history.json', JSON.stringify(HISTORY), 'application/json'),
      'v0.3.0/manorama_0.3.0_aarch64.dmg': objects['v0.3.0/manorama_0.3.0_aarch64.dmg'],
    })
    const body = await (await handleDownloads(req('/'), env)).text()
    expect(body).toContain('154 commits')
    expect(body).toContain('feat(viewer): add the curtain')
    expect(body).toContain('https://github.com/thecont1/manorama/commit/abc1234')
  })

  test('a version page lists notes; file links only survive on the latest release', async () => {
    const env = envWith({
      'latest.json': objects['latest.json'],
      'history.json': fakeObject('history.json', JSON.stringify(HISTORY), 'application/json'),
      'v0.3.0/manorama_0.3.0_aarch64.dmg': objects['v0.3.0/manorama_0.3.0_aarch64.dmg'],
      'v0.2.5/manorama_0.2.5_aarch64.dmg': fakeObject('v0.2.5/manorama_0.2.5_aarch64.dmg', 'old-dmg', 'application/x-apple-diskimage'),
    })
    const res = await handleDownloads(req('/v0.2.5'), env)
    expect(res.status).toBe(200)
    const body = await res.text()
    // A superseded version page keeps its notes but drops file links.
    expect(body).not.toContain('manorama_0.2.5_aarch64.dmg')
    expect(body).toContain('426 commits')
    expect(body).not.toContain('manorama_0.3.0_aarch64.dmg')
    const latest = await (await handleDownloads(req('/v0.3.0'), env)).text()
    expect(latest).toContain('manorama_0.3.0_aarch64.dmg')
    expect((await handleDownloads(req('/v9.9.9'), env)).status).toBe(404)
  })

  test('the page carries the homepage chrome', async () => {
    const res = await handleDownloads(req('/'), env)
    expect(res.headers.get('cache-control')).toBe('no-cache')
    const body = await res.text()
    expect(body).toContain('https://manorama.xyz/manorama-merged-logo.png')
    expect(body).toContain('https://manorama.xyz/privacy')
    expect(body).toContain('data-theme-toggle')
    expect(body).toContain('manorama:theme')
    expect(body).toContain('Start free')
    // Sign-in links point at the dedicated host, never the apex /auth/*.
    expect(body).toContain('https://signin.manorama.xyz/auth/apple')
    expect(body).not.toContain('https://manorama.xyz/auth/')
  })

  test('page assets serve short-cached and manifests stay public', async () => {
    const env = envWith({
      'assets/fonts/Manrope-variable.ttf': fakeObject('assets/fonts/Manrope-variable.ttf', 'font', 'font/ttf'),
      'history.json': fakeObject('history.json', JSON.stringify(HISTORY), 'application/json'),
    })
    const font = await handleDownloads(req('/assets/fonts/Manrope-variable.ttf'), env)
    expect(font.status).toBe(200)
    expect(font.headers.get('cache-control')).toBe('public, max-age=300')
    expect(await font.text()).toBe('font')
    const history = await handleDownloads(req('/history.json'), env)
    expect(history.status).toBe(200)
    expect(history.headers.get('cache-control')).toBe('public, max-age=300')
  })

  test('camera-roll studio assets serve short-cached, nested paths stay refused', async () => {
    const env = envWith({
      'camera-roll/encoder-v1.mlpackage.tar.gz': fakeObject('camera-roll/encoder-v1.mlpackage.tar.gz', 'encoder', 'application/gzip'),
    })
    const encoder = await handleDownloads(req('/camera-roll/encoder-v1.mlpackage.tar.gz'), env)
    expect(encoder.status).toBe(200)
    expect(encoder.headers.get('cache-control')).toBe('public, max-age=300')
    expect(await encoder.text()).toBe('encoder')
    // The allowlist is one flat segment: a nested path is not an asset key.
    const nested = await handleDownloads(req('/camera-roll/nested/encoder.tar.gz'), env)
    expect(nested.status).toBe(404)
    const missing = await handleDownloads(req('/camera-roll/not-there.tar.gz'), env)
    expect(missing.status).toBe(404)
  })

  test('platform shortcuts redirect to content-keyed installer URLs', async () => {
    const redirectEnv = envWith({
      'latest.json': objects['latest.json'],
      'v0.3.0/manorama_0.3.0_aarch64.dmg': objects['v0.3.0/manorama_0.3.0_aarch64.dmg'],
      'v0.3.0/manorama_0.3.0_x64-setup.exe': fakeObject('v0.3.0/manorama_0.3.0_x64-setup.exe', 'exe', 'application/octet-stream'),
      'v0.3.0/manorama_0.3.0_amd64.AppImage': fakeObject('v0.3.0/manorama_0.3.0_amd64.AppImage', 'appimage', 'application/octet-stream'),
    })
    for (const [platform, key] of [
      ['mac', 'v0.3.0/manorama_0.3.0_aarch64.dmg'],
      ['windows', 'v0.3.0/manorama_0.3.0_x64-setup.exe'],
      ['linux', 'v0.3.0/manorama_0.3.0_amd64.AppImage'],
    ] as const) {
      const res = await handleDownloads(req(`/${platform}`), redirectEnv)
      expect(res.status).toBe(302)
      expect(res.headers.get('cache-control')).toBe('no-store')
      expect(res.headers.get('location')).toBe(`https://downloads.manorama.xyz/${key}?etag=etag`)
    }
  })

  test('an overwritten installer earns a fresh object cache key', async () => {
    const overwritten = envWith({
      'latest.json': objects['latest.json'],
      'v0.3.0/manorama_0.3.0_aarch64.dmg': fakeObject(
        'v0.3.0/manorama_0.3.0_aarch64.dmg',
        'replacement',
        'application/x-apple-diskimage',
        '"replacement-hash"',
      ),
    })
    const res = await handleDownloads(req('/mac'), overwritten)
    expect(res.headers.get('location')).toBe('https://downloads.manorama.xyz/v0.3.0/manorama_0.3.0_aarch64.dmg?etag=replacement-hash')
    const direct = await handleDownloads(req('/v0.3.0/manorama_0.3.0_aarch64.dmg?etag=replacement-hash'), overwritten)
    expect(direct.status).toBe(200)
    expect(await direct.text()).toBe('replacement')
  })

  test('a mobile-only manifest renders without desktop assets', async () => {
    // The Android pipeline can publish mobile.android before any desktop
    // release exists — latest.json then has no version/assets at all.
    const mobileOnly = {
      mobile: { android: { version: '1.0', url: 'https://downloads.manorama.xyz/v1.0/manorama_1.0_android.apk' } },
    }
    const mobileEnv = envWith({
      'latest.json': fakeObject('latest.json', JSON.stringify(mobileOnly), 'application/json'),
    })
    const res = await handleDownloads(req('/'), mobileEnv)
    expect(res.status).toBe(200)
    const body = await res.text()
    expect(body).not.toContain('vundefined')
    expect(body).toContain('>Download for Android</a>')
    // The button rides the /android permanlink, not the versioned object
    // key — the link survives the next release and the store transition.
    expect(body).toContain('data-platform="android" href="/android"')
    expect(body).not.toContain('href="https://downloads.manorama.xyz/v1.0/manorama_1.0_android.apk"')
    // The version note is gone — the hero title and release rows already
    // carry it — but the iOS placeholder stays.
    expect(body).not.toContain('Android · v1.0')
    expect(body).toContain('iPhone &amp; iPad — coming soon')
    expect((await handleDownloads(req('/mac'), mobileEnv)).status).toBe(404)
    const android = await handleDownloads(req('/android'), mobileEnv)
    expect(android.status).toBe(302)
    expect(android.headers.get('location')).toBe('https://downloads.manorama.xyz/v1.0/manorama_1.0_android.apk')
  })

  test('download buttons use the stable shortcuts and mark their platform', async () => {
    const body = await (await handleDownloads(req('/'), env)).text()
    // Buttons resolve through the /mac /windows /linux permanlinks, not
    // the versioned object keys — the links survive the next release.
    expect(body).toContain('data-platform="mac" href="/mac"')
    expect(body).toContain('data-platform="windows" href="/windows"')
    expect(body).toContain('data-platform="linux" href="/linux"')
    // No platform is pre-highlighted in the markup — the device script
    // promotes exactly one via .dl-recommended. The served probe is the
    // tested function itself, serialized — never a copy that can drift.
    expect(body).toContain("classList.add('dl-recommended')")
    expect(body).toContain(detectDownloadPlatform.toString())
    expect(body).not.toContain('Shortcuts:')
  })

  test('the footer carries the same legal and info links as the homepage', async () => {
    const body = await (await handleDownloads(req('/'), env)).text()
    for (const href of ['https://manorama.xyz/privacy', 'https://manorama.xyz/about', 'https://manorama.xyz/techspecs', 'https://manorama.xyz/terms']) {
      expect(body).toContain(`href="${href}"`)
    }
  })

  test('the header links Home instead of repeating the downloads menu', async () => {
    const res = await handleDownloads(req('/'), envWith({}))
    const body = await res.text()
    expect(body).toContain('href="https://manorama.xyz/?home=1">Home</a>')
    // Home leads the nav, ahead of the homepage section anchors.
    expect(body.indexOf('>Home</a>')).toBeLessThan(body.indexOf('manorama.xyz/?home=1#unify'))
    expect(body).not.toContain('home-downloads-trigger')
    expect(body).not.toContain('Get the app')
  })

  test('the theme toggle shares its choice through a .manorama.xyz cookie', async () => {
    const res = await handleDownloads(req('/'), envWith({}))
    const body = await res.text()
    expect(body).toContain('manorama-theme=(light|dark)')
    expect(body).toContain('domain=.manorama.xyz')
    // Icon parity with the homepage: dark shows the sun, light the moon.
    expect(body).toContain('html.light .home-theme-moon{display:block}')
    expect(body).toContain('html.light .home-theme-sun{display:none}')
  })

  test('serves versioned objects with immutable caching', async () => {
    const res = await handleDownloads(req('/v0.3.0/manorama_0.3.0_aarch64.dmg'), env)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/x-apple-diskimage')
    expect(res.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
    expect(await res.text()).toBe('dmg-bytes')
  })

  test('latest.json is short-cached', async () => {
    const res = await handleDownloads(req('/latest.json'), env)
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('public, max-age=300')
    expect(await res.json()).toMatchObject({ version: '0.3.0' })
  })

  test('HEAD returns headers without a body', async () => {
    const res = await handleDownloads(req('/v0.3.0/manorama_0.3.0_aarch64.dmg', 'HEAD'), env)
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('')
  })

  test('404s unknown objects and non-versioned keys', async () => {
    expect((await handleDownloads(req('/v9.9.9/missing.dmg'), env)).status).toBe(404)
    expect((await handleDownloads(req('/latest'), env)).status).toBe(404)
    expect((await handleDownloads(req('/../../etc/passwd'), env)).status).toBe(404)
  })
})
