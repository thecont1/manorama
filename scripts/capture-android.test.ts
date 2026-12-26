import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Behavioural tests for scripts/capture-android.sh against a stub adb.
 *
 * The script is a destructive-adjacent owner tool: the default run must
 * never uninstall (or clear data on) the owner's signed-in install,
 * --fresh-install is the only uninstall path, both APK installs are
 * replacement installs (-r, data-preserving), cleanup must put the
 * plain build back over the harness on success AND on signal exits,
 * and INT/TERM must exit nonzero after cleanup with the committed
 * capacitor.config.ts restored.
 *
 * Everything the script shells out to is stubbed on PATH (adb, curl,
 * bun/bunx, sleep, stat, sips) so the run completes in milliseconds
 * with no device, no server and no build. Stub APKs are plain files at
 * the script's fixed /tmp paths. Captures go to a scratch --out dir so
 * the committed demo-captures matrix is never overwritten.
 */

const REPO = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '')
const SCRIPT = join(REPO, 'scripts/capture-android.sh')
const CONFIG = join(REPO, 'capacitor.config.ts')
const HARNESS_APK = '/tmp/manorama-capture-harness.apk'
const PLAIN_APK = '/tmp/manorama-capture-plain.apk'

const STUB_ADB = `#!/usr/bin/env bash
printf 'adb %s\\n' "$*" >> "$ADB_LOG"
case "$*" in
  *devices*)
    printf 'stubdevice\\tdevice\\n'
    ;;
  *dumpsys\\ display*)
    if [[ "\${STUB_FOLDABLE:-0}" == 1 ]]; then
      printf "isActive=false, displayId=1, uniqueId='local:111'\\nisActive=true, displayId=0, uniqueId='local:222'\\n"
    fi
    ;;
  *getprop*)
    printf 'IN2025\\n'
    ;;
  *exec-out\\ screencap*)
    if [[ "\${STUB_FOLDABLE:-0}" == 1 && "$*" != *'-d 222'* ]]; then printf '[Warning] Multiple displays were found'; fi
    printf '\\x89PNG\\r\\n\\x1a\\n'
    head -c 300000 /dev/zero
    ;;
  *install*cap${'ture-harness'}.apk*)
    if [[ "\${STUB_HANG_HARNESS:-0}" == 1 ]]; then /bin/sleep 6; fi
    ;;
esac
exit 0
`

const STUB_CURL = `#!/usr/bin/env bash
case "$*" in
  */__capture/report*) printf '{"ready":true}\\n' ;;
esac
exit 0
`

const STUB_BUN = `#!/usr/bin/env bash
case "$*" in
  *capture-server.ts*) exec /bin/sleep 120 ;;
esac
exit 0
`

const STUB_BUNX = `#!/usr/bin/env bash
case "$*" in
  *"cap sync"*)
    if [[ "\${STUB_HANG_SYNC:-0}" == 1 ]]; then /bin/sleep 6; fi
    ;;
esac
exit 0
`

const stubDir = mkdtempSync(join(tmpdir(), 'capture-stub-bin-'))
const outDir = mkdtempSync(join(tmpdir(), 'capture-stub-out-'))
const adbLog = join(stubDir, 'adb.log')
const createdApks: string[] = []

const writeStub = (name: string, body: string) => {
  const path = join(stubDir, name)
  writeFileSync(path, body)
  chmodSync(path, 0o755)
}

beforeAll(() => {
  writeStub('adb', STUB_ADB)
  writeStub('curl', STUB_CURL)
  writeStub('bun', STUB_BUN)
  writeStub('bunx', STUB_BUNX)
  writeStub('sleep', '#!/usr/bin/env bash\nexit 0\n')
  writeStub('stat', '#!/usr/bin/env bash\nprintf \'300000\\n\'\n')
  writeStub('sips', '#!/usr/bin/env bash\nexit 0\n')
  for (const apk of [HARNESS_APK, PLAIN_APK]) {
    if (!existsSync(apk)) {
      writeFileSync(apk, 'stub apk\n')
      createdApks.push(apk)
    }
  }
  mkdirSync(outDir, { recursive: true })
})

afterAll(() => {
  rmSync(stubDir, { recursive: true, force: true })
  rmSync(outDir, { recursive: true, force: true })
  for (const apk of createdApks) rmSync(apk, { force: true })
})

interface RunResult {
  code: number | null
  stdout: string
  stderr: string
  log: string[]
}

