/**
 * The desktop upgrade affordance.
 *
 * On the macOS shell — the only place StoreKit exists — this is a real
 * purchase: configure billing for the signed-in account, quote the
 * store's own price, and let Apple's purchase sheet be the confirmation
 * UI. Everywhere else (Windows, Linux, tests, a build without the
 * RevenueCat key) it degrades to the mailto link it replaces, because a
 * dead button is worse than an honest email.
 *
 * After a completed purchase the server still has to hear the webhook,
 * which is seconds behind the store sheet. The component polls the
 * account endpoint until the tier flips and only then tells the parent —
 * which refreshes through the same account-revision path a sign-in uses,
 * so the library repaints exactly once, with the truth.
 */

import { useEffect, useRef, useState } from 'hono/jsx'
import type { Child } from 'hono/jsx'
import { configureBilling, billingOffering, billingPurchase } from '../lib/billing'
import { hasMacosShell } from '../lib/shell'
import { fetchAccountProfile } from '../lib/account'

const MAILTO = 'mailto:mahesh@thecontrarian.in?subject=Manorama%20upgrade'
const CONFIRM_POLL_MS = 4000
const CONFIRM_TIMEOUT_MS = 45000

type Phase =
  | { kind: 'probing' }
  | { kind: 'ready'; priceString: string }
  | { kind: 'mailto' }
  | { kind: 'purchasing' }
  | { kind: 'confirming' }
  | { kind: 'failed'; reason: string }

export default function UpgradeLink({
  apiBase,
  sessionToken,
  onUpgraded,
  className,
  children,
}: {
  apiBase: string
  sessionToken: string
  onUpgraded?: () => void
  className?: string
  children?: Child
}) {
  const [phase, setPhase] = useState<Phase>({ kind: 'probing' })
  const busyRef = useRef(false)

  useEffect(() => {
    if (!hasMacosShell()) {
      setPhase({ kind: 'mailto' })
      return
    }
    let active = true
    void (async () => {
      const configured = await configureBilling(sessionToken)
      if (!configured) {
        if (active) setPhase({ kind: 'mailto' })
        return
      }
      try {
        const offering = await billingOffering()
        if (active) setPhase({ kind: 'ready', priceString: offering.priceString })
      } catch {
        // The store catalogue being unreachable must not kill the upgrade
        // path — the purchase sheet quotes the price again anyway.
        if (active) setPhase({ kind: 'ready', priceString: '' })
      }
    })()
    return () => { active = false }
  }, [sessionToken])

  const purchase = async () => {
    if (busyRef.current) return
    busyRef.current = true
    setPhase({ kind: 'purchasing' })
    try {
      const result = await billingPurchase()
      if (!result.purchased) {
        // Cancellation is the user changing their mind — return to the
        // affordance exactly as it was, no scolding copy.
        busyRef.current = false
        setPhase({ kind: 'ready', priceString: '' })
        // Re-probe the price so the label does not lose it over a cancel.
        void billingOffering()
          .then((offering) => setPhase({ kind: 'ready', priceString: offering.priceString }))
          .catch(() => {})
        return
      }
      setPhase({ kind: 'confirming' })
      const startedAt = Date.now()
      const poll = async (): Promise<void> => {
        try {
          const account = await fetchAccountProfile(apiBase, sessionToken)
          if (account.tier === 'pro') {
            onUpgraded?.()
            return
          }
        } catch { /* the next poll retries */ }
        if (Date.now() - startedAt < CONFIRM_TIMEOUT_MS) {
          setTimeout(() => { void poll() }, CONFIRM_POLL_MS)
        } else {
          // The webhook is slower than the user. The next account refresh
          // lands the tier whenever it arrives; forcing the repaint now
          // would paint a lie, so the note stays honest instead.
          onUpgraded?.()
        }
      }
      void poll()
    } catch (reason) {
      busyRef.current = false
      setPhase({ kind: 'failed', reason: reason instanceof Error ? reason.message : 'the purchase did not complete' })
    }
  }

  if (phase.kind === 'mailto') {
    return <a className={className} href={MAILTO}>{children ?? 'Upgrade to Visionary?'}</a>
  }
  if (phase.kind === 'probing') {
    return null
  }
  if (phase.kind === 'purchasing') {
    return <span className={className} role="status">Opening the store…</span>
  }
  if (phase.kind === 'confirming') {
    return <span className={className} role="status">Purchase complete — confirming Visionary with your account…</span>
  }
  if (phase.kind === 'failed') {
    return (
      <span className={className} role="status">
        The purchase did not complete ({phase.reason}).{' '}
        <button type="button" className="admin-upgrade-link" onClick={() => { busyRef.current = false; setPhase({ kind: 'ready', priceString: '' }) }}>
          <span className="admin-upgrade-label">Try again</span>
        </button>
      </span>
    )
  }
  const label = children ?? 'Upgrade to Visionary?'
  return (
    <button
      type="button"
      className={className}
      onClick={() => { void purchase() }}
    >
      <span className="admin-upgrade-label">{label}</span>
      {phase.priceString ? <> <span className="admin-upgrade-price">{phase.priceString}/year</span></> : null}
    </button>
  )
}
