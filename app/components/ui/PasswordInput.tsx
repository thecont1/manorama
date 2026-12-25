import { useState } from 'hono/jsx'

/** Password entry with the visibility toggle inside the field itself. The
 *  eye is the affordance owners already know from every sign-in sheet on
 *  the platform; a text button below the form asked for a read the field
 *  never needed. Each field owns its own visibility — revealing one never
 *  reveals another. */
type Props = {
  id: string
  inputRef?: { current: HTMLInputElement | null }
  autoComplete: string
  describedBy?: string
  invalid?: boolean
  value: string
  disabled?: boolean
  required?: boolean
  /** The field's own name, so the toggle's label reads as an action on it:
   *  "Show Library password", never the bare "Show password" two fields
   *  would have to share. */
  eyeLabel: string
  onInput: (value: string) => void
}

const eyeOpen = () => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M2.5 12s3.5-6.5 9.5-6.5S21.5 12 21.5 12s-3.5 6.5-9.5 6.5S2.5 12 2.5 12z" />
    <circle cx="12" cy="12" r="2.8" />
  </svg>
)
const eyeClosed = () => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M2.5 12s3.5-6.5 9.5-6.5S21.5 12 21.5 12s-3.5 6.5-9.5 6.5S2.5 12 2.5 12z" />
    <circle cx="12" cy="12" r="2.8" />
    <line x1="4" y1="5" x2="20" y2="19" />
  </svg>
)

export function PasswordInput({ id, inputRef, autoComplete, describedBy, invalid = false, value, disabled = false, required = false, eyeLabel, onInput }: Props) {
  const [visible, setVisible] = useState(false)
  return (
    <div class="m-passwordwrap">
      <input
        id={id}
        ref={inputRef}
        class="m-input m-input--eyefield"
        type={visible ? 'text' : 'password'}
        autoComplete={autoComplete}
        aria-describedby={describedBy || undefined}
        aria-invalid={invalid ? 'true' : undefined}
        value={value}
        disabled={disabled}
        required={required}
        onInput={(event) => onInput((event.target as HTMLInputElement).value)}
      />
      <button
        type="button"
        class="m-password-eye"
        aria-label={`${visible ? 'Hide' : 'Show'} ${eyeLabel}`}
        aria-pressed={visible ? 'true' : 'false'}
        disabled={disabled}
        onClick={() => setVisible((current) => !current)}
      >
        {visible ? eyeClosed() : eyeOpen()}
      </button>
    </div>
  )
}
