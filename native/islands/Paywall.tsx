import { useState } from 'hono/jsx'
import { Browser } from '@capacitor/browser'
import { RevenueCatBilling } from '../lib/billing'
import { FREE_GALLERY_LIMIT, PAID_GALLERY_LIMIT } from '../../packages/core/account'
import { FREE_VAULT_CAP_BYTES } from '../lib/vault-settings'
import { nativeDeviceLabel } from '../lib/device-label'
import { nativeStoreLabel, nativeStorePriceLabel, nativeTermsUrl } from '../lib/platform-copy'
import { Button } from '../../app/components/ui/Button'
import { ActionRow } from '../../app/components/ui/ActionRow'
import { Sheet } from '../../app/components/ui/Sheet'

type Props = {
  billing: RevenueCatBilling
  onClose: () => void
  onOpenPrivacy?: () => void
}

/** Visionary is an introduction first — a sheet, one tap from the store. The
 *  numbers are stated as before-and-after, never a price: that comes from the
 *  store sheet opened by the explicit CTA. Restore, customer center and
 *  legal links stay available alongside it. */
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
          <Button variant="primary" block onClick={() => void present()} disabled={busy}>
            {busy ? 'Opening…' : isPro ? 'Review subscription options' : nativeStorePriceLabel()}
          </Button>
        }
      >
        <div class="native-visionary-body">
          {isPro ? <p class="native-visionary-note" role="status">Your Visionary subscription is active.</p> : null}
          <dl class="native-visionary-kv">
            <dt>Cloud and Local galleries</dt><dd>{FREE_GALLERY_LIMIT} → {PAID_GALLERY_LIMIT} shared slots</dd>
            <dt>Encrypted vault on {nativeDeviceLabel()}</dt><dd>{Math.round(FREE_VAULT_CAP_BYTES / (1024 * 1024))} MB → any size you choose, up to unlimited</dd>
            <dt>Camera Roll</dt><dd>Visionary, with a one-month free trial from sign-up</dd>
          </dl>
          <p class="native-visionary-note">An annual subscription, billed by {nativeStoreLabel()}. Your galleries and photographs are the same on either plan.</p>
          {message ? <p class="m-note" role="status">{message}</p> : null}
          <div class="m-panel native-visionary-more">
            <ActionRow label="Restore purchases" onClick={() => void restore()} disabled={busy} />
            <ActionRow label="Manage subscription" onClick={() => void customerCenter()} disabled={busy} />
            <ActionRow label="Terms of Use" onClick={() => void Browser.open({ url: nativeTermsUrl() })} />
            <ActionRow label="Privacy Policy" onClick={onOpenPrivacy ?? (() => void Browser.open({ url: 'https://manorama.xyz/privacy' }))} />
          </div>
        </div>
      </Sheet>
    </main>
  )
}
