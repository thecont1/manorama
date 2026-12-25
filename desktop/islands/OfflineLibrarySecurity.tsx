import { libraryPasswordError, libraryPasswordHint, meetsLibraryPasswordMinimum } from '../lib/library-password-policy'
import { useEffect, useId, useRef, useState } from 'hono/jsx'
import Sheet from '../../app/components/ui/Sheet'
import Button from '../../app/components/ui/Button'
import { PasswordInput } from '../../app/components/ui/PasswordInput'
import { SIGN_IN_PROVIDERS } from '../../app/lib/signin'
import type { AuthProvider } from '../../app/lib/identity-repository'
import {
  buildDesktopOwnership,
  type DesktopOwnershipSnapshot,
  type OfflineSessionProof,
} from '../lib/offline-enrollment'
import {
  changeDesktopOfflineLibraryPassword,
  OfflineLifecycleError,
  readDesktopOfflineLibraryRevision,
  resetDesktopOfflineLibraryPassword,
} from '../lib/offline-lifecycle'
import type { SavedRow } from '../lib/offline-library'
import {
  authenticateLibraryReset,
  proveOfflineSession,
  type DesktopSession,
} from '../lib/session'
import type { LocalOwnershipConfirmation, UnprovenLocalConfirmation } from '../lib/offline-local-ownership'
import { OfflineOwnershipChoices } from './OfflineOwnershipChoices'
import { offlineExclusionSummaryText, summarizeOfflineExclusions } from '../lib/offline-summary'

export type OfflineSecurityOperations = {
  proveSession(apiBase: string, token: string, signal?: AbortSignal): Promise<OfflineSessionProof | null>
  buildRows(input: {
    apiBase: string
    token: string
    account: string
    owner: string
    confirmation?: LocalOwnershipConfirmation
  }, signal?: AbortSignal): Promise<DesktopOwnershipSnapshot>
  changePassword(input: {
    session: OfflineSessionProof
    currentPassword: string
    newPassword: string
    authorized?: () => boolean
  }): Promise<{ revision: string }>
  resetPassword(input: {
    session: OfflineSessionProof
    newPassword: string
    rows: readonly SavedRow[]
    expectedSlot?: string
    authorized?: () => boolean
  }): Promise<{ revision: string; rows: number }>
  authenticate: typeof authenticateLibraryReset
  /** Fresh authenticated revision captured at the start of preparation —
   *  never the render-time inspection slot, which password attempts and
   *  reconciliation blocks have already rotated. */
  readRevision?(): Promise<string | null>
}

const productionOperations: OfflineSecurityOperations = {
  proveSession: (apiBase, token, signal) => proveOfflineSession(apiBase, token, { signal }),
  buildRows: (input, signal) => buildDesktopOwnership({ ...input, signal }),
  changePassword: (input) => changeDesktopOfflineLibraryPassword(input),
  resetPassword: (input) => resetDesktopOfflineLibraryPassword(input),
  authenticate: (provider, apiBase, signal) => authenticateLibraryReset(provider, apiBase, signal),
  readRevision: readDesktopOfflineLibraryRevision,
}


type Mode = 'change' | 'reset'
type ResetStep = 'explain' | 'awaiting' | 'password'
type ErrorField = 'current' | 'password' | 'repeat'

const authorizationLostMessage = 'Offline viewing was locked. Open the Library again to continue.'

const lifecycleErrorMessage = (error: unknown): string => {
  if (error instanceof OfflineLifecycleError) {
    if (error.kind === 'incorrect-password') return 'The current Library password does not match.'
    if (error.kind === 'not-enrolled') return 'Offline viewing is not set up on this device.'
    if (error.kind === 'account-mismatch') return 'Offline viewing on this device belongs to a different account.'
    if (error.kind === 'stale-session') return 'Your sign-in changed. Close this sheet and try again.'
    if (error.kind === 'stale-revision' || error.kind === 'transition-refused') {
      return 'Offline access changed while the password was being updated. Try again.'
    }
    if (error.kind === 'needs-repair') return 'Offline access needs repair.'
    if (error.kind === 'native-unavailable') return 'Secure storage is unavailable on this device.'
    return 'The Library password could not be updated. Try again.'
  }
  return 'The Library password could not be updated. Try again.'
}

