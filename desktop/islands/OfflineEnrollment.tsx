import { useEffect, useId, useRef, useState } from 'hono/jsx'
import Sheet from '../../app/components/ui/Sheet'
import Button from '../../app/components/ui/Button'
import { PasswordInput } from '../../app/components/ui/PasswordInput'
import type { DeviceKind } from '../../packages/core/devices'
import {
  buildDesktopOwnership,
  enrollDesktopOfflineLibrary,
  enrollmentCapableApiBase,
  OfflineEnrollmentError,
  type DesktopOwnershipSnapshot,
  type EnrollOfflineLibraryInput,
  type OfflineSessionProof,
} from '../lib/offline-enrollment'
import { mayEnroll, type OfflineCredentialBackend } from '../lib/offline-key-store'
import type { LocalOwnershipConfirmation, UnprovenLocalConfirmation } from '../lib/offline-local-ownership'
import { OfflineOwnershipChoices } from './OfflineOwnershipChoices'
import { proveOfflineSession, type DesktopSession } from '../lib/session'
import { refreshDesktopOfflineLibrary } from '../lib/offline-lifecycle'
import { verifyDesktopOfflineLibraryPassword } from '../lib/offline-access'
import { offlineExclusionSummaryText, summarizeOfflineExclusions, type OfflineOwnershipSummary } from '../lib/offline-summary'
import { announce } from '../../app/lib/announce'

export type OfflineEnrollmentCompletion = { slot: string; rows: number; exclusions: number }

export type OfflineEnrollmentOperations = {
  checkStorage(expected: OfflineCredentialBackend): Promise<boolean>
  proveSession(apiBase: string, token: string, signal?: AbortSignal): Promise<OfflineSessionProof | null>
  buildRows(input: {
    apiBase: string
    token: string
    account: string
    owner: string
    confirmation?: LocalOwnershipConfirmation
  }, signal?: AbortSignal): Promise<DesktopOwnershipSnapshot>
  enroll(input: EnrollOfflineLibraryInput): Promise<{ slot: string; rows: number }>
  verifyPassword?(password: string): Promise<{ revision: string }>
  refresh?(input: {
    session: OfflineSessionProof
    password: string
    rows: DesktopOwnershipSnapshot['rows']
    expectedSlot: string
    authorized: () => boolean
  }): Promise<{ revision: string; rows: number }>
}

