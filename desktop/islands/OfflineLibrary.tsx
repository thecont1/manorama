import { useCallback, useEffect, useRef, useState } from 'hono/jsx'
import GalleryShell from '../../app/components/GalleryShell'
import Viewer, { type ViewerChromeControl, type ViewerChromeHandle } from '../../app/islands/Viewer'
import { houseAdFrameFor } from '../../app/lib/adframe'
import { Sheet } from '../../app/components/ui/Sheet'
import { OfflineUnlockError, type OfflineUnlockResult } from '../lib/offline-access'
import type { OfflineGalleryLease } from '../../native/lib/offline-gallery'
import { hasMacosShell, publishAddFolder, publishAddGallery, publishChrome, publishClose, publishNavigation, shellPost } from '../lib/shell'

type OpenViewer = { rowId: string; lease: OfflineGalleryLease }

const focusRow = (id: string) => {
  requestAnimationFrame(() => {
    for (const element of document.querySelectorAll<HTMLElement>('[data-offline-row]')) {
      if (element.dataset.offlineRow === id) {
        element.focus()
        return
      }
    }
  })
}

function OfflineActions({ viewer = false, onGoOnline, onSignOut, onLock }: {
  viewer?: boolean
  onGoOnline: () => void
  onSignOut: () => void
  onLock: () => void
}) {
  return <div class={viewer ? 'm-dark offline-viewer-actions' : 'offline-library-actions'} data-offline-actions>
    <span class={viewer ? 'm-chrome-pill offline-status offline-status--viewer' : 'offline-status'}>Offline</span>
    <button type="button" class={viewer ? 'm-chrome-pill' : 'm-btn m-btn--primary'} onClick={onGoOnline}>Go online</button>
    <button type="button" class={viewer ? 'm-chrome-pill' : 'm-btn m-btn--secondary'} onClick={onSignOut}>Sign out</button>
    <button type="button" class={viewer ? 'm-chrome-pill' : 'm-btn m-btn--secondary'} onClick={onLock}>Lock</button>
  </div>
}

/** The authorized offline child surface: it receives only the scoped
 *  snapshot viewer, never the online bearer or catalogue. Rows are opened
 *  by stable snapshot id through the scope itself, and the mounted Viewer
 *  gets no owner panel, edit store, bearer or API base — read-only is a
 *  property of the wiring, not merely of the visible chrome. */
