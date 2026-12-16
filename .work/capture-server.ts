/**
 * State-driven capture harness for the native screenshot matrix.
 *
 * Serves the real `native/dist` bundle and injects a driver that puts the
 * viewer into one state per launch. The state is chosen by the calling script
 * over HTTP (`GET /state/<n>`) before each `simctl launch`, so captures are
 * deterministic rather than timing-dependent — no burst-and-guess.
 *
 * The app under capture is the shipped bundle: this server only decides which
 * URL the webview loads and which synthetic clicks the page then dispatches, so
 * the pixels are the product's own UI in the app's own webview.
 *
 *   0  gallery opens, curtain up        -> 02 gallery curtain
 *   1  curtain dismissed                -> 03 first image with controls
 *   2  controls button clicked          -> 04 controls popover
 *   3  signed-in account surface        -> 05 account admin
 *   4  real GlobalView island with local-original fixture -> 06 photo picker
 *   5  the preview take, 14.5s cut      -> the App Store preview clip
 *   6  the preview take, 16s ASC cut    -> the submission cut
 *
 * States 5 and 6 are the one continuous take the App Store preview is cut from.
 * They wait at `GET /__capture/run` until the recorder is rolling, then drive
 * the shot list off a single clock; see CHOREO below.
 *
 * State 3 is the odd one out: it is the owner's own surface, behind a session
 * the simulator cannot obtain, and the Worker will not hand a gallery list to
 * anyone else. So the two session-gated answers (`/api/galleries` and
 * `/api/device-galleries`) and the SecureStorage session are seeded here, and
 * everything else the screen shows is answered live by manorama.xyz — the
 * visibility switch, its day and region, and the thumbnails themselves. The
 * seeded list is built from the owner's own public gallery rather than invented,
 * so the photograph, the title and the caption in the capture are real.
 *
 * The driver reports what it reached back over `POST /__capture/report`, and
 * `GET /__capture/report` hands that to the calling script, which waits for it
 * instead of sleeping.
 *
 * Requires `server.url` to point here for the duration of a harness build; see
 * scripts/capture-screens.sh, which owns that toggle and restores it.
 */
import { fileURLToPath } from 'node:url'
import { probeImageDimensions } from '../packages/core/image-dims'

// fileURLToPath, not URL.pathname: pathname keeps percent-escapes, so a
// checkout under a directory with a space resolved to a path that does not exist.
const ROOT = fileURLToPath(new URL('../native/dist/', import.meta.url))
const PORT = Number(process.env.CAPTURE_PORT ?? 4181)
const CAPTURE_CANVAS = process.env.CAPTURE_BACKGROUND === 'dark' || process.env.CAPTURE_BACKGROUND === 'light'
  ? process.env.CAPTURE_BACKGROUND : 'none'

/** The public gallery by default; evidence runs may supply a local manifest. */
const MANIFEST_SOURCE = process.env.CAPTURE_MANIFEST ?? 'https://manorama.xyz/api/gallery/thecontrarian/italy'
const PHOTO_DIR = process.env.CAPTURE_PHOTO_DIR ?? '/Users/home/Library/CloudStorage/Dropbox/italy'
const FIRST_CAPTURE_PATH = '/__capture/first-original.jpg'
// Simulators share the host's loopback, so localhost reaches the harness from
// inside the app; a physical device's localhost is the phone itself, so the
// device capture scripts pass the Mac's LAN address in explicitly.
const FIRST_CAPTURE_BASE = `http://${process.env.CAPTURE_BASE_HOST ?? 'localhost'}:${PORT}`
// NativeManifest rewrites relative paths against apiBase (manorama.xyz), not the
// WebView's origin. Keep this absolute so it stays on the local harness.
const FIRST_CAPTURE_URL = `${FIRST_CAPTURE_BASE}${FIRST_CAPTURE_PATH}`
const OWNER_SLUG = process.env.CAPTURE_OWNER_SLUG ?? 'thecontrarian'
const OWNER_NAME = process.env.CAPTURE_OWNER_NAME ?? 'Mahesh Shantaram'
/** The label the owner's own phone registered with the account. The capture
 *  scripts override it per platform (Android device labels differ). */
const DEVICE_LABEL = process.env.CAPTURE_DEVICE_LABEL ?? 'iPhone 17 Pro Max'

type Json = Record<string, unknown>

let state = 0
let requestTier: 'free' | 'pro' | null = null
let generation = 0
let report: Json | null = null
let fixture: { gallery: Json; galleries: Json; deviceGalleries: Json } | null = null
/** Held open by the preview choreography until the recorder is rolling. */
let runGate: Promise<void> | null = null
let openRun: (() => void) | null = null

/** The same `variants[0].src ?? src` the row renders, made absolute — the
 *  manifest answers with proxy paths, and the webview has to be able to fetch
 *  them from the production origin. */
const absolute = (src: string) => src.startsWith('/__capture/')
  ? `${FIRST_CAPTURE_BASE}${src}`
  : src.startsWith('/') ? `https://manorama.xyz${src}` : src

/** True pixel dimensions of the owner's local originals, keyed by filename.
 *  The public manifest advertises 256x171 — the thumbnail variant, not the
 *  master — so a manifest that serves the real bytes has to declare the real
 *  width and height, or the viewer heals each frame the moment it decodes and
 *  the strip reflows mid-scroll. Written by scripts/capture-preview.sh; absent
 *  until that runs, in which case the public manifest is left alone. */
const DIMS_PATH = '/tmp/mano-photo-dims.json'
const photoDims = async (): Promise<Record<string, [number, number]>> => {
  const file = Bun.file(DIMS_PATH)
  if (!(await file.exists())) return {}
  try {
    return JSON.parse(await file.text()) as Record<string, [number, number]>
  } catch {
    return {}
  }
}

/** State 5's gallery: the owner's own manifest with every photograph served
 *  from the local original through the harness origin. Byte-identical to what
 *  the provider returns — no resize, no re-encode, no metadata edit — so the
 *  scroll in the preview shows the real photographs instead of a decode race
 *  against the network. Order and declared dimensions are preserved. */
const localGallery = async () => {
  const gallery = fixture?.gallery
  if (!gallery) return null
  const dims = await photoDims()
  const manifest = gallery.manifest as Json
  const images = (manifest.images as Json[]).map((image) => {
    const filename = image.filename as string
    const [w, h] = dims[filename] ?? [image.width as number, image.height as number]
    return {
      ...image,
      src: `${FIRST_CAPTURE_BASE}/__capture/photo/${encodeURIComponent(filename)}`,
      width: w,
      height: h,
      variants: [],
    }
  })
  return { ...gallery, manifest: { ...manifest, images } }
}

