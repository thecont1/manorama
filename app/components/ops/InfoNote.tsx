import { useState, type Child } from 'hono/jsx'

/**
 * The card explainer — a small circled "i" beside each panel's title that
 * unfolds a plain-language reading guide for the card beneath the panel
 * head. A toggletip, not a hover tooltip: the explanations are long, the
 * operator is often on a touch device, and nothing here may depend on a
 * fine pointer. State is panel-local and resets on reload, deliberately.
 *
 * OpsPanelHead wraps the standard head row so the trigger can live inside
 * the h2 while the note renders in flow below the head. Controls — whose
 * heading is itself a collapse button — wires the two exported pieces by
 * hand instead.
 */

export const OpsInfoButton = ({ open, controls, onToggle }: {
  open: boolean
  controls: string
  onToggle: () => void
}) => (
  <button
    type="button"
    class={`ops-info-btn${open ? ' ops-info-btn-on' : ''}`}
    aria-expanded={open ? 'true' : 'false'}
    aria-controls={controls}
    aria-label="What this card tells you"
    title="What this card tells you"
    onClick={onToggle}
    onKeyDown={(e: KeyboardEvent) => { if (e.key === 'Escape' && open) onToggle() }}
  >
    <span aria-hidden="true">i</span>
  </button>
)

export const OpsInfoNote = ({ id, children }: { id: string; children?: Child }) => (
  <div class="ops-info-note" id={id}>
    <span class="ops-mini-label">How to read this card</span>
    <div class="ops-info-body">{children}</div>
  </div>
)

export const OpsPanelHead = ({ title, info, aside, headingId, infoId }: {
  title: string
  info: Child
  aside?: Child
  headingId?: string
  infoId: string
}) => {
  const [open, setOpen] = useState(false)
  const toggle = () => setOpen((o) => !o)
  return (
    <>
      <div class="ops-panel-head">
        <h2 id={headingId}>
          {title}
          <OpsInfoButton open={open} controls={infoId} onToggle={toggle} />
        </h2>
        {aside}
      </div>
      {open ? <OpsInfoNote id={infoId}>{info}</OpsInfoNote> : null}
    </>
  )
}