const runScript = (args: string[], env: Record<string, string> = {}, signal?: { match: string; name: 'SIGINT' | 'SIGTERM' }) =>
  new Promise<RunResult>((resolve, reject) => {
    writeFileSync(adbLog, '')
    const child = spawn('bash', [SCRIPT, '--device', 'stubdevice', '--out', outDir, ...args], {
      env: {
        ...process.env,
        PATH: `${stubDir}:${process.env.PATH}`,
        ADB_LOG: adbLog,
        ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    let signalTimer: ReturnType<typeof setInterval> | undefined
    if (signal) {
      signalTimer = setInterval(() => {
        let log = ''
        try { log = readFileSync(adbLog, 'utf8') } catch { /* not yet */ }
        const configMutated = (() => { try { return readFileSync(CONFIG, 'utf8').includes('TEMPORARY - written') } catch { return false } })()
        if (log.includes(signal.match) || configMutated) {
          clearInterval(signalTimer)
          child.kill(signal.name)
        }
      }, 50)
    }
    child.on('error', (error) => { if (signalTimer) clearInterval(signalTimer); reject(error) })
    child.on('close', (code) => {
      if (signalTimer) clearInterval(signalTimer)
      let log: string[] = []
      try { log = readFileSync(adbLog, 'utf8').split('\n').filter(Boolean) } catch { /* no log */ }
      resolve({ code, stdout, stderr, log })
    })
  })

const indicesOf = (log: string[], needle: string) =>
  log.map((line, index) => (line.includes(needle) ? index : -1)).filter((index) => index !== -1)

describe('capture-android.sh (stub adb)', () => {
  test('default run: no uninstall, no data clear, replacement installs, plain build restored over harness', async () => {
    const { code, log } = await runScript(['--skip-build'])
    expect(code).toBe(0)
    expect(log.some((line) => line.includes('uninstall'))).toBe(false)
    expect(log.some((line) => line.includes('pm clear'))).toBe(false)

    const plainInstalls = indicesOf(log, `install -r ${PLAIN_APK}`)
    const harnessInstalls = indicesOf(log, `install -r ${HARNESS_APK}`)
    expect(plainInstalls.length).toBeGreaterThanOrEqual(2)
    expect(harnessInstalls).toHaveLength(1)
    // Plain first (state 01), harness second (states 02–06), plain again
    // in cleanup — the final install on the device is the bundled build.
    expect(plainInstalls[0]).toBeLessThan(harnessInstalls[0])
    expect(plainInstalls[plainInstalls.length - 1]).toBeGreaterThan(harnessInstalls[0])
    // Cleanup force-stops the harness before reinstalling the plain build.
    const restoreIndex = plainInstalls[plainInstalls.length - 1]
    expect(log.slice(harnessInstalls[0], restoreIndex).some((line) => line.includes('force-stop'))).toBe(true)
    // Forwarding removed last.
    const reverseRemove = indicesOf(log, 'reverse --remove')
    expect(reverseRemove.length).toBeGreaterThan(0)
    expect(reverseRemove[reverseRemove.length - 1]).toBeGreaterThan(restoreIndex)
  }, 60_000)

  test('--fresh-install uninstalls before installing the plain APK', async () => {
    const { code, log } = await runScript(['--skip-build', '--fresh-install'])
    expect(code).toBe(0)
    const uninstalls = indicesOf(log, `uninstall in.thecontrarian.manorama`)
    const plainInstalls = indicesOf(log, `install -r ${PLAIN_APK}`)
    expect(uninstalls).toHaveLength(1)
    expect(plainInstalls.length).toBeGreaterThanOrEqual(1)
    expect(uninstalls[0]).toBeLessThan(plainInstalls[0])
  }, 60_000)

  test('a foldable is captured from the screen that is showing, as a clean PNG', async () => {
    const { code, log } = await runScript(['--skip-build'], { STUB_FOLDABLE: '1' })
    expect(code).toBe(0)
    const shots = log.filter((line) => line.includes('exec-out screencap'))
    expect(shots).toHaveLength(6)
    expect(shots.every((line) => line.includes('screencap -d 222 -p'))).toBe(true)
    expect(readFileSync(join(outDir, '02-gallery-curtain.png')).subarray(1, 4).toString()).toBe('PNG')
  }, 60_000)

  test('SIGINT during the harness install exits 130 and cleanup restores the plain build', async () => {
    const { code, log } = await runScript(['--skip-build'], { STUB_HANG_HARNESS: '1' }, { match: `install -r ${HARNESS_APK}`, name: 'SIGINT' })
    expect(code).toBe(130)
    const harnessInstalls = indicesOf(log, `install -r ${HARNESS_APK}`)
    const plainInstalls = indicesOf(log, `install -r ${PLAIN_APK}`)
    expect(harnessInstalls.length).toBeGreaterThanOrEqual(1)
    expect(plainInstalls[plainInstalls.length - 1]).toBeGreaterThan(harnessInstalls[0])
  }, 60_000)

  test('SIGTERM during the harness build exits 143 and restores capacitor.config.ts', async () => {
    const original = readFileSync(CONFIG, 'utf8')
    try {
      const { code } = await runScript([], { STUB_HANG_SYNC: '1' }, { match: 'cap sync', name: 'SIGTERM' })
      expect(code).toBe(143)
      expect(readFileSync(CONFIG, 'utf8')).toBe(original)
    } finally {
      // Safety net: never leave the committed config mutated.
      writeFileSync(CONFIG, original)
    }
  }, 60_000)
})
