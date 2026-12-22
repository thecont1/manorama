import type { RefObject } from 'hono/jsx'
import type { UnprovenLocalConfirmation } from '../lib/offline-local-ownership'

export const confirmationReasonText = (reason: UnprovenLocalConfirmation['reason']): string => {
  if (reason === 'mirror-absent') return 'manorama could not find this gallery in your account.'
  if (reason === 'mirror-mismatch') return 'The account details for this gallery do not match what is on this device.'
  if (reason === 'mirror-duplicate') return 'More than one gallery in your account matches this one.'
  return 'This gallery’s details belong to another device.'
}

export const confirmationMeta = (candidate: UnprovenLocalConfirmation): string => {
  const source = candidate.sourceKind === 'card' ? 'Card' : 'Folder'
  const count = candidate.itemCount === 1 ? '1 photograph' : `${candidate.itemCount} photographs`
  return [source, count, candidate.hidden ? 'Hidden' : null].filter(Boolean).join(' · ')
}

/** The explicit-choice list both offline-snapshot builders show when a local
 *  gallery cannot be matched to the enrolling account by server evidence.
 *  Selection state stays in the host sheet; this is the accessible markup —
 *  one fieldset, one labelled checkbox per candidate, the mismatch reason
 *  always visible beside the title so the choice is never blind. */
export function OfflineOwnershipChoices({ confirmations, confirmedIds, disabled, introId, firstInputRef, onToggle }: {
  confirmations: readonly UnprovenLocalConfirmation[]
  confirmedIds: readonly string[]
  disabled: boolean
  introId: string
  firstInputRef?: RefObject<HTMLInputElement | null>
  onToggle: (id: string, checked: boolean) => void
}) {
  return (
    <fieldset class="offline-enrollment-confirmations" aria-describedby={introId}>
      <legend>Choose local galleries to include</legend>
      <p id={introId} class="m-note">
        manorama found these galleries on this device but could not match them to your account.
        Choose the galleries you recognize as yours. Unselected galleries will not open offline.
      </p>
      <div class="offline-enrollment-choice-list">
        {confirmations.map((candidate, index) => (
          <label class="offline-enrollment-choice" key={candidate.id}>
            <input
              ref={index === 0 ? firstInputRef : undefined}
              type="checkbox"
              checked={confirmedIds.includes(candidate.id)}
              disabled={disabled}
              onChange={(event) => onToggle(candidate.id, (event.target as HTMLInputElement).checked)}
            />
            <span class="offline-enrollment-choice-text">
              <span class="offline-enrollment-choice-title">{candidate.title}</span>
              <span class="offline-enrollment-choice-meta">{confirmationMeta(candidate)}</span>
              <span class="offline-enrollment-choice-reason">{confirmationReasonText(candidate.reason)}</span>
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  )
}
