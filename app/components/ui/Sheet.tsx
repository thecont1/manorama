import { useEffect, useId, useLayoutEffect, useRef, useState } from 'hono/jsx'
import type { Child } from 'hono/jsx/dom'
import { pushOverlay } from '../../lib/overlay-stack'
import { watchVisualViewport } from '../../lib/visual-viewport'
import { Button } from './Button'

/** Bottom sheet (compact) / centred dialog (≥720px). Renders a fixed-position
 *  host inline and registers it with the shared overlay stack, which inerts
 *  the host's sibling chain (hono's createPortal produces a fresh vnode every
 *  render, which re-runs effects on every parent render — measured — so the
 *  portal path is unusable for hook-bearing components). Scrim + Escape close
 *  only when dismissible; focus lands on the heading once per open (never an
 *  input, so we never force the keyboard open or steal focus while the parent
 *  re-renders); the background is inert while open. `half` caps at half the
 *  visual viewport; when the keyboard is open it may grow so the pinned
 *  footer stays reachable (`--m-keyboard-inset` > 0 → `.m-sheet--kb`). */
type Props = {
  open: boolean
  onClose: () => void
  title: string
  children?: Child
  footer?: Child
  size?: 'auto' | 'half'
  dismissible?: boolean
  returnFocus?: HTMLElement | null
  /** Popover presentation: a card floating above its trigger rather than
   *  a bottom sheet/centered dialog. Positioning comes from panelStyle —
   *  the caller anchors it off the trigger's rect; the scrim turns
   *  transparent (it only exists to catch outside taps). */
  popover?: boolean
  /** Fold shells confine the panel to one segment (foldPanelStyle). */
  panelStyle?: Record<string, string | undefined> | undefined
}

export function Sheet({ open, onClose, title, children, footer, size = 'auto', dismissible = true, returnFocus, popover = false, panelStyle }: Props) {
  const headingId = `m-sheet-title-${useId()}`
  const hostRef = useRef<HTMLDivElement>(null)
  const headingRef = useRef<HTMLHeadingElement>(null)
  // Parents pass fresh inline callbacks every render; the overlay must be
  // pushed exactly once per open, so the effect never depends on them.
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  // Escape is registered once when the overlay activates; consult the live
  // prop at keypress time so an async sheet that becomes non-dismissible
  // cannot still be closed through the stale first-render value.
  const dismissibleRef = useRef(dismissible)
  dismissibleRef.current = dismissible
  const [kb, setKb] = useState(false)
  const [entered, setEntered] = useState(false)
  // The open lifecycle is guarded by this ref rather than effect deps or
  // cleanup: hono re-invokes effects on renders whose deps have not changed
  // and runs cleanups at its own cadence (measured — re-pushing or releasing
  // from there stole focus mid-typing and raced the rAF queue). Release
  // therefore happens exactly two ways: the `open` prop flips false, or the
  // host leaves the document (MutationObserver), both independent of hono's
  // effect-cleanup timing.
  const activation = useRef<{ release(): void } | null>(null)
  const close = () => {
    // Dismissal is synchronous: a second sheet opened in the same gesture
    // must never sit underneath a stale overlay that still owns Escape.
    activation.current?.release()
    onCloseRef.current()
  }

  // hono/jsx defers useEffect callbacks to the next animation frame — the
  // sheet is visible before its overlay entry exists, and an Escape pressed
  // inside that frame is consumed by the stale entry below (or nobody). The
  // activation must be a layout effect so the entry exists before paint.
  useLayoutEffect(() => {
    if (typeof document === 'undefined') return
    if (!open) {
      activation.current?.release()
      return
    }
    const host = hostRef.current
    if (!host || activation.current) return

    // The entry must exist before paint, but the rest of the activation
    // only means anything once the host is in the document: pushOverlay's
    // inert sweep walks the host's ancestor chain — empty for a detached
    // node — and focus cannot land on a detached heading. The latch closes
    // first so a close during the wait still releases, and the observer
    // retries the activation when the host connects rather than letting
    // the latch make a disconnected first attempt the only one.
    let frame = 0
    let vvCleanup: (() => void) | null = null
    let overlayRelease: (() => void) | null = null
    const activate = () => {
      if (!activation.current || overlayRelease || !host.isConnected) return
      overlayRelease = pushOverlay({
        host,
        onEscape: () => { if (dismissibleRef.current) close() },
        returnFocus,
      })
      const unwatch = watchVisualViewport(host)
      const vv = typeof visualViewport === 'undefined' ? null : visualViewport
      const onVv = () => setKb(Number.parseFloat(host.style.getPropertyValue('--m-keyboard-inset') || '0') > 0)
      vv?.addEventListener('resize', onVv)
      vv?.addEventListener('scroll', onVv)
      vvCleanup = () => {
        vv?.removeEventListener('resize', onVv)
        vv?.removeEventListener('scroll', onVv)
        unwatch()
      }
      // Initial focus lands on the heading once per open — a callback ref
      // would re-run and pull focus off whatever the user is typing in.
      // When connection delayed the activation, focus may already be inside
      // — a drill into a second layer, a fast tap — and the late initial
      // focus must not yank it back to the heading.
      if (!host.contains(document.activeElement)) headingRef.current?.focus()
      frame = requestAnimationFrame(() => setEntered(true))
    }
    const observer = typeof MutationObserver === 'undefined' ? null : new MutationObserver(() => {
      if (!host.isConnected) {
        // Genuine removal after activation — hono can drop the host
        // without flipping open. A never-connected host releases nothing:
        // its pending activation simply keeps waiting.
        if (overlayRelease) activation.current?.release()
        return
      }
      activate()
    })
    activation.current = {
      release() {
        activation.current = null
        cancelAnimationFrame(frame)
        observer?.disconnect()
        vvCleanup?.()
        overlayRelease?.()
      },
    }
    observer?.observe(document.body, { childList: true, subtree: true })
    activate()
  })

  useEffect(() => {
    if (!open) { setEntered(false); setKb(false) }
  }, [open])

  if (!open) return null

  const sheetClasses = [
    'm-sheet',
    size === 'half' ? 'm-sheet--half' : '',
    size === 'half' && kb ? 'm-sheet--kb' : '',
    popover ? 'm-sheet--popover' : '',
    entered ? '' : 'm-sheet--entering',
  ].filter(Boolean).join(' ')

  // The host is programmatically focusable so the Tab trap has somewhere to
  // land if a non-dismissible commit has temporarily disabled every control
  // inside the sheet.
  return (
    <div ref={hostRef} class="m-sheet-host" tabIndex={-1}>
      <div
        class={`m-scrim ${popover ? 'm-scrim--ghost' : ''} ${entered ? 'm-scrim--open' : ''}`}
        onClick={() => { if (dismissible) close() }}
      />
      <div class={sheetClasses} style={panelStyle} role="dialog" aria-modal="true" aria-labelledby={headingId}>
        <div class="m-sheet-head">
          <h2 class="m-sheet-title" id={headingId} tabIndex={-1} ref={headingRef}>{title}</h2>
          {dismissible ? (
            <Button variant="quiet" onClick={close} aria-label="Close" class="m-iconbtn">
              <svg viewBox="0 0 24 24" aria-hidden="true" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M6 6l12 12M18 6L6 18"/></svg>
            </Button>
          ) : null}
        </div>
        <div class="m-sheet-body">{children}</div>
        {footer ? <div class="m-sheet-foot">{footer}</div> : null}
      </div>
    </div>
  )
}

export default Sheet