const buildFixture = async () => {
  const body = MANIFEST_SOURCE.startsWith('file://')
    ? await Bun.file(new URL(MANIFEST_SOURCE)).json() as Json
    : await (async () => {
        const response = await fetch(MANIFEST_SOURCE, { signal: AbortSignal.timeout(30000) })
        if (!response.ok) throw new Error(`fixture source answered ${response.status}`)
        return await response.json() as Json
      })()
  const manifest = body.manifest as Json
  if (!Array.isArray(manifest?.images) || !manifest.images.length || !body.settings) {
    throw new Error('Capture fixture requires a gallery, settings and at least one photograph')
  }
  const images = (manifest.images as Json[]).map((image) => ({
    id: image.id,
    ref: image.ref ?? image.id,
    filename: image.filename,
    src: absolute(image.src as string),
    width: image.width,
    height: image.height,
    alt: image.alt,
    placeholder: image.placeholder,
    variants: ((image.variants ?? []) as Json[]).map((variant) => ({ ...variant, src: absolute(variant.src as string) })),
  }))
  const title = manifest.title as string
  const caption = manifest.caption as string
  fixture = {
    gallery: body,
    galleries: {
      galleries: [{
        slug: manifest.slug,
        title,
        caption,
        date: manifest.date ?? '',
        imageCount: images.length,
        sourceUrl: null,
        createdAt: null,
        readOnly: false,
        images,
      }],
    },
    deviceGalleries: {
      galleries: [{
        id: '3f1c2a58-0f7b-4a2e-9a1d-6c5e8b7d4f20',
        title,
        sourceKind: 'folder',
        itemCount: images.length,
        deviceId: 'b7d1e4c6-2a35-4f8b-8e19-0d3c6a5b9e71',
        deviceLabel: DEVICE_LABEL,
        updatedAt: '2026-09-30T00:00:00Z',
      }],
    },
  }
  // Provider placeholders may exist without readable bytes. Resolve metadata
  // from the same local-or-provider original path that serves the image.
  const sourceImages = manifest.images as Json[]
  // Reading every original on every boot is the slowest part of a capture run
  // and the reason one throttled provider file could stall the whole matrix.
  // Once a photograph's true size is known it is remembered, so only a
  // genuinely new manifest pays for the fetch.
  const cachedDims: Record<string, { width: number; height: number }> = await BunnyDims.read()
  const resolved: Json[] = new Array(sourceImages.length)
  const unresolved: string[] = []
  let cursor = 0
  // Two at a time rather than three: the provider proxy throttles bursts, and a
  // throttled original used to arrive after its own timeout.
  await Promise.all(Array.from({ length: 2 }, async () => {
    while (cursor < sourceImages.length) {
      const index = cursor++
      const image = sourceImages[index]
      const known = cachedDims[image.filename as string]
      if (known) {
        resolved[index] = { ...image, ...known, variants: [] }
        continue
      }
      try {
        const bytes = await originalBytes(image)
        const dimensions = probeImageDimensions(bytes)
        if (!dimensions) throw new Error('dimensions unavailable')
        resolved[index] = { ...image, ...dimensions, variants: [] }
      } catch {
        // One unreachable provider original must not take the whole fixture
        // down. The deployed manifest already declares the photograph's size,
        // and the harness reads the bytes through /__capture/photo, which
        // retries on its own.
        unresolved.push(image.filename as string)
        resolved[index] = { ...image, variants: [] }
      }
    }
  }))
  await BunnyDims.write(
    resolved.reduce<Record<string, { width: number; height: number }>>((all, image) => {
      const width = image?.width as number | undefined
      const height = image?.height as number | undefined
      if (typeof width === 'number' && typeof height === 'number') {
        all[image?.filename as string] = { width, height }
      }
      return all
    }, {}),
  )
  if (unresolved.length) {
    console.warn(`capture fixture: ${unresolved.length} original(s) kept their declared dimensions: ${unresolved.join(', ')}`)
  }
  fixture.gallery = { ...body, manifest: { ...manifest, images: resolved } }
  const summaries = fixture.galleries.galleries as Json[]
  summaries[0].images = resolved.map((image) => ({
    ...image, src: `${FIRST_CAPTURE_BASE}/__capture/photo/${encodeURIComponent(image.filename as string)}`,
  }))
  // Verification hook, never part of the matrix evidence: CAPTURE_DENSE_LIBRARY=N
  // clones the fixture gallery N times, rotating which photograph leads each
  // copy, so the phone masonry can be reviewed at realistic density — varied
  // aspects, varied heights — instead of the single-gallery default.
  const dense = Number(process.env.CAPTURE_DENSE_LIBRARY ?? 0)
  if (dense > 0 && resolved.length > 1) {
    const base = summaries[0] as Json
    for (let copy = 1; copy <= dense; copy++) {
      const rotated = [...resolved.slice(copy % resolved.length), ...resolved.slice(0, copy % resolved.length)]
      summaries.push({
        ...base,
        slug: `dense-${copy}`,
        title: `dense probe ${copy}`,
        caption: copy % 3 === 0 ? 'A caption long enough to wrap under a narrow tile in the phone masonry' : '',
        images: rotated.map((image) => ({
          ...image, src: `${FIRST_CAPTURE_BASE}/__capture/photo/${encodeURIComponent(image.filename as string)}`,
        })),
      })
    }
  }
  // Verification hook, never part of the matrix evidence: CAPTURE_DEAD_COVER=1
  // adds a gallery whose every cover URL refuses the connection, so the
  // library's no-bytes tile treatment can be reviewed on a real render
  // instead of a mocked DOM.
  if (process.env.CAPTURE_DEAD_COVER === '1') {
    summaries.push({
      slug: 'dead-cover-probe',
      title: 'dead-cover-probe',
      caption: 'A gallery whose cover can never paint',
      date: '',
      imageCount: 1,
      sourceUrl: null,
      createdAt: null,
      readOnly: false,
      images: [{
        id: 'dead-1',
        ref: 'dead-1',
        filename: 'dead-1.jpg',
        src: 'http://127.0.0.1:1/never-loads.jpg',
        width: 1200,
        height: 800,
        alt: '',
        variants: [],
      }],
    })
  }
  return fixture
}

const DIM_CACHE = '/tmp/manorama-capture-dims.json'
/** The cache is only valid for the fixture pair that produced it: a different
 *  manifest or photo directory can reuse a filename for a different photograph,
 *  and keyed-by-filename-alone would hand its dimensions to the wrong image. */
const DIM_SCOPE = `${MANIFEST_SOURCE}|${PHOTO_DIR}`

type DimEntry = { width: number; height: number }

/** Photograph sizes the fixture has already resolved, kept between runs. */
const BunnyDims = {
  async read(): Promise<Record<string, DimEntry>> {
    try {
      const stored = await Bun.file(DIM_CACHE).json() as Record<string, Record<string, DimEntry> | string>
      const scoped = stored?.scopes
      if (!scoped || typeof scoped !== 'object') return {}
      const entries = (scoped as Record<string, Record<string, DimEntry>>)[DIM_SCOPE]
      return entries && typeof entries === 'object' ? entries : {}
    } catch {
      return {}
    }
  },
  async write(dims: Record<string, DimEntry>): Promise<void> {
    try {
      let scopes: Record<string, Record<string, DimEntry>> = {}
      try {
        const stored = await Bun.file(DIM_CACHE).json() as { scopes?: Record<string, Record<string, DimEntry>> }
        if (stored?.scopes && typeof stored.scopes === 'object') scopes = stored.scopes
      } catch { /* A corrupt or legacy cache is rewritten below. */ }
      scopes[DIM_SCOPE] = dims
      await Bun.write(DIM_CACHE, JSON.stringify({ scopes }, null, 2))
    } catch { /* A missing cache only means the next run pays for the fetch. */ }
  },
}

