// The local conformance service — the pause's other half, runnable on any
// machine with bun. This is not a mock of the signing service: the
// validation path is the exact signer/ library the production contract
// pins, and the reconstruction is the oracle-proven one. What is local is
// everything the production execution plan specifies separately: no
// session, no installation proof, no key service — a throwaway key on disk
// signs, and the rate limits are absent. The semantic loop — envelope in,
// full validation, reconstruction, signature out — is the real one.

import { fileURLToPath } from 'node:url'
import { parseSigningEnvelope } from './contract'
import { validateServiceInput } from './validate'
import { buildProtectedHeader, buildSigStructure } from './reconstruct'

const b64 = (s: string) => new Uint8Array(Buffer.from(s, 'base64'))

export type ServiceKey = {
  chain: Uint8Array[]
  leafSha256: Uint8Array
  protectedHeader: Uint8Array
  key: CryptoKey
}

export async function loadServiceKey(dir: string): Promise<ServiceKey> {
  const leafDer = new Uint8Array(await Bun.file(`${dir}/leaf.der`).arrayBuffer())
  const caDer = new Uint8Array(await Bun.file(`${dir}/ca.der`).arrayBuffer())
  const pem = await Bun.file(`${dir}/key-pkcs8.pem`).text()
  const der = b64(pem.replace(/-----[^-]+-----/g, '').replace(/\s/g, ''))
  const key = await crypto.subtle.importKey(
    'pkcs8',
    der,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign'],
  )
  const chain = [leafDer, caDer]
  return {
    chain,
    leafSha256: new Uint8Array(await crypto.subtle.digest('SHA-256', leafDer)),
    protectedHeader: buildProtectedHeader(chain),
    key,
  }
}

// Challenges are single-use even here: the envelope carries one, and the
// replay path is part of what the loop demonstrates. They are also
// bounded and expiring — an unauthenticated endpoint that accretes state
// forever is a memory leak even on loopback, and modelling the production
// posture honestly costs little. Session binding remains the production
// layer's concern, documented as absent.
const CHALLENGE_TTL_MS = 60_000
const CHALLENGE_CAP = 1024
// The framing layer caps an envelope at 4,177 bytes; nothing larger is
// ever a signing request, so it is refused before its bytes are read.
const BODY_CAP = 4177

export function createService(material: ServiceKey) {
  const pending = new Map<string, number>()
  const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')

  // The read itself is bounded: the moment the bytes cross the cap the
  // stream is cancelled and the rest of the body is never pulled. The
  // content-length gate above is only the cheap first refusal — a chunked
  // body need not declare anything, so the read is the real boundary.
  async function boundedBody(request: Request): Promise<Uint8Array | null> {
    if (!request.body) return new Uint8Array(0)
    const reader = request.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.length
      if (total > BODY_CAP) {
        await reader.cancel().catch(() => {})
        return null
      }
      chunks.push(value)
    }
    const out = new Uint8Array(total)
    let at = 0
    for (const chunk of chunks) {
      out.set(chunk, at)
      at += chunk.length
    }
    return out
  }

  async function sign(request: Request): Promise<Response> {
    const length = Number(request.headers.get('content-length') ?? 0)
    if (length > BODY_CAP) {
      return Response.json({ error: 'framing' }, { status: 422 })
    }
    const bounded = await boundedBody(request)
    if (bounded === null) {
      return Response.json({ error: 'framing' }, { status: 422 })
    }
    const body = bounded
    let envelope
    try {
      envelope = parseSigningEnvelope(body)
    } catch {
      return Response.json({ error: 'framing' }, { status: 422 })
    }
    const challengeHex = hex(envelope.challenge)
    const issued = pending.get(challengeHex)
    pending.delete(challengeHex)
    if (issued === undefined || Date.now() - issued > CHALLENGE_TTL_MS) {
      return Response.json({ error: 'challenge' }, { status: 422 })
    }
    if (hex(envelope.certificateSha256) !== hex(material.leafSha256)) {
      return Response.json({ error: 'enrolment' }, { status: 422 })
    }
    const result = await validateServiceInput(envelope.claim, envelope.assertions)
    if (!result.ok) {
      return Response.json({ error: 'validation', violations: result.violations }, { status: 422 })
    }
    const tbs = buildSigStructure(material.protectedHeader, envelope.claim)
    const signature = await crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      material.key,
      tbs,
    )
    return new Response(signature, { headers: { 'content-type': 'application/octet-stream' } })
  }

  return {
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url)
      if (url.pathname === '/chain' && request.method === 'GET') {
        return Response.json({ chain: material.chain.map((c) => Buffer.from(c).toString('base64')) })
      }
      if (url.pathname === '/challenge' && request.method === 'POST') {
        // Sweep before issuing: expiry is what makes the cap honest.
        const now = Date.now()
        for (const [key, at] of pending) {
          if (now - at > CHALLENGE_TTL_MS) pending.delete(key)
        }
        if (pending.size >= CHALLENGE_CAP) {
          return Response.json({ error: 'busy' }, { status: 429 })
        }
        const challenge = crypto.getRandomValues(new Uint8Array(32))
        pending.set(hex(challenge), now)
        return Response.json({ challenge: hex(challenge) })
      }
      if (url.pathname === '/sign' && request.method === 'POST') return sign(request)
      return new Response('not found', { status: 404 })
    },
  }
}

// Standing the server up is the driver's business; the module stays
// importable for tests. `bun signer/local-service.ts <port>` is the
// direct form.
if (import.meta.main) {
  const port = Number(process.argv[2] ?? 8790)
  const dir = fileURLToPath(new URL('./fixtures/local-service', import.meta.url))
  const material = await loadServiceKey(dir)
  const service = createService(material)
  // Loopback, explicitly: this service holds a signing key and issues
  // single-use challenges, and Bun.serve otherwise binds every interface.
  // Nothing remote may ever reach it — a client on another machine is a
  // misuse, not a supported shape.
  Bun.serve({ port, hostname: '127.0.0.1', fetch: service.fetch })
  console.log(`local conformance service on 127.0.0.1:${port}`)
}
