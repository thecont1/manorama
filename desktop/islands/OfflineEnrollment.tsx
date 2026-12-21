import { useEffect, useId, useRef, useState } from 'hono/jsx'
import Sheet from '../../app/components/ui/Sheet'
import Button from '../../app/components/ui/Button'
import type { DeviceKind } from '../../packages/core/devices'
import {
  buildDesktopCloudOwnership,
  enrollDesktopOfflineLibrary,
  enrollmentCapableApiBase,
  OfflineEnrollmentError,
  type EnrollOfflineLibraryInput,
  type OfflineSessionProof,
} from '../lib/offline-enrollment'
import { mayEnroll, type OfflineCredentialBackend } from '../lib/offline-key-store'
import type { CloudOwnershipSnapshot } from '../lib/offline-ownership'
import { offlineSessionProofFromToken, proveOfflineSession, type DesktopSession } from '../lib/session'
import { announce } from '../../app/lib/announce'

export type OfflineEnrollmentCompletion = { slot: string; rows: number; exclusions: number }

export type OfflineEnrollmentOperations = {
  checkStorage(expected: OfflineCredentialBackend): Promise<boolean>
  proveSession(apiBase: string, token: string, signal?: AbortSignal): Promise<OfflineSessionProof | null>
  buildRows(input: { apiBase: string; token: string; account: string; owner: string }, signal?: AbortSignal): Promise<CloudOwnershipSnapshot>
  enroll(input: EnrollOfflineLibraryInput): Promise<{ slot: string; rows: number }>
}

const productionOperations: OfflineEnrollmentOperations = {
  checkStorage: mayEnroll,
  proveSession: (apiBase, token, signal) => proveOfflineSession(apiBase, token, { signal }),
  buildRows: (input, signal) => buildDesktopCloudOwnership({ ...input, signal }),
  enroll: enrollDesktopOfflineLibrary,
}

export const offlineBackendForDevice = (kind: DeviceKind): OfflineCredentialBackend =>
  kind === 'windows' ? 'windows-native' : kind === 'linux' ? 'sync-secret-service' : 'macos-keychain'

const passwordLength = (password: string) => Array.from(password.normalize('NFKC')).length

type ErrorField = 'legacy' | 'password' | 'repeat'

const enrollmentErrorMessage = (error: unknown, step: 'verify' | 'rows' | 'enroll'): string => {
  if (error instanceof OfflineEnrollmentError) {
    if (error.kind === 'incorrect-password') return 'The current Hidden galleries password does not match.'
    if (error.kind === 'already-enrolled') return 'Offline viewing is already set up on this device.'
    if (error.kind === 'needs-repair') return 'Offline access needs repair. Your files have not been replaced.'
    if (error.kind === 'native-unavailable') return 'Secure storage is unavailable on this device.'
    if (error.kind === 'authorization-lost') return 'Your sign-in changed before offline viewing was set up. Try again.'
    return 'Offline viewing could not be set up. Try again.'
  }
  if (step === 'verify') return 'Your sign-in could not be verified. Check your connection and try again.'
  if (step === 'rows') return 'Saved galleries could not be checked. Check your connection and try again.'
  return 'Offline viewing could not be set up. Try again.'
}

/** Explicit online-only enrollment. The sheet never opens the offline
 *  Library itself: it proves the current bearer afresh, gathers ownership
 *  evidence while online, then hands one short ordered commit to the native
 *  credential transaction. Secure-storage qualification stays a hard gate —
 *  no probe failure or unqualified platform reaches a password field. The
 *  networked preparation can be cancelled; once the local commit starts it
 *  stays non-dismissible so the cross-store transaction cannot be raced by
 *  the chrome around it. */
