import { useEffect, useRef, useState } from 'hono/jsx'
import type { OfflineLaunchInspection } from '../lib/offline-startup'
import { recoverDesktopOfflineLaunch } from '../lib/offline-startup'
import type { OfflineUnlockResult } from '../lib/offline-access'
import { OfflineUnlockError } from '../lib/offline-access'
import type { LibraryLockMaterial } from '../lib/library-lock-ipc'

const endDate = (seconds: number) =>
  new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(seconds * 1000))

const unlockMessage = (error: unknown): string => {
  if (error instanceof OfflineUnlockError) {
    if (error.kind === 'incorrect-password') return 'That password does not match the Library password on this device.'
    if (error.kind === 'throttled') {
      return error.retryAt ? `Too many tries. Try again after ${endDate(error.retryAt)}.` : 'Too many tries. Try again later.'
    }
    if (error.kind === 'expired') return 'Offline viewing has ended. Open the full Library online to renew it.'
    if (error.kind === 'revoked') return 'Offline viewing is off for this device. Open your full Library online.'
    if (error.kind === 'clock-rollback') return 'The clock on this device moved backwards. Open the full Library online to check your Library.'
    if (error.kind === 'native-unavailable') return 'Secure storage is unavailable on this device.'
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
  const headingRef = useRef<HTMLHeadingElement>(null)
  const passwordRef = useRef<HTMLInputElement>(null)
  const repairRef = useRef<HTMLButtonElement>(null)
  const onlineLabel = hasSession === false ? 'Sign in online' : 'Open full Library online'
  const focusState = !inspection ? 'checking'
    : inspection.kind !== 'enrolled' ? inspection.kind
    : inspection.snapshot !== 'consistent' ? 'snapshot-inconsistent'
    : offlineState(inspection.material, Math.floor(Date.now() / 1000))
  useEffect(() => {
    if (focusState === 'checking') return
    if (focusState === 'active') passwordRef.current?.focus()
    else headingRef.current?.focus()
  }, [focusState])
  useEffect(() => {
    if (!message) return
    if (focusState === 'active' && !busy) passwordRef.current?.focus()
    if (focusState === 'interrupted' && !recovering) repairRef.current?.focus()
  }, [message, busy, recovering, focusState])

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
        <h1 id="library-recovery-title" ref={headingRef} tabIndex={-1}>Offline access needs recovery.</h1>
        <p>An earlier update was interrupted before this device could finish protecting it. Your files have not been replaced.</p>
        {message ? <p class="library-lock-error" role="alert">{message}</p> : null}
        <div class="library-lock-actions">
          <button type="button" ref={repairRef} class="m-btn m-btn--primary library-lock-primary" disabled={recovering} onClick={() => void recover()}>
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
        <h1 id="library-repair-title" ref={headingRef} tabIndex={-1}>Library protection needs repair.</h1>
        <p>{inspection.markerRecovery
          ? 'The protection on this device is intact, but the preferences file that marks it cannot be read. Restoring rewrites only that non-secret marker — your photographs and the protection itself are untouched.'
          : inspection.enrollmentOffered
            ? 'An earlier offline setup did not finish before it could protect anything — nothing is enrolled on this device yet. Sign in online and the Library settings can start setup clean.'
            : 'Offline access and Hidden galleries stay locked because this device cannot prove their protection is intact. Your files have not been replaced.'}</p>
        {message ? <p class="library-lock-error" role="alert">{message}</p> : null}
        <div class="library-lock-actions">
          {inspection.markerRecovery
            ? <button type="button" ref={repairRef} class="m-btn m-btn--primary library-lock-primary" disabled={recovering} onClick={() => void recover()}>
                {recovering ? 'Restoring…' : 'Restore offline access'}
              </button>
            : null}
          <button type="button" class={inspection.markerRecovery ? 'm-btn m-btn--secondary library-lock-secondary' : 'm-btn m-btn--primary library-lock-primary'} onClick={onOnline}>{onlineLabel}</button>
        </div>
      </section>
    </main>
  }

  if (inspection.kind === 'unavailable') {
    return <main class="desktop-shell library-lock-shell">
      <div class="desktop-titlebar" data-tauri-drag-region />
      <section class="library-lock-panel" aria-labelledby="library-unavailable-title">
        <p class="library-lock-kicker">Offline Library</p>
        <h1 id="library-unavailable-title" ref={headingRef} tabIndex={-1}>Secure storage is unavailable.</h1>
        <p>Offline access and Hidden galleries stay locked on this device.</p>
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
        <h1 id="library-unenrolled-title" ref={headingRef} tabIndex={-1}>Offline viewing is not set up.</h1>
        <p>Open the full Library online to look at your photographs.</p>
        <div class="library-lock-actions">
          <button type="button" class="m-btn m-btn--primary library-lock-primary" onClick={onOnline}>{onlineLabel}</button>
        </div>
      </section>
    </main>
  }

  if (inspection.snapshot !== 'consistent') {
    return <main class="desktop-shell library-lock-shell">
      <div class="desktop-titlebar" data-tauri-drag-region />
      <section class="library-lock-panel" aria-labelledby="library-snapshot-title">
        <p class="library-lock-kicker">Offline Library</p>
        <h1 id="library-snapshot-title" ref={headingRef} tabIndex={-1}>Offline viewing needs repair.</h1>
        <p>manorama cannot open the offline gallery list on this device. It may be missing or changed. Your online Library is unaffected.</p>
        <p>Open the full Library online, then choose Rebuild offline Library… in Settings.</p>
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
      <p class="library-lock-kicker">manorama</p>
      <h1 id="library-lock-title" ref={headingRef} tabIndex={-1}>Your Library</h1>
      {state === 'active' ? (
        <>
          <form class="library-lock-form" onSubmit={(event) => void submit(event)}>
            <label htmlFor="library-password">Library password</label>
            <input
              id="library-password"
              ref={passwordRef}
              type="password"
              autoComplete="current-password"
              value={password}
              disabled={busy}
              required
              aria-describedby={message ? 'library-lock-error' : undefined}
              onInput={(event) => setPassword((event.target as HTMLInputElement).value)}
            />
            {message ? <p id="library-lock-error" class="library-lock-error" role="alert">{message}</p> : null}
            <div class="library-lock-actions">
              <button type="submit" class="m-btn m-btn--primary library-lock-primary" disabled={busy || !password}>
                {busy ? 'Opening…' : 'Open Library'}
              </button>
              <details class="library-recovery">
                <summary>Forgot your password?</summary>
                <p>Connect to the internet to manage your Library password in Settings.</p>
                <button type="button" class="m-btn m-btn--secondary library-lock-secondary" disabled={busy} onClick={onOnline}>{onlineLabel}</button>
              </details>
            </div>
          </form>
        </>
      ) : (
        <>
          <p>
            {state === 'revoked' ? 'Offline viewing is off for this device. Open your full Library online.'
              : state === 'expired' ? `Offline viewing ended on ${endDate(material.exp)}. Open the full Library online to renew it.`
              : 'The clock on this device moved backwards. Open the full Library online to check your Library.'}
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
