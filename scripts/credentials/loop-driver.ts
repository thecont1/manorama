// The loop, driven end to end — the development proof of the pause
// architecture documented in docs/credentials-pause-architecture.md.
//
// The driver plays the host: it stands up the local conformance service,
// spawns the real helper at the sign command, mediates the pause over the
// framed protocol, and verifies the finished photograph independently.
// Nothing is mocked: the helper is the shipped binary, the validation is
// the signer/ library, the signature is real ECDSA over the oracle-proven
// reconstruction. What is local is the service's key and the absence of
// sessions — documented in signer/local-service.ts.
//
// Usage: bun scripts/credentials/loop-driver.ts <helper> <models> <photo> <outdir>

import { spawn } from 'bun'

const [helper, models, photo, outdir] = process.argv.slice(2)
if (!helper || !models || !photo || !outdir) {
  console.error('usage: bun scripts/credentials/loop-driver.ts <helper> <models> <photo> <outdir>')
  process.exit(2)
}

function frame(type: number, payload: Uint8Array): Uint8Array {
  const body = new Uint8Array(payload.length + 1)
  body[0] = type
  body.set(payload, 1)
  const out = new Uint8Array(body.length + 4)
  new DataView(out.buffer).setUint32(0, body.length)
  out.set(body, 4)
  return out
}

// A frame reader over a stream. Stream chunks do not respect frame
// boundaries — a read may deliver a partial frame or several at once.
// Each frame buffer is allocated once and filled by offset; bytes past a
// frame's end carry over to the next frame rather than dragging the whole
// accumulation through a copy per chunk.
function frameReader(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader()
  let excess = new Uint8Array(0)
  const exact = async (n: number): Promise<Uint8Array> => {
    const out = new Uint8Array(n)
    let filled = 0
    if (excess.length > 0) {
      const take = Math.min(n, excess.length)
      out.set(excess.subarray(0, take), 0)
      filled = take
      excess = excess.slice(take)
    }
    while (filled < n) {
      const { done, value } = await reader.read()
      if (done) throw new Error('stream ended mid-frame')
      const take = Math.min(n - filled, value.length)
      out.set(value.subarray(0, take), filled)
      filled += take
      if (take < value.length) excess = value.slice(take)
    }
    return out
  }
  return async function readFrame(expect: number): Promise<Uint8Array> {
    const head = await exact(4)
    const len = new DataView(head.buffer, head.byteOffset).getUint32(0)
    const body = await exact(len)
    if (body[0] !== expect) throw new Error(`frame type ${body[0]}, wanted ${expect}`)
    return body.slice(1)
  }
}

const PORT = 8791

// Refuse to test against an orphan: if something already answers on the
// port, it is a leftover service — or worse, the wrong one — and either
// way the loop would prove nothing about the child started here.
try {
  const res = await fetch(`http://127.0.0.1:${PORT}/chain`, { signal: AbortSignal.timeout(1000) })
  if (res.ok) {
    console.error(`port ${PORT} already serves /chain — a service is already running; refusing to test against it`)
    process.exit(1)
  }
} catch {
  // nothing there — exactly what a fresh run needs
}

// the service, as a separate process — the same shape production mediation
// will have, where the service is not the host
const serviceProc = spawn(['bun', 'signer/local-service.ts', String(PORT)], {
  cwd: decodeURIComponent(new URL('../../', import.meta.url).pathname),
  stdout: 'ignore',
  stderr: 'inherit',
})