/** Never re-encode or persist bytes. A File Provider placeholder's stat is not
 * proof of a readable original; reject incomplete reads and use the proxy. */
async function originalBytes(image: Json): Promise<Uint8Array> {
  const file = Bun.file(`${PHOTO_DIR}/${image.filename as string}`)
  try {
    const bytes = new Uint8Array(await file.arrayBuffer())
    if (bytes.length > 0 && bytes.length === file.size) return bytes
  } catch { /* Unmaterialized Dropbox file; use the public original below. */ }
  const target = absolute(image.src as string)
  if (target.startsWith(`${FIRST_CAPTURE_BASE}/__capture/`)) {
    // A source that already points at this harness would re-enter the photo
    // route forever. The caller treats a throw as "keep the declared size".
    throw new Error(`Original ${image.filename} resolves back to the capture harness`)
  }
  let response: Response | undefined
  for (let attempt = 0; attempt < 2; attempt++) {
    response = await fetch(target, { signal: AbortSignal.timeout(12000) })
    if (response.ok || (response.status < 500 && response.status !== 429)) break
    await response.body?.cancel()
    if (attempt < 1) await Bun.sleep(500)
  }
  if (!response?.ok) throw new Error(`Original ${image.filename} answered ${response?.status}`)
  const bytes = new Uint8Array(await response.arrayBuffer())
  if (!bytes.length) throw new Error(`Original ${image.filename} was empty`)
  return bytes
}

/** Runs before the app's module, so the bridge and `fetch` are already patched
 *  by the time the island reads its session. */
