import { useState } from 'hono/jsx'
import type { OfflineLaunchInspection } from '../lib/offline-startup'
import { recoverDesktopOfflineLaunch } from '../lib/offline-startup'
import type { OfflineUnlockResult } from '../lib/offline-access'
import { OfflineUnlockError } from '../lib/offline-access'
import type { LibraryLockMaterial } from '../lib/library-lock-ipc'

const endDate = (seconds: number) =>
  new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(seconds * 1000))

const unlockMessage = (error: unknown): string => {
  if (error instanceof OfflineUnlockError) {
    if (error.kind === 'incorrect-password') return 'That password does not match this Mac’s Library password.'
    if (error.kind === 'throttled') {
      return error.retryAt ? `Too many tries. Try again after ${endDate(error.retryAt)}.` : 'Too many tries. Try again later.'
    }
    if (error.kind === 'expired') return 'Offline viewing has ended. Continue online to renew it.'
    if (error.kind === 'revoked') return 'Offline viewing is off for this Mac. Continue online to open your Library.'
    if (error.kind === 'clock-rollback') return 'This Mac’s clock moved backwards. Continue online to check your Library.'
    if (error.kind === 'native-unavailable') return 'Secure storage is unavailable on this Mac.'
  }
  return 'Offline access needs repair. Your files have not been replaced.'
}

const offlineState = (material: LibraryLockMaterial, nowSeconds: number): 'active' | 'revoked' | 'expired' | 'clock-rollback' =>
  material.state === 'revoked' ? 'revoked'
    : nowSeconds < material.observedAt ? 'clock-rollback'
    : nowSeconds >= material.exp ? 'expired'
    : 'active'

