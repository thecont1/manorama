// Integration test only. No production configuration, external HTTP or user account.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createHash, X509Certificate } from 'node:crypto'
import { spawnSync } from 'node:child_process'

const [, , registry, photo] = process.argv
assert(registry && photo, 'Pass the c2pa-viewer checkout and an eligible JPEG fixture')
const root = resolve(registry)
const { nodeWasmEngine: engine } = await import(root + '/scripts/lib/node-wasm-engine.mjs')
const { sqliteD1, memoryBucket } = await import(root + '/scripts/lib/sqlite-d1.mjs')
const { registerStore, verifyReceipt, withdrawStore } = await import(root + '/api/src/registration-service.js')
const { byBindingHandler } = await import(root + '/api/src/resolution.js')
const sha = b => createHash('sha256').update(b).digest('hex')
const worker = (cmd, input) => {
  const res = spawnSync('crates/durable/target/release/manorama-credentials',
    [cmd, root + '/spikes/trustmark/models'], { input, maxBuffer: 200 * 1024 ** 2 })
  assert.equal(res.status, 0)
  return JSON.parse(res.stdout.toString())
}
const input = readFileSync(photo)
assert.equal(worker('check', input).eligible, true)
const result = worker('trial', input)
assert.equal(result.error, undefined)
const signed = Buffer.from(result.jpeg, 'base64')
const store = Buffer.from(result.store, 'base64')
const { secret, bits, id } = result
assert.equal(sha(store), id)
assert.equal(sha(signed), result.digest)
assert.match(bits, /^[01]{61}$/)
assert.match(secret, /^[a-zA-Z0-9_-]{43}$/)
assert.equal(store.includes(Buffer.from(secret)), false)
// Check the actual salted JUMBF box, independently of the SDK's URL resolution.
// A placeholder digest here can otherwise pass a normal signature check.
const offset = store.indexOf(Buffer.from('c2pa.soft-binding\0')) - 33
assert(offset >= 0 && store.toString('ascii', offset + 4, offset + 8) === 'jumb')
const end = offset + store.readUInt32BE(offset)
assert(end <= store.length)
const bindingHash = sha(store.subarray(offset + 8, end))
const handle = await engine.read(new Uint8Array(signed), 'image/jpeg', { verify: {remote_manifest_fetch: false, ocsp_fetch: false} })
const manifest = handle.store.manifests[handle.store.active_manifest]
const actions = manifest.assertions.find(a => a.label === 'c2pa.actions.v2').data.actions
const related = actions.find(a => a.action === 'c2pa.watermarked.bound').parameters.relatedAssertions
assert.equal(related.length, 1)
assert.equal(related[0].url, 'self#jumbf=c2pa.assertions/c2pa.soft-binding')
const h = related[0].hash
const rawHash = typeof h === 'string' ? Buffer.from(h.match(/^b64'(.+)'$/)[1], 'base64') : Buffer.from(h)
assert.equal(rawHash.toString('hex'), bindingHash)
handle.dispose()
const fixture = name => readFileSync(root + '/fixtures/registry/' + name)
const forwarded = fixture('share-copy-recompressed.jpg')
const resolveRecord = bytes => {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(bytes.length)
  return worker('resolve', Buffer.concat([length, bytes, forwarded]))
}
assert.equal(worker('candidate', forwarded).bits.length, 61)
assert.deepEqual(resolveRecord(fixture('minimal-p.c2pa')), {fileMatches: false, trusted: false})
const saved = fixture('share-copy.jpg')
const size = Buffer.alloc(4)
size.writeUInt32BE(saved.length)
assert.deepEqual(worker('compare',Buffer.concat([size,saved,forwarded])), {fileMatches:false,trusted:false})
assert.deepEqual(worker('compare',Buffer.concat([size,saved,saved])), {identical:true})
assert.equal(resolveRecord(store).error, 'binding')
assert.equal(worker('check', readFileSync(root + '/fixtures/signed-gps.jpg')).location, true)
assert.equal(worker('check', signed).location, false)
assert.equal(worker('check', signed).eligible, false)
assert.equal(worker('trial', signed).error, 'ineligible')
const changed = Buffer.from(signed)
changed[changed.length - 32] ^= 1
assert.equal(worker('check', changed).status, 'invalid')
assert.equal(sha(readFileSync(photo)), sha(input))

const db = sqliteD1(), bucket = memoryBucket()
const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
const env = {
  RECEIPT_SIGNING_KEY: JSON.stringify(await crypto.subtle.exportKey('jwk', pair.privateKey)),
  RECEIPT_ISSUER: 'https://registry.example.test',
}
const deps = { env, db, bucket, engine,
  algorithms: JSON.parse(readFileSync(root + '/trust/softbinding-algorithms.json', 'utf8')).algorithms,
  trustConfig: readFileSync(root + '/trust/store.cfg', 'utf8'),
}
const post = () => registerStore(deps, {
  contentType: 'application/c2pa', bytes: new Uint8Array(store), ip: '203.0.113.7', returnReceipt: true,
})
const lookup = async () => {
  const query = { alg: 'com.adobe.trustmark.P', value: Buffer.from('1*' + bits).toString('base64') }
  const response = await byBindingHandler({
    env: { DB: db, MANIFESTS_BUCKET: bucket }, req: { query: k => query[k] }, json: Response.json.bind(Response),
  })
  return (await response.json()).matches
}
assert.equal((await post()).status, 403)
const issuer = new X509Certificate(Buffer.from(result.issuer, 'base64'))
db.sqlite.query(`INSERT INTO sb_registrars
 (id,name,scope,cert_pem,cert_sha256,profile,max_store_bytes,daily_cap,status,created_at)
 VALUES ('pilot','Test','issuer',?,?,'share-minimal-v1',32768,5000,'active',?)`)
 .run(issuer.toString(), sha(issuer.raw), new Date().toISOString())
const response = await post()
const body = await response.json()
assert.equal(response.status, 200, body.detail)
assert.equal(body.manifestId, id)
assert.equal(body.withdrawable, true)
assert.equal((await (await verifyReceipt(deps, id, body.receipt)).json()).verified, true)
assert.equal((await (await post()).json()).alreadyRegistered, true)
assert.deepEqual(await lookup(), [{manifestId: id}])
const remove = value => withdrawStore(deps, { manifestId: id, authorization: 'Bearer ' + value })
assert.equal((await remove('x'.repeat(43))).status, 403)
assert.equal((await remove(secret)).status, 204)
assert.deepEqual(await lookup(), [])
assert.equal((await post()).status, 410)
console.log('Credential round trip passed: sign, verify, register, receipt, retry, lookup, withdraw, tombstone.')
