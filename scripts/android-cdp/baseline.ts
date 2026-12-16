/* Records one device's baseline: every probe in each requested pose, five
 * cold starts, and memory after opening a 100- and a 1,000-photograph
 * fixture gallery. Writes docs/android-baselines/<device>-<android>-<date>.json.
 *
 *   bun scripts/android-cdp/baseline.ts --device <serial> --poses flat,half-fold,cover
 *
 * The operator folds the phone between poses; the script waits for Enter.
 * The fixture galleries are synthesized in-page and served through a CDP
 * route interception of /api/gallery/fixture/baseline-<n> — nothing is
 * written to the account, and the app is relaunched normally afterwards. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath } from 'node:url'
import { adb, deviceFacts, selectDevice, PACKAGE } from './adb'
import { connect } from './connect'

const args = process.argv.slice(2)
const flag = (name: string) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined }
const poses = (flag('poses') ?? 'flat').split(',').map((p) => p.trim()).filter(Boolean)
const outDir = fileURLToPath(new URL('../../docs/android-baselines/', import.meta.url))
const device = selectDevice(adb(['devices', '-l']), flag('device'))
const facts = deviceFacts(device.serial)
const port = Number(flag('port') ?? 9223)

const launch = () => {
  adb(['shell', 'input', 'keyevent', 'WAKEUP'], device.serial)
  adb(['shell', 'am', 'force-stop', PACKAGE], device.serial)
  adb(['shell', 'monkey', '-p', PACKAGE, '-c', 'android.intent.category.LAUNCHER', '1'], device.serial)
}

const coldStarts = (runs: number) => {
  const times: number[] = []
  for (let i = 0; i < runs; i += 1) {
    adb(['shell', 'am', 'force-stop', PACKAGE], device.serial)
    const out = adb(['shell', 'am', 'start', '-W', '-n', `${PACKAGE}/.MainActivity`], device.serial)
    const total = out.match(/TotalTime:\s*(\d+)/)?.[1]
    const wait = out.match(/WaitTime:\s*(\d+)/)?.[1]
    times.push(Number(total ?? wait ?? NaN))
  }
  const sorted = [...times].filter(Number.isFinite).sort((a, b) => a - b)
  return { runsMs: times, medianMs: sorted.length ? sorted[Math.floor(sorted.length / 2)]! : null }
}

const waitForEnter = async (message: string) => {
  const rl = createInterface({ input: process.stdin, output: process.stderr })
  await rl.question(`${message} Press Enter when ready. `)
  rl.close()
}

const probeNames = ['env-info', 'safe-area', 'blur', 'fold-segments', 'display-caps', 'fps', 'memory'] as const
const runProbe = async (name: string, page: import('@playwright/test').Page, options: { openSheet?: boolean } = {}) => {
  const probe = (await import(new URL(`./probes/${name}.ts`, import.meta.url).href)) as { run: (p: typeof page, s: string, o: { openSheet: boolean }) => Promise<unknown> }
  return probe.run(page, device.serial, { openSheet: !!options.openSheet })
}

/** Synthesizes four JPEG photographs in the page (real decodes, varied
 *  aspect ratios) and returns them as bytes plus a manifest that references
 *  each by URL. The manifest stays small at 1,000 items; the bytes are
 *  served through the same interception. */
const fixturePayload = async (page: import('@playwright/test').Page, count: number) => {
  const sizes = [[1600, 1067], [1200, 1600], [2400, 1600], [1080, 1080]] as const
  const jpegs = await page.evaluate((dims) => {
    const canvas = document.createElement('canvas')
    return dims.map(([w, h], i) => {
      canvas.width = w; canvas.height = h
      const ctx = canvas.getContext('2d')!
      const grad = ctx.createLinearGradient(0, 0, w, h)
      grad.addColorStop(0, `hsl(${i * 70}, 40%, 30%)`); grad.addColorStop(1, `hsl(${i * 70 + 40}, 50%, 60%)`)
      ctx.fillStyle = grad; ctx.fillRect(0, 0, w, h)
      for (let k = 0; k < 400; k += 1) { ctx.fillStyle = `hsla(${(k * 37) % 360}, 60%, 50%, .6)`; ctx.fillRect((k * 97) % w, (k * 61) % h, 40, 40) }
      return canvas.toDataURL('image/jpeg', 0.7).split(',')[1]!
    })
  }, sizes.map(([w, h]) => [w, h]))
  const url = (i: number) => `https://localhost/__baseline/photo-${i}.jpg`
  const images = Array.from({ length: count }, (_, i) => {
    const [width, height] = sizes[i % 4]!
    return { id: `fx-${i}`, filename: `fx-${i}.jpg`, src: url(i % 4), width, height, alt: `Fixture ${i + 1}`, c2pa: false, placeholder: url(i % 4) }
  })
  return {
    jpegs: jpegs.map((b64) => Buffer.from(b64, 'base64')),
    body: JSON.stringify({
      manifest: { slug: `baseline-${count}`, title: `Baseline ${count}`, caption: '', date: '', images },
      settings: { title: `Baseline ${count}`, caption: '', date: '', curtainKicker: '', curtainPrompt: '', defaultMode: 'strip', defaultShowArrows: false, defaultShowCaptions: false, imageCaptions: {}, imageAlts: {} },
    }),
  }
}