export function LibraryUnlock({ inspection, hasSession, onOnline, onOffline, onInspection, unlock }: {
  inspection: OfflineLaunchInspection | null
  hasSession: boolean | null
  onOnline: () => void
  onOffline: (result: OfflineUnlockResult) => void
  onInspection: (inspection: OfflineLaunchInspection) => void
  unlock: (password: string) => Promise<OfflineUnlockResult>
}) {
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [recovering, setRecovering] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const onlineLabel = hasSession === false ? 'Sign in online' : 'Continue online'

  const submit = async (event: Event) => {
    event.preventDefault()
    if (busy || !password) return
    setBusy(true)
    setMessage(null)
    try {
      onOffline(await unlock(password))
      setPassword('')
    } catch (error) {
      setMessage(unlockMessage(error))
    } finally {
      setBusy(false)
    }
  }

  const recover = async () => {
    if (recovering) return
    setRecovering(true)
    setMessage(null)
    try {
      onInspection(await recoverDesktopOfflineLaunch())
    } catch {
      setMessage('Recovery could not be completed. Your files have not been replaced.')
    } finally {
      setRecovering(false)
    }
  }

  if (!inspection) {
    return <main class="desktop-shell library-lock-shell">
      <div class="desktop-titlebar" data-tauri-drag-region />
      <p role="status" class="desktop-notice">Checking Library protection…</p>
    </main>
  }

  if (inspection.kind === 'interrupted') {
    return <main class="desktop-shell library-lock-shell">
      <div class="desktop-titlebar" data-tauri-drag-region />
      <section class="library-lock-panel" aria-labelledby="library-recovery-title">
        <p class="library-lock-kicker">Offline Library</p>
        <h1 id="library-recovery-title" role="alert">Offline access needs recovery.</h1>
        <p>An earlier update was interrupted before this Mac could finish protecting it. Your files have not been replaced.</p>
        {message ? <p class="library-lock-error" role="alert">{message}</p> : null}
        <div class="library-lock-actions">
          <button type="button" class="m-btn m-btn--primary library-lock-primary" disabled={recovering} onClick={() => void recover()}>
            {recovering ? 'Repairing…' : 'Repair offline access'}
          </button>
          <button type="button" class="m-btn m-btn--secondary library-lock-secondary" onClick={onOnline}>{onlineLabel}</button>
        </div>
      </section>
    </main>
  }

  if (inspection.kind === 'repair') {
    return <main class="desktop-shell library-lock-shell">
      <div class="desktop-titlebar" data-tauri-drag-region />
      <section class="library-lock-panel" aria-labelledby="library-repair-title">
        <p class="library-lock-kicker">Offline Library</p>
        <h1 id="library-repair-title" role="alert">Library protection needs repair.</h1>
        <p>Offline access and Hidden galleries stay locked because this Mac cannot prove their protection is intact. Your files have not been replaced.</p>
        <div class="library-lock-actions">
          <button type="button" class="m-btn m-btn--primary library-lock-primary" onClick={onOnline}>{onlineLabel}</button>
        </div>
      </section>
    </main>
  }

  if (inspection.kind === 'unavailable') {
    return <main class="desktop-shell library-lock-shell">
      <div class="desktop-titlebar" data-tauri-drag-region />
      <section class="library-lock-panel" aria-labelledby="library-unavailable-title">
        <p class="library-lock-kicker">Offline Library</p>
        <h1 id="library-unavailable-title" role="alert">Secure storage is unavailable.</h1>
        <p>Offline access and Hidden galleries stay locked on this Mac.</p>
        <div class="library-lock-actions">
          <button type="button" class="m-btn m-btn--primary library-lock-primary" onClick={onOnline}>{onlineLabel}</button>
        </div>
      </section>
    </main>
  }

  if (inspection.kind === 'unenrolled') {
    return <main class="desktop-shell library-lock-shell">
      <div class="desktop-titlebar" data-tauri-drag-region />
      <section class="library-lock-panel" aria-labelledby="library-unenrolled-title">
        <p class="library-lock-kicker">Offline Library</p>
        <h1 id="library-unenrolled-title">Offline viewing is not set up.</h1>
        <p>Continue online to open your Library.</p>
        <div class="library-lock-actions">
          <button type="button" class="m-btn m-btn--primary library-lock-primary" onClick={onOnline}>{onlineLabel}</button>
        </div>
      </section>
    </main>
  }

  const now = Math.floor(Date.now() / 1000)
  const state = offlineState(inspection.material, now)
  const material = inspection.material
  return <main class="desktop-shell library-lock-shell">
    <div class="desktop-titlebar" data-tauri-drag-region />
    <section class="library-lock-panel" aria-labelledby="library-lock-title">
      <p class="library-lock-kicker">Offline Library</p>
      <h1 id="library-lock-title">Your Library is locked.</h1>
      {state === 'active' ? (
        <>
          <p>Enter this Mac’s Library password to open saved galleries without a network connection. Offline viewing ends on {endDate(material.exp)}.</p>
          <form class="library-lock-form" onSubmit={(event) => void submit(event)}>
            <label htmlFor="library-password">Library password</label>
            <input
              id="library-password"
              type="password"
              autoComplete="current-password"
              value={password}
              disabled={busy}
              required
              autoFocus
              aria-describedby={message ? 'library-lock-error' : undefined}
              onInput={(event) => setPassword((event.target as HTMLInputElement).value)}
            />
            {message ? <p id="library-lock-error" class="library-lock-error" role="alert">{message}</p> : null}
            <div class="library-lock-actions">
              <button type="submit" class="m-btn m-btn--primary library-lock-primary" disabled={busy || !password}>
                {busy ? 'Unlocking…' : 'Unlock offline'}
              </button>
              <button type="button" class="m-btn m-btn--secondary library-lock-secondary" disabled={busy} onClick={onOnline}>{onlineLabel}</button>
            </div>
          </form>
        </>
      ) : (
        <>
          <p>
            {state === 'revoked' ? 'Offline viewing is off for this Mac. Continue online to open your Library.'
              : state === 'expired' ? `Offline viewing ended on ${endDate(material.exp)}. Continue online to renew it.`
              : 'This Mac’s clock moved backwards. Continue online to check your Library.'}
          </p>
          {message ? <p class="library-lock-error" role="alert">{message}</p> : null}
          <div class="library-lock-actions">
            <button type="button" class="m-btn m-btn--primary library-lock-primary" onClick={onOnline}>{onlineLabel}</button>
          </div>
        </>
      )}
    </section>
  </main>
}
