import { useEffect, useState } from 'hono/jsx'
import { Button } from '../../app/components/ui/Button'
import { PasswordInput } from '../../app/components/ui/PasswordInput'
import { Sheet } from '../../app/components/ui/Sheet'
import {
  SYNC_PASSPHRASE_MIN_LENGTH, dismissKeySyncOffer, isKeySyncEnrolled, keySyncOfferDismissed, keyVaultExists, lockedGalleryIds, syncGalleryKeysIfEnrolled,
  turnOnKeySync, unlockHints, unlockWithLink, unlockWithPassphrase, type KeySyncGallery, type UnlockHints,
} from '../lib/key-sync'

/**
 * Unlocking an encrypted gallery without leaving the app.
 *
 * The sheet opens on whichever way in will work. When this gallery's key is
 * already synced to the account that is the owner's sync passphrase: one
 * entry unlocks every synced gallery on this device, now and from then on.
 * When it is not, the key is on the device the gallery was added from, so the
 * sheet says where to share it and watches for it to arrive; nobody carries a
 * full link around on a phone. The link itself stays as the fallback that
 * needs no account state at all, and is all a visitor has. After a link unlock on a device that has not joined
 * sync, the sheet offers it once, so the next device never has to ask.
 *
 * Settings opens the same sheet with no gallery: it is then only the sync
 * step, for a device that already holds every key or once declined.
 */
type Props = {
  gallery?: KeySyncGallery & { title: string }
  /** False for a gallery outside this account: its key is the visitor's to
   *  hold on this device, never the owner's vault's to keep. */
  offerSync?: boolean
  /** Every gallery in the account: a passphrase unlocks all of them. */
  galleries: readonly KeySyncGallery[]
  hints: UnlockHints
  onClose: () => void
  /** `count` galleries were unlocked here; the caller opens `gallery`. */
  /** `kept` is false when this device would not store the sync passphrase's
   *  key: the galleries are unlocked, but sync is not on here. */
  onUnlocked: (count: number, kept: boolean) => void
}

type Step = 'passphrase' | 'elsewhere' | 'link' | 'offer'

/** How often an open sheet looks for a key being shared from another device. */
const WATCH_MS = 3000

const message = (reason: unknown, fallback: string) => reason instanceof Error && reason.message ? reason.message : fallback