const PREBOOT = async (which: number) => {
  // 3 is the account screenshot; 5 and 6 are the preview takes, which open on
  // that same account surface; 9 is the offline take — same seeding, but the
  // API answers fail so the vault is the only source left.
  const account = which === 3 || which === 5 || which === 6 || which === 9
  if (!account) {
    const gallery = JSON.stringify(await localGallery())
    return `
<script>
(function () {
  var gallery = ${gallery}
  var real = window.fetch.bind(window)
  window.fetch = function (input, init) {
    var url = typeof input === 'string' ? input : (input && input.url) ? input.url : String(input)
    if (url.indexOf('/api/gallery/') !== -1) {
      return Promise.resolve(new Response(JSON.stringify(gallery), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      }))
    }
    return real(input, init)
  }
})()
</script>
`
  }
  const payload = JSON.stringify({ ...fixture, ownerSlug: OWNER_SLUG, ownerName: OWNER_NAME })
  // State 5 opens a gallery from the account list, which the state-3 patch
  // never had to answer. It gets the same manifest with the photographs served
  // from the owner's local originals, so the clip's scroll is not racing the
  // network for the pixels it is about to show.
  const local = JSON.stringify(await localGallery())
  return `
<script>
(function () {
  var log = function () { console.log.apply(console, ['[capture]'].concat([].slice.call(arguments))) }
  var diag = window.__captureDiag = { errors: [], fetches: [], bridge: {}, seedPath: 'none',
    crypto: {
      polyfilled: Boolean(window.__captureCryptoPolyfilled),
      randomUUID: window.crypto ? typeof window.crypto.randomUUID : 'no-crypto',
      subtle: window.crypto ? typeof window.crypto.subtle : 'no-crypto'
    } }
  window.addEventListener('error', function (event) {
    diag.errors.push(String(event.message || event.error || 'unknown').slice(0, 200))
  })
  window.addEventListener('unhandledrejection', function (event) {
    diag.errors.push('rejection: ' + String(event.reason).slice(0, 200))
  })
  var seeded = ${payload}
  var local = ${local}
  // The plan line and the sponsored slot render only once billing answers —
  // a simulator has no RevenueCat to configure, so the account states stand
  // in a Free billing state. An explicit ?tier= in the URL was injected
  // earlier and still wins.
  if (!window.__demoBilling) {
    window.__demoBilling = { tier: 'free', isPro: false, customerInfo: { entitlements: { active: {} } } }
    log('billing seeded: free')
  }
  // The harness URL carries the gallery, which the gallery states need and this
  // one must not have: left in place the island would open that gallery instead
  // of the owner's own list. Rewritten before the island reads it.
  if (window.location.search) {
    window.history.replaceState(null, '', window.location.pathname)
    log('cleared the harness query for the account surface')
  }
  var PREFIX = 'capacitor-storage_'
  var store = {}
  store[PREFIX + 'manorama.session-token'] = 'capture-session-token'
  store[PREFIX + 'manorama.owner-slug'] = seeded.ownerSlug

  // The session lives in the Keychain, which a simulator cannot be handed. The
  // bridge is the only seam that reaches it without touching the bundle, so
  // SecureStorage's native calls are answered from memory for this launch.
  var bridge = window.Capacitor
  diag.bridge = {
    hasCapacitor: Boolean(bridge),
    hasNativePromise: Boolean(bridge && bridge.nativePromise),
    hasNativeCallback: Boolean(bridge && bridge.nativeCallback),
    platform: bridge && bridge.platform ? bridge.platform : 'none'
  }
  if (bridge && bridge.nativePromise) {
    diag.seedPath = 'nativePromise'
    var native = bridge.nativePromise.bind(bridge)
    bridge.nativePromise = function (plugin, method, options) {
      if (plugin !== 'SecureStorage') return native(plugin, method, options)
      var key = options && options.prefixedKey
      if (method === 'internalGetItem') {
        return Promise.resolve({ data: Object.prototype.hasOwnProperty.call(store, key) ? store[key] : null })
      }
      if (method === 'internalSetItem') { store[key] = options.data; return Promise.resolve() }
      if (method === 'internalRemoveItem') { delete store[key]; return Promise.resolve({ success: true }) }
      if (method === 'internalGetPrefixedKeys') return Promise.resolve({ keys: Object.keys(store) })
      if (method === 'setSynchronizeKeychain') return Promise.resolve()
      return native(plugin, method, options)
    }
    log('session seeded at the bridge')
  } else {
    diag.seedPath = 'localStorage'
    log('no native bridge; seeding localStorage instead')
    try {
      Object.keys(store).forEach(function (key) { localStorage.setItem(key, store[key]) })
    } catch (error) { log('storage seed failed', error) }
  }

  var json = function (body) {
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  var real = window.fetch.bind(window)
  window.fetch = function (input, init) {
    var url = typeof input === 'string' ? input : (input && input.url) ? input.url : String(input)
    if (url.indexOf('__capture') !== -1) return real(input, init)
    if (url.indexOf('/api/') !== -1 && diag.fetches.length < 24) {
      var entry = { url: url.replace(window.location.origin, '').slice(0, 90), method: (init && init.method) || 'GET' }
      diag.fetches.push(entry)
    }
    if (${which === 9}) return Promise.reject(new TypeError('Load failed'))
    if (url.indexOf('/api/gallery/') !== -1) return Promise.resolve(json(local))
    if (url.indexOf('/api/device-galleries') !== -1) return Promise.resolve(json(seeded.deviceGalleries))
    if (url.indexOf('/api/galleries') !== -1) {
      if (init && init.method === 'POST') {
        window.__captureImport = JSON.parse(init.body)
        return Promise.resolve(json({ galleryUrl: ${JSON.stringify(`/${OWNER_SLUG}/${(fixture?.gallery.manifest as Json).slug}`)} }))
      }
      // The editor's writes are recorded and answered here. A fixture must
      // never reach the owner's real galleries.
      if (init && init.method === 'PATCH') {
        window.__capturePatch = window.__capturePatch || []
        var patch = JSON.parse(init.body)
        window.__capturePatch.push({ url: url, body: patch })
        // The editor reads the order back after saving, so the write has to
        // land in the manifest this stub serves — keyed the way the
        // repository reorders: ref, then filename, then id. local is an
        // object literal here, so the reorder mutates it in place.
        var order = patch && patch.order
        if (order && order.length && local && local.manifest) {
          var keyOf = function (image) { return image.ref || image.filename || image.id }
          var byKey = {}
          local.manifest.images.forEach(function (image) { byKey[keyOf(image)] = image })
          var next = order.map(function (key) { return byKey[key] }).filter(function (image) { return image })
          if (next.length === local.manifest.images.length) local.manifest.images = next
        }
        return Promise.resolve(json({ gallery: seeded.galleries.galleries[0] }))
      }
      return Promise.resolve(json(seeded.galleries))
    }
    if (url.indexOf('/api/account/identities') !== -1) {
      return Promise.resolve(json({ identities: [{ provider: 'dropbox', displayName: seeded.ownerName }] }))
    }
    if (url.indexOf('/api/account') !== -1) return Promise.resolve(json({ ownerSlug: seeded.ownerSlug, tier: ${JSON.stringify(requestTier ?? 'free')}, trialEndsAt: null, galleryCount: 2, galleryLimit: ${requestTier === 'pro' ? 99 : 9} }))
    // Session-gated, and answered empty: the switch is not suppressed.
    if (url.indexOf('/api/ads/suppressions') !== -1) return Promise.resolve(json({ suppressions: [] }))
    return real(input, init)
  }

  var stills = function () {
    var images = document.querySelectorAll('.lib-th img')
    var loaded = 0
    for (var i = 0; i < images.length; i++) if (images[i].complete && images[i].naturalWidth > 0) loaded++
    return { thumbs: images.length, loaded: loaded }
  }
  // The rail mounts media only for cells its IntersectionObserver has seen —
  // a card sitting wholly below the fold keeps zero <img> forever, which is
  // not evidence of anything but the scroll position. Scroll the nearest
  // scrollable ancestor just enough to bring the strip's top inside the
  // viewport, the way a reader would; if the strip already peeks in, do
  // nothing so the frame stays at the top of the Library.
  var railTop = function () {
    var rail = document.querySelector('.lib-rail, .native-library-cover-slot')
    return rail ? rail.getBoundingClientRect().top : null
  }
  var ensureStripInView = function () {
    var top = railTop()
    if (top === null || top < innerHeight - 8) return 'peeked'
    var rail = document.querySelector('.lib-rail, .native-library-cover-slot')
    var node = rail && rail.parentElement
    while (node && node.scrollHeight <= node.clientHeight + 4) node = node.parentElement
    var scroller = node || document.scrollingElement || document.documentElement
    var before = scroller.scrollTop
    scroller.scrollTop = before + Math.min(top - (innerHeight - 64), top)
    return 'scrolled ' + Math.round(before) + '->' + Math.round(scroller.scrollTop) + ' railTop ' + Math.round(top)
  }
  var send = function (body) {
    // The preview takes (5 and 6) have their own readiness signal from the
    // choreography, and this one is the state-3 screenshot's. Both write the same
    // slot, so on a preview take this would land second and overwrite the page's
    // "account is up" — and the recording script, which is waiting for exactly
    // that, would never see it.
    if (!(${which} === 5 || ${which} === 6)) {
      var url = '/__capture/report'
      body.state = ${which}
      body.generation = ${generation}
      return real(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    }
    return Promise.resolve()
  }
  var started = Date.now()
  var lastNudge = ''
  var wait = function () {
    var account = document.querySelector('.native-account')
    var add = document.querySelector('.native-library-actions .m-btn--primary')
    var strip = stills()
    var bounds = add && add.getBoundingClientRect()
    var addVisible = Boolean(bounds && bounds.width > 0 && bounds.height >= 44 && bounds.top >= 0 && bounds.bottom <= innerHeight)
    if (account && addVisible && strip.thumbs === 0) lastNudge = ensureStripInView()
    var ready = Boolean(account && addVisible && strip.thumbs > 0 && strip.loaded === strip.thumbs)
    if (ready || Date.now() - started > 40000) {
      log('state ${which} ready:', ready, JSON.stringify(strip))
      send({
        ready: ready,
        elapsed: Date.now() - started,
        signedIn: Boolean(account),
        addVisible: addVisible,
        addBounds: bounds && { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height },
        headings: [].map.call(document.querySelectorAll('.native-library-heading h1, .lib-card-title'), function (h) { return h.textContent }),
        thumbs: strip,
        cells: document.querySelectorAll('[data-rail-cell]').length,
        railTop: railTop(),
        scrollY: (document.scrollingElement || document.documentElement).scrollTop,
        nudge: lastNudge,
        diag: diag,
        gridCards: document.querySelectorAll('.lib-grid [class*="card"], .lib-grid a, [class*="masonry"] > *').length,
        libraryHtml: (document.querySelector('.native-account') || document.body).innerHTML.length
      })
      return
    }
    setTimeout(wait, 250)
  }
  setTimeout(wait, 400)
})()
</script>
`
}

