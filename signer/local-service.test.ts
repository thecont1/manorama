import { describe, expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { createService, loadServiceKey } from './local-service'
import { buildProtectedHeader, buildSigStructure } from './reconstruct'

// The service answers the accept fixture end to end: a real envelope,
// validated by the real validator, signed over the oracle-proven
// reconstruction. Transport fields in the fixture are synthetic by design —
// the test rewrites them with the service's own challenge and enrolment
// digest, which is exactly what a real client does.
const dir = fileURLToPath(new URL('./fixtures/local-service', import.meta.url))
const material = await loadServiceKey(dir)
const service = createService(material)

const acceptBytes = new Uint8Array(
  await Bun.file(new URL('./fixtures/accept-mcs1.bin', import.meta.url)).arrayBuffer(),
)

async function challengeHex(): Promise<string> {
  const res = await service.fetch(new Request('http://local/challenge', { method: 'POST' }))
  expect(res.status).toBe(200)
  return (await res.json()).challenge
}

function preparedEnvelope(challenge: string): Uint8Array {
  const wire = new Uint8Array(acceptBytes)
  wire.set(Buffer.from(challenge, 'hex'), 4)
  wire.set(material.leafSha256, 36)
  return wire
}

async function postSign(body: Uint8Array): Promise<Response> {
  return service.fetch(new Request('http://local/sign', { method: 'POST', body }))
}

describe('local conformance service', () => {
  test('serves its chain', async () => {
    const res = await service.fetch(new Request('http://local/chain'))
    const body = await res.json()
    expect(body.chain.length).toBe(2)
    expect(Buffer.from(body.chain[0], 'base64').equals(Buffer.from(material.chain[0]))).toBe(true)
  })

  test('signs the accept fixture — and the signature verifies', async () => {
    const challenge = await challengeHex()
    const res = await postSign(preparedEnvelope(challenge))
    expect(res.status).toBe(200)
    const signature = new Uint8Array(await res.arrayBuffer())
    expect(signature.length).toBe(64) // P1363 r‖s

    // Cryptographic proof: the signature verifies over the reconstruction
    // of the fixture's claim, under the service's own leaf key.
    const oracle = JSON.parse(await Bun.file(new URL('./fixtures/cose-oracle.json', import.meta.url)).text())
    const key = await crypto.subtle.importKey(
      'raw',
      new Uint8Array(Buffer.from(oracle.leafPublicKeyP256, 'base64')),
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify'],
    )
    // the fixture envelope's claim payload: first u16 length at offset 69
    const wire = preparedEnvelope(await challengeHex())
    const claimLen = (wire[69] << 8) | wire[70]
    const claim = wire.slice(71, 71 + claimLen)
    const tbs = buildSigStructure(buildProtectedHeader(material.chain), claim)
    const ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, signature, tbs)
    expect(ok).toBe(true)
  })

  test('a replayed challenge is rejected', async () => {
    const challenge = await challengeHex()
    const first = await postSign(preparedEnvelope(challenge))
    expect(first.status).toBe(200)
    const replay = await postSign(preparedEnvelope(challenge))
    expect(replay.status).toBe(422)
    expect((await replay.json()).error).toBe('challenge')
  })

  test('a foreign certificate digest is rejected', async () => {
    const challenge = await challengeHex()
    const wire = new Uint8Array(acceptBytes)
    wire.set(Buffer.from(challenge, 'hex'), 4)
    wire.set(new Uint8Array(32), 36) // zero digest — nothing enrolled
    const res = await postSign(wire)
    expect(res.status).toBe(422)
    expect((await res.json()).error).toBe('enrolment')
  })

  test('a corrupted claim is rejected at validation, never signed', async () => {
    const challenge = await challengeHex()
    const wire = preparedEnvelope(challenge)
    wire[100] ^= 0xff // inside the claim payload
    const res = await postSign(wire)
    expect(res.status).toBe(422)
    expect(['validation', 'framing']).toContain((await res.json()).error)
  })
})

describe('local service hardening', () => {
  // Isolated instances: the cap and expiry probes fill and age the pending
  // set, and the shared service above must stay pristine.
  test('an oversized body is refused as framing, and the read stops at the cap', async () => {
    const fresh = createService(material)
    // The one-shot body proves the refusal; the streamed body proves the
    // boundary: its chunks materialize only when pulled, so bytes produced
    // measure bytes consumed.
    const res = await fresh.fetch(new Request('http://local/sign', {
      method: 'POST',
      body: new Uint8Array(5000),
    }))
    expect(res.status).toBe(422)
    expect((await res.json()).error).toBe('framing')

    let produced = 0
    const chunks = 8
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (produced >= chunks * 1024) { controller.close(); return }
        produced += 1024
        controller.enqueue(new Uint8Array(1024))
      },
    })
    const out = await fresh.fetch(new Request('http://local/sign', {
      method: 'POST',
      body: stream,
      // undici's contract for streaming bodies; bun honours the same shape.
      ...({ duplex: 'half' } as object),
    }))
    expect(out.status).toBe(422)
    // 8,192 bytes were on offer; the cap trips inside the fifth kilobyte
    // chunk at the latest, and nothing beyond it may be pulled.
    expect(produced).toBeLessThan(chunks * 1024)
  })

  test('an expired challenge is rejected', async () => {
    const fresh = createService(material)
    const res = await fresh.fetch(new Request('http://local/challenge', { method: 'POST' }))
    const { challenge } = await res.json()
    const realNow = Date.now
    Date.now = () => realNow() + 120_000
    try {
      const out = await fresh.fetch(new Request('http://local/sign', {
        method: 'POST',
        body: preparedEnvelope(challenge),
      }))
      expect(out.status).toBe(422)
      expect((await out.json()).error).toBe('challenge')
    } finally {
      Date.now = realNow
    }
  })

  test('the pending set is capped — the cap-plus-one issue is refused', async () => {
    const fresh = createService(material)
    for (let i = 0; i < 1024; i++) {
      const res = await fresh.fetch(new Request('http://local/challenge', { method: 'POST' }))
      expect(res.status).toBe(200)
    }
    const over = await fresh.fetch(new Request('http://local/challenge', { method: 'POST' }))
    expect(over.status).toBe(429)
  })

  test('expired entries yield capacity again', async () => {
    const fresh = createService(material)
    const realNow = Date.now
    Date.now = () => realNow() - 120_000 // issued in the past, already stale
    try {
      for (let i = 0; i < 1024; i++) {
        const res = await fresh.fetch(new Request('http://local/challenge', { method: 'POST' }))
        expect(res.status).toBe(200)
      }
    } finally {
      Date.now = realNow
    }
    // the sweep on the next issue reclaims every stale entry — no 429
    const res = await fresh.fetch(new Request('http://local/challenge', { method: 'POST' }))
    expect(res.status).toBe(200)
  })
})