export default function UnlockGallerySheet({ gallery, offerSync = true, galleries, hints, onClose, onUnlocked }: Props) {
  const [arrived, setArrived] = useState(false)
  const synced = arrived || Boolean(gallery?.id && hints.synced.has(gallery.id))
  // Another account's gallery has no other device of this owner's behind it.
  const own = offerSync && !gallery?.readOnly
  // Until the owner chooses, the sheet follows the hints — they can land a
  // moment after a fast tap, and the passphrase is the better first ask.
  const [choice, setStep] = useState<Step | null>(null)
  const step: Step = !gallery ? 'offer' : choice ?? (synced ? 'passphrase' : own ? 'elsewhere' : 'link')
  // The gallery this sheet just unlocked by link counts with the rest.
  const already = gallery ? 1 : 0
  const [passphrase, setPassphrase] = useState('')
  const [link, setLink] = useState('')
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  // Read again when the offer is made: the hints may predate a vault
  // another device created, and a stale "none" must never ask for a new one.
  const [vaultExists, setVaultExists] = useState(hints.vaultExists)
  const creating = step === 'offer' && !vaultExists

  // The owner turns sync on across the room and looks back at this screen, so
  // the sheet moves on by itself. A device that already has the passphrase
  // needs nothing more than the key.
  const watched = step === 'elsewhere' ? gallery : undefined
  useEffect(() => {
    if (!watched?.id) return
    const { id } = watched
    let live = true
    let reading = false
    const look = async () => {
      if (reading || document.visibilityState === 'hidden') return
      reading = true
      try {
        const pass = await syncGalleryKeysIfEnrolled(galleries)
        if (live && pass && !(await lockedGalleryIds([watched])).size) { live = false; onUnlocked(Math.max(1, pass.unlocked), true); return }
        const found = (await unlockHints([watched])).synced.has(id)
        if (live && found) setArrived(true)
      } catch { /* the next look may do better */ } finally { reading = false }
    }
    void look()
    const timer = setInterval(() => void look(), WATCH_MS)
    return () => { live = false; clearInterval(timer) }
  }, [watched?.id])

  const go = (next: Step) => { setProblem(null); setPassphrase(''); setStep(next) }

  const submitPassphrase = async () => {
    if (busy || !passphrase) return
    setBusy(true)
    setProblem(null)
    try {
      const result = step === 'offer'
        ? await turnOnKeySync(passphrase, galleries)
        : await unlockWithPassphrase(passphrase, galleries)
      // The offer follows a link unlock, so this gallery already counts.
      if (step === 'offer' || !gallery) { onUnlocked(result.unlocked + already, !result.notKept); return }
      if ((await lockedGalleryIds([gallery])).size) {
        // The passphrase was right, but the vault's record for this gallery
        // was not its key. The link is the way in; the rest are unlocked.
        setPassphrase('')
        setBusy(false)
        setStep('link')
        setProblem('Your passphrase is correct, but this gallery’s key is not in your account. Paste its full link.')
        return
      }
      onUnlocked(result.unlocked, !result.notKept)
    } catch (reason) {
      setProblem(message(reason, 'Your galleries could not be unlocked. Try again.'))
      setBusy(false)
    }
  }

  const submitLink = async () => {
    if (busy || !gallery || !link.trim()) return
    setBusy(true)
    setProblem(null)
    try {
      await unlockWithLink(gallery, link)
      if (await isKeySyncEnrolled()) {
        // Already syncing: the new key is shared quietly, nothing to ask.
        await syncGalleryKeysIfEnrolled(galleries).catch(() => null)
        onUnlocked(1, true)
        return
      }
      if (!offerSync || gallery.readOnly || keySyncOfferDismissed()) { onUnlocked(1, true); return }
      const exists = await keyVaultExists()
      // Unreadable just now: open the gallery; the offer waits for next time.
      if (exists === null) { onUnlocked(1, true); return }
      setVaultExists(exists)
      setLink('')
      setBusy(false)
      setStep('offer')
    } catch (reason) {
      setProblem(message(reason, 'That link did not unlock this gallery.'))
      setBusy(false)
    }
  }

  const title = !gallery ? 'Sync passphrase'
    : step === 'offer' ? (vaultExists ? 'Unlock the rest?' : 'Unlock on every device?')
    : `Unlock “${gallery.title}”`
  const submitLabel = busy
    ? (step === 'offer' && (creating || !gallery) ? 'Turning on…' : 'Unlocking…')
    : step === 'offer' ? (creating || !gallery ? 'Turn on sync' : 'Unlock all') : 'Unlock'

  return (
    <Sheet
      open
      onClose={() => { if (busy) return; if (step === 'offer' && gallery) onUnlocked(1, true); else onClose() }}
      title={title}
      dismissible={!busy}
      footer={step === 'elsewhere' ? undefined : (
        <Button variant="primary" block type="submit" form="m-unlock-gallery-form"
          disabled={busy || (step === 'link' ? !link.trim() : !passphrase)}>{submitLabel}</Button>
      )}
    >
      <form
        id="m-unlock-gallery-form"
        class="m-form native-unlock"
        data-unlock-step={step}
        onSubmit={(event) => { event.preventDefault(); void (step === 'link' ? submitLink() : submitPassphrase()) }}
      >
        {step === 'passphrase' ? (
          <p class="m-note" id="m-unlock-note">
            Your sync passphrase unlocks this gallery and every other encrypted gallery in your account. This device asks once.
          </p>
        ) : step === 'elsewhere' ? (
          <p class="m-note" id="m-unlock-note">
            This gallery’s key is on the device you added it from. Open manorama there, go to Settings and turn on Sync passphrase. This screen will then ask for the same passphrase.
          </p>
        ) : step === 'link' ? (
          <p class="m-note" id="m-unlock-note">
            This gallery is encrypted and its key is not on this device. Paste its full link, including everything after the # mark. The key stays on this device.
          </p>
        ) : creating ? (
          <p class="m-note" id="m-unlock-note">
            Choose a sync passphrase and your encrypted galleries unlock on every device you sign in to. Their keys are encrypted with it before they leave this device, so manorama cannot read them. It cannot be reset; a gallery’s own link always unlocks it.
          </p>
        ) : gallery ? (
          <p class="m-note" id="m-unlock-note">
            “{gallery.title}” is unlocked. Enter your sync passphrase to unlock your other encrypted galleries here and share this one with your other devices.
          </p>
        ) : (
          <p class="m-note" id="m-unlock-note">
            Enter your sync passphrase to unlock your encrypted galleries on this device. Galleries unlocked here are shared with your other devices.
          </p>
        )}
        {step === 'elsewhere' ? null : step === 'link' ? (
          <label class="m-field" for="m-unlock-link">
            <span>Gallery link</span>
            <input
              id="m-unlock-link"
              class="m-input"
              type="text"
              inputMode="url"
              autoCapitalize="off"
              autoCorrect="off"
              autoComplete="off"
              spellcheck={false}
              aria-describedby={problem ? 'm-unlock-problem' : 'm-unlock-note'}
              aria-invalid={problem ? 'true' : undefined}
              value={link}
              disabled={busy}
              onInput={(event) => { setLink((event.currentTarget as HTMLInputElement).value); setProblem(null) }}
            />
          </label>
        ) : (
          <label class="m-field" for="m-unlock-passphrase">
            <span>{creating ? `New sync passphrase, ${SYNC_PASSPHRASE_MIN_LENGTH} characters or more` : 'Sync passphrase'}</span>
            <PasswordInput
              id="m-unlock-passphrase"
              autoComplete={creating ? 'new-password' : 'current-password'}
              describedBy={problem ? 'm-unlock-problem' : 'm-unlock-note'}
              invalid={Boolean(problem)}
              value={passphrase}
              disabled={busy}
              eyeLabel="sync passphrase"
              onInput={(value) => { setPassphrase(value); setProblem(null) }}
            />
          </label>
        )}
        {problem ? <p class="m-error" id="m-unlock-problem" role="alert">{problem}</p> : null}
        {step === 'passphrase' || step === 'elsewhere' ? (
          <button type="button" class="native-unlock-other" disabled={busy} onClick={() => go('link')}>Paste the gallery’s link instead</button>
        ) : step === 'link' && synced ? (
          <button type="button" class="native-unlock-other" disabled={busy} onClick={() => go('passphrase')}>Use your sync passphrase instead</button>
        ) : step === 'offer' && gallery ? (
          <button type="button" class="native-unlock-other" disabled={busy} onClick={() => { dismissKeySyncOffer(); onUnlocked(1, true) }}>Not now</button>
        ) : null}
      </form>
    </Sheet>
  )
}