let helper_proc: ReturnType<typeof spawn> | null = null
let exitCode = 0
try {
  // readiness: poll /chain, but a dead child is a failed startup, not a
  // reason to keep waiting
  let chain: string[] | null = null
  for (let i = 0; i < 50 && !chain; i++) {
    if (serviceProc.exitCode !== null) throw new Error(`service exited during startup with ${serviceProc.exitCode}`)
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/chain`)
      if (res.ok) chain = (await res.json()).chain
    } catch {}
    if (!chain) await new Promise((r) => setTimeout(r, 100))
  }
  if (!chain) throw new Error('service did not come up')

  const challengeRes = await fetch(`http://127.0.0.1:${PORT}/challenge`, { method: 'POST' })
  const { challenge } = await challengeRes.json()
  console.log('service up — chain fetched, challenge issued')

  helper_proc = spawn([helper, 'sign', models], {
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'inherit',
  })
  const params = new TextEncoder().encode(JSON.stringify({ challenge, chain }))
  const photoBytes = new Uint8Array(await Bun.file(photo).arrayBuffer())
  console.log(`photo: ${photoBytes.length} bytes`)

  await helper_proc.stdin.write(frame(0x50, params)) // P
  await helper_proc.stdin.write(frame(0x44, photoBytes)) // D
  await helper_proc.stdin.flush()
  console.log('input frames written — the helper is building the claim now')

  const readFrame = frameReader(helper_proc.stdout)
  const envelope = await readFrame(0x45) // E
  console.log(`THE PAUSE: envelope frame arrived, ${envelope.length} bytes — the photo never left the process`)
  console.log(`  magic: ${Buffer.from(envelope.slice(0, 4)).toString()}, count: ${envelope[68]}, challenge matches: ${Buffer.from(envelope.slice(4, 36)).toString('hex') === challenge}`)

  const signRes = await fetch(`http://127.0.0.1:${PORT}/sign`, { method: 'POST', body: envelope })
  if (!signRes.ok) throw new Error(`service rejected: ${await signRes.text()}`)
  const signature = new Uint8Array(await signRes.arrayBuffer())
  console.log(`service validated and signed — ${signature.length}-byte signature returned`)

  await helper_proc.stdin.write(frame(0x53, signature)) // S
  await helper_proc.stdin.flush()
  const output = await readFrame(0x4f) // O
  const result = JSON.parse(new TextDecoder().decode(output))
  if (result.error) throw new Error(`helper error: ${result.error}`)

  await Bun.write(`${outdir}/loop-signed.jpg`, Buffer.from(result.jpeg, 'base64'))
  await Bun.write(`${outdir}/loop-envelope.bin`, envelope)
  console.log('signed photo written — independent verification:')

  const check = spawn([helper, 'check', models], { stdin: 'pipe', stdout: 'pipe' })
  check.stdin.write(Buffer.from(result.jpeg, 'base64'))
  check.stdin.end()
  const verdictText = await new Response(check.stdout).text()
  const checkExit = await check.exited
  if (checkExit !== 0) throw new Error(`verification check exited ${checkExit}`)
  const verdict = JSON.parse(verdictText)
  console.log('  check:', JSON.stringify({ status: verdict.status, location: verdict.location, complete: verdict.complete, width: verdict.width, height: verdict.height }))
  console.log(`  watermark recovered after simulated forwarding: ${result.recovered}`)
  console.log(`  digest: ${result.digest}`)

  // The verdict is asserted, not narrated: a signed copy that does not
  // verify, a location leak, an incomplete scan or a lost watermark each
  // fail the loop, however tidy the output above them looked.
  const failures: string[] = []
  if (!['trusted', 'unlisted'].includes(verdict.status)) failures.push(`status ${verdict.status} — the credential is unusable`)
  if (verdict.location !== false) failures.push('location reported in the signed copy')
  if (verdict.complete !== true) failures.push('verification incomplete')
  if (result.recovered !== true) failures.push('watermark did not survive simulated forwarding')
  if (failures.length) throw new Error(`verification failed: ${failures.join('; ')}`)
  console.log('THE LOOP IS CLOSED — pause, validation, signature, embedding, verification.')
} catch (error) {
  console.error(error instanceof Error ? error.message : error)
  exitCode = 1
} finally {
  // Both children stop on every path — success, rejection, exception. An
  // orphaned service answers the next run's readiness probe, which is how
  // testing against the wrong service happens.
  helper_proc?.kill()
  serviceProc.kill()
}
process.exit(exitCode)