const DRIVER = (which: number) => `
<script>
(function () {
  const log = (...a) => console.log('[capture]', ...a)
  const waitFor = (selector, timeout = 25000) => new Promise((resolve) => {
    const started = Date.now()
    const tick = () => {
      const el = document.querySelector(selector)
      if (el) return resolve(el)
      if (Date.now() - started > timeout) return resolve(null)
      setTimeout(tick, 150)
    }
    tick()
  })
  const click = (el) => {
    if (!el) { log('click: element missing'); return false }
    const bounds = el.getBoundingClientRect()
    el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true,
      clientX: bounds.left + bounds.width / 2, clientY: bounds.top + bounds.height / 2 }))
    return true
  }
  const firstImage = async (timeout = 30000) => {
    const started = Date.now()
    while (Date.now() - started < timeout) {
      const image = document.querySelector('[data-stage] .viewer-frame[data-index="1"] img.frame-img')
      if (image?.complete && image.naturalWidth > 0) return image
      await new Promise((r) => setTimeout(r, 250))
    }
    return null
  }
  const report = (ready) => fetch('/__capture/report', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ state: ${which}, generation: ${generation}, ready,
      firstImageWidth: document.querySelector('[data-stage] .viewer-frame[data-index="1"] img.frame-img')?.naturalWidth ?? 0,
      entered: document.body.classList.contains('gallery-entered'),
      modalVisible: Boolean(document.querySelector('.m-sheet-host .m-sheet')),
      viewport: { width: innerWidth, height: innerHeight, dpr: devicePixelRatio },
      errors: window.__captureErrors || [] })
  })

  ;(async () => {
    if (${which} === 3 || ${which} === 9) return
    const curtain = await waitFor('[data-curtain]')
    log('state ${which}, curtain present:', !!curtain)
    const image = await firstImage()
    log('first image decoded:', image?.naturalWidth ?? 0)
    if (!curtain || !image) { await report(false); return }
    if (${which} === 0) { await report(true); return }

    // Let the gallery settle before anything moves, so the strip is not caught
    // mid-entry.
    await new Promise((r) => setTimeout(r, 1200))
    log('lifting curtain:', click(curtain))
    if (${which} === 1) {
      await new Promise((r) => setTimeout(r, 1300))
      click(document.querySelector('.m-chrome-skip'))
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
      const chrome = document.querySelector('[data-chrome-bottom]')
      // The chrome's 3s idle clock can lapse between the ready report and the
      // screenshot; the same pointer/focus activity a user gives the row is
      // what pauses it, so keep giving it until this launch is terminated.
      setInterval(() => {
        chrome?.dispatchEvent(new PointerEvent('pointerenter'))
        chrome?.dispatchEvent(new FocusEvent('focus', { bubbles: false }))
      }, 2000)
      await report(document.body.classList.contains('gallery-entered') && Boolean(curtain.hidden) && Boolean(chrome?.classList.contains('is-visible')))
      return
    }

    // Chrome stays visible for three seconds after entry. Open the settings
    // sheet through its actual chrome control — the bottom row leads with the
    // position pill now, so the settings pill is found by its label, not by
    // being the first button.
    await new Promise((r) => setTimeout(r, 2200))
    const settings = [...document.querySelectorAll('[data-chrome-bottom] button')]
      .find((b) => b.textContent.includes('Settings'))
    log('opening settings:', click(settings))
    const modal = await waitFor('.m-sheet-host .m-sheet')
    await new Promise((r) => setTimeout(r, 1000))
    await report(Boolean(modal && modal.querySelector('.m-sheet-body') && ['Settings', 'Gallery Settings'].includes(modal.querySelector('.m-sheet-title')?.textContent)))
  })().catch(async (error) => {
    window.__captureErrors.push(String(error))
    await report(false)
  })
})()
</script>
`

/**
 * State 5 and 6: the App Store preview take.
 *
 * Same trick as the screenshot driver — the harness only decides which URL the
 * webview loads and which events the page dispatches — but timed against the
 * shot list rather than polled for one state. Nothing here draws: the account
 * surface, the curtain, the lift and the strip are the app's own, and the drag
 * is the viewer's own pointer path through `beginDrag` / `onPointerMove` /
 * `onPointerUp`, so the 1:1 tracking and the momentum glide in the clip are the
 * shipping physics running on the real bundle, not a re-creation.
 *
 * The timeline is event-anchored where it has to be (the curtain rests a real
 * 1.5s before it is raised) and clock-anchored everywhere else, so the scroll
 * block lands on its marks even if the open transition runs long.
 *
 *   5  the 14.5s cut as briefed
 *   6  the 16s App Store Connect cut: same timeline, scroll eased out, end
 *      frame held two seconds longer
 */