export default function OfflineLibrary({ result, onGoOnline, onSignOut, verifyPassword }: {
  result: OfflineUnlockResult
  onGoOnline: () => void
  onSignOut: () => void
  /** The native-verified Library-password check behind the Hidden re-prompt.
   *  It rejects with OfflineUnlockError; the scope's own reveal flag only
   *  moves after this succeeds, so rows are never exposed by the toggle
   *  alone. */
  verifyPassword: (password: string) => Promise<unknown>
}) {
  const [rows, setRows] = useState<{ id: string; title: string }[] | null>(null)
  const [hiddenCount, setHiddenCount] = useState(0)
  const [hiddenRows, setHiddenRows] = useState<{ id: string; title: string }[] | null>(null)
  const [hiddenPrompt, setHiddenPrompt] = useState(false)
  const [hiddenDraft, setHiddenDraft] = useState('')
  const [hiddenBusy, setHiddenBusy] = useState(false)
  const [hiddenNote, setHiddenNote] = useState<string | null>(null)
  const hiddenToggleRef = useRef<HTMLButtonElement | null>(null)
  const [openingId, setOpeningId] = useState<string | null>(null)
  const [openError, setOpenError] = useState<string | null>(null)
  const [viewer, setViewer] = useState<OpenViewer | null>(null)
  const viewerRef = useRef<OpenViewer | null>(null)
  const aliveRef = useRef(true)
  const navigationRef = useRef<{ goTo(index: number): void } | null>(null)
  const chromeRef = useRef<ViewerChromeHandle | null>(null)
  const chromeProps = typeof document !== 'undefined' && document.documentElement.dataset.macosGlass === '1'
    ? { chromeRef, onChromeFocus: (control: ViewerChromeControl) => shellPost({ type: 'focus', control }) }
    : {}

  // Mirror of the reveal state for callbacks: depending on hiddenRows
  // itself would re-create refreshRows on every reveal and loop the mount
  // effect. The scope remains authoritative — conceal also releases a held
  // hidden lease there.
  const hiddenRevealedRef = useRef(false)
  // Currency of a pending password check. Dismissing the prompt — Escape,
  // the scrim, Close, or a conceal — invalidates the in-flight attempt, so
  // its late resolution can neither move the scope's reveal flag nor
  // publish hidden rows behind the owner's back.
  const hiddenAttemptRef = useRef(0)
  const refreshRows = useCallback(async () => {
    const listing = await result.scope.list()
    if (!aliveRef.current) return
    setRows(listing.rows)
    setHiddenCount(listing.hiddenCount)
    // A revealed section refreshes in place — evidence moving a hidden row
    // out of eligibility must remove it here, not only at the next toggle.
    if (hiddenRevealedRef.current) {
      const hidden = await result.scope.listHidden()
      // Concealment during the await owns the section now: publishing the
      // rows this in-flight refresh already fetched would re-expose them.
      if (aliveRef.current && hiddenRevealedRef.current) setHiddenRows(hidden)
    }
  }, [result.scope])

  const concealHidden = useCallback(() => {
    hiddenAttemptRef.current += 1
    result.scope.conceal()
    hiddenRevealedRef.current = false
    setHiddenRows(null)
    setHiddenPrompt(false)
    setHiddenDraft('')
    setHiddenNote(null)
    setHiddenBusy(false)
  }, [result.scope])

  // Dismissal is concealment: the abandoned attempt may already have moved
  // the scope's reveal flag while its list is still in flight, and undoing
  // that exposure here means the stale continuation must not conceal later,
  // because a newer attempt may have re-revealed in the meantime.
  const dismissHiddenPrompt = concealHidden

  const toggleHidden = useCallback(() => {
    if (hiddenRevealedRef.current) {
      concealHidden()
      return
    }
    setHiddenDraft('')
    setHiddenNote(null)
    setHiddenPrompt(true)
  }, [concealHidden])

  const submitHidden = useCallback(async (event: Event) => {
    event.preventDefault()
    if (hiddenBusy) return
    const draft = hiddenDraft
    const attempt = hiddenAttemptRef.current
    setHiddenBusy(true)
    setHiddenNote(null)
    try {
      await verifyPassword(draft)
    } catch (error) {
      if (hiddenAttemptRef.current !== attempt) return
      setHiddenBusy(false)
      setHiddenNote(error instanceof Error ? error.message : 'The password could not be checked')
      return
    }
    // A dismissal during the check invalidates the attempt: the reveal
    // flag is the door to the rows and must not move for a sheet the owner
    // already closed.
    if (hiddenAttemptRef.current !== attempt) return
    // The password proof is the only way in: the scope flag moves after it,
    // never on the toggle alone.
    result.scope.reveal()
    const hidden = await result.scope.listHidden()
    if (!aliveRef.current) return
    // listHidden awaited too — re-check currency before anything publishes.
    if (hiddenAttemptRef.current !== attempt) return
    hiddenRevealedRef.current = true
    setHiddenRows(hidden)
    setHiddenBusy(false)
    setHiddenPrompt(false)
    setHiddenDraft('')
  }, [hiddenBusy, hiddenDraft, result.scope, verifyPassword])

  useEffect(() => {
    aliveRef.current = true
    void refreshRows()
    return () => { aliveRef.current = false }
  }, [refreshRows])

  const closeViewer = useCallback(() => {
    if (!viewerRef.current) return
    const rowId = viewerRef.current.rowId
    result.scope.close()
    viewerRef.current = null
    setViewer(null)
    setOpenError(null)
    focusRow(rowId)
    void refreshRows()
  }, [result.scope, refreshRows])
  const closeViewerRef = useRef(closeViewer)
  closeViewerRef.current = closeViewer

  // The native shell receives the same navigation, close and chrome handles
  // as the online Library. Add commands deliberately become inert here:
  // offline viewing is read-only in commands as well as in visible controls.
  useEffect(() => {
    publishNavigation(navigationRef)
    publishChrome(chromeRef)
    publishClose(() => closeViewerRef.current())
    publishAddGallery(() => undefined)
    publishAddFolder(() => undefined)
    shellPost({ type: 'ready' })
  }, [])

  useEffect(() => {
    shellPost({ type: 'gallery', open: viewer !== null, title: viewer?.lease.manifest.title })
  }, [viewer])

  useEffect(() => {
    if (!viewer) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      queueMicrotask(() => {
        if (!event.defaultPrevented) shellPost({ type: 'escape' })
      })
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [viewer])

  const openRow = async (row: { id: string; title: string }) => {
    if (openingId) return
    setOpeningId(row.id)
    setOpenError(null)
    let lease: OfflineGalleryLease | undefined
    try {
      lease = await result.scope.open(row.id)
    } catch {
      lease = undefined
    }
    if (!aliveRef.current) return
    setOpeningId(null)
    if (!lease) {
      setOpenError(`“${row.title}” is not available offline.`)
      return
    }
    const next = { rowId: row.id, lease }
    viewerRef.current = next
    setViewer(next)
    requestAnimationFrame(() => {
      document.querySelector<HTMLElement>('[data-curtain]')?.focus()
    })
  }

  if (viewer) {
    const { lease } = viewer
    return (
      <>
        <div class="desktop-titlebar" data-tauri-drag-region />
        <GalleryShell settings={lease.settings}>
          <Viewer
            key={lease.manifest.id}
            slug={lease.manifest.slug}
            galleryTitle={lease.manifest.title}
            images={lease.manifest.images}
            settings={lease.settings}
            plate={houseAdFrameFor(viewer.rowId)}
            encryptedResolver={lease.encryptedResolver ?? null}
            galleryId={viewer.rowId}
            allowFullscreen={false}
            navigationRef={navigationRef}
            chromeTopAccessory={<OfflineActions viewer onGoOnline={onGoOnline} onSignOut={onSignOut} onLock={() => result.scope.lock()} />}
            persistPreferences={false}
            {...chromeProps}
            onPositionChange={(position) => shellPost({ type: 'position', index: position.index, total: lease.manifest.images.length })}
            onReturnToGalleries={closeViewer}
          />
        </GalleryShell>
      </>
    )
  }

  const renderRow = (row: { id: string; title: string }) => (
    <li key={row.id}>
      <button
        type="button"
        class="offline-library-row"
        data-offline-row={row.id}
        disabled={openingId !== null}
        onClick={() => void openRow(row)}
      >
        <span class="offline-library-row-title">{row.title}</span>
        <span class="offline-library-row-action">{openingId === row.id ? 'Opening…' : 'Open'}</span>
      </button>
    </li>
  )

  return <main class="desktop-shell offline-library-shell">
    <div class="desktop-titlebar" data-tauri-drag-region />
    <header class="offline-library-header">
      <div>
        <p class="library-lock-kicker">Offline</p>
        <h1>Library</h1>
      </div>
      <OfflineActions onGoOnline={onGoOnline} onSignOut={onSignOut} onLock={() => result.scope.lock()} />
    </header>
    {openError ? <p class="offline-library-error" role="alert">{openError}</p> : null}
    {rows === null ? <p role="status" class="desktop-notice">Opening saved galleries…</p> :
      rows.length ? (
        <ul class="offline-library-list" aria-label="Saved galleries available offline" aria-busy={openingId !== null}>
          {rows.map(renderRow)}
        </ul>
      ) : hiddenCount > 0 ? (
        // A Hidden-only Library is not empty: saying so here would
        // contradict the section below, so the update direction appears
        // only when nothing at all is saved.
        null
      ) : (
        <p class="desktop-notice">No galleries are saved for offline viewing yet. Go online and open Settings → Update offline Library to save them on this device.</p>
      )}
    {hiddenCount > 0 ? (
      <section class="offline-hidden-section" aria-labelledby="offline-hidden-title">
        <button
          type="button"
          id="offline-hidden-title"
          ref={hiddenToggleRef}
          class="offline-hidden-toggle"
          aria-expanded={hiddenRows !== null ? 'true' : 'false'}
          onClick={toggleHidden}
        >
          <span class={`offline-hidden-chevron${hiddenRows !== null ? ' offline-hidden-chevron--open' : ''}`} aria-hidden="true">›</span>
          Hidden galleries
          <span class="offline-hidden-count">({hiddenCount})</span>
        </button>
        {hiddenRows !== null ? (
          hiddenRows.length ? (
            <ul class="offline-library-list" aria-label="Hidden galleries" aria-busy={openingId !== null}>
              {hiddenRows.map(renderRow)}
            </ul>
          ) : <p class="desktop-notice">These galleries are no longer available offline.</p>
        ) : null}
      </section>
    ) : null}
    {hiddenPrompt ? (
      <Sheet
        open
        onClose={dismissHiddenPrompt}
        title="Hidden galleries"
        returnFocus={hiddenToggleRef.current}
      >
        <form class="offline-hidden-form" onSubmit={(event) => void submitHidden(event as unknown as Event)}>
          <p class="m-note">Enter the Library password to reveal hidden galleries on this device.</p>
          <input
            type="password"
            class="lib-menu-input"
            value={hiddenDraft}
            aria-label="Library password"
            autoComplete="current-password"
            disabled={hiddenBusy}
            onInput={(event: Event) => setHiddenDraft((event.target as HTMLInputElement).value)}
          />
          {hiddenNote ? <p class="offline-hidden-note" role="alert">{hiddenNote}</p> : null}
          <button type="submit" class="m-btn m-btn--primary" disabled={hiddenBusy || hiddenDraft.length === 0}>
            {hiddenBusy ? 'Checking…' : 'Reveal'}
          </button>
        </form>
      </Sheet>
    ) : null}
  </main>
}
