import build from '@hono/vite-build/cloudflare-workers'
import adapter from '@hono/vite-dev-server/node'
import honox from 'honox/vite'
import { execSync } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import { deflateSync } from 'node:zlib'
import type { D1Database } from '@cloudflare/workers-types'
import { defineConfig, type Plugin, type ViteDevServer } from 'vite'
import { applyDevMigrations } from './app/lib/dev-d1.ts'
import { isEncryptedSourceUrl } from './packages/core/encrypted-source.ts'

/** The build's own commit, shown in the Library under the mark. A
 *  non-git build context (a packaged tarball) degrades to 'dev'. */
const buildCommit = (() => {
  try { return execSync('git rev-parse --short HEAD').toString().trim() } catch { return 'dev' }
})()

/** The last-commit ISO timestamp for a published document — the "updated"
 *  stamp /about and /techspecs print. Empty when the build context has no
 *  git history, and the page simply omits the line. */
const docStamp = (file: string) => {
  try { return execSync(`git log -1 --format=%cI -- "${file}"`).toString().trim() } catch { return '' }
}

/** Default manifest item for spawn-seeded galleries: a 1×1 PNG data URI. */
const DEV_SPAWN_IMAGE = {
  id: 'dev-spawn-pixel',
  filename: 'dev-spawn-pixel.png',
  src: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  width: 1,
  height: 1,
  alt: 'dev seed pixel',
  c2pa: false,
  placeholder: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
}

/** Env-var name → seeded slug for live-scanned dev galleries. */
const DEV_SEED_SOURCES: { env: string; slug: string }[] = [
  { env: 'MANORAMA_DEV_SOURCE_ICLOUD', slug: 'mixed-album' },
  { env: 'MANORAMA_DEV_SOURCE_MEGA', slug: 'dev-mega' },
  { env: 'MANORAMA_DEV_SOURCE_DROPBOX', slug: 'dev-dropbox' },
  { env: 'MANORAMA_DEV_SOURCE_GDRIVE', slug: 'dev-gdrive' },
]

/** CRC32 for the PNG synthesizer below — a solid-colour table is enough,
 *  the polynomial is the standard PNG one. */