const CHOREO = (which: number) => {
  // Cycle starts are absolute, not relative, so one stroke running long cannot
  // push the rest of the take with it. Each start sits clear of the previous
  // stroke's settle (~0.2s of stillness reads as a thumb lifting off), and the
  // last one is placed so the strip is already at rest when the end frame
  // begins: a measured take settles ~0.2s after its cycle start, so 11.2 lands
  // at ~13.4s for the 14.5s cut and 11.7 at ~13.7s for the 16s one.
  const schema = which === 6
    ? { total: 16.0, raise: 3.4, cycles: [4.45, 8.20, 11.70] }
    : { total: 14.5, raise: 3.4, cycles: [4.45, 8.00, 11.20] }
  return `
<script>
(function () {
  const log = (...a) => console.log('[capture]', ...a)
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const frame = () => new Promise((r) => requestAnimationFrame(r))
  const post = (body) => fetch('/__capture/report', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
  })

  // setPointerCapture rejects a pointerId the browser never issued, and a
  // synthetic event has no live pointer to capture. Every strip listener is
  // bound to the stage itself, so dispatching there needs no retargeting and
  // capture can be stubbed out. Touch, not mouse: the viewer's glide constants
  // are chosen on event.pointerType, and only the touch path is the one a
  // thumb on glass would take.
  Element.prototype.setPointerCapture = function () {}
  Element.prototype.releasePointerCapture = function () {}
  const ev = (type, x, y) => new PointerEvent(type, {
    bubbles: true, cancelable: true, composed: true,
    pointerId: 1, pointerType: 'touch', isPrimary: true,
    clientX: x, clientY: y, button: 0, buttons: type === 'pointerup' ? 0 : 1
  })

  const SCHEMA = ${JSON.stringify(schema)}
  const marks = {}
  let t0 = 0
  const mark = (name) => { marks[name] = +((performance.now() - t0) / 1000).toFixed(3) }
  const at = (s) => sleep(Math.max(0, t0 + s * 1000 - performance.now()))

  // --- the copy ---------------------------------------------------------------
  //
  // Set in the app's own type, not burned on afterwards. Playfair at the curtain
  // caption's own variation settings is the treatment the gallery already uses,
  // and the browser has the variable font loaded already, so the overlay is
  // rasterised by the same engine that rasterised the photographs beside it —
  // no second compositor, no resample, nothing to disagree about the colour.
  //
  // It sits in the band between the status bar and the top of a photograph,
  // which is stage black at every frame of the take: strip frames are
  // vertically centred, so the band never closes as the strip moves.
  //
  // Line 2 is not the brief's wording and the substitution is deliberate. The
  // brief asks for "every photograph at full height", but imageStageSize caps a
  // strip frame at min(stageHeight/h, 1/dpr) — a 2560x1707 source on a 3x screen
  // would need a 1.63x upscale to reach full height, so the app floats it at
  // honest size and leaves stage black above and below. "full height" on screen
  // would be a false claim in Apple's own review of a product whose thesis is
  // that it never fabricates pixels.
  const COPY = [
    { from: 5.0, to: 8.5, text: 'one strip, no gaps — drag it', italic: true, top: 64 },
    { from: 9.0, to: 12.5, text: 'every photograph, never upscaled', italic: true, top: 64 },
    { from: 13.0, to: SCHEMA.total, text: 'manorama.xyz', italic: false, top: 62 },
    // Stacked under the wordmark, not on it: the end frame carries both at
    // once, and they are the same size so neither reads as the disclaimer.
    { from: 13.6, to: SCHEMA.total, text: 'Sign in required', italic: false, top: 96 },
  ]
  const copyLayer = document.createElement('div')
  copyLayer.setAttribute('data-preview-copy', '')
  copyLayer.style.cssText = [
    'position:fixed', 'inset:0', 'z-index:2147483647', 'pointer-events:none',
    'font-family:Playfair,Bricolate Grotesque,ui-serif,Georgia,serif',
    'font-optical-sizing:auto', 'font-variation-settings:"wdght" 300,"wdth" 85',
    "color:rgba(243,240,232,.88)", 'letter-spacing:-.01em',
  ].join(';')
  for (const line of COPY) {
    const el = document.createElement('div')
    el.textContent = line.text
    el.style.cssText = [
      'position:absolute', 'left:22px',
      // Clear of the status bar, and above the tallest frame's top edge.
      'top:' + line.top + 'px',
      'font-size:16px', 'line-height:1.5', 'font-style:' + (line.italic ? 'italic' : 'normal'),
      'opacity:0', 'transition:opacity 260ms ease',
    ].join(';')
    copyLayer.appendChild(el)
    line.el = el
  }
  const mountCopy = () => document.body.appendChild(copyLayer)
  // Driven off the same clock as the choreography rather than off its own
  // timers, so a stroke running long cannot leave the copy off its marks.
  const runCopy = () => {
    const now = (performance.now() - t0) / 1000
    for (const line of COPY) {
      const on = t0 > 0 && now >= line.from && now <= line.to
      if (on !== line.on) { line.on = on; line.el.style.opacity = on ? '1' : '0' }
    }
    requestAnimationFrame(runCopy)
  }

  const trackX = () => {
    const track = document.querySelector('[data-track]')
    const m = track && /translate3d\\(\\s*(-?[\\d.]+)px/.exec(track.style.transform || '')
    return m ? parseFloat(m[1]) : 0
  }
  // The strip is at rest when its own transform has stopped changing. Reads the
  // track the viewer writes, so this is the shipping position, not a guess.
  const atRest = async (still = 8) => {
    let count = 0, last = trackX()
    while (count < still) {
      await frame()
      const now = trackX()
      count = Math.abs(now - last) < 0.01 ? count + 1 : 0
      last = now
    }
    return last
  }

  // One thumb stroke: a slow 1:1 travel, then a short fast move, then release.
  // The viewer derives momentum from the pointer samples inside its last 100ms
  // window, so the flick — not the slow part — is what makes the strip glide on
  // instead of stopping where the finger left it.
  const stroke = async (stage, y, x0, x1, ms, flickPx, flickMs) => {
    const start = performance.now()
    stage.dispatchEvent(ev('pointerdown', x0, y))
    const travel = (from, to, dur) => new Promise((resolve) => {
      const t0 = performance.now()
      const step = () => {
        const p = Math.min(1, (performance.now() - t0) / dur)
        stage.dispatchEvent(ev('pointermove', from + (to - from) * p, y))
        if (p < 1) requestAnimationFrame(step); else resolve()
      }
      requestAnimationFrame(step)
    })
    await travel(x0, x1, ms)
    if (flickPx) {
      await travel(x1, x1 - flickPx, flickMs)
      stage.dispatchEvent(ev('pointerup', x1 - flickPx, y))
    } else {
      stage.dispatchEvent(ev('pointerup', x1, y))
    }
  }

  ;(async () => {
    // --- the account surface, held still -------------------------------------
    const row = await (async () => {
      const started = Date.now()
      while (Date.now() - started < 60000) {
        const account = document.querySelector('.native-account')
        const el = document.querySelector('button.native-gallery-row')
        const img = el && el.querySelector('.native-gallery-thumb img')
        if (account && el && img && img.complete && img.naturalWidth > 0) return el
        await sleep(250)
      }
      return null
    })()
    if (!row) { await post({ ready: false, stage: 'account' }); return }
    await post({ ready: true, stage: 'account' })

    // The calling script starts the recorder first and only then fires this,
    // so t0 is the first frame of the hold rather than whenever the app booted.
    await fetch('/__capture/run')
    t0 = performance.now()
    mountCopy()
    requestAnimationFrame(runCopy)
    // Wall-clock epoch of t0, so the calling script can trim the head exactly
    // instead of guessing at the recorder's spin-up. performance.now() and the
    // host clock are bridged here, once, at the instant the gate opens.
    marks.epochAtT0 = Math.round(Date.now() - performance.now() + t0)
    mark('hold')

    // --- 1.5s: the tap, which is the app's own transition --------------------
    await at(1.5)
    row.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    mark('tappedCard')

    // --- the curtain rests over the first photograph -------------------------
    const curtain = await (async () => {
      const started = Date.now()
      while (Date.now() - started < 20000) {
        const el = document.querySelector('[data-curtain]')
        const first = document.querySelector('[data-stage] .viewer-frame[data-index="1"] img.frame-img')
        if (el && first && first.complete && first.naturalWidth > 0) return el
        await sleep(50)
      }
      return null
    })()
    if (!curtain) { await post({ ready: false, stage: 'curtain', marks }); return }
    mark('curtainRests')

    // A real 1.5s of legible title and caption, and never earlier than the
    // shot list's mark.
    await at(Math.max(SCHEMA.raise, (performance.now() - t0) / 1000 + 1.5))
    curtain.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    mark('curtainRaised')

    // --- the scroll ----------------------------------------------------------
    const stage = await (async () => {
      const started = Date.now()
      while (Date.now() - started < 20000) {
        const el = document.querySelector('[data-stage]')
        if (el && document.body.classList.contains('gallery-entered') && !document.querySelector('[data-curtain].is-lifting')) return el
        await sleep(50)
      }
      return document.querySelector('[data-stage]')
    })()
    if (!stage) { await post({ ready: false, stage: 'strip', marks }); return }

    const rect = stage.getBoundingClientRect()
    const y = Math.round(rect.height * 0.5)
    const frameEl = stage.querySelector('.viewer-frame')
    const imgW = frameEl ? frameEl.offsetWidth || rect.width : rect.width
    const right = Math.round(rect.width * 0.86)
    // Every stroke is a fraction of one photograph's own width, so the strip
    // travels the full width of a picture before the next one arrives at any
    // screen size. 1.0 is a full-width travel; the strokes below sit under it.
    const at1 = (n) => Math.round(right - n * imgW)
    mark('stripReady')
    log('mode:', stage.className, 'image width:', imgW, 'right edge:', right)

    // Three strokes: a long one with a real momentum carry, a slower second,
    // then a short settle-in. Crosses three to four photographs in total.
    const strokes = [
      { at: SCHEMA.cycles[0], travel: 0.70, ms: 1750, flick: 0.16, flickMs: 110 },
      { at: SCHEMA.cycles[1], travel: 0.66, ms: 2000, flick: 0.13, flickMs: 130 },
      { at: SCHEMA.cycles[2], travel: 0.58, ms: 1300, flick: 0.10, flickMs: 140 },
    ]
    for (const s of strokes) {
      await at(s.at)
      const before = trackX()
      await stroke(stage, y, right, at1(s.travel), s.ms, Math.round(s.flick * imgW), s.flickMs)
      const after = trackX()
      await atRest()
      mark('settled@' + s.at)
      log('stroke at', s.at, 'travelled', (after - before).toFixed(1), 'px, resting at', trackX().toFixed(1))
    }

    // --- the end frame -------------------------------------------------------
    await atRest()
    marks.restX = +trackX().toFixed(1)
    marks.mode = stage.className
    marks.imageWidth = imgW
    marks.total = SCHEMA.total
    await post({ ready: true, stage: 'done', marks })
  })().catch((error) => { log('choreography failed', error); post({ ready: false, stage: 'error', error: String(error) }) })
})()
</script>
`
}

