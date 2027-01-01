// Fixture assembly — package P3 of docs/credentials-fixture-generation-plan.md.
// Reads a trial output, proves the extraction, and writes:
//   signer/fixtures/accept-mcs1.bin      the MCS1 envelope with real payloads
//   signer/fixtures/accept-manifest.json provenance and expected verdicts
//
// Transport fields are synthetic by construction and labelled as such: the
// fixture exercises framing and semantic validation, never authentication.

import { extractStore, proveExtraction } from './extract'
import { buildSigningEnvelope } from './envelope'
import { parseSigningEnvelope } from './contract'

const helper = process.argv[2]
const models = process.argv[3]
const input = process.argv[4]
const outDir = process.argv[5] ?? 'signer/fixtures'
if (!helper || !models || !input) {
  console.error('usage: bun generate-fixture.ts <helper-binary> <models-dir> <input.jpg> [out-dir]')
  process.exit(1)
}

const inputBytes = new Uint8Array(await Bun.file(input).arrayBuffer())
const proc = Bun.spawnSync([helper, 'trial', models], { stdin: inputBytes })
if (proc.exitCode !== 0) {
  console.error('helper trial failed:', proc.stderr.toString())
  process.exit(1)
}
const trial = JSON.parse(proc.stdout.toString())
if (trial.error) {
  console.error('helper trial error:', trial.error)
  process.exit(1)
}

const storeBytes = new Uint8Array(Buffer.from(trial.store, 'base64'))
const extracted = extractStore(storeBytes)
const proof = await proveExtraction(extracted)

// Clearly-labelled synthetic transport values — 32 bytes each, ASCII.
const synthetic = (label: string): Uint8Array => {
  const out = new Uint8Array(32)
  for (let i = 0; i < 32; i += 1) out[i] = label.charCodeAt(i % label.length) & 0x7f
  return out
}
const challenge = synthetic('SYNTHETIC-CHALLENGE-NOT-AUTH')
const certificateSha256 = synthetic('SYNTHETIC-CERT-DIGEST-TEST')

const envelope = buildSigningEnvelope({
  policy: 'share-minimal-v1',
  challenge,
  certificateSha256,
  claim: extracted.claimBytes,
  assertions: extracted.assertions.map((a) => a.bytes),
})

// The fixture must round-trip through the parser byte-identically —
// the framing contract's own definition of well-formed.
const parsed = parseSigningEnvelope(envelope)
const rebuilt = buildSigningEnvelope(parsed)
if (!Buffer.from(rebuilt).equals(Buffer.from(envelope))) {
  console.error('envelope does not round-trip — assembly is wrong')
  process.exit(1)
}

const sha256hex = async (bytes: Uint8Array) =>
  Buffer.from(await crypto.subtle.digest('SHA-256', bytes as BufferSource)).toString('hex')

const inputDigest = await sha256hex(inputBytes)
const envelopeDigest = await sha256hex(envelope)

await Bun.write(`${outDir}/accept-mcs1.bin`, envelope)
const manifest = {
  fixture: 'accept-mcs1',
  generated: new Date().toISOString(),
  provenance: {
    input,
    inputSha256: inputDigest,
    helperVersion: '0.1.0',
    trialStoreId: trial.id,
    trialSignedDigest: trial.digest,
    extractionProof: `${proof.checked} assertion references recomputed exactly`,
  },
  transportFields: {
    challenge: 'synthetic — ASCII pattern, not an authentication value',
    certificateSha256: 'synthetic — ASCII pattern, not a real enrolment digest',
  },
  payloads: {
    claimBytes: extracted.claimBytes.length,
    assertions: extracted.assertions.map((a) => ({ label: a.label, bytes: a.bytes.length })),
    totalPayloadBytes: extracted.claimBytes.length + extracted.assertions.reduce((s, a) => s + a.bytes.length, 0),
  },
  envelopeSha256: envelopeDigest,
  envelopeBytes: envelope.length,
  expectedVerdicts: {
    framing: 'accept — parses and round-trips byte-identically',
    serviceSemantic: 'accept — exact helper construction',
    registryAdmission: 'accept — within the broader registry family',
  },
}
await Bun.write(`${outDir}/accept-manifest.json`, JSON.stringify(manifest, null, 2) + '\n')
console.log('fixture written:', `${outDir}/accept-mcs1.bin`, envelope.length, 'bytes')
console.log('envelope sha256:', envelopeDigest)
console.log('payload total:', manifest.payloads.totalPayloadBytes, 'bytes (cap 4096)')