const productionOperations: OfflineEnrollmentOperations = {
  checkStorage: mayEnroll,
  proveSession: (apiBase, token, signal) => proveOfflineSession(apiBase, token, { signal }),
  buildRows: (input, signal) => buildDesktopOwnership({ ...input, signal }),
  enroll: enrollDesktopOfflineLibrary,
  verifyPassword: (password) => verifyDesktopOfflineLibraryPassword({ password }),
  refresh: refreshDesktopOfflineLibrary,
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
export function OfflineEnrollmentSheet({ apiBase, session, deviceKind, legacyPasswordRequired, verifyLegacyPassword, authorized, onClose, onEnrolled, operations = productionOperations, mode = 'enroll', expectedSlot, migrationPending = null }: {
  apiBase: string
  session: DesktopSession
  deviceKind: DeviceKind
  legacyPasswordRequired: boolean
  /** Early local check for the legacy gate, before any hidden gallery title
   *  is allowed onto the confirmation screen. The native enrollment commit
   *  still verifies it again; this check is about disclosure, not access. */
  verifyLegacyPassword?: (password: string) => Promise<boolean>
  authorized: () => boolean
  onClose: () => void
  onEnrolled: (result: OfflineEnrollmentCompletion) => void
  operations?: OfflineEnrollmentOperations
  mode?: 'enroll' | 'refresh'
  /** Active authenticated revision retained across networked preparation. */
  expectedSlot?: string
  /** Older keychain copies awaiting migration on macOS — surfaced inside
   *  the sheet itself, because setup saves copies whose keys may still sit
   *  in the legacy store and a toast behind the sheet would be lost. */
  migrationPending?: number | null
}) {
  const [storage, setStorage] = useState<'checking' | 'ready' | 'blocked'>('checking')
  const [legacyPassword, setLegacyPassword] = useState('')
  const [password, setPassword] = useState('')
  const [repeat, setRepeat] = useState('')
  const [busy, setBusy] = useState(false)
  const [cancellable, setCancellable] = useState(false)
  const [stage, setStage] = useState<string | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const [invalidField, setInvalidField] = useState<ErrorField | null>(null)
  const [confirming, setConfirming] = useState(false)
  const [confirmations, setConfirmations] = useState<UnprovenLocalConfirmation[]>([])
  const [confirmedIds, setConfirmedIds] = useState<readonly string[]>([])
  const [completion, setCompletion] = useState<(OfflineEnrollmentCompletion & { summary: OfflineOwnershipSummary; refreshed: boolean; committed: boolean }) | null>(null)

  const abortRef = useRef<AbortController | null>(null)
  const workingRef = useRef(false)
  const submitActiveRef = useRef(false)
  const cancelRequestedRef = useRef(false)
  // Set the moment the sheet is closed by any path — including the pre-busy
  // legacy-password check, which has no abort controller of its own. A late
  // resolution of that check must never start the enrollment it gated.
  const sheetClosedRef = useRef(false)
  const commitStartedRef = useRef(false)
  const operationsRef = useRef(operations)
  operationsRef.current = operations
  const legacyRef = useRef<HTMLInputElement>(null)
  const passwordRef = useRef<HTMLInputElement>(null)
  const repeatRef = useRef<HTMLInputElement>(null)
  const statusRef = useRef<HTMLParagraphElement>(null)
  const errorRef = useRef<HTMLParagraphElement>(null)
  const firstConfirmationRef = useRef<HTMLInputElement>(null)
  const returnFocusPendingRef = useRef(false)
  const completionRef = useRef<HTMLDivElement>(null)

  const uid = useId()
  const legacyId = `${uid}-legacy`
  const passwordId = `${uid}-password`
  const repeatId = `${uid}-repeat`
  const legacyHintId = `${uid}-legacy-hint`
  const passwordHintId = `${uid}-password-hint`
  const repeatHintId = `${uid}-repeat-hint`
  const errorId = `${uid}-error`
  const confirmationIntroId = `${uid}-confirmation-intro`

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

  useEffect(() => () => { abortRef.current?.abort() }, [])

  // Validation errors move focus to their field. A non-field failure has no
  // valid input to return to, so once its alert is rendered focus the alert
  // itself rather than leaving focus on the now-empty progress paragraph.
  useEffect(() => {
    if (note && !invalidField) errorRef.current?.focus()
  }, [note, invalidField])

  // A confirmation step is a change of context, not a silent form mutation:
  // focus moves to the first real choice once it has rendered. Returning is
  // likewise sequenced after the password inputs have actually remounted;
  // focusing the old detached repeat input would leave keyboard users lost.
  useEffect(() => {
    if (confirming) {
      requestAnimationFrame(() => firstConfirmationRef.current?.focus())
    } else if (returnFocusPendingRef.current) {
      returnFocusPendingRef.current = false
      requestAnimationFrame(() => repeatRef.current?.focus())
    }
  }, [confirming])

  useEffect(() => {
    if (completion) requestAnimationFrame(() => completionRef.current?.focus())
  }, [completion])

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

  const finishCompletion = () => {
    if (!completion) return
    onEnrolled({ slot: completion.slot, rows: completion.rows, exclusions: completion.exclusions })
  }

  const cancelSetup = () => {
    // Once a completion is on screen there is nothing left to cancel:
    // Escape and the backdrop are dismissal of the result, exactly like
    // Done, so the committed native protection is reflected by the caller.
    if (completion) {
      finishCompletion()
      return
    }
    if (busy && (!cancellable || commitStartedRef.current)) return
    sheetClosedRef.current = true
    if (busy) {
      cancelRequestedRef.current = true
      abortRef.current?.abort()
      announce('Offline viewing setup cancelled.')
    }
    onClose()
  }

  const returnToPasswords = () => {
    returnFocusPendingRef.current = true
    setConfirming(false)
    setConfirmations([])
    setConfirmedIds([])
    clearError()
  }

  const toggleConfirmation = (id: string, checked: boolean) => {
    setConfirmedIds((current) => checked
      ? [...new Set([...current, id])]
      : current.filter((candidate) => candidate !== id))
    clearError()
  }

  const runEnrollment = async (confirmation?: LocalOwnershipConfirmation) => {
    const controller = new AbortController()
    abortRef.current = controller
    cancelRequestedRef.current = false
    setBusy(true)
    setCancellable(true)
    setNote(null)
    setInvalidField(null)
    if (!confirmation) {
      setConfirming(false)
      setConfirmations([])
      setConfirmedIds([])
    }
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

      let preparationSlot = expectedSlot ?? ''
      if (mode === 'refresh') {
        if (typeof operationsRef.current.verifyPassword !== 'function' ||
            typeof operationsRef.current.refresh !== 'function') {
          throw Error('Offline refresh is unavailable')
        }
        setStage('Checking the Library password…')
        // Disclosure ordering is explicit: the persistent native password
        // attempt succeeds before any local folder title may reach the
        // confirmation surface. The native refresh transition verifies the
        // same candidate again as part of its atomic commit.
        const verification = await operationsRef.current.verifyPassword(password)
        if (controller.signal.aborted) throw Error('Offline enrollment cancelled')
        preparationSlot = verification.revision
      }
      if (!preparationSlot && mode === 'refresh') throw Error('Offline refresh is unavailable')

      step = 'rows'
      setStage('Checking saved galleries…')
      const ownership = await operationsRef.current.buildRows({
        apiBase,
        token: session.token,
        account: proof.account,
        owner: proof.ownerSlug,
        ...(confirmation ? { confirmation } : {}),
      }, controller.signal)
      if (controller.signal.aborted) throw Error('Offline enrollment cancelled')
      if (ownership.confirmations.length > 0) {
        if (confirmation) throw Error('Offline ownership confirmation incomplete')
        setConfirmations(ownership.confirmations)
        setConfirmedIds([])
        setConfirming(true)
        return
      }

      if (mode === 'refresh' && ownership.exclusions.some((exclusion) => exclusion.reason === 'online-unavailable')) {
        // A refresh rebuilds the row set from what it can verify right now.
        // Publishing over partial online evidence would drop galleries that
        // are fine but momentarily unreachable — this is a retry, never a
        // successful update.
        setNote('Some saved galleries could not be verified online. Nothing was updated — check your connection and try again.')
        return
      }

      const summary = summarizeOfflineExclusions(ownership.exclusions)
      if (ownership.rows.length === 0) {
        // An empty fresh grant is never activated. On refresh the existing
        // authenticated rows remain untouched; on first enrollment a legacy
        // Hidden-password-only configuration likewise remains exactly as it
        // was rather than pretending to become offline protection.
        setCompletion({
          slot: '',
          rows: 0,
          exclusions: ownership.exclusions.length,
          summary,
          refreshed: mode === 'refresh',
          committed: false,
        })
        return
      }

      step = 'enroll'
      commitStartedRef.current = true
      setCancellable(false)
      setStage(mode === 'refresh' ? 'Updating offline access…' : 'Protecting offline access…')
      if (mode === 'refresh') {
        const result = await operationsRef.current.refresh!({
          session: proof,
          password,
          rows: ownership.rows,
          expectedSlot: preparationSlot,
          authorized,
        })
        if (authorized() !== true) throw new OfflineEnrollmentError('authorization-lost', 'Offline Library authorization was lost')
        setCompletion({
          slot: result.revision,
          rows: result.rows,
          exclusions: ownership.exclusions.length,
          summary,
          refreshed: true,
          committed: true,
        })
      } else {
        const result = await operationsRef.current.enroll({
          session: proof,
          password,
          ...(legacyPasswordRequired ? { legacyPassword } : {}),
          rows: ownership.rows,
          authorized,
        })
        if (authorized() !== true) throw new OfflineEnrollmentError('authorization-lost', 'Offline Library authorization was lost')
        setCompletion({
          slot: result.slot,
          rows: result.rows,
          exclusions: ownership.exclusions.length,
          summary,
          refreshed: false,
          committed: true,
        })
      }
      setPassword('')
      setRepeat('')
      setLegacyPassword('')
    } catch (error) {
      setStage(null)
      if (cancelRequestedRef.current) return
      const kind = typeof error === 'object' && error !== null && 'kind' in error ? String((error as { kind?: unknown }).kind) : ''
      const message = mode === 'refresh' && kind === 'incorrect-password'
        ? 'The current Library password does not match.'
        : enrollmentErrorMessage(error, step)
      setNote(message)
      if (kind === 'incorrect-password') {
        // Native verification is authoritative. If it disagrees after a
        // confirmation pass — for example because the legacy preferences
        // changed between the early privacy check and the commit — the
        // only honest recovery is the password form, where the field the
        // error names actually exists. Selections do not carry backward.
        setConfirming(false)
        setConfirmations([])
        setConfirmedIds([])
        const field = mode === 'refresh' ? 'password' : 'legacy'
        setInvalidField(field)
        focusField(field)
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

  const submit = async (event: Event) => {
    event.preventDefault()
    if (busy || storage !== 'ready' || submitActiveRef.current) return
    submitActiveRef.current = true
    try {
      if (confirming) {
        await runEnrollment({ confirmedIds, complete: true })
        return
      }
      if (mode === 'refresh') {
        if (!password) {
          failValidation('password', 'Enter the current Library password.')
          return
        }
      } else {
        if (legacyPasswordRequired && !legacyPassword) {
          failValidation('legacy', 'Enter the current Hidden galleries password.')
          return
        }
        if (passwordLength(password) < 4) {
          failValidation('password', 'Use at least 4 characters.')
          return
        }
        if (password !== repeat) {
          failValidation('repeat', 'The repeated password does not match the Library password.')
          return
        }
      }
      if (mode !== 'refresh' && legacyPasswordRequired) {
        if (typeof verifyLegacyPassword !== 'function') {
          setNote('The current Hidden galleries password could not be checked. Close this sheet and try again.')
          return
        }
        let verified = false
        try {
          verified = await verifyLegacyPassword(legacyPassword)
        } catch {
          verified = false
        }
        if (!verified) {
          failValidation('legacy', 'The current Hidden galleries password does not match.')
          return
        }
      }
      // The check above is awaited with no busy state and no abort
      // controller: the owner can close the sheet while it is in flight.
      // A close during that window must not be followed by an enrollment
      // the owner already walked away from.
      if (sheetClosedRef.current) return
      await runEnrollment()
    } finally {
      submitActiveRef.current = false
    }
  }

  const statusText = storage === 'checking'
    ? 'Checking secure storage…'
    : storage === 'blocked'
      ? 'Offline viewing is not available on this device.'
      : stage ?? ''

  return <Sheet open onClose={cancelSetup} title={mode === 'refresh' ? 'Update offline Library' : 'Set up offline viewing'} dismissible={!busy || cancellable}>
    {migrationPending ? (
      <p class="m-note offline-enrollment-migration">
        {migrationPending === 1
          ? 'One older saved copy needs keychain migration in Settings before it can open here.'
          : `${migrationPending} older saved copies need keychain migration in Settings before they can open here.`}
      </p>
    ) : null}
    <p ref={statusRef} class="m-note offline-enrollment-status" role="status" tabIndex={-1}>{statusText}</p>
    {completion ? (
      <div ref={completionRef} class="offline-enrollment-form" role="status" tabIndex={-1} aria-live="polite">
        <p class="m-note">
          {completion.committed
            ? completion.refreshed
              ? `Offline viewing is updated for ${completion.rows === 1 ? 'one saved gallery' : `${completion.rows} saved galleries`}.`
              : `Offline viewing is set up for ${completion.rows === 1 ? 'one saved gallery' : `${completion.rows} saved galleries`}.`
            : completion.refreshed
              ? 'No saved galleries are ready for offline viewing right now. Your existing offline Library was left unchanged.'
              : 'No saved galleries are ready for offline viewing right now. Offline viewing was not set up, and any existing Hidden galleries password was left unchanged.'}
        </p>
        {offlineExclusionSummaryText(completion.summary) || completion.rows === 0 ? (
          <p class="m-note">
            {offlineExclusionSummaryText(completion.summary)}
            {completion.rows === 0 ? `${offlineExclusionSummaryText(completion.summary) ? ' ' : ''}Add or repair a saved copy, then update offline viewing again.` : ''}
          </p>
        ) : null}
        <div class="offline-enrollment-actions">
          <Button variant="primary" onClick={finishCompletion}>Done</Button>
        </div>
      </div>
    ) : storage === 'checking' ? null : storage === 'blocked' ? (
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
        {confirming ? (
          <OfflineOwnershipChoices
            confirmations={confirmations}
            confirmedIds={confirmedIds}
            disabled={busy}
            introId={confirmationIntroId}
            firstInputRef={firstConfirmationRef}
            onToggle={toggleConfirmation}
          />
        ) : (
          <>
        <p class="m-note">
          {mode === 'refresh'
            ? 'Update the offline Library from your currently saved galleries. Enter the current Library password; it stays unchanged.'
            : 'Offline viewing lets your saved galleries open on this device without a network connection. Use one Library password for offline viewing and Hidden galleries.'}
        </p>
        <p class="m-note">
          Saved galleries stay read-only offline. Offline viewing ends 30 days after the last successful online check on this device. To use it again after that, connect and verify your sign-in. If you forget the Library password you can choose a new one online — your galleries always stay yours in the cloud — but whatever it protects on this device stays locked until then.
        </p>
        <p class="m-note">All fields are required.</p>
        {mode !== 'refresh' && legacyPasswordRequired ? (
          <div class="m-field">
            <label for={legacyId}>Current Hidden galleries password</label>
            <PasswordInput
              id={legacyId}
              inputRef={legacyRef}
              autoComplete="current-password"
              describedBy={describedBy(legacyHintId, 'legacy')}
              invalid={invalidField === 'legacy'}
              value={legacyPassword}
              disabled={busy}
              required
              eyeLabel="current Hidden galleries password"
              onInput={(value) => { setLegacyPassword(value); clearError() }}
            />
            <small id={legacyHintId}>Your new Library password will replace it.</small>
          </div>
        ) : null}
        <div class="offline-password-pair">
          <div class="m-field">
            <label for={passwordId}>{mode === 'refresh' ? 'Current Library password' : 'Library password'}</label>
            <PasswordInput
              id={passwordId}
              inputRef={passwordRef}
              autoComplete={mode === 'refresh' ? 'current-password' : 'new-password'}
              describedBy={describedBy(passwordHintId, 'password')}
              invalid={invalidField === 'password'}
              value={password}
              disabled={busy}
              required
              eyeLabel="Library password"
              onInput={(value) => { setPassword(value); clearError() }}
            />
            <small id={passwordHintId}>{mode === 'refresh' ? 'The password already protecting this device. It is not changed.' : 'At least 4 characters.'}</small>
          </div>
          {mode !== 'refresh' ? (
          <div class="m-field">
            <label for={repeatId}>Repeat Library password</label>
            <PasswordInput
              id={repeatId}
              inputRef={repeatRef}
              autoComplete="new-password"
              describedBy={describedBy(repeatHintId, 'repeat')}
              invalid={invalidField === 'repeat'}
              value={repeat}
              disabled={busy}
              required
              eyeLabel="repeated Library password"
              onInput={(value) => { setRepeat(value); clearError() }}
            />
            <small id={repeatHintId}>Enter the same password again.</small>
          </div>
          ) : null}
        </div>
          </>
        )}
        {note ? <p id={errorId} ref={errorRef} class="m-error offline-enrollment-error" role="alert" tabIndex={-1}>{note}</p> : null}
        <div class="offline-enrollment-actions">
          <Button variant="primary" type="submit" disabled={busy}>
            {busy
              ? (mode === 'refresh' ? 'Updating…' : 'Setting up…')
              : confirming
                ? confirmedIds.length > 0
                  ? `Include ${confirmedIds.length === 1 ? 'selected gallery' : 'selected galleries'} and continue`
                  : 'Continue without them'
                : (mode === 'refresh' ? 'Update offline Library' : 'Set up offline viewing')}
          </Button>
          {confirming ? (
            <Button variant="quiet" disabled={busy} onClick={returnToPasswords}>
              Back
            </Button>
          ) : null}
          <Button variant="secondary" disabled={busy && !cancellable} onClick={cancelSetup}>
            Cancel
          </Button>
        </div>
      </form>
    )}
  </Sheet>
}