await buildFixture()

const server = Bun.serve({
  port: PORT,
  hostname: '0.0.0.0',
  // The preview choreography holds a request open at /__capture/run for as long
  // as the app takes to reach its account surface, which is however long the
  // owner's own thumbnails take. Bun's default idle timeout is 10s and kills it
  // mid-wait, which the page sees as a failed fetch.
  idleTimeout: 255,
  async fetch(request) {
    const url = new URL(request.url)
    // A browser preview has no RevenueCat: ?tier=free|pro stands the account
    // surface in a billing state so the sponsored slot and plan line render.
    requestTier = url.searchParams.get('tier') === 'pro' ? 'pro' : url.searchParams.get('tier') === 'free' ? 'free' : null

    // The calling script picks the state before each launch.
    const stateMatch = url.pathname.match(/^\/state\/(\d+)$/)
    if (stateMatch) {
      state = Number(stateMatch[1])
      generation += 1
      report = null
      // A gate left over from a previous take would let the next one start
      // before its recorder is rolling.
      openRun?.()
      runGate = null
      openRun = null
      return Response.json({ state, generation })
    }

    if (url.pathname === '/__capture/run') {
      // The gate between "the app is on screen" and "the recorder is rolling".
      // The page holds this request open and the calling script answers it the
      // moment it has started recording, so t0 in the choreography is the first
      // recorded frame rather than whenever the app happened to finish booting.
      if (request.method === 'POST') {
        openRun?.()
        openRun = null
        runGate = null
        return new Response('running\n')
      }
      if (!runGate) {
        runGate = new Promise<void>((resolve) => { openRun = resolve })
      }
      await runGate
      return new Response('go\n')
    }

    if (url.pathname === '/__capture/report') {
      if (request.method === 'POST') {
        const incoming = (await request.json()) as Json
        if (incoming.state !== state || (incoming.generation !== undefined && incoming.generation !== generation)) {
          return new Response('stale capture report', { status: 409 })
        }
        report = incoming
        console.log('capture report:', JSON.stringify(report))
        return new Response('ok\n')
      }
      return new Response(report ? JSON.stringify(report) : 'null', {
        headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
      })
    }

    if (url.pathname === FIRST_CAPTURE_PATH) {
      const images = (fixture!.gallery.manifest as Json).images as Json[]
      return new Response(await originalBytes(images[0]), {
        headers: { 'content-type': 'image/jpeg', 'cache-control': 'no-store' },
      })
    }

    if (url.pathname === '/__capture/gallery-fixture') {
      return Response.json(await localGallery(), { headers: { 'cache-control': 'no-store' } })
    }
    if (url.pathname === '/__capture/status') {
      return Response.json({ state, generation, fixtureReady: Boolean(fixture), bundleRoot: ROOT })
    }
    if (url.pathname.startsWith('/__capture/photo/')) {
      const filename = decodeURIComponent(url.pathname.slice('/__capture/photo/'.length))
      const allowed = (fixture?.gallery.manifest as Json)?.images as Json[] | undefined
      const image = allowed?.find((item) => item.filename === filename)
      if (!/^[A-Za-z0-9._-]+\.jpg$/i.test(filename) || !image) {
        return new Response('not found', { status: 404 })
      }
      const photo = Bun.file(`${PHOTO_DIR}/${filename}`)
      if (await photo.exists()) {
        // A Dropbox File Provider placeholder advertises the master's size but
        // reads as zero bytes. Never answer with its advertised Content-Length
        // and an empty body; that leaves a blank cell in the picker. Read the
        // local bytes first, and only serve them if they are complete.
        try {
          const bytes = new Uint8Array(await photo.arrayBuffer())
          if (bytes.byteLength === photo.size && bytes.byteLength > 0) {
            return new Response(bytes, { headers: { 'content-type': 'image/jpeg', 'cache-control': 'no-store' } })
          }
        } catch {
          // File Provider can also reject the read with DEADLK while it
          // materializes a placeholder. The public original is the fallback.
        }
      }
      // A source that already points back into this harness must not be
      // fetched: the request would re-enter this very handler and recurse.
      // Only the public provider proxy is a valid fallback — it returns the
      // same original JPEG, transiently, without resizing or writing image
      // bytes to the server or disk.
      const original = image.src as string
      if (original.startsWith('/__capture/') || absolute(original).startsWith(`${FIRST_CAPTURE_BASE}/__capture/`)) {
        return new Response('original unavailable', { status: 502 })
      }
      const remote = await fetch(absolute(original))
      if (!remote.ok) return new Response('original unavailable', { status: 502 })
      return new Response(remote.body, {
        headers: { 'content-type': remote.headers.get('content-type') ?? 'image/jpeg', 'cache-control': 'no-store' },
      })
    }
    if (url.pathname === '/__capture/global-view.css') {
      return new Response(Bun.file(fileURLToPath(new URL('../native/styles/global-view.css', import.meta.url))), {
        headers: { 'content-type': 'text/css; charset=utf-8' },
      })
    }
    if (url.pathname === '/__capture/global-view-fixture.js') {
      const file = Bun.file('/tmp/capture-global/global-view-fixture.js')
      return (await file.exists())
        ? new Response(file, { headers: { 'content-type': 'text/javascript; charset=utf-8' } })
        : new Response('build the GlobalView fixture first', { status: 503 })
    }

    const path = url.pathname === '/' ? '/index.html' : url.pathname
    const file = Bun.file(ROOT + path.replace(/^\//, ''))

    if (!(await file.exists())) {
      if (/\.(?:js|css|wasm|png|jpg|svg|woff2?)$/i.test(path)) {
        return new Response('asset not found', { status: 404 })
      }
      // A route the SPA owns still needs the shell, exactly as the bundled
      // shell would serve it.
      const shell = Bun.file(ROOT + 'index.html')
      if (!(await shell.exists())) return new Response('not found', { status: 404 })
      return html(await shell.text())
    }
    if (path.endsWith('.html')) return html(await file.text())
    return new Response(file)
  },
})

async function html(source: string) {
  const gallerySlug = String((fixture?.gallery.manifest as Json)?.slug ?? 'italy')
  const setup = `<script>
    window.__captureGeneration = ${generation};
    // crypto.randomUUID is secure-context-only. The simulator reaches the
    // harness over localhost, which is a secure context even on plain HTTP;
    // a physical device reaches it over a LAN address, which is not — and the
    // island dies in bootstrapping before its first fetch. The polyfill is the
    // spec algorithm over getRandomValues, which insecure contexts still
    // provide, so the bytes are what the native implementation would produce.
    if (window.crypto && !window.crypto.randomUUID && window.crypto.getRandomValues) {
      window.__captureCryptoPolyfilled = true
      try {
        Object.defineProperty(window.crypto, 'randomUUID', {
          value: function () {
            var bytes = new Uint8Array(16)
            window.crypto.getRandomValues(bytes)
            bytes[6] = (bytes[6] & 0x0f) | 0x40
            bytes[8] = (bytes[8] & 0x3f) | 0x80
            var hex = []
            for (var i = 0; i < 16; i++) hex.push((bytes[i] + 256).toString(16).slice(1))
            return hex.slice(0, 4).join('') + '-' + hex.slice(4, 6).join('') + '-' +
              hex.slice(6, 8).join('') + '-' + hex.slice(8, 10).join('') + '-' + hex.slice(10, 16).join('')
          }
        })
      } catch (error) {}
    }
    // crypto.subtle is secure-context-only too, and GlobalView derives its
    // gallery key with subtle.digest even when the capture fixture's stand-in
    // store ignores it — so the picker's grid never mounts on the device's
    // LAN origin. The vault itself is never opened in a capture (the stream
    // policy sees to that); the only need is the digest, a privacy hash whose
    // output must be byte-identical to the native one. This is FIPS 180-4
    // verified against the standard test vectors, scoped to digest alone —
    // anything else subtle would do stays absent and fails loudly.
    if (window.crypto && !window.crypto.subtle) {
      window.__captureSubtlePolyfilled = true
      try {
        var sha256bytes = function (bytes) {
          var K = []
          var primeCnt = 0
          var isPrime = function (n) { for (var i = 2; i * i <= n; i++) if (n % i === 0) return false; return true }
          var frac = function (x, pow) { return Math.floor((Math.pow(x, 1 / pow) % 1) * 4294967296) >>> 0 }
          for (var n = 2; primeCnt < 64; n++) { if (!isPrime(n)) continue; primeCnt++; K.push(frac(n, 3)) }
          var H = []
          var pc = 0
          for (var m = 2; pc < 8; m++) { if (!isPrime(m)) continue; pc++; H.push(frac(m, 2)) }
          var rr = function (x, bits) { return (x >>> bits) | (x << (32 - bits)) }
          var bitLen = bytes.length * 8
          var padded = bytes.length + 1
          while (padded % 64 !== 56) padded++
          var msg = new Uint8Array(padded + 8)
          msg.set(bytes)
          msg[bytes.length] = 0x80
          var dv = new DataView(msg.buffer)
          dv.setUint32(padded, Math.floor(bitLen / 4294967296) >>> 0)
          dv.setUint32(padded + 4, bitLen >>> 0)
          var h = H.slice()
          var w = new Array(64)
          for (var block = 0; block < msg.length; block += 64) {
            for (var t = 0; t < 16; t++) w[t] = dv.getUint32(block + t * 4)
            for (var t2 = 16; t2 < 64; t2++) {
              var s0 = rr(w[t2 - 15], 7) ^ rr(w[t2 - 15], 18) ^ (w[t2 - 15] >>> 3)
              var s1 = rr(w[t2 - 2], 17) ^ rr(w[t2 - 2], 19) ^ (w[t2 - 2] >>> 10)
              w[t2] = (w[t2 - 16] + s0 + w[t2 - 7] + s1) >>> 0
            }
            var a = h[0], b = h[1], c = h[2], d = h[3], e = h[4], f = h[5], g = h[6], hh = h[7]
            for (var t3 = 0; t3 < 64; t3++) {
              var S1 = rr(e, 6) ^ rr(e, 11) ^ rr(e, 25)
              var ch = (e & f) ^ (~e & g)
              var t1 = (hh + S1 + ch + K[t3] + w[t3]) >>> 0
              var S0 = rr(a, 2) ^ rr(a, 13) ^ rr(a, 22)
              var maj = (a & b) ^ (a & c) ^ (b & c)
              var t2v = (S0 + maj) >>> 0
              hh = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2v) >>> 0
            }
            h[0] = (h[0] + a) >>> 0; h[1] = (h[1] + b) >>> 0; h[2] = (h[2] + c) >>> 0; h[3] = (h[3] + d) >>> 0
            h[4] = (h[4] + e) >>> 0; h[5] = (h[5] + f) >>> 0; h[6] = (h[6] + g) >>> 0; h[7] = (h[7] + hh) >>> 0
          }
          var out = new Uint8Array(32)
          var odv = new DataView(out.buffer)
          for (var oi = 0; oi < 8; oi++) odv.setUint32(oi * 4, h[oi])
          return out
        }
        Object.defineProperty(window.crypto, 'subtle', {
          value: {
            digest: function (algorithm, data) {
              if (algorithm !== 'SHA-256') return Promise.reject(new Error('capture polyfill implements SHA-256 only'))
              var bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
              return Promise.resolve(sha256bytes(bytes).buffer)
            }
          }
        })
      } catch (error) {}
    }
    // A capture-only selection, equivalent to choosing Canvas in the UI; the
    // unmodified plain opening-screen bundle still starts with Blank.
    localStorage.setItem(${JSON.stringify(`manorama:view:${gallerySlug}`)}, JSON.stringify({ background: ${JSON.stringify(CAPTURE_CANVAS)} }));
    ${requestTier ? `window.__demoBilling = { tier: '${requestTier}', isPro: ${requestTier === 'pro'}, customerInfo: { entitlements: { active: {} } } };` : ''}
    window.__captureErrors = [];
    window.addEventListener('error', (event) => window.__captureErrors.push(event.message));
    window.addEventListener('unhandledrejection', (event) => window.__captureErrors.push(String(event.reason)));
    // Stream in captures: do not fill or modify a simulator's encrypted vault —
    // unless the take opts into a fill by flagging __captureVaultPolicy first.
    const __vaultPolicy = window.__captureVaultPolicy || 'stream';
    localStorage.setItem('CapacitorStorage.manorama.vault.load-policy', __vaultPolicy);
    const bridge = window.Capacitor;
    if (bridge && bridge.nativePromise) {
      const real = bridge.nativePromise.bind(bridge);
      bridge.nativePromise = (plugin, method, options) => {
        if (plugin === 'Preferences' && method === 'get' && options.key === 'manorama.vault.load-policy') {
          return Promise.resolve({ value: __vaultPolicy });
        }
        return real(plugin, method, options);
      };
    }
  </script>`
  if (state === 4) {
    const style = source.match(/href="(\/assets\/[^" ]+\.css)"/)?.[1]
    if (!style) return new Response('native CSS not found', { status: 500 })
    return new Response(`<!doctype html>
<html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
<link rel="stylesheet" href="${style}" /><link rel="stylesheet" href="/__capture/global-view.css" /></head>
<body style="margin:0;background:#0a0a0a"><img src="${FIRST_CAPTURE_PATH}" alt="" aria-hidden="true"
style="position:fixed;inset:0;width:100%;height:100%;object-fit:contain" /><div id="app"></div>
${setup}<script type="module" src="/__capture/global-view-fixture.js"></script></body></html>`, {
      headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
    })
  }
  const preboot = setup + await PREBOOT(state)
  const driver = state === 5 || state === 6 ? CHOREO(state) : DRIVER(state)
  // Before the first application module, including browsers that begin module
  // evaluation while parsing. Seeding at </body> was not a reliable contract.
  const body = source.replace(/<script\b/, preboot + '<script').replace('</body>', driver + '</body>')
  return new Response(body, {
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
  })
}

console.log(`capture harness on http://localhost:${server.port} serving ${ROOT}`)
console.log(`state 3 fixture: ${JSON.stringify(fixture?.galleries).slice(0, 120)}…`)