export function OfflineEnrollmentSheet({ apiBase, session, deviceKind, legacyPasswordRequired, authorized, onClose, onEnrolled, operations = productionOperations }: {
  apiBase: string
  session: DesktopSession
  deviceKind: DeviceKind
  legacyPasswordRequired: boolean
  authorized: () => boolean
  onClose: () => void
  onEnrolled: (result: OfflineEnrollmentCompletion) => void
  operations?: OfflineEnrollmentOperations
}) {
  const [storage, setStorage] = useState<'checking' | 'ready' | 'blocked'>('checking')
  const [sessionEndsAt, setSessionEndsAt] = useState<number | null>(null)
  const [legacyPassword, setLegacyPassword] = useState('')
  const [password, setPassword] = useState('')
  const [repeat, setRepeat] = useState('')
  const [showPasswords, setShowPasswords] = useState(false)
  const [busy, setBusy] = useState(false)
  const [cancellable, setCancellable] = useState(false)
  const [stage, setStage] = useState<string | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const [invalidField, setInvalidField] = useState<ErrorField | null>(null)

  const abortRef = useRef<AbortController | null>(null)
  const workingRef = useRef(false)
  const cancelRequestedRef = useRef(false)
  const commitStartedRef = useRef(false)
  const operationsRef = useRef(operations)
  operationsRef.current = operations
  const legacyRef = useRef<HTMLInputElement>(null)
  const passwordRef = useRef<HTMLInputElement>(null)
  const repeatRef = useRef<HTMLInputElement>(null)
  const statusRef = useRef<HTMLParagraphElement>(null)
  const errorRef = useRef<HTMLParagraphElement>(null)

  const uid = useId()
  const legacyId = `${uid}-legacy`
  const passwordId = `${uid}-password`
  const repeatId = `${uid}-repeat`
  const legacyHintId = `${uid}-legacy-hint`
  const passwordHintId = `${uid}-password-hint`
  const repeatHintId = `${uid}-repeat-hint`
  const errorId = `${uid}-error`

  useEffect(() => {
    let live = true
    setStorage('checking')
    if (!enrollmentCapableApiBase(apiBase)) {
      setStorage('blocked')
      return
    }
    void operationsRef.current.checkStorage(offlineBackendForDevice(deviceKind))
      .then((qualified) => { if (live) setStorage(qualified ? 'ready' : 'blocked') })
      .catch(() => { if (live) setStorage('blocked') })
    return () => { live = false }
  }, [apiBase, deviceKind])

  useEffect(() => {
    let live = true
    setSessionEndsAt(null)
    // Display-only use of the already server-verified bearer: authentication
    // still comes from the fresh `/api/account` proof during submit. Reading
    // its expiry here only makes the offline-access limit concrete.
    void offlineSessionProofFromToken(apiBase, session.token, session.ownerSlug)
      .then((proof) => { if (live) setSessionEndsAt(proof?.exp ?? null) })
      .catch(() => { if (live) setSessionEndsAt(null) })
    return () => { live = false }
  }, [apiBase, session.token, session.ownerSlug])

  useEffect(() => () => { abortRef.current?.abort() }, [])

  // Validation errors move focus to their field. A non-field failure has no
  // valid input to return to, so once its alert is rendered focus the alert
  // itself rather than leaving focus on the now-empty progress paragraph.
  useEffect(() => {
    if (note && !invalidField) errorRef.current?.focus()
  }, [note, invalidField])

  const clearError = () => {
    setNote(null)
    setInvalidField(null)
  }
  const refFor = (field: ErrorField) =>
    field === 'legacy' ? legacyRef : field === 'password' ? passwordRef : repeatRef
  const focusField = (field: ErrorField) => {
    requestAnimationFrame(() => refFor(field).current?.focus())
  }
  const failValidation = (field: ErrorField, message: string) => {
    setInvalidField(field)
    setNote(message)
    focusField(field)
  }
  const describedBy = (hintId: string, field: ErrorField) =>
    [hintId, invalidField === field && note ? errorId : null].filter(Boolean).join(' ')

  const cancelSetup = () => {
    if (busy && (!cancellable || commitStartedRef.current)) return
    if (busy) {
      cancelRequestedRef.current = true
      abortRef.current?.abort()
      announce('Offline viewing setup cancelled.')
    }
    onClose()
  }

  const submit = async (event: Event) => {
    event.preventDefault()
    if (busy || storage !== 'ready') return
    if (legacyPasswordRequired && !legacyPassword) {
      failValidation('legacy', 'Enter the current Hidden galleries password.')
      return
    }
    if (passwordLength(password) < 12) {
      failValidation('password', 'Use at least 12 characters.')
      return
    }
    if (password !== repeat) {
      failValidation('repeat', 'The repeated password does not match the Library password.')
      return
    }

    const controller = new AbortController()
    abortRef.current = controller
    cancelRequestedRef.current = false
    setBusy(true)
    setCancellable(true)
    setNote(null)
    setInvalidField(null)
    let step: 'verify' | 'rows' | 'enroll' = 'verify'
    workingRef.current = true
    try {
      setStage('Checking your sign-in…')
      // Let the status text render before moving focus to it, and only while
      // the operation is still active; a fast failure must keep focus on its
      // alert rather than being displaced by this late callback.
      requestAnimationFrame(() => { if (workingRef.current) statusRef.current?.focus() })
      const proof = await operationsRef.current.proveSession(apiBase, session.token, controller.signal)
      if (controller.signal.aborted) throw Error('Offline enrollment cancelled')
      if (!proof) throw Error('Offline session verification failed')
      if (authorized() !== true) throw new OfflineEnrollmentError('authorization-lost', 'Offline Library authorization was lost')

      step = 'rows'
      setStage('Checking saved galleries…')
      const ownership = await operationsRef.current.buildRows({
        apiBase,
        token: session.token,
        account: proof.account,
        owner: proof.ownerSlug,
      }, controller.signal)
      if (controller.signal.aborted) throw Error('Offline enrollment cancelled')

      step = 'enroll'
      commitStartedRef.current = true
      setCancellable(false)
      setStage('Protecting offline access…')
      const result = await operationsRef.current.enroll({
        session: proof,
        password,
        ...(legacyPasswordRequired ? { legacyPassword } : {}),
        rows: ownership.rows,
        authorized,
      })
      if (authorized() !== true) throw new OfflineEnrollmentError('authorization-lost', 'Offline Library authorization was lost')
      setPassword('')
      setRepeat('')
      setLegacyPassword('')
      onEnrolled({ ...result, exclusions: ownership.exclusions.length })
    } catch (error) {
      setStage(null)
      if (cancelRequestedRef.current) return
      const message = enrollmentErrorMessage(error, step)
      setNote(message)
      if (error instanceof OfflineEnrollmentError && error.kind === 'incorrect-password') {
        setInvalidField('legacy')
        focusField('legacy')
      }
    } finally {
      workingRef.current = false
      abortRef.current = null
      cancelRequestedRef.current = false
      commitStartedRef.current = false
      setCancellable(false)
      setStage(null)
      setBusy(false)
    }
  }

  const sessionEndText = sessionEndsAt
    ? new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(sessionEndsAt * 1000))
    : null
  const statusText = storage === 'checking'
    ? 'Checking secure storage…'
    : storage === 'blocked'
      ? 'Offline viewing is not available on this device.'
      : stage ?? ''

  return <Sheet open onClose={cancelSetup} title="Set up offline viewing" dismissible={!busy || cancellable}>
    <p ref={statusRef} class="m-note offline-enrollment-status" role="status" tabIndex={-1}>{statusText}</p>
    {storage === 'checking' ? null : storage === 'blocked' ? (
      <div class="offline-enrollment-form">
        <p class="m-note">
          Offline viewing requires secure storage that manorama can trust on this device.
          You can keep using manorama online.
        </p>
        <div class="offline-enrollment-actions">
          <Button variant="primary" onClick={onClose}>Close</Button>
        </div>
      </div>
    ) : (
      <form class="offline-enrollment-form" noValidate onSubmit={(event) => void submit(event)}>
        <p class="m-note">
          Offline viewing lets your saved galleries open on this device without a network connection.
          Use one Library password for offline viewing and Hidden galleries.
        </p>
        <p class="m-note">
          Saved galleries stay read-only offline. Offline viewing ends when this sign-in ends{sessionEndText ? `, on ${sessionEndText}` : ''}. To use it again after that, connect and verify your sign-in. The Library password cannot be recovered, so keep it somewhere safe.
        </p>
        <p class="m-note">All fields are required.</p>
        {legacyPasswordRequired ? (
          <div class="m-field">
            <label for={legacyId}>Current Hidden galleries password</label>
            <input
              id={legacyId}
              ref={legacyRef}
              class="m-input"
              type={showPasswords ? 'text' : 'password'}
              autoComplete="current-password"
              aria-describedby={describedBy(legacyHintId, 'legacy')}
              aria-invalid={invalidField === 'legacy' ? 'true' : undefined}
              value={legacyPassword}
              disabled={busy}
              required
              onInput={(event) => { setLegacyPassword((event.target as HTMLInputElement).value); clearError() }}
            />
            <small id={legacyHintId}>Your new Library password will replace it.</small>
          </div>
        ) : null}
        <div class="m-field">
          <label for={passwordId}>Library password</label>
          <input
            id={passwordId}
            ref={passwordRef}
            class="m-input"
            type={showPasswords ? 'text' : 'password'}
            autoComplete="new-password"
            aria-describedby={describedBy(passwordHintId, 'password')}
            aria-invalid={invalidField === 'password' ? 'true' : undefined}
            value={password}
            disabled={busy}
            required
            onInput={(event) => { setPassword((event.target as HTMLInputElement).value); clearError() }}
          />
          <small id={passwordHintId}>At least 12 characters. It protects saved offline galleries on this device.</small>
        </div>
        <div class="m-field">
          <label for={repeatId}>Repeat Library password</label>
          <input
            id={repeatId}
            ref={repeatRef}
            class="m-input"
            type={showPasswords ? 'text' : 'password'}
            autoComplete="new-password"
            aria-describedby={describedBy(repeatHintId, 'repeat')}
            aria-invalid={invalidField === 'repeat' ? 'true' : undefined}
            value={repeat}
            disabled={busy}
            required
            onInput={(event) => { setRepeat((event.target as HTMLInputElement).value); clearError() }}
          />
          <small id={repeatHintId}>Enter the same Library password again.</small>
        </div>
        <Button
          variant="quiet"
          aria-pressed={showPasswords ? 'true' : 'false'}
          disabled={busy}
          onClick={() => setShowPasswords((visible) => !visible)}
        >
          {showPasswords ? 'Hide passwords' : 'Show passwords'}
        </Button>
        {note ? <p id={errorId} ref={errorRef} class="m-error offline-enrollment-error" role="alert" tabIndex={-1}>{note}</p> : null}
        <div class="offline-enrollment-actions">
          <Button variant="primary" type="submit" disabled={busy}>
            {busy ? 'Setting up…' : 'Set up offline viewing'}
          </Button>
          <Button variant="secondary" disabled={busy && !cancellable} onClick={cancelSetup}>
            Cancel
          </Button>
        </div>
      </form>
    )}
  </Sheet>
}
