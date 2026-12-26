import { showRing } from '../../app/components/library/RefreshRing'

/** Finger travel that commits to a refresh. The ring moves less than the
 *  finger, so the pull feels like it has weight. */
export const PULL_DISTANCE = 120
const NOT_A_PULL = '[role="dialog"], .m-sheet-host, input, textarea, select'

type Options = {
  root: () => HTMLElement | null
  ring: () => HTMLElement | null
  enabled: () => boolean
  refresh: () => Promise<unknown>
}

/** True when nothing under the finger could still scroll up. The Library
 *  scrolls the page on a phone and its panes on a tablet, so every scroller
 *  from the touch outwards is asked. */
const atTop = (from: Element) => {
  for (let node: Element | null = from; node; node = node.parentElement) if (node.scrollTop > 0) return false
  return true
}

/** Pull down from the top of the Library and let go to refresh it. */
export const attachPullToRefresh = ({ root, ring, enabled, refresh }: Options): (() => void) => {
  let start: { x: number; y: number } | null = null
  let claimed = false
  let travel = 0
  let busy = false

  const drop = () => {
    start = null
    claimed = false
    travel = 0
    if (!busy) showRing(ring(), 'idle')
  }
  const onStart = (event: TouchEvent) => {
    if (event.touches.length !== 1) { drop(); return }
    const target = event.target as Element | null
    if (busy || !target || !enabled() || !root()?.contains(target) || target.closest(NOT_A_PULL) || !atTop(target)) return
    const { clientX: x, clientY: y } = event.touches[0]!
    start = { x, y }
    claimed = false
    travel = 0
  }
  const onMove = (event: TouchEvent) => {
    if (!start) return
    const touch = event.touches[0]!
    const down = touch.clientY - start.y
    if (!claimed) {
      if (!down && touch.clientX === start.x) return
      // The first movement decides. Waiting for more would let the webview
      // start its own scroll, which can no longer be taken back.
      if (down <= Math.abs(touch.clientX - start.x) || !event.cancelable) { start = null; return }
      claimed = true
      const element = ring()
      const pane = root()?.querySelector<HTMLElement>('.native-list-card')?.getBoundingClientRect()
      if (element && pane?.width) element.style.setProperty('--ring-x', `${pane.left + pane.width / 2}px`)
    }
    event.preventDefault()
    travel = Math.max(0, down)
    showRing(ring(), travel >= PULL_DISTANCE ? 'armed' : 'pulling', Math.min(1, travel / PULL_DISTANCE))
  }
  const onEnd = () => {
    if (!start) return
    const go = claimed && travel >= PULL_DISTANCE
    if (go) {
      busy = true
      showRing(ring(), 'busy', 1)
      void refresh().catch(() => undefined).then(() => { busy = false; drop() })
    }
    drop()
  }

  document.addEventListener('touchstart', onStart, { passive: true })
  document.addEventListener('touchmove', onMove, { passive: false })
  document.addEventListener('touchend', onEnd)
  document.addEventListener('touchcancel', drop)
  return () => {
    document.removeEventListener('touchstart', onStart)
    document.removeEventListener('touchmove', onMove)
    document.removeEventListener('touchend', onEnd)
    document.removeEventListener('touchcancel', drop)
    drop()
  }
}
