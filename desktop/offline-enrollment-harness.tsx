import { render, useState } from 'hono/jsx/dom'
import { OfflineEnrollmentSheet, type OfflineEnrollmentOperations } from './islands/OfflineEnrollment'
import type { SavedRow } from './lib/offline-library'
import type { UnprovenLocalConfirmation } from './lib/offline-local-ownership'
import './styles.css'
import '../app/styles/canvas.css'

/** Browser evidence harness for the enrollment sheet. It is not linked from
 *  the desktop bundle or production build: operations are local fixtures so
 *  acceptance can exercise the real component without weakening the secure
 *  storage gate or touching the network. */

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

const candidates: UnprovenLocalConfirmation[] = [
  {
    id: '1c470ee2-4f31-4e1d-94c7-37f8d7cf70cc',
    title: 'Hidden family album',
    sourceKind: 'folder',
    itemCount: 42,
    hidden: true,
    reason: 'mirror-absent',
  },
  {
    id: '76b92c66-48a4-4f4c-9a9d-1dc1e2981f29',
    title: 'Monsoon card import',
    sourceKind: 'card',
    itemCount: 1,
    hidden: false,
    reason: 'mirror-mismatch',
  },
]

const rowFor = (candidate: UnprovenLocalConfirmation): SavedRow => ({
  account: proof.account,
  hidden: candidate.hidden,
  id: candidate.id,
  kind: 'local',
  sourceDigest: 'c'.repeat(64),
  title: candidate.title,
})

const calls: {
  confirmations: unknown[]
  enrollments: unknown[]
} = { confirmations: [], enrollments: [] }
Object.assign(window, { __offlineEnrollmentHarness: calls })

// Completion outcomes the spec drives directly: a zero-result enrollment
// (nothing ready, nothing committed) and a partial one (a row committed
// while every exclusion reason is represented). Both are fixture-local.
const outcome = params.get('outcome')
const cloudRow: SavedRow = {
  account: proof.account,
  hidden: false,
  id: 'aa6f2d41-3f0c-4f1e-9d62-7d3c34f0a112',
  kind: 'cloud',
  owner: proof.ownerSlug,
  slug: 'monsoon',
  sourceDigest: 'd'.repeat(64),
  title: 'Monsoon',
}

const operations: OfflineEnrollmentOperations = {
  checkStorage: async () => true,
  proveSession: async () => proof,
  buildRows: async (input) => {
    calls.confirmations.push(input.confirmation ? structuredClone(input.confirmation) : null)
    if (outcome === 'zero') {
      return {
        rows: [],
        exclusions: [
          { reason: 'copy-missing', id: 'missing-one', slug: 'missing-one' },
          { reason: 'copy-missing', id: 'missing-two', slug: 'missing-two' },
        ],
        confirmations: [],
      }
    }
    if (outcome === 'partial') {
      return {
        rows: [cloudRow],
        exclusions: [
          { reason: 'copy-missing', id: 'missing', slug: 'missing' },
          { reason: 'stale-copy', id: 'stale', slug: 'stale' },
          { reason: 'all-concealed', id: 'concealed', slug: 'concealed' },
          { reason: 'online-identity-mismatch', id: 'unverified', slug: 'unverified' },
        ],
        confirmations: [],
      }
    }
    if (!input.confirmation) return { rows: [], exclusions: [], confirmations: structuredClone(candidates) }
    const confirmed = new Set(input.confirmation.confirmedIds)
    return {
      rows: candidates.filter((candidate) => confirmed.has(candidate.id)).map(rowFor),
      exclusions: [],
      confirmations: [],
    }
  },
  enroll: async (input) => {
    const { authorized: _authorized, ...record } = input
    calls.enrollments.push(structuredClone(record))
    return { slot: 'fixture-slot', rows: input.rows.length }
  },
}

function Harness() {
  const [enrolled, setEnrolled] = useState<{ rows: number } | null>(null)
  if (enrolled) {
    // The zero outcome must not celebrate a setup that never happened:
    // the harness completion page mirrors the committed row count.
    return <main class="offline-enrollment-harness-complete">
      <h1>{enrolled.rows > 0 ? 'Offline viewing is set up.' : 'Offline viewing was not set up.'}</h1>
    </main>
  }
  return <OfflineEnrollmentSheet
    apiBase="https://manorama.xyz"
    session={{ token, ownerSlug: proof.ownerSlug, tier: 'pro' }}
    deviceKind="mac"
    legacyPasswordRequired={params.get('legacy') !== '0'}
    verifyLegacyPassword={async (candidate) => candidate === 'correct current password'}
    authorized={() => true}
    onClose={() => undefined}
    onEnrolled={(result) => setEnrolled({ rows: result.rows })}
    operations={operations}
  />
}

const root = document.getElementById('app')
if (!root) throw new Error('Offline enrollment harness root is missing')
render(<Harness />, root)
