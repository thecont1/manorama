import { useCallback, useEffect, useRef, useState } from 'hono/jsx'
import GalleryShell from '../../app/components/GalleryShell'
import Viewer, { type ViewerChromeControl, type ViewerChromeHandle } from '../../app/islands/Viewer'
import { houseAdFrameFor } from '../../app/lib/adframe'
import type { OfflineUnlockResult } from '../lib/offline-access'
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
    <span class="offline-status">Offline</span>
    <button type="button" class="m-btn m-btn--primary" onClick={onGoOnline}>Go online</button>
    <button type="button" class="m-btn m-btn--secondary" onClick={onSignOut}>Sign out</button>
    <button type="button" class="m-btn m-btn--secondary" onClick={onLock}>Lock</button>
  </div>
}

/** The authorized offline child surface: it receives only the scoped
 *  snapshot viewer, never the online bearer or catalogue. Rows are opened
 *  by stable snapshot id through the scope itself, and the mounted Viewer
 *  gets no owner panel, edit store, bearer or API base — read-only is a
 *  property of the wiring, not merely of the visible chrome. */
export default function OfflineLibrary({ result, onGoOnline, onSignOut }: {
  result: OfflineUnlockResult
  onGoOnline: () => void
  onSignOut: () => void
}) {
  const [rows, setRows] = useState<{ id: string; title: string }[] | null>(null)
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

  const refreshRows = useCallback(async () => {
    const items = await result.scope.list()
    if (aliveRef.current) setRows(items)
  }, [result.scope])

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
        <OfflineActions viewer onGoOnline={onGoOnline} onSignOut={onSignOut} onLock={() => result.scope.lock()} />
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
            persistPreferences={false}
            {...chromeProps}
            onPositionChange={(position) => shellPost({ type: 'position', index: position.index, total: lease.manifest.images.length })}
            onReturnToGalleries={closeViewer}
          />
        </GalleryShell>
      </>
    )
  }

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
          {rows.map((row) => (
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
          ))}
        </ul>
      ) : <p class="desktop-notice">No saved galleries are available offline.</p>}
  </main>
}
