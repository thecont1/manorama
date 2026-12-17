/* One entry point for the on-device probes:
 *
 *   bun scripts/android-cdp/run.ts env-info
 *   bun scripts/android-cdp/run.ts env-info --device <serial> --pose flat
 *
 * Prints one JSON object to stdout; everything else goes to stderr.
 * See README.md for attaching a device. */
import { fileURLToPath } from 'node:url'
import { readdirSync } from 'node:fs'
import { adb, selectDevice } from './adb'
import { connect } from './connect'

type Probe = { name: string; run: (page: import('@playwright/test').Page, serial: string, options: { openSheet: boolean; out?: string; label?: string }) => Promise<unknown> }

const probesDir = new URL('./probes/', import.meta.url)
const available = readdirSync(fileURLToPath(probesDir))
  .filter((file) => file.endsWith('.ts') && !file.endsWith('.test.ts'))
  .map((file) => file.replace(/\.ts$/, ''))
  .sort()

const usage = () => {
  process.stderr.write(`usage: bun scripts/android-cdp/run.ts <probe> [--device <serial>] [--pose flat|half-fold|cover] [--port 9223] [--open-sheet] [--out file.png] [--label text]\nprobes: ${available.join(', ')}\n`)
}

const args = process.argv.slice(2)
const flags = new Set(['device', 'pose', 'port', 'out', 'label'])
const flag = (name: string): string | undefined => {
  const index = args.indexOf(`--${name}`)
  if (index < 0) return undefined
  const value = args[index + 1]
  // A following flag is not this one's operand; a missing operand is an error.
  if (value === undefined || value.startsWith('--')) throw new Error(`--${name} needs a value`)
  return value
}
const positional = args.filter((arg, index) => !arg.startsWith('--') && !(index > 0 && flags.has(args[index - 1]!.slice(2))))

if (args.includes('--help') || args.includes('-h')) { usage(); process.exit(0) }
if (positional.length !== 1 || !available.includes(positional[0]!)) {
  usage()
  process.stderr.write(positional[0] ? `unknown probe: ${positional[0]}\n` : 'a probe name is required\n')
  process.exit(2)
}

let pose: string | undefined, out: string | undefined, label: string | undefined, portArg: string | undefined
try {
  pose = flag('pose'); out = flag('out'); label = flag('label'); portArg = flag('port')
} catch (error) {
  process.stderr.write(`${(error as Error).message}\n`); process.exit(2)
}
const port = Number(portArg ?? process.env.ANDROID_CDP_PORT ?? 9223)
// tcp:0 would make adb allocate a port we then never learn; fractions and
// NaN are not ports at all.
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  process.stderr.write(`invalid port: ${flag('port') ?? process.env.ANDROID_CDP_PORT}\n`)
  process.exit(2)
}
const main = async () => {
  const device = selectDevice(adb(['devices', '-l']), flag('device'))
  const probe = (await import(new URL(`./probes/${positional[0]}.ts`, import.meta.url).href)) as Probe
  const session = await connect(device.serial, port)
  try {
    const result = await probe.run(session.page, device.serial, { openSheet: args.includes('--open-sheet'), out, label })
    process.stdout.write(`${JSON.stringify({ probe: probe.name ?? positional[0], device: device.serial, ...(pose ? { pose } : {}), recordedAt: new Date().toISOString(), result }, null, 2)}\n`)
  } finally {
    await session.release()
  }
}
// A missing device or a stopped app is an operator condition, not a crash:
// one line on stderr, no stack.
main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exit(1)
})