const PNG_CRC_TABLE = (() => {
  const table: number[] = []
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

const pngCrc32 = (buf: Buffer) => {
  let c = 0xffffffff
  for (const byte of buf) c = PNG_CRC_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

const pngChunk = (type: string, data: Buffer) => {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(pngCrc32(body))
  return Buffer.concat([len, body, crc])
}

/** A solid-colour PNG at the requested dimensions, as a data URI. Fixture
 *  galleries declare the same dimensions they encode, so the honest-pixel
 *  cap, staging geometry and decode gates all behave exactly as they do for
 *  a provider photograph — unlike a 1×1 stand-in, which the cap would
 *  shrink to a point. Colour varies per seed index so neighbouring frames
 *  are visibly distinct slides. */
const solidPngDataUri = (width: number, height: number, rgb: [number, number, number]) => {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // colour type: truecolour RGB
  const row = Buffer.alloc(1 + width * 3)
  for (let x = 0; x < width; x++) {
    row[1 + x * 3] = rgb[0]
    row[2 + x * 3] = rgb[1]
    row[3 + x * 3] = rgb[2]
  }
  const raw = Buffer.concat(Array.from({ length: height }, () => row))
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
  return `data:image/png;base64,${png.toString('base64')}`
}

/** Dimensions for the synthesized fixture album — a landscape/portrait/
 *  square mix at photograph-like sizes, varied so aspect-dependent staging
 *  has honest input. The count matches nothing on purpose: specs read
 *  counts dynamically rather than pinning a number. */
const DEV_FIXTURE_DIMS: [number, number][] = [
  [2000, 1333], [1333, 2000], [1600, 1200], [1200, 1600], [2400, 1350],
  [1350, 2400], [1800, 1200], [1200, 1800], [1500, 1500], [2100, 1400],
  [1400, 2100], [1920, 1280], [1280, 1920], [1680, 1120], [1120, 1680],
  [2000, 1125], [1125, 2000], [1440, 1440], [2200, 1467], [1467, 2200],
  [1600, 1067], [1067, 1600], [2560, 1440], [1440, 2560],
]

/** Manifest entries for a fixture-seeded gallery: real PNG bytes encoded at
 *  their declared dimensions, served as data URIs so no provider, network or
 *  media route is ever involved. Synthesized once per process — resets clone
 *  the pristine copies like any other seeded gallery. */
const devFixtureImages = (): GalleryRecordImages => {
  return DEV_FIXTURE_DIMS.map(([width, height], index) => {
    const hue = (index * 47) % 360
    const rgb: [number, number, number] = [
      80 + ((hue * 3) % 140),
      60 + ((hue * 5) % 120),
      70 + ((hue * 7) % 130),
    ]
    const src = solidPngDataUri(width, height, rgb)
    return {
      id: `fixture-photo-${String(index + 1).padStart(2, '0')}`,
      filename: `fixture-photo-${String(index + 1).padStart(2, '0')}.png`,
      src,
      width,
      height,
      alt: `Fixture photograph ${index + 1}`,
      c2pa: false,
      placeholder: DEV_SPAWN_IMAGE.placeholder,
    }
  }) as unknown as GalleryRecordImages
}

// The fixture gallery entries carry the full GalleryImage shape; typing them
// here keeps the seed honest without importing repository types into the
// vite config's own scope.
type GalleryRecordImages = unknown[]

/**
 * Provides dev-only gallery fixtures and account-tier actions for `bun run dev`.
 *
 * With no D1 binding the user/gallery repositories fall back to in-memory
 * Maps that boot empty, and Dropbox OAuth is the only in-band way to mint
 * a user. This plugin seeds the same module instances used by the dev server's
 * SSR graph and exposes reset, tier, and spawn endpoints for QA.
 *
 * `apply: 'serve'` keeps the plugin and its data out of production builds.
 * It seeds the pro `thecontrarian` owner, an isolated free `retention-qa`
 * owner, and one live-scanned gallery for each configured
 * MANORAMA_DEV_SOURCE_<PROVIDER> value. With no source variables, it seeds
 * only the two owners and no galleries.
 */
const manoramaDevSeed = (): Plugin => {
  type UserRepo = typeof import('./app/lib/user-repository')
  type GalleryRepo = typeof import('./app/lib/gallery-repository')
  type Sources = typeof import('./app/lib/sources')
  type GalleryRecord = Parameters<GalleryRepo['createGallery']>[1]

  let users: UserRepo | null = null
  let galleries: GalleryRepo | null = null
  // MANORAMA_DEV_D1 state: set during configureServer, shared by the seed
  // and the /.dev-seed endpoints so every repo call targets one store.
  let devDb: D1Database | undefined
  let devProxy: { env: { DB: D1Database }; dispose: () => Promise<void> } | undefined
  let devD1Ready: Promise<unknown> | undefined
  const devEnv = () => (devDb ? { DB: devDb } : undefined)
  // Pristine copies of every seeded gallery — resets re-insert clones of
  // these instead of re-scanning the live source (network) or reading the
  // manifest again, so a reset is a same-tick operation a test can afford
  // to run before every case.
  let pristine: { ownerId: string; gallery: GalleryRecord }[] = []
  // Slugs spawned with durable:true survive resets — a mutating spec's
  // gallery cannot be deleted from underneath it by a sibling spec's
  // beforeEach. Reset re-inserts the LIVE rows, mutations included, so the
  // spec's work-in-progress is exactly where it left off.
  const durableSpawns: { accountId: string; slug: string }[] = []

  const applySeed = async () => {
    if (!users || !galleries) throw new Error('dev-seed modules not loaded')
    const preserved: { ownerId: string; gallery: GalleryRecord }[] = []
    for (const { accountId, slug } of durableSpawns) {
      const row = await galleries.getGallery(accountId, slug, devEnv()).catch(() => null)
      if (row) preserved.push({ ownerId: accountId, gallery: structuredClone(row) })
    }
    users.resetUserStore()
    galleries.resetGalleryStore()
    if (devDb) {
      // Reset means the canonical fixture: drop every app row, then reseed.
      for (const table of ['auth_flows', 'auth_identities', 'master_accounts', 'device_galleries', 'ad_suppressions', 'galleries', 'users']) {
        await devDb.prepare(`DELETE FROM ${table}`).run()
      }
    }
    const owner = await users.upsertUser({
      accountId: 'dbid:AAATESTowner1',
      displayName: 'thecontrarian',
      email: 'mahesh@manorama.xyz',
    }, devEnv())
    // Pro: the seeded owner exercises the pro-tier admin surface.
    await users.setUserTier(owner.accountId, 'pro', devEnv())
    // A second free-tier owner (slug `retention-qa`, no galleries) gives
    // the retention/density specs an isolated account whose gallery count
    // never depends on which provider vars happen to be set.
    await users.upsertUser({
      accountId: 'dbid:AAATESTretention',
      displayName: 'Retention QA',
      email: 'retention-qa@manorama.xyz',
    }, devEnv())
    // A second pro account for capacity-filling measurements: a test that
    // spawns to the 99 cap holds the account there for as long as it runs,
    // and any sibling spec spawning into the same account is refused for
    // the duration. Owner1 stays lean so its specs never see the window.
    const bulk = await users.upsertUser({
      accountId: 'dbid:AAATESTbulk',
      displayName: 'Bulk QA',
      email: 'bulk-qa@manorama.xyz',
    }, devEnv())
    await users.setUserTier(bulk.accountId, 'pro', devEnv())
    for (const [index, { ownerId, gallery }] of pristine.entries()) {
      await galleries.createGallery(ownerId, structuredClone(gallery), devEnv())
      // The fixture pretends to an established account: its first three
      // galleries are retained by the quota and carry the pin so they
      // render as strips; any further scans stand as compact cards.
      if (index < 3) await galleries.setGalleryPinned(ownerId, gallery.slug, true, devEnv())
    }
    for (const { ownerId: durableOwner, gallery } of preserved) {
      // GalleryRecord carries the pin as a timestamp — there is no `pinned`
      // boolean, so reading one never re-pinned anything. It matters on the
      // D1 path, whose INSERT has no pinned_at column; memory mode keeps the
      // flag through normalizeRecord either way.
      const pinned = typeof gallery.pinnedAt === 'string' && gallery.pinnedAt.length > 0
      await galleries.createGallery(durableOwner, gallery, devEnv())
      if (pinned) await galleries.setGalleryPinned(durableOwner, gallery.slug, true, devEnv())
    }
    return owner
  }

  const seed = async (server: ViteDevServer) => {
    users = await server.ssrLoadModule('/app/lib/user-repository.ts') as unknown as UserRepo
    galleries = await server.ssrLoadModule('/app/lib/gallery-repository.ts') as unknown as GalleryRepo
    const seededGalleries: { ownerId: string; gallery: GalleryRecord }[] = []
    const ownerId = 'dbid:AAATESTowner1'

    // Live albums are seeded first (older createdAt) so the fixture
    // stays the newest — and therefore the first — admin card. Only the
    // vars that are set get scanned; identical URLs seed once.
    // Fixture-only seeding (MANORAMA_DEV_FIXTURE_SEED): the CI lane and any
    // offline checkout get the same slugs the live vars would seed, filled
    // with synthesized local media instead of provider scans — no network,
    // no credentials, no personal albums. The viewer/glass/privacy specs
    // read counts and geometry dynamically, so as long as dev-dropbox and
    // mixed-album exist with honest photographs (and one video first in
    // mixed-album, mirroring the live seed's reorder) they exercise the
    // same product paths.
    const fixtureSeed = Boolean(process.env.MANORAMA_DEV_FIXTURE_SEED?.trim())
    const sourceSeeds = fixtureSeed
      ? []
      : DEV_SEED_SOURCES
          .map(({ env, slug }) => ({ slug, url: process.env[env]?.trim() }))
          .filter((entry): entry is { slug: string; url: string } => Boolean(entry.url))
    const videoAlias = fixtureSeed ? undefined : process.env.MANORAMA_DEV_VIDEO_URL?.trim()
    if (videoAlias && !sourceSeeds.some((entry) => entry.slug === 'mixed-album')) {
      sourceSeeds.unshift({ slug: 'mixed-album', url: videoAlias })
    }
    const sources = sourceSeeds.length
      ? await server.ssrLoadModule('/app/lib/sources.ts') as unknown as Sources
      : null
    // Encrypted providers (MEGA/Ente/Proton) can no longer be scanned
    // server-side — the Worker dispatcher rejects them. Seed them through
    // the same client scanner a browser would run, so the dev fixture
    // exercises the real path.
    const clientScan = async (url: string) => {
      if (/\/file\//i.test(new URL(url).pathname)) throw new Error('Use a public MEGA folder or collection link')
      const { openEncryptedSource } = await server.ssrLoadModule('/app/lib/encrypted-client.ts') as
        typeof import('./app/lib/encrypted-client')
      const session = await openEncryptedSource(url)
      const listing = await session.listing
      return { sourceUrl: session.sourceUrl, title: listing.title, images: listing.images, ...(listing.truncated ? { truncated: listing.truncated } : {}) }
    }
    const seenUrls = new Set<string>()
    const scans = await Promise.all(sourceSeeds.map(async ({ slug, url }) => {
      if (seenUrls.has(url)) return null
      seenUrls.add(url)
      try {
        const scan = isEncryptedSourceUrl(url) ? await clientScan(url) : await sources!.scanSource(url, process.env)
        return { slug, url, scan }
      } catch (error) {
        console.warn(`[dev-seed] ${slug} scan failed; gallery not seeded:`, error instanceof Error ? error.message : error)
        return null
      }
    }))
    let sourceIndex = 0
    for (const result of scans) {
      if (!result) continue
      const { slug, url, scan } = result
      const firstVideo = scan.images.findIndex((item) => item.type === 'video')
      const images = firstVideo > 0
        ? [scan.images[firstVideo], ...scan.images.filter((_, index) => index !== firstVideo)]
        : scan.images
      seededGalleries.push({
        ownerId,
        gallery: {
          slug,
          title: scan.title,
          caption: '',
          date: '',
          sourceUrl: scan.sourceUrl,
          createdAt: new Date(Date.now() - 60_000 * (sourceIndex + 1)).toISOString(),
          images,
          // A client-scanned gallery is a v2 manifest; version 1 would route it
          // through the legacy server-render gate the refs can never satisfy.
          manifestVersion: isEncryptedSourceUrl(url) ? 2 : 1,
        } as GalleryRecord,
      })
      sourceIndex += 1
      const videos = scan.images.filter((item) => item.type === 'video').length
      console.log(`[dev-seed] live scan: ${scan.images.length} items (${videos} video) → ${slug}`)
    }

    if (fixtureSeed) {
      const photos = devFixtureImages()
      const fixtureVideo = {
        type: 'video',
        id: 'fixture-video',
        filename: 'fixture-video.mp4',
        src: '/.dev-seed/fixture-video.mp4',
        mimeType: 'video/mp4',
        width: 1024,
        height: 768,
        durationSeconds: 3,
        poster: { src: DEV_SPAWN_IMAGE.src, width: 1024, height: 768 },
        alt: 'fixture video',
        c2pa: false,
        placeholder: DEV_SPAWN_IMAGE.placeholder,
      }
      const push = (slug: string, images: unknown[], index: number) => {
        seededGalleries.push({
          ownerId,
          gallery: {
            slug,
            // The titles mirror the live albums the fixtures stand in for —
            // specs that pin the seeded album's title read the same string
            // in either mode.
            title: slug === 'mixed-album' ? 'Foodie’s Bangkok' : 'kashmir',
            caption: '',
            date: '',
            sourceUrl: `dev-seed://fixture/${slug}`,
            createdAt: new Date(Date.now() - 60_000 * (index + 1)).toISOString(),
            images,
          } as GalleryRecord,
        })
      }
      // dev-dropbox is the stills album the viewer, glass and privacy specs
      // navigate by default; mixed-album leads with the video so the
      // GALLERY_VIDEO_SLUG cases exercise the same first-slide paths the
      // live iCloud seed gives them.
      push('dev-dropbox', photos, 0)
      push('mixed-album', [fixtureVideo, ...photos.slice(0, 11)], 1)
    }
    pristine = seededGalleries.map((entry) => structuredClone(entry))
    const owner = await applySeed()
    const slugs = pristine.map(({ gallery }) => gallery.slug).join(', ')
    console.log(slugs
      ? `[dev-seed] owner '${owner.ownerSlug}' seeded: ${slugs}`
      : `[dev-seed] owner '${owner.ownerSlug}' seeded with no galleries — set MANORAMA_DEV_SOURCE_<PROVIDER> in .env.local to seed real albums`)
  }

  // The server accepts connections before the seed finishes (seed() awaits
  // ssrLoadModule). Handlers await this so a reset never races the initial
  // seed and returns a 500 from null repositories.
  let seeded: Promise<void> = Promise.resolve()
  const waitForSeed = () => new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Dev seed is still starting. Retry in a moment.')), 12_000)
    seeded.then(() => { clearTimeout(timer); resolve() }, error => { clearTimeout(timer); reject(error) })
  })

  return {
    name: 'manorama-dev-seed',
    apply: 'serve',
    configureServer(server) {
      // Turns on the local-folder source (app/lib/local-source.ts): quick-add
      // `localhost:5173//Users/…/album`, `file://` and absolute-path pastes in
      // the dashboard, and the /api/local/file media route. The flag lives on
      // the globalThis the SSR graph shares; `apply: 'serve'` means no build
      // can ever see it set.
      ;(globalThis as { __manoramaLocalSources?: boolean }).__manoramaLocalSources = true

      // Opt-in real D1 (MANORAMA_DEV_D1): boot a wrangler platform proxy,
      // apply every migration once, then park the binding where
      // injectDevD1 (app/server.ts) picks it up. Without it auth_identities
      // has no store in dev, so real provider OAuth cannot finish.
      if (process.env.MANORAMA_DEV_D1?.trim()) {
        devD1Ready = (async () => {
          const { getPlatformProxy } = await import('wrangler')
          devProxy = await getPlatformProxy<{ DB: D1Database }>({
            configPath: `${server.config.root}/wrangler.toml`,
            persist: { path: `${server.config.root}/.wrangler/state/v3` },
          })
          const dir = `${server.config.root}/migrations`
          const files = readdirSync(dir)
            .filter((file) => file.endsWith('.sql'))
            .map((file) => ({ name: file, sql: readFileSync(`${dir}/${file}`, 'utf8') }))
          const ran = await applyDevMigrations(devProxy.env.DB, files)
          devDb = devProxy.env.DB
          ;(globalThis as { __manoramaDevD1?: D1Database }).__manoramaDevD1 = devDb
          console.log(ran.length
            ? `[dev-d1] local D1 ready — applied ${ran.join(', ')}`
            : '[dev-d1] local D1 ready — migrations already applied')
        })()
        ;(globalThis as { __manoramaDevD1Ready?: Promise<unknown> }).__manoramaDevD1Ready = devD1Ready
        void devD1Ready.catch((error) => console.warn('[dev-d1] boot failed — in-memory stores stay active:', error))
        server.httpServer?.once('close', () => { void devProxy?.dispose() })
      }

      // Explicit local-account door for a Mac build targeting localhost.
      // It never imitates provider OAuth, never ships, and only mints a
      // purpose-bound handoff the app's in-memory verifier can redeem.
      server.middlewares.use('/.dev-seed/desktop-login', (req, res) => {
        const host = req.headers.host ?? ''
        if (!/^(localhost|127\.0\.0\.1):5173$/.test(host) || req.method !== 'GET') {
          res.statusCode = 403
          res.end('Local development account only')
          return
        }
        const challenge = new URLSearchParams(req.url?.split('?')[1] ?? '').get('code_challenge')
        if (!challenge || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) {
          res.statusCode = 400
          res.end('Start sign-in from the manorama app')
          return
        }
        void waitForSeed().then(async () => {
          const secret = process.env.HOST_API_JWT_SECRET?.trim()
          if (!secret) throw new Error('Development sign-in is not configured')
          const auth = await server.ssrLoadModule('/app/lib/desktop-auth.ts') as unknown as typeof import('./app/lib/desktop-auth')
          const handoff = await auth.createDesktopHandoffToken('dbid:AAATESTowner1', secret, challenge)
          const callback = new URL(auth.DESKTOP_CALLBACK)
          callback.searchParams.set('handoff', handoff)
          res.setHeader('Content-Type', 'text/html; charset=utf-8')
          res.setHeader('Cache-Control', 'no-store')
          res.setHeader('Referrer-Policy', 'no-referrer')
          res.end(`<!doctype html><html lang="en"><meta name="viewport" content="width=device-width"><title>manorama development sign-in</title><style>body{font:18px system-ui;background:#111312;color:#efecdf;max-width:36rem;padding:4rem 2rem;margin:auto}a{color:inherit;display:inline-block;border:1px solid;padding:1rem;text-decoration:none}</style><h1>Local development account</h1><p>This signs into the seeded localhost account, not your cloud-provider account.</p><p>Keep the manorama app open while completing sign-in.</p><a id="return-to-app" href="${callback.href}">Return to manorama</a></html>`)
        }).catch(() => {
          res.statusCode = 503
          res.setHeader('Retry-After', '2')
          res.end('Development sign-in is starting. Please retry shortly.')
        })
      })

      // The fixture clip behind a stable same-origin URL: video sizing specs
      // spawn their own galleries against it instead of depending on a live
      // iCloud share resolving, proxying and transcode-listing in time. The
      // file is the repository's own seam-clip (320×240, 3s); the declared
      // manifest dimensions — not the encoded ones — drive the staging, so
      // the tiny file can stand in for any frame size.
      server.middlewares.use('/.dev-seed/fixture-video.mp4', (_req, res) => {
        try {
          const bytes = readFileSync('native/fixtures/seam-clip.mp4')
          res.statusCode = 200
          res.setHeader('content-type', 'video/mp4')
          res.setHeader('content-length', bytes.length)
          res.setHeader('accept-ranges', 'bytes')
          res.setHeader('cache-control', 'no-store')
          res.end(bytes)
        } catch {
          res.statusCode = 404
          res.end('fixture video missing')
        }
      })

      // Dev sign-in for the seeded accounts — the quick-add interstitial
      // points here for local folders, so a folder path becomes a gallery
      // without a Dropbox round-trip. Mints the same manorama_session
      // cookie OAuth would, then returns to `next`. `?account=` selects a
      // seeded account (dev-seed IDs all carry the AAATEST prefix) so
      // specs can also sign in as the member account — needed to drive
      // member-role surfaces like "Add to Library" end-to-end.
      server.middlewares.use('/.dev-seed/login', (req, res) => {
        waitForSeed()
          .then(async () => {
            const secret = process.env.HOST_API_JWT_SECRET?.trim()
            if (!secret) throw new Error('HOST_API_JWT_SECRET is not set')
            const session = await server.ssrLoadModule('/app/lib/session.ts') as unknown as typeof import('./app/lib/session')
            const query = req.url?.split('?')[1] ?? ''
            const params = new URLSearchParams(query)
            const account = params.get('account') ?? 'dbid:AAATESTowner1'
            if (!account.startsWith('dbid:AAATEST')) {
              res.statusCode = 403
              res.end('Dev sign-in is limited to seeded accounts')
              return
            }
            const token = await session.createSessionToken(account, secret)
            const next = params.get('next')
            // Return to same-origin paths only; a full quick-add URL
            // (location.href) parses to localhost and is accepted.
            let target = '/thecontrarian'
            if (next) {
              try {
                // Relative `next` resolves against this request's origin, and
                // the origin must match exactly — host AND port — so a
                // crafted link can't bounce the dev login at another
                // localhost service.
                const origin = `http://${req.headers.host ?? 'localhost'}`
                const parsed = new URL(next, origin)
                if (parsed.origin === origin) {
                  // Absolute form: a quick-add `next` carries the folder path
                  // verbatim, so its pathname may begin with `//` — a bare
                  // path Location would read as a network-path reference and
                  // send the browser to a foreign host.
                  target = parsed.href
                }
              } catch {
                if (next.startsWith('/') && !next.startsWith('//')) target = next
              }
            }
            res.statusCode = 302
            res.setHeader('Set-Cookie', `manorama_session=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${60 * 60 * 24 * 7}`)
            res.setHeader('Location', target)
            res.end()
          })
          .catch((error) => {
            res.statusCode = 503
            res.setHeader('Retry-After', '2')
            res.end(String(error))
          })
      })

      // Test seam mirroring resetUserStore/resetGalleryStore: the specs
      // mutate the in-memory repos (slug edits, reorders, creates), so each
      // case restores canonical state instead of depending on run order.
      // Resets serialize rather than chain off the seed promise: two
      // concurrent resets would interleave their capture/wipe/restore
      // sequences, and the one whose capture lands inside the other's wipe
      // window reseeds without the durable rows it never got to see.
      let resetQueue: Promise<unknown> = seeded ?? Promise.resolve()
      server.middlewares.use('/.dev-seed/reset', (req, res) => {
        if (req.method !== 'POST') {
          res.statusCode = 405
          res.end()
          return
        }
        const run = resetQueue
          .catch(() => undefined)
          // seeded is assigned in the listening hook, after registration —
          // read it lazily so a reset during boot still waits for the seed.
          .then(() => seeded ?? Promise.resolve())
          .then(() => applySeed())
        resetQueue = run
        run
          .then(() => {
            res.statusCode = 204
            res.end()
          })
          .catch((error) => {
            res.statusCode = 500
            res.end(String(error))
          })
      })

      const readJson = (req: import('node:http').IncomingMessage) => new Promise<Record<string, unknown>>((resolve, reject) => {
        // The spawn handler reads the body only after the reset queue
        // drains — seconds under load — and a client that gives up in the
        // meantime destroys the request. Neither 'data' nor 'end' ever
        // fires for it, an unsettled promise would poison the queue for
        // every later reset and spawn, so destruction rejects outright:
        // at attach time up front, and via 'close' once reading (a client
        // abort is 'close', not necessarily 'error').
        if (req.destroyed) {
          reject(new Error('request destroyed before its body could be read'))
          return
        }
        let data = ''
        req.on('data', (chunk) => { data += chunk })
        req.on('end', () => {
          try { resolve(data ? JSON.parse(data) as Record<string, unknown> : {}) }
          catch (error) { reject(error) }
        })
        req.on('error', reject)
        req.on('close', () => reject(new Error('request closed before its body was read')))
      })
      const sendJson = (res: import('node:http').ServerResponse, status: number, body: unknown) => {
        res.statusCode = status
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify(body))
      }
      const devAction = (handler: (body: Record<string, unknown>) => Promise<unknown>) =>
        (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => {
          if (req.method !== 'POST') {
            res.statusCode = 405
            res.end()
            return
          }
          seeded
            .then(() => readJson(req))
            .then(handler)
            .then((body) => sendJson(res, 200, body))
            .catch((error) => sendJson(res, 500, { error: String(error) }))
        }

      server.middlewares.use('/.dev-seed/tier', devAction(async (body) => {
        if (!users) throw new Error('dev-seed modules not loaded')
        const accountId = typeof body.accountId === 'string' ? body.accountId : 'dbid:AAATESTowner1'
        const tier = body.tier === 'pro' ? 'pro' : 'free'
        const user = await users.setUserTier(accountId, tier, devEnv())
        return { tier: user?.tier ?? null }
      }))
      // Spawns join the reset serialization in both directions. Chaining
      // only behind in-flight resets is not enough: a reset arriving while
      // the spawn is still writing would capture a durable list the row has
      // not joined yet, then wipe the half-registered spawn. Extending the
      // queue with the spawn itself makes either ordering safe — spawn
      // first and the capture sees the row, reset first and the spawn
      // lands after the restore. With qa resetting in beforeEach the lane
      // is inside some reset's capture/wipe window almost continuously, so
      // without this a durable spawn dies mid-test on schedule.
      const spawnGalleries = async (body: Record<string, unknown>) => {
        if (!galleries) throw new Error('dev-seed modules not loaded')
        const accountId = typeof body.accountId === 'string' ? body.accountId : 'dbid:AAATESTowner1'
        const items = Array.isArray(body.galleries) ? body.galleries : []
        const results: Record<string, unknown>[] = []
        for (const item of items) {
          const entry = item as { slug?: unknown; createdAt?: unknown; images?: unknown; pinned?: unknown; encrypted?: unknown }
          if (typeof entry?.slug !== 'string' || !entry.slug) {
            results.push({ ok: false, reason: 'invalid' })
            continue
          }
          // encrypted:true stamps a v2 manifest whose items carry keyless
          // encrypted media refs — the locked path needs no provider call.
          const encrypted = entry.encrypted === true
          const images = encrypted
            ? [{
                ...DEV_SPAWN_IMAGE,
                src: '',
                media: { kind: 'encrypted', provider: 'mega', sourceKind: 'folder', sourceId: `DevSeed-${entry.slug}`, nodeId: 'DevSeedNode' },
              }] as unknown as GalleryRecord['images']
            : (Array.isArray(entry.images) ? entry.images : [DEV_SPAWN_IMAGE]) as GalleryRecord['images']
          const durable = (entry as { durable?: unknown }).durable === true
          const result = await galleries.createGalleryWithinLimit(accountId, {
            slug: entry.slug,
            title: entry.slug,
            caption: '',
            date: '',
            // A shared fixture sourceUrl would trip the duplicate-source
            // rejection when parallel specs each spawn an encrypted gallery.
            sourceUrl: encrypted ? `https://mega.nz/folder/DevSeed-${encodeURIComponent(entry.slug)}` : `dev-seed://spawn/${entry.slug}`,
            createdAt: typeof entry.createdAt === 'string' ? entry.createdAt : new Date().toISOString(),
            images,
            ...(encrypted ? { manifestVersion: 2 } : {}),
          } as GalleryRecord, devEnv())
          if (result.ok && entry.pinned === true) await galleries.setGalleryPinned(accountId, entry.slug, true, devEnv())
          if (result.ok && durable && !durableSpawns.some((d) => d.accountId === accountId && d.slug === entry.slug)) {
            durableSpawns.push({ accountId, slug: entry.slug as string })
          }
          results.push(result.ok
            ? { ok: true, slug: entry.slug, readOnly: result.gallery.readOnly ?? false }
            : { ok: false, slug: entry.slug, reason: result.reason })
        }
        return { results }
      }
      server.middlewares.use('/.dev-seed/spawn', (req, res) => {
        if (req.method !== 'POST') {
          res.statusCode = 405
          res.end()
          return
        }
        const run = resetQueue
          .catch(() => undefined)
          .then(() => seeded ?? Promise.resolve())
          .then(() => readJson(req))
          .then(spawnGalleries)
        resetQueue = run
        run
          .then((body) => sendJson(res, 200, body))
          .catch((error) => sendJson(res, 500, { error: String(error) }))
      })
      server.httpServer?.once('listening', () => {
        // The seed writes through devDb when the flag is on, so it waits
        // for the platform proxy boot; a failed boot falls back to memory.
        seeded = (devD1Ready ?? Promise.resolve()).catch(() => undefined).then(() => seed(server))
        // Observe the rejection without replacing the promise awaited by
        // middleware: failed fixtures must not masquerade as a ready seed.
        void seeded.catch(error => console.warn('[dev-seed] seeding failed:', error))
      })
    },
  }
}

/** Spec files under `app/islands/` are swept into the client bundle by
 *  honox's `import.meta.glob` of every tsx there — the island name filter
 *  only gates hydration, not bundling, so every spec shipped ~1 MB of dead
 *  chunks (happy-dom included). Rolldown's glob accepts no negation or
 *  extglob, so exclusion happens here instead: in the client build only,
 *  test files load as empty modules — the dynamic-import keys stay dead
 *  (SSR never stamps a spec's component name) and none of their imports
 *  reach the graph. Dev and SSR builds are untouched. */
const noTestIslands = (): Plugin => ({
  name: 'manorama-no-test-islands',
  apply: (_config, { command, mode }) => command === 'build' && mode === 'client',
  enforce: 'pre',
  load: (id) => (/\/app\/islands\/[^/]*\.test\.tsx$/.test(id) ? 'export default {}' : null),
})

export default defineConfig(() => ({
  cacheDir: '.work/vite-web-cache',
  define: {
    __MANORAMA_COMMIT__: JSON.stringify(buildCommit),
    __MANORAMA_ABOUT_STAMP__: JSON.stringify(docStamp('README.md')),
    __MANORAMA_TECHSPEC_STAMP__: JSON.stringify(docStamp('TECH-SPEC.md')),
  },
  plugins: [
    manoramaDevSeed(),
    noTestIslands(),
    honox({
      devServer: {
        adapter,
        // Vite must handle source assets itself. When these are passed to
        // Hono, they 404 because there is no matching route.
        // This list mirrors HonoX's defaults.
        exclude: [
          /.*\.css$/,
          /.*\.ts$/,
          /.*\.tsx$/,
          /.*\.mdx?$/,
          /^\/\@.+$/,
          /\?t\=\d+$/,
          /^\/favicon\.ico$/,
          /^\/static\/.+/,
          /^\/node_modules\/.*/,
          /^\/\.vite\/.*/,
          /^\/\.work\/vite-web-cache\/.*/,
          /.*\.svelte$/,
          /.*\.vue$/,
          /.*\.js$/,
          /.*\.jsx$/,
          /.*\.mjs$/,
          /^\/app\/.+\.tsx?/,
        ],
      },
      client: { input: ['/app/client.ts', '/app/quickadd.ts', '/app/styles.css', '/app/styles/canvas.css', '/app/home.css'] },
    }),
    build(),
  ],
  ssr: {
    external: [
      // The OG card compositor loads both lazily inside SSR: jimp's graph
      // has CJS deps and sharp is a native binding — neither can be
      // evaluated by the ESM module runner.
      'jimp',
      'sharp',
    ],
  },
  server: {
    // Hono owns the API CORS boundary. Vite's default CORS middleware
    // intercepts OPTIONS requests first and reflects HTTPS localhost while
    // dropping the capacitor://localhost origin.
    cors: false,
    watch: {
      // HonoX's restartOnAddUnlink calls server.restart() on chokidar
      // add/unlink events — and those events fire for every watched path,
      // i.e. the whole project root, not just app/**. Any file created or
      // deleted here bounces the dev server and wipes the seeded in-memory
      // galleries for the ~40s live rescan. These tool-managed dirs write
      // files on their own schedule, so keep them out of the watch set.
      ignored: [
        '**/.playwright-mcp/**', '**/.wrangler/**', '**/.worktrees/**',
        // Captures and native builds are not web source. Watching their
        // add/unlink events restarts HonoX during the very tests it serves,
        // invalidates the SSR graph, and clears the seeded session store.
        '**/.work/**', '**/demo-captures/**', '**/outputs/**', '**/test-results/**',
        '**/playwright-report/**', '**/src-tauri/target/**', '**/src-tauri/gen/**',
        '**/desktop/dist/**', '**/native/dist/**', '**/dist/**',
        // Native sync and the local tool bridge create files on every run.
        // They are not Hono routes; restarting here invalidates live auth.
        '**/.manus/**', '**/ios/**', '**/android/**', '**/src-tauri/**',
      ],
    },
  },
  build: {
    target: 'es2022',
    sourcemap: true,
  },
}))
