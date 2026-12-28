import { useEffect, useRef } from 'hono/jsx'
import { pushOverlay } from '../../lib/overlay-stack'

export type EventCreationOutcome = 'linked' | 'copy' | 'publish'

/**
 * The creation sheet both platforms share: a title and a plainly-worded
 * choice of what keeping these photographs means. The outcomes never say
 * "referenced" or "extraction" — the user is asked about their photos,
 * not about our machinery.
 *
 * What differs per platform stays outside: the copy note (desktop knows
 * scan byte sizes, mobile may not), the confirm label (desktop picks a
 * destination, mobile's container is fixed), and what confirm actually
 * does. The sheet is the words; the platforms own the verbs.
 */
export default function EventCreationSheet({ title, onTitleChange, outcome, onOutcomeChange, busy, error, copyNote, allowPublish, publishNote, confirmLabel, canConfirm, onCancel, onConfirm }: {
  title: string
  onTitleChange: (title: string) => void
  outcome: EventCreationOutcome
  onOutcomeChange: (outcome: EventCreationOutcome) => void
  busy: boolean
  error: string | null
  /** What a copy costs on this platform, shown only while copy is chosen. */
  copyNote?: unknown
  /** Publishing graduates first — the third outcome exists only where the
   *  provider-upload lane does (desktop; mobile's OAuth port is its own
   *  workstream), so the radio renders only when the platform offers it. */
  allowPublish?: boolean
  publishNote?: unknown
  confirmLabel: string
  canConfirm: boolean
  onCancel: () => void
  onConfirm: () => void
}) {
  const host = useRef<HTMLElement | null>(null)
  const cancel = useRef(onCancel)
  cancel.current = busy ? () => {} : onCancel
  useEffect(() => {
    const panel = host.current
    if (!panel?.isConnected) return
    const release = pushOverlay({ host: panel, onEscape: () => cancel.current() })
    panel.querySelector('input')?.focus()
    return release
  }, [])
  return <section ref={host} class="event-create-sheet" role="dialog" aria-modal="true" aria-labelledby="event-create-title">
    <div class="event-create-card">
      <h3 id="event-create-title">Create gallery</h3>
      <label class="event-create-field">
        <span>Gallery title</span>
        <input value={title} maxlength={120} autofocus onInput={(event) => onTitleChange((event.currentTarget as HTMLInputElement).value)} />
      </label>
      <fieldset class="event-create-outcomes">
        <label class="event-create-outcome">
          <input type="radio" name="event-create-outcome" checked={outcome === 'linked'} onChange={() => onOutcomeChange('linked')} />
          <span>
            <strong>Keep linked</strong>
            <small>The gallery stays connected to the Camera Roll. No copies, no extra space — the photos live where they already are.</small>
          </span>
        </label>
        <label class="event-create-outcome">
          <input type="radio" name="event-create-outcome" checked={outcome === 'copy'} onChange={() => onOutcomeChange('copy')} />
          <span>
            <strong>Keep a copy</strong>
            <small>The photos are copied into their own folder, byte-for-byte. The gallery is independent — deleting from the Camera Roll changes nothing.</small>
          </span>
        </label>
        {allowPublish ? <label class="event-create-outcome">
          <input type="radio" name="event-create-outcome" checked={outcome === 'publish'} onChange={() => onOutcomeChange('publish')} />
          <span>
            <strong>Publish online</strong>
            <small>The photos are copied, then uploaded and published as a manorama gallery you can share with a link.</small>
          </span>
        </label> : null}
      </fieldset>
      {outcome === 'copy' && copyNote ? <p class="m-note">{copyNote}</p> : null}
      {outcome === 'publish' && publishNote ? <p class="m-note">{publishNote}</p> : null}
      {error ? <p class="m-note" role="alert">{error}</p> : null}
      <div class="event-create-actions">
        <button type="button" class="admin-button" disabled={busy} onClick={onCancel}>Cancel</button>
        <button type="button" class="admin-button admin-button--solid" disabled={busy || !title.trim() || !canConfirm}
          onClick={onConfirm}>{busy ? 'Creating…' : confirmLabel}</button>
      </div>
    </div>
  </section>
}