/** How long the interactive proof entitles the password step: short enough
 *  that walking away never leaves a half-open reset, long enough to type a
 *  fresh password without haste. */
const RESET_PROOF_TTL_MS = 5 * 60 * 1000

type ResetEntitlement = {
  account: string
  boundToken: string
  expiresAt: number
}

/** Library password management for an enrolled device. Changing the password
 *  freshly re-verifies the current online sign-in and submits the old
 *  password to the persistent native verifier before anything rotates.
 *  Resetting a forgotten password deliberately cannot use the old one, so it
 *  demands the stronger proof instead: an interactive provider sign-in —
 *  proof-only, never stored, never replacing the session — completed while
 *  this sheet waits, for the same immutable account. The entitling proof is
 *  short-lived and bound to the session it was earned under; the reset
 *  itself re-proves the CURRENT original online token at commit time and
 *  rebuilds the offline rows from current custody with it, so neither the
 *  token nor its expiry is ever replaced by the ceremony. Neither flow ever
 *  runs offline: the sheet only exists inside the verified online Library,
 *  and losing that authorization at any point cancels the work. */
export function OfflineLibrarySecurity({ apiBase, session, expectedAccount, expectedSlot, authorized, initialMode = 'change', resetContext = 'forgotten', grantState = 'active', onClose, onChanged, operations = productionOperations }: {
  apiBase: string
  /** The live session. Rotating it proves nothing: only the interactive
   *  ceremony this sheet starts can entitle a reset, and the entitlement
   *  dies with the token it was bound to. */
  session: DesktopSession
  expectedAccount: string
  expectedSlot?: string
  authorized: () => boolean
  initialMode?: Mode
  /** Why the reset proof is being demanded: a forgotten password, or a
   *  pinned snapshot file that can no longer be opened at all. */
  resetContext?: 'forgotten' | 'snapshot-repair'
  /** Reset deliberately preserves the grant state. Naming a still-revoked
   *  outcome as active offline access would be a lie. */
  grantState?: 'active' | 'revoked'
  onClose: () => void
  onChanged: (message: string) => void
  operations?: OfflineSecurityOperations
}) {
  const [mode, setMode] = useState<Mode>(initialMode)
  const [resetStep, setResetStep] = useState<ResetStep>('explain')
  const [current, setCurrent] = useState('')
  const [password, setPassword] = useState('')
  const [repeat, setRepeat] = useState('')
  const [busy, setBusy] = useState(false)
  const [stage, setStage] = useState<string | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const [invalidField, setInvalidField] = useState<ErrorField | null>(null)
  const [confirming, setConfirming] = useState(false)
  const [confirmations, setConfirmations] = useState<UnprovenLocalConfirmation[]>([])
  const [confirmedIds, setConfirmedIds] = useState<readonly string[]>([])

  const operationsRef = useRef(operations)
  operationsRef.current = operations
  const authorizedRef = useRef(authorized)
  authorizedRef.current = authorized
  const workingRef = useRef(false)
  const submitActiveRef = useRef(false)
  const currentRef = useRef<HTMLInputElement>(null)
  const passwordRef = useRef<HTMLInputElement>(null)
  const repeatRef = useRef<HTMLInputElement>(null)
  const errorRef = useRef<HTMLParagraphElement>(null)
  const statusRef = useRef<HTMLParagraphElement>(null)
  const firstConfirmationRef = useRef<HTMLInputElement>(null)
  const firstProviderRef = useRef<HTMLButtonElement>(null)
  const awaitingRef = useRef<HTMLParagraphElement>(null)
  // Everything async in this sheet answers to two aborts: the sheet-level
  // controller for unmount and close, and the per-ceremony controller that
  // Back/Cancel uses to drop a pending interactive sign-in alone.
  const sheetAbortRef = useRef<AbortController | null>(null)
  if (!sheetAbortRef.current) sheetAbortRef.current = new AbortController()
  const ceremonyAbortRef = useRef<AbortController | null>(null)
  // The short-lived interactive proof: account-matched, bound to the exact
  // session token it was earned under, worthless five minutes later.
  const entitlementRef = useRef<ResetEntitlement | null>(null)

  const uid = useId()
  const currentId = `${uid}-current`
  const passwordId = `${uid}-password`
  const repeatId = `${uid}-repeat`
  const currentHintId = `${uid}-current-hint`
  const passwordHintId = `${uid}-password-hint`
  const repeatHintId = `${uid}-repeat-hint`
  const errorId = `${uid}-error`
  const confirmationIntroId = `${uid}-confirmation-intro`

  // Validation errors move focus to their field; a non-field failure focuses
  // the alert itself once rendered.
  useEffect(() => {
    if (note && !invalidField) errorRef.current?.focus()
  }, [note, invalidField])

  useEffect(() => {
    if (confirming) {
      requestAnimationFrame(() => firstConfirmationRef.current?.focus())
    }
  }, [confirming])

  // Step changes move focus to where the flow continues: the first password
  // field once the proof stands, the waiting notice while the browser round
  // trip runs, the first provider button when the explanation returns.
  useEffect(() => {
    if (mode !== 'reset') return
    requestAnimationFrame(() => {
      if (resetStep === 'password') passwordRef.current?.focus()
      else if (resetStep === 'awaiting') awaitingRef.current?.focus()
      else firstProviderRef.current?.focus()
    })
  }, [mode, resetStep])

  useEffect(() => () => {
    sheetAbortRef.current?.abort()
    ceremonyAbortRef.current?.abort()
  }, [])

  const sheetSignal = () => sheetAbortRef.current!.signal

  /** Authorization is re-proven around every await and before every commit:
   *  a Library lock — or this sheet going away — ends the work silently,
   *  while a live sheet tells the user why nothing more will happen. */
  const alive = (quiet: boolean): boolean => {
    if (sheetAbortRef.current?.signal.aborted) return false
    if (authorizedRef.current() === true) return true
    if (!quiet) setNote(authorizationLostMessage)
    return false
  }

  const clearError = () => {
    setNote(null)
    setInvalidField(null)
  }
  const refFor = (field: ErrorField) =>
    field === 'current' ? currentRef : field === 'password' ? passwordRef : repeatRef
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

  const toggleConfirmation = (id: string, checked: boolean) => {
    setConfirmedIds((currentIds) => checked
      ? [...new Set([...currentIds, id])]
      : currentIds.filter((candidate) => candidate !== id))
    clearError()
  }

  const validatePasswords = (requireCurrent: boolean): boolean => {
    if (requireCurrent && !current) {
      failValidation('current', 'Enter the current Library password.')
      return false
    }
    if (!meetsLibraryPasswordMinimum(password)) {
      failValidation('password', `${libraryPasswordError}.`)
      return false
    }
    if (password !== repeat) {
      failValidation('repeat', 'The repeated password does not match the Library password.')
      return false
    }
    return true
  }

  const submitChange = async () => {
    if (!validatePasswords(true)) return
    if (!alive(false)) return
    workingRef.current = true
    setBusy(true)
    setNote(null)
    setInvalidField(null)
    let step: 'verify' | 'change' = 'verify'
    try {
      setStage('Checking your sign-in…')
      requestAnimationFrame(() => { if (workingRef.current) statusRef.current?.focus() })
      const proof = await operationsRef.current.proveSession(apiBase, session.token, sheetSignal())
      if (!proof) {
        setNote('Your sign-in could not be verified. Check your connection and try again.')
        return
      }
      if (proof.account !== expectedAccount) {
        setNote('This sign-in is for a different account than this device is enrolled for. The Library password was not changed.')
        return
      }
      if (!alive(false)) return
      step = 'change'
      setStage('Changing the Library password…')
      if (!alive(false)) return
      await operationsRef.current.changePassword({
        session: proof,
        currentPassword: current,
        newPassword: password,
        // The commit-edge check inside the transition evaluates THIS — the
        // live session through the parent's own source, never a closure
        // over the render-time one. A sign-out mid-ceremony stops the
        // commit even after every proof has passed.
        authorized: () => authorizedRef.current(),
      })
      // The write has COMMITTED — an unmounted sheet discards its field
      // resets, but the outcome reaches the owner either way: a password
      // that changed must never report as nothing happening, sheet or no
      // sheet. onChanged only drives parent chrome, never this unmounted
      // form's state.
      if (alive(false)) {
        setCurrent('')
        setPassword('')
        setRepeat('')
      }
      onChanged('The Library password was changed.')
    } catch (error) {
      const message = step === 'verify'
        ? 'Your sign-in could not be verified. Check your connection and try again.'
        : lifecycleErrorMessage(error)
      if (error instanceof OfflineLifecycleError && error.kind === 'incorrect-password') {
        setInvalidField('current')
        setNote(message)
        focusField('current')
      } else {
        setNote(message)
      }
    } finally {
      workingRef.current = false
      setStage(null)
      setBusy(false)
    }
  }

  const beginResetSignIn = async (provider: AuthProvider) => {
    if (busy) return
    clearError()
    ceremonyAbortRef.current?.abort()
    const controller = new AbortController()
    ceremonyAbortRef.current = controller
    setResetStep('awaiting')
    const fail = (message: string) => {
      if (controller.signal.aborted) return
      setNote(message)
      setResetStep('explain')
    }
    try {
      const fresh = await operationsRef.current.authenticate(provider, apiBase, controller.signal)
      if (controller.signal.aborted || sheetAbortRef.current?.signal.aborted) return
      if (!authorizedRef.current()) {
        fail(authorizationLostMessage)
        return
      }
      const proof = await operationsRef.current.proveSession(apiBase, fresh.token, controller.signal)
      if (controller.signal.aborted || sheetAbortRef.current?.signal.aborted) return
      if (!proof) {
        fail('The new sign-in could not be verified. Check your connection and try again.')
        return
      }
      if (proof.account !== expectedAccount) {
        fail('That sign-in is for a different account. Sign in with the account this device is enrolled for.')
        return
      }
      entitlementRef.current = {
        account: proof.account,
        boundToken: session.token,
        expiresAt: Date.now() + RESET_PROOF_TTL_MS,
      }
      setNote(null)
      setResetStep('password')
    } catch {
      // Aborts are the user's own Back/Cancel — silent. Everything else is
      // one honest message; the ceremony's internals are never user copy.
      if (!controller.signal.aborted && !sheetAbortRef.current?.signal.aborted) {
        fail('The sign-in could not be completed. Try again.')
      }
    } finally {
      if (ceremonyAbortRef.current === controller) ceremonyAbortRef.current = null
    }
  }

  const submitReset = async (confirmation?: LocalOwnershipConfirmation) => {
    const entitlement = entitlementRef.current
    if (!entitlement || Date.now() >= entitlement.expiresAt ||
        entitlement.boundToken !== session.token || entitlement.account !== expectedAccount) {
      entitlementRef.current = null
      setNote('The sign-in proof expired. Sign in again to reset the password.')
      setResetStep('explain')
      return
    }
    if (!validatePasswords(false)) return
    if (!alive(false)) return
    workingRef.current = true
    setBusy(true)
    setNote(null)
    setInvalidField(null)
    let step: 'verify' | 'rows' | 'reset' = 'verify'
    try {
      // Preparation starts here: the revision that must survive unchanged
      // until commit is captured now — never the render-time inspection
      // slot, which password attempts and reconciliation blocks rotate.
      const preparationSlot = await operationsRef.current.readRevision?.().catch(() => null) ?? null
      setStage('Checking your sign-in…')
      requestAnimationFrame(() => { if (workingRef.current) statusRef.current?.focus() })
      // The commit proof is the CURRENT original online token, freshly
      // verified — never the proof-only ceremony token, which replaces
      // nothing and expires with the entitlement it earned.
      const proof = await operationsRef.current.proveSession(apiBase, session.token, sheetSignal())
      if (!proof) {
        setNote('Your sign-in could not be verified. Check your connection and try again.')
        return
      }
      if (proof.account !== expectedAccount) {
        setNote('This sign-in is for a different account than this device is enrolled for. The Library password was not reset.')
        return
      }
      if (!alive(false)) return

      step = 'rows'
      setStage('Checking saved galleries…')
      const ownership = await operationsRef.current.buildRows({
        apiBase,
        token: session.token,
        account: proof.account,
        owner: proof.ownerSlug,
        ...(confirmation ? { confirmation } : {}),
      }, sheetSignal())
      if (!alive(false)) return
      if (ownership.confirmations.length > 0) {
        if (confirmation) throw Error('Offline ownership confirmation incomplete')
        setConfirmations(ownership.confirmations)
        setConfirmedIds([])
        setConfirming(true)
        return
      }

      if (ownership.exclusions.some((exclusion) => exclusion.reason === 'online-unavailable')) {
        // Reset rebuilds the row set from what it can verify right now.
        // Publishing over partial online evidence would drop galleries that
        // are fine but momentarily unreachable — retry, never a partial
        // reset.
        setNote('Some saved galleries could not be verified online. Nothing was reset — check your connection and try again.')
        return
      }

      step = 'reset'
      if (Date.now() >= entitlement.expiresAt || !authorizedRef.current()) {
        // The entitlement binds the sign-in it was minted under — when the
        // live session no longer is that sign-in, the ceremony starts over
        // rather than resetting through a dead proof.
        entitlementRef.current = null
        setNote('The sign-in proof expired. Sign in again to reset the password.')
        setResetStep('explain')
        return
      }
      if (!alive(false)) return
      setStage('Resetting the Library password…')
      const result = await operationsRef.current.resetPassword({
        session: proof,
        newPassword: password,
        rows: ownership.rows,
        ...(preparationSlot ? { expectedSlot: preparationSlot } : expectedSlot ? { expectedSlot } : {}),
        authorized: () => authorizedRef.current(),
      })
      if (alive(false)) {
        setCurrent('')
        setPassword('')
        setRepeat('')
      }
      const detail = offlineExclusionSummaryText(summarizeOfflineExclusions(ownership.exclusions))
      const coverage = result.rows === 1 ? 'one saved gallery' : `${result.rows} saved galleries`
      const outcome = grantState === 'revoked'
        ? `The Library password was reset. The offline Library was rebuilt with ${coverage}. Offline viewing is still turned off.`
        : `The Library password was reset. Offline viewing now covers ${coverage}.`
      onChanged(detail ? `${outcome} ${detail}.` : outcome)
    } catch (error) {
      const message = step === 'verify'
        ? 'Your sign-in could not be verified. Check your connection and try again.'
        : step === 'rows'
          ? 'Saved galleries could not be checked. Check your connection and try again.'
          : lifecycleErrorMessage(error)
      setNote(message)
    } finally {
      workingRef.current = false
      setStage(null)
      setBusy(false)
    }
  }

  const submit = async (event: Event) => {
    event.preventDefault()
    if (busy || submitActiveRef.current) return
    submitActiveRef.current = true
    try {
      if (mode === 'change') await submitChange()
      else if (confirming) await submitReset({ confirmedIds, complete: true })
      else await submitReset()
    } finally {
      submitActiveRef.current = false
    }
  }

  const cancelCeremony = () => {
    ceremonyAbortRef.current?.abort()
    ceremonyAbortRef.current = null
  }

  const handleClose = () => {
    cancelCeremony()
    onClose()
  }

  const enterReset = () => {
    setMode('reset')
    setResetStep('explain')
    setConfirming(false)
    setConfirmations([])
    setConfirmedIds([])
    setCurrent('')
    setPassword('')
    setRepeat('')
    entitlementRef.current = null
    clearError()
  }

  const backToExplain = () => {
    cancelCeremony()
    entitlementRef.current = null
    setResetStep('explain')
    clearError()
  }

  const title = mode === 'change' ? 'Change Library password' : 'Reset Library password'
  const statusText = stage ?? ''

  const passwordFields = (requireCurrent: boolean) => (
    <>
      {requireCurrent ? (
        <div class="m-field">
          <label for={currentId}>Current Library password</label>
          <PasswordInput
            id={currentId}
            inputRef={currentRef}
            autoComplete="current-password"
            describedBy={describedBy(currentHintId, 'current')}
            invalid={invalidField === 'current'}
            value={current}
            disabled={busy}
            required
            eyeLabel="current Library password"
            onInput={(value) => { setCurrent(value); clearError() }}
          />
          <small id={currentHintId}>The password offline viewing and Hidden galleries use now.</small>
        </div>
      ) : null}
      <div class="offline-password-pair">
      <div class="m-field">
        <label for={passwordId}>{requireCurrent ? 'New Library password' : 'Library password'}</label>
        <PasswordInput
          id={passwordId}
          inputRef={passwordRef}
          autoComplete="new-password"
          describedBy={describedBy(passwordHintId, 'password')}
          invalid={invalidField === 'password'}
          value={password}
          disabled={busy}
          required
          eyeLabel={(requireCurrent ? 'new ' : '') + 'Library password'}
          onInput={(value) => { setPassword(value); clearError() }}
        />
        <small id={passwordHintId}>{libraryPasswordHint}</small>
      </div>
      <div class="m-field">
        <label for={repeatId}>Repeat {requireCurrent ? 'new' : ''} Library password</label>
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
      </div>
    </>
  )

  return <Sheet open onClose={busy ? () => undefined : handleClose} title={title} dismissible={!busy}>
    <p ref={statusRef} class="m-note offline-enrollment-status" role="status" tabIndex={-1}>{statusText}</p>
    {mode === 'change' ? (
      <form class="offline-enrollment-form" noValidate onSubmit={(event) => void submit(event)}>
        <p class="m-note">
          Changing the Library password verifies your sign-in and the current password.
          Offline viewing and Hidden galleries use the new password straight away.
        </p>
        <p class="m-note">All fields are required.</p>
        {passwordFields(true)}
        {note ? <p id={errorId} ref={errorRef} class="m-error offline-enrollment-error" role="alert" tabIndex={-1}>{note}</p> : null}
        <div class="offline-enrollment-actions">
          <Button variant="primary" type="submit" disabled={busy}>
            {busy ? 'Changing…' : 'Change password'}
          </Button>
          <Button variant="secondary" disabled={busy} onClick={handleClose}>
            Cancel
          </Button>
        </div>
        <p class="m-note">
          <Button variant="quiet" disabled={busy} onClick={enterReset}>
            Forgot the current password?
          </Button>
        </p>
      </form>
    ) : resetStep === 'explain' ? (
      <div class="offline-enrollment-form">
        <p class="m-note">
          {resetContext === 'snapshot-repair'
            ? 'manorama cannot open the offline gallery list on this device. It may be missing or changed. Rebuilding it requires a new Library password. First, sign in again with your provider — the same account this device is enrolled for.'
            : 'Because the current password is unknown, resetting asks for the stronger proof: sign in again with your provider — the same account this device is enrolled for.'}
        </p>
        <p class="m-note">
          manorama then rebuilds the offline gallery list from what your account currently holds.
          Anything that can no longer be verified is left out. Saved photographs stay in the Vault.
        </p>
        <div class="offline-enrollment-actions offline-security-providers">
          {SIGN_IN_PROVIDERS.map((provider, index) => (
            <Button
              key={provider.id}
              variant="quiet"
              disabled={busy}
              ref={index === 0 ? firstProviderRef : undefined}
              onClick={() => void beginResetSignIn(provider.id)}
            >
              Continue with {provider.name}
            </Button>
          ))}
        </div>
        {note ? <p id={errorId} ref={errorRef} class="m-error offline-enrollment-error" role="alert" tabIndex={-1}>{note}</p> : null}
        <div class="offline-enrollment-actions">
          <Button variant="secondary" disabled={busy} onClick={handleClose}>
            Cancel
          </Button>
        </div>
      </div>
    ) : resetStep === 'awaiting' ? (
      <div class="offline-enrollment-form">
        <p ref={awaitingRef} class="m-note" role="status" tabIndex={-1}>
          Finish signing in in your browser. This sheet continues when the new sign-in arrives.
        </p>
        {note ? <p id={errorId} ref={errorRef} class="m-error offline-enrollment-error" role="alert" tabIndex={-1}>{note}</p> : null}
        <div class="offline-enrollment-actions">
          <Button variant="quiet" onClick={backToExplain}>
            Back
          </Button>
          <Button variant="secondary" onClick={handleClose}>
            Cancel
          </Button>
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
              Your new sign-in is verified. Choose the new Library password for this device.
            </p>
            <p class="m-note">All fields are required.</p>
            {passwordFields(false)}
          </>
        )}
        {note ? <p id={errorId} ref={errorRef} class="m-error offline-enrollment-error" role="alert" tabIndex={-1}>{note}</p> : null}
        <div class="offline-enrollment-actions">
          <Button variant="primary" type="submit" disabled={busy}>
            {busy
              ? 'Resetting…'
              : confirming
                ? confirmedIds.length > 0
                  ? `Include ${confirmedIds.length === 1 ? 'selected gallery' : 'selected galleries'} and reset`
                  : 'Reset without them'
                : 'Reset the Library password'}
          </Button>
          <Button variant="secondary" disabled={busy} onClick={handleClose}>
            Cancel
          </Button>
        </div>
      </form>
    )}
  </Sheet>
}
