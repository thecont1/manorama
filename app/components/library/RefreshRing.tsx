/** The Library's one sign that a refresh is under way. It is drawn from the
 *  element's own state rather than a render, so a finger can move it at the
 *  display's rate. */
export const RefreshRing = ({ ringRef }: { ringRef: { current: HTMLElement | null } }) => (
  <div ref={ringRef} class="refresh-ring" data-refresh-ring role="status">
    <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
      <circle cx="12" cy="12" r="8" pathLength="100" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" />
    </svg>
    <span class="sr-only" />
  </div>
)

export type RingState = 'idle' | 'pulling' | 'armed' | 'busy'

/** `pull` runs from 0 to 1, where 1 is far enough to refresh. */
export const showRing = (ring: HTMLElement | null, state: RingState, pull = 0) => {
  if (!ring) return
  ring.style.setProperty('--pull', String(pull))
  if (ring.dataset.state === state) return
  ring.dataset.state = state
  const words = ring.querySelector('.sr-only')
  if (words) words.textContent = state === 'busy' ? 'Refreshing Library' : ''
}
