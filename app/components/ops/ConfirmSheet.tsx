import { useEffect, useRef, useState } from 'hono/jsx'
import { pushOverlay } from '../../lib/overlay-stack'

/**
 * The typed-confirm sheet for destructive account actions. The operator
 * must type the exact account ID — the server re-checks the same string,
 * so a stray click or a copied prompt can never delete the wrong row.
 */

export const OpsConfirmSheet = ({ accountId, displayName, action, busy, onCancel, onConfirm }: {
  accountId: string
  displayName: string
  action: 'delete' | 'disable' | 'tier' | 'master'
  busy: boolean
  onCancel: () => void
  onConfirm: (typed: string) => void
}) => {
  const [typed, setTyped] = useState('')
  const hostRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const onCancelRef = useRef(onCancel)
  onCancelRef.current = onCancel
  const activation = useRef<(() => void) | null>(null)
  const focusedOnce = useRef(false)
  useEffect(() => {
    const host = hostRef.current
    if (!host || activation.current) return
    activation.current = pushOverlay({ host, onEscape: () => onCancelRef.current() })
    if (!focusedOnce.current) {
      focusedOnce.current = true
      inputRef.current?.focus()
    }
    return () => {
      activation.current?.()
      activation.current = null
    }
  }, [])
  const verb = action === 'delete' ? 'delete' : action === 'disable' ? 'disable' : action === 'master' ? 'change master access for' : 'change the plan of'
  const title = action === 'delete' ? 'Delete account' : action === 'disable' ? 'Disable sign-in' : action === 'master' ? 'Master access' : 'Change plan'
  return (
    <div class="ops-sheet-backdrop" role="presentation" onClick={onCancel} ref={hostRef}>
      <div class="ops-sheet" role="alertdialog" aria-modal="true" aria-label={`Confirm ${action}`}
        onClick={(e) => e.stopPropagation()}>
        <h3 class="ops-sheet-title">{title}</h3>
        <p class="ops-sheet-body">
          {action === 'delete'
            ? <>This permanently removes <strong>{displayName}</strong> and every Manorama row it owns. Nothing at any provider is touched. Type the account ID to confirm:</>
            : action === 'disable'
              ? <>Sign-in is refused for <strong>{displayName}</strong> until re-enabled. Their data is untouched. Type the account ID to confirm:</>
              : action === 'master'
                ? <>Master access lets an account into this console. Grant or revoke it for <strong>{displayName}</strong>. Type the account ID to confirm:</>
                : <>Change the plan for <strong>{displayName}</strong>. Type the account ID to confirm:</>}
        </p>
        <code class="ops-sheet-id">{accountId}</code>
        <input
          ref={inputRef}
          class="ops-sheet-input"
          type="text"
          autoComplete="off"
          spellcheck={false}
          placeholder={accountId}
          aria-label="Type the account ID to confirm"
          value={typed}
          onInput={(e) => setTyped((e.target as HTMLInputElement).value)}
        />
        <div class="ops-sheet-actions">
          <button type="button" class="ops-action" onClick={onCancel} disabled={busy}>Cancel</button>
          <button type="button" class={`ops-action ${action === 'delete' ? 'ops-action-danger' : ''}`}
            disabled={busy || typed.trim() !== accountId}
            onClick={() => onConfirm(typed.trim())}>
            {busy ? 'Working…' : `Confirm ${verb}`}
          </button>
        </div>
      </div>
    </div>
  )
}
