import { render, useState } from 'hono/jsx/dom'
import { OfflineLibrarySecurity, type OfflineSecurityOperations } from './islands/OfflineLibrarySecurity'
import './styles.css'
import '../app/styles/canvas.css'

/** Browser evidence harness for the Library password security sheet. It is
 *  not linked from the desktop bundle or production build: operations are
 *  local fixtures so acceptance can exercise the real component — both
 *  themes, focus movement, step transitions and validation ordering —
 *  without weakening the secure-storage gate, opening real provider
 *  windows or touching the network. */

const params = new URLSearchParams(window.location.search)
if (params.get('theme') === 'light') document.documentElement.classList.add('light')

const encoded = (length: number, value: number) =>
  btoa(String.fromCharCode(...Array(length).fill(value)))
const now = Math.floor(Date.now() / 1000)
const proof = {
  account: 'account-fixture',
  ownerSlug: 'owner',
  origin: 'https://manorama.xyz',
  fingerprint: encoded(32, 2),
  iat: now - 60,
  exp: now + 3600,
}
const encode = (value: unknown) => btoa(JSON.stringify(value)).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_')
const token = [encode({ alg: 'HS256' }), encode({ sub: proof.account, iat: proof.iat, exp: proof.exp }), 'a'.repeat(43)].join('.')
const ceremonyToken = [encode({ alg: 'HS256' }), encode({ sub: proof.account, iat: proof.iat + 10, exp: proof.exp + 10 }), 'b'.repeat(43)].join('.')

const calls: {
  proofs: string[]
  changes: unknown[]
  resets: unknown[]
  ceremonies: string[]
} = { proofs: [], changes: [], resets: [], ceremonies: [] }
// The two fixture tokens are exposed so acceptance can prove WHICH token a
//  proof carried: they differ in payload (the ceremony's iat/exp are offset)
//  and in signature, and they must never become interchangeable.
Object.assign(window, { __offlineSecurityHarness: calls, __offlineSecurityTokens: { session: token, ceremony: ceremonyToken } })

const operations: OfflineSecurityOperations = {
  proveSession: async (_apiBase, candidate) => {
    calls.proofs.push(candidate)
    return proof
  },
  buildRows: async () => ({ rows: [], exclusions: [], confirmations: [] }),
  changePassword: async (input) => {
    calls.changes.push({ currentPassword: input.currentPassword, newPassword: input.newPassword })
    if (input.currentPassword !== 'correct horse battery') {
      const { OfflineLifecycleError } = await import('./lib/offline-lifecycle')
      throw new OfflineLifecycleError('incorrect-password', 'fixture wrong current password')
    }
    return { revision: 'fixture-revision' }
  },
  resetPassword: async (input) => {
    calls.resets.push({ newPassword: input.newPassword, rows: input.rows.length })
    return { revision: 'fixture-revision', rows: input.rows.length }
  },
  authenticate: async (provider) => {
    calls.ceremonies.push(provider)
    return { token: ceremonyToken, ownerSlug: proof.ownerSlug, tier: 'pro' }
  },
}

function Harness() {
  const [done, setDone] = useState<string | null>(null)
  if (done) {
    return <main class="offline-enrollment-harness-complete">
      <h1>{done}</h1>
    </main>
  }
  return <OfflineLibrarySecurity
    apiBase="https://manorama.xyz"
    session={{ token, ownerSlug: proof.ownerSlug, tier: 'pro' }}
    expectedAccount={proof.account}
    authorized={() => true}
    initialMode={params.get('mode') === 'reset' ? 'reset' : 'change'}
    onClose={() => undefined}
    onChanged={(message) => setDone(message)}
    operations={operations}
  />
}

const root = document.getElementById('app')
if (!root) throw new Error('Offline security harness root is missing')
render(<Harness />, root)