const openFixture = async (count: number) => {
  // A fresh process per fixture: the previous gallery's frames must not
  // count towards the next one's memory, and a navigation that swaps the
  // WebView's renderer would otherwise leave a dead page handle.
  launch()
  await settle()
  const session = await connect(device.serial, port)
  const page = session.page
  try {
    await page.locator('.native-welcome, .native-library-layout, [data-curtain]').first().waitFor({ state: 'attached', timeout: 60_000 })
    const payload = await fixturePayload(page, count)
    const pattern = `**/api/gallery/fixture/baseline-${count}`
    await page.route(pattern, (route) => route.fulfill({ status: 200, contentType: 'application/json', body: payload.body }))
    await page.route('**/__baseline/photo-*.jpg', (route) => {
      const index = Number(route.request().url().match(/photo-(\d+)\.jpg/)?.[1] ?? 0)
      return route.fulfill({ status: 200, contentType: 'image/jpeg', body: payload.jpegs[index]! })
    })
    process.stderr.write(`  fixture ${count}: manifest ready (${(payload.body.length / 1e3).toFixed(0)} kB)\n`)
    await page.goto(`https://localhost/?owner=fixture&slug=baseline-${count}`, { waitUntil: 'domcontentloaded' })
    const curtain = page.locator('[data-curtain]')
    await curtain.waitFor({ state: 'visible', timeout: 60_000 }).catch(async (error) => {
      process.stderr.write(`  fixture ${count}: curtain never appeared — ${JSON.stringify(await page.evaluate(() => ({ url: location.href, text: document.body.innerText.slice(0, 200) })).catch(() => null))}\n`)
      throw error
    })
    await curtain.click()
    await curtain.waitFor({ state: 'hidden', timeout: 30_000 })
    await page.locator('[data-stage]').waitFor({ state: 'visible', timeout: 30_000 })
    await page.waitForTimeout(3000)
    const mounted = await page.evaluate(() => ({ images: document.images.length, frames: document.querySelectorAll('[data-frame], .viewer-frame').length }))
    const memory = await runProbe('memory', page)
    process.stderr.write(`  fixture ${count}: ${mounted.images} images, PSS ${(memory as { totalPssKb: number | null }).totalPssKb} kB\n`)
    return { count, mounted, memory }
  } finally { await session.release() }
}

const settle = () => new Promise((r) => setTimeout(r, 2500))
const recordedAt = new Date().toISOString()
const localDate = new Date(Date.now() - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 10)
const skipColdStart = args.includes('--no-cold-start')
const skipFixtures = args.includes('--no-fixtures')
// The serial stays out of committed baselines; the model identifies the phone.
const record: Record<string, unknown> = { ...facts, recordedAt, poses: {} }
if (!skipColdStart) {
  process.stderr.write(`recording ${facts.model} (Android ${facts.androidRelease}) — cold starts…\n`)
  record.coldStart = coldStarts(5)
}
launch()

for (const pose of poses) {
  if (pose !== poses[0]) await waitForEnter(`Set the phone to "${pose}".`)
  await settle()
  const session = await connect(device.serial, port)
  try {
    const probes: Record<string, unknown> = {}
    for (const name of probeNames) probes[name] = await runProbe(name, session.page, { openSheet: name === 'blur' })
    ;(record.poses as Record<string, unknown>)[pose] = probes
    process.stderr.write(`  ${pose}: ${probeNames.join(', ')} done\n`)
  } finally { await session.release() }
}

try {
  if (!skipFixtures && (poses.includes('flat') || poses.length === 1)) {
    if (poses[poses.length - 1] !== 'flat') await waitForEnter('Open the phone flat for the fixture galleries.')
    record.fixtures = { '100': await openFixture(100), '1000': await openFixture(1000) }
  }
} finally {
  // Leave the app on its normal startup, not the fixture URL — also when a
  // fixture failed or timed out.
  launch()
}

const slug = facts.model.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
const stem = `${slug}-android${facts.androidRelease}-${localDate}`
mkdirSync(outDir, { recursive: true })
// Same-day runs add to the file: a pose recorded after folding keeps the
// flat poses, cold starts and fixtures already in it. Only two runs with the
// same detected WebView share a file; an undetected version ("unknown")
// never merges and never overwrites existing measurements.
const detected = facts.webviewVersion !== 'unknown'
const suffix = String(facts.webviewVersion).replace(/[^a-z0-9.]+/gi, '-')
let file = `${stem}.json`
let previous: Record<string, unknown> = {}
const readHeld = (name: string) => JSON.parse(readFileSync(`${outDir}${name}`, 'utf8')) as Record<string, unknown>
if (existsSync(`${outDir}${file}`)) {
  const held = readHeld(file)
  if (detected && held.webviewVersion === facts.webviewVersion) previous = held
  else {
    file = `${stem}-webview${suffix}.json`
    process.stderr.write(`WebView ${detected ? `changed (${String(held.webviewVersion)} → ${facts.webviewVersion})` : 'undetected'}; writing a separate file\n`)
    if (existsSync(`${outDir}${file}`)) {
      const same = readHeld(file)
      if (detected && same.webviewVersion === facts.webviewVersion) previous = same
      else {
        process.stderr.write(`refusing to overwrite docs/android-baselines/${file}: its WebView version (${String(same.webviewVersion)}) is not this run's (${facts.webviewVersion})\n`)
        process.exit(1)
      }
    }
  }
}
const merged = {
  ...previous, ...record,
  coldStart: record.coldStart ?? previous.coldStart,
  fixtures: record.fixtures ?? previous.fixtures,
  poses: { ...(previous.poses as Record<string, unknown> ?? {}), ...(record.poses as Record<string, unknown>) },
}
writeFileSync(`${outDir}${file}`, `${JSON.stringify(merged, null, 2)}\n`)
process.stderr.write(`wrote docs/android-baselines/${file}\n`)