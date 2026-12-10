import { useState } from 'hono/jsx'
import { Browser } from '@capacitor/browser'
import { RevenueCatBilling } from '../lib/billing'
import { FREE_GALLERY_LIMIT, PAID_GALLERY_LIMIT } from '../../packages/core/account'
import { FREE_VAULT_CAP_BYTES } from '../lib/vault-settings'
import { nativeStoreLabel, nativeStorePriceLabel, nativeTermsUrl } from '../lib/platform-copy'
import { Button } from '../../app/components/ui/Button'
import { Sheet } from '../../app/components/ui/Sheet'

type Props = {
  billing: RevenueCatBilling
  onClose: () => void
  onOpenPrivacy?: () => void
}

/** Visionary, distilled (Lane D): one primary action, and the body says
 *  only what the reader in front of it needs. A subscriber gets a calm
 *  status, not the sales comparison; a free owner gets the Free → Visionary
 *  differences as a short table, never a price — that comes from the store
 *  sheet the CTA opens. Restore, manage and the legal links collapse to one
 *  quiet line. */
export default function Paywall({ billing, onClose, onOpenPrivacy }: Props) {
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [isPro, setIsPro] = useState(billing.currentState?.isPro ?? false)

  const present = async () => {
    setBusy(true)
    setMessage(null)
    try {
      const offering = await billing.offerings()
      if (!offering || offering.availablePackages.length === 0) {
        setMessage('Subscriptions are unavailable right now. Please try again shortly.')
        return
      }
      const result = await billing.presentPaywallIfNeeded()
      setIsPro(result.state.isPro)
      setMessage(result.state.isPro ? 'Your Visionary subscription is active.' : 'You can review the options in the store whenever you are ready.')
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'The subscription options are unavailable')
    } finally {
      setBusy(false)
    }
  }

  const restore = async () => {
    setBusy(true)
    setMessage(null)
    try {
      const state = await billing.restore()
      setIsPro(state.isPro)
      setMessage(state.isPro ? 'Your Visionary subscription is active.' : 'No active Visionary subscription was found.')
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Purchases could not be restored')
    } finally {
      setBusy(false)
    }
  }

  const customerCenter = async () => {
    setBusy(true)
    setMessage(null)
    try {
      const state = await billing.presentCustomerCenter()
      setIsPro(state.isPro)
      setMessage(state.isPro ? 'Your Visionary subscription is active.' : 'Your account is on the free plan.')
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Customer Center is unavailable')
    } finally {
      setBusy(false)
    }
  }

  return (
    <main class="m-owner m-screen native-visionary" aria-live="polite">
      <Sheet
        open
        title="manorama Visionary"
        onClose={onClose}
        footer={
          isPro ? (
            <Button variant="primary" block onClick={() => void customerCenter()} disabled={busy}>
              {busy ? 'Opening…' : 'Manage subscription'}
            </Button>
          ) : (
            <Button variant="primary" block onClick={() => void present()} disabled={busy}>
              {busy ? 'Opening…' : nativeStorePriceLabel()}
            </Button>
          )
        }
      >
        <div class="native-visionary-body">
          {isPro ? (
            <div class="native-visionary-status" role="status">
              <p class="native-visionary-status-title">You're subscribed.</p>
              <p class="native-visionary-note">Visionary is active on this account. Use “Manage subscription” below to review or change it.</p>
            </div>
          ) : (
            <>
              <table class="native-visionary-compare">
                <thead><tr><th scope="col" aria-label="Feature" /><th scope="col">Free</th><th scope="col">Visionary</th></tr></thead>
                <tbody>
                  <tr><th scope="row">Galleries, cloud + local</th><td>{FREE_GALLERY_LIMIT}</td><td>{PAID_GALLERY_LIMIT}</td></tr>
                  <tr><th scope="row">Encrypted vault</th><td>{Math.round(FREE_VAULT_CAP_BYTES / (1024 * 1024))} MB</td><td>Any size</td></tr>
                  <tr><th scope="row">Camera Roll</th><td>One-month trial</td><td>Included</td></tr>
                </tbody>
              </table>
              <p class="native-visionary-note">Free includes a one-month trial from sign-up. Visionary is an annual subscription, billed by {nativeStoreLabel()}.</p>
            </>
          )}
          {message ? <p class="m-note" role="status">{message}</p> : null}
          <p class="native-visionary-legal">
            <button type="button" onClick={() => void restore()} disabled={busy}>Restore purchases</button>
            <span aria-hidden="true">·</span>
            <button type="button" onClick={() => void customerCenter()} disabled={busy}>Manage subscription</button>
            <span aria-hidden="true">·</span>
            <button type="button" onClick={() => void Browser.open({ url: nativeTermsUrl() })}>Terms of Use</button>
            <span aria-hidden="true">·</span>
            <button type="button" onClick={onOpenPrivacy ?? (() => void Browser.open({ url: 'https://manorama.xyz/privacy' }))}>Privacy Policy</button>
          </p>
        </div>
      </Sheet>
    </main>
  )
}
