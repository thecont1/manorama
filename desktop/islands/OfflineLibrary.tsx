import { useCallback, useEffect, useRef, useState } from 'hono/jsx'
import GalleryShell from '../../app/components/GalleryShell'
import Viewer, { type ViewerChromeControl, type ViewerChromeHandle } from '../../app/islands/Viewer'
import { OfflineUnlockError, type OfflineUnlockResult } from '../lib/offline-access'
import type { OfflineCardDetail } from '../lib/offline-card-details'
import { cardCountSource, formatMediaCount } from '../../packages/core/imagesource'
import { CompactCoverImg } from '../../app/components/library/CompactCoverImg'
import { onRefreshCommand } from '../../app/lib/refresh-command'
import { SectionChevron } from '../../app/components/library/SectionChevron'
import { useMasonry } from '../../app/components/library/useMasonry'
import { LibraryActions, LibraryRail, LibrarySettingsButton, type LibraryRequest } from './LibraryRail'
import { LibraryPlaces } from './EventClusters'
import type { LibraryTile } from '../lib/offline-library'
import type { OfflineGalleryLease } from '../../native/lib/offline-gallery'
import { hasMacosShell, publishAddFolder, publishAddGallery, publishChrome, publishClose, publishNavigation, publishRefresh, shellPost } from '../lib/shell'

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

/** One tile's vaulted cover, probed through the scope's read-only path.
 *  The paint is a hit or an honest blank — never a hole in the grid, never
 *  a kept original decoded for a list, and never a stale frame: the bytes
 *  are zeroed as soon as the blob holds them, and the object URL dies with
 *  the tile. */
function OfflineCoverImg({ coverFor, rowId }: {
  coverFor: (id: string) => Promise<{ bytes: Uint8Array; mimeType: string } | undefined>
  rowId: string
}) {
  const [url, setUrl] = useState<string | null>(null)
  const generation = useRef(0)
  useEffect(() => {
    generation.current += 1
    const mine = generation.current
    let objectUrl: string | null = null
    setUrl(null)
    void (async () => {
      const cover = await coverFor(rowId).catch(() => undefined)
      if (generation.current !== mine) { cover?.bytes.fill(0); return }
      if (!cover) return
      try {
        objectUrl = URL.createObjectURL(new Blob([cover.bytes.slice().buffer], { type: cover.mimeType }))
      } finally {
        cover.bytes.fill(0)
      }
      if (generation.current !== mine) { URL.revokeObjectURL(objectUrl); return }
      setUrl(objectUrl)
    })()
    return () => {
      // Stale every in-flight read first: an unmount or a deps change must
      // not let a late read paint — it discards its bytes before ever
      // creating a URL, and only a COMPLETED read's URL is revoked here.
      generation.current += 1
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [coverFor, rowId])
  // No stored dims exist offline — the decoded frame reports its own.
  // While the probe is in flight, and forever on a miss, the tile is a
  // quiet fixed-ratio surface: present in the grid's rhythm, honestly
  // unpainted, never a hole and never a broken image.
  if (!url) return <span class="offline-cover-empty" aria-hidden="true" />
  return <CompactCoverImg src={url} />
}

/** One card's count-and-provenance line, probed through the scope exactly
 *  as the cover is. The markup is the online Library's own sub-line: a
 *  cloud row reads "24 photographs from Dropbox", a folder row carries
 *  its count and the device pill with the palette colour the online
 *  legend assigned. A miss — nothing warmed yet, an evicted entry — is
 *  simply no line: the card is never worse than the title alone. */
function OfflineCardDetailLine({ detailFor, rowId }: {
  detailFor: (id: string) => Promise<OfflineCardDetail | undefined>
  rowId: string
}) {
  const [detail, setDetail] = useState<OfflineCardDetail | undefined>(undefined)
  const generation = useRef(0)
  useEffect(() => {
    generation.current += 1
    const mine = generation.current
    setDetail(undefined)
    void (async () => {
      const result = await detailFor(rowId).catch(() => undefined)
      if (generation.current !== mine || !result) return
      setDetail(result)
    })()
  }, [detailFor, rowId])
  if (!detail) return null
  const count = formatMediaCount({ stills: detail.stills, videos: detail.videos, hidden: detail.hidden })
  if (detail.source) {
    return <span class="lib-card-sub offline-library-card-sub">{cardCountSource(count, detail.source)}</span>
  }
  if (detail.device) {
    return (
      <span class="lib-card-sub offline-library-card-sub">
        {count}{' · '}
        <span class="device-pill" data-colour={detail.device.colour === null ? 'none' : String(detail.device.colour)}>{detail.device.label}</span>
      </span>
    )
  }
  return <span class="lib-card-sub offline-library-card-sub">{count}</span>
}

/** The authorized offline child surface: it receives only the scoped
 *  snapshot viewer, never the online bearer or catalogue. Rows are opened
 *  by stable snapshot id through the scope itself, and the mounted Viewer
 *  gets no owner panel, edit store, bearer or API base — read-only is a
 *  property of the wiring, not merely of the visible chrome. */
export default function OfflineLibrary({ result, onRequest, quiet, onQuiet, failedRequest, connect = false }: {
  result: OfflineUnlockResult
  onRequest: (action: LibraryRequest) => void
  quiet: boolean
  onQuiet: () => void
  failedRequest?: LibraryRequest | null
  /** The account can be reached: hand over to the full Library once no
   *  gallery is open or opening. */
  connect?: boolean
}) {
  const [rows, setRows] = useState<LibraryTile[] | null>(null)
  const [localOpen, setLocalOpen] = useState(true)
  const [cloudOpen, setCloudOpen] = useState(true)
  const localGrid = useRef<HTMLUListElement | null>(null)
  const cloudGrid = useRef<HTMLUListElement | null>(null)
  const hiddenGrid = useRef<HTMLUListElement | null>(null)
  useMasonry(localGrid)
  useMasonry(cloudGrid)
  useMasonry(hiddenGrid)
  const [hiddenCount, setHiddenCount] = useState(0)
  const [hiddenRows, setHiddenRows] = useState<{ id: string; title: string }[] | null>(null)
  const [openingId, setOpeningId] = useState<string | null>(null)
  const openingRef = useRef(false)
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
    result.scope.conceal()
    hiddenRevealedRef.current = false
    setHiddenRows(null)
  }, [result.scope])

  // Collapsed-by-default is the section's whole privacy contract: the owner
  // proved themselves at the unlock gate, so one deliberate expansion
  // reveals and one collapse re-screens — there is no second proof to ask
  // the Library's single user for. (Owner decision, 24 Dec 2026.)
  const toggleHidden = useCallback(() => {
    if (hiddenRevealedRef.current) {
      concealHidden()
      return
    }
    result.scope.reveal()
    hiddenRevealedRef.current = true
    void (async () => {
      const hidden = await result.scope.listHidden()
      // A collapse during the await owns the section: the rows fetched for
      // the abandoned expansion must not publish behind it.
      if (!aliveRef.current || !hiddenRevealedRef.current) return
      setHiddenRows(hidden)
    })()
  }, [concealHidden, result.scope])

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

  // The menu and rail request the same chooser. They never pick a folder,
  // create a gallery or run a delayed action from inside the saved scope.
  useEffect(() => {
    publishNavigation(navigationRef)
    publishChrome(chromeRef)
    publishClose(() => closeViewerRef.current())
    const requestAdd = () => { if (!viewerRef.current && aliveRef.current) onRequest('add') }
    publishAddGallery(requestAdd)
    publishAddFolder(requestAdd)
    shellPost({ type: 'ready' })
    return () => {
      publishAddGallery(() => undefined)
      publishAddFolder(() => undefined)
    }
  }, [onRequest])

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
    openingRef.current = true
    setOpeningId(row.id)
    setOpenError(null)
    let lease: OfflineGalleryLease | undefined
    try {
      lease = await result.scope.open(row.id)
    } catch {
      lease = undefined
    }
    if (!aliveRef.current) return
    openingRef.current = false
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

  // Asked once: the effect can run again before the host has taken over. It
  // also runs a frame late, so it reads what is open now, not what was.
  const handedOver = useRef(false)
  useEffect(() => {
    if (!connect) handedOver.current = false
    else if (!viewerRef.current && !openingRef.current && !handedOver.current) {
      handedOver.current = true
      onRequest('sync')
    }
  }, [connect, viewer, openingId, onRequest])

  const coverFor = useCallback((id: string) => result.scope.cover(id), [result.scope])
  const detailFor = useCallback((id: string) => result.scope.detail(id), [result.scope])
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

  // The offline list wears the online Library's compact-grid anatomy —
  // cover tile, title, one quiet status — because there is no mode, only a
  // library. What differs is the wiring, not the face: the whole card is
  // the single control, open is the only verb, and no owner actions exist.
  const renderRow = (row: { id: string; title: string }) => (
    <li key={row.id} class="lib-compact-card">
      <button
        type="button"
        class="offline-library-card"
        data-offline-row={row.id}
        disabled={openingId !== null}
        onClick={() => void openRow(row)}
      >
        <span class="lib-compact-cover offline-library-card-cover">
          <OfflineCoverImg coverFor={coverFor} rowId={row.id} />
        </span>
        <span class="lib-compact-body offline-library-card-body">
          <span class="lib-card-title offline-library-card-title">{row.title}</span>
          <OfflineCardDetailLine detailFor={detailFor} rowId={row.id} />
          {openingId === row.id ? <span class="offline-library-card-status">Opening…</span> : null}
        </span>
      </button>
    </li>
  )

  const section = (key: LibraryTile['section'], title: string) => {
    const entries = rows?.filter(row => row.section === key)
    if (!entries?.length) return null
    const id = `offline-${key}-title`
    const local = key === 'local'
    const open = local ? localOpen : cloudOpen
    const toggle = local ? setLocalOpen : setCloudOpen
    return <section aria-labelledby={id}>
      <button type="button" id={id} class="lib-section-title lib-compact-title lib-hidden-toggle"
        aria-expanded={open ? 'true' : 'false'} onClick={() => toggle(value => !value)}>
        <SectionChevron open={open} />
        {title} <span class="lib-hidden-count">({entries.length})</span>
      </button>
      {open ? <ul ref={local ? localGrid : cloudGrid} class="lib-compact-grid offline-library-grid" aria-labelledby={id} aria-busy={openingId !== null}>
        {entries.map(renderRow)}
      </ul> : null}
    </section>
  }
  const busy = openingId !== null
  const syncRef = useRef(() => {})
  syncRef.current = () => { if (!busy && !viewerRef.current) onRequest('sync') }
  useEffect(() => {
    const sync = () => syncRef.current()
    const release = onRefreshCommand(sync)
    const retract = publishRefresh(sync)
    return () => { release(); retract() }
  }, [])
  return <main class="admin-page admin-page--selector desktop-catalogue offline-library-shell">
    <div class="desktop-titlebar" data-tauri-drag-region />
    <div class="admin-content">
      <LibraryRail quiet={quiet}>
        <div class="admin-library-heading">
          {/* The same two names as the full Library, so nothing below them
              moves between the two. Camera Roll opens once connected. */}
          <LibraryPlaces place="library" onPlace={() => undefined} />
          <div class="admin-heading-actions">
            <LibrarySettingsButton open={false} onClick={() => onRequest('settings')} />
            <LibraryActions quiet={quiet} onQuiet={onQuiet} onAdd={() => onRequest('add')} busy={busy} />
          </div>
        </div>
        <p class="admin-library-sub">
          {rows === null ? 'Opening Library…' : `${rows.length + hiddenCount} ${rows.length + hiddenCount === 1 ? 'gallery' : 'galleries'} available on this device`}
        </p>
        <div class="library-device-actions" data-offline-actions>
          <button type="button" class="admin-button" onClick={() => result.scope.lock()}>Lock Library</button>
          <button type="button" class="admin-button" disabled={busy} onClick={() => onRequest('sync')}>Sync Library</button>
        </div>
        {failedRequest ? <p role="status" class="admin-library-sub">
          Could not {failedRequest === 'add' ? 'add a gallery' : failedRequest === 'settings' ? 'open account settings' : 'sync your Library'}. Check your connection and try again. Your saved photographs are still available.
        </p> : null}
      </LibraryRail>
      <section class={quiet ? 'gallery-list lib-quiet' : 'gallery-list'} aria-labelledby="galleries-heading">
        {openError ? <p class="offline-library-error" role="alert">{openError}</p> : null}
        {rows === null ? <p role="status" class="desktop-notice">Opening saved galleries…</p> :
          rows.length || hiddenCount ? null :
            <p class="desktop-notice">No galleries are saved on this device yet. Choose Settings → Update offline Library to save photographs here.</p>}
        {section('local', 'Local galleries')}
        {section('cloud', 'Cloud galleries')}
        {hiddenCount > 0 ? (
          <section class="offline-hidden-section" aria-labelledby="offline-hidden-title">
            <button
              type="button"
              id="offline-hidden-title"
              class="lib-section-title lib-compact-title lib-hidden-toggle offline-hidden-toggle"
              aria-expanded={hiddenRows !== null ? 'true' : 'false'}
              onClick={toggleHidden}
            >
              <SectionChevron open={hiddenRows !== null} />
              Hidden galleries
              <span class="lib-hidden-count">({hiddenCount})</span>
            </button>
            {hiddenRows !== null ? (
              hiddenRows.length ? (
                <ul ref={hiddenGrid} class="lib-compact-grid offline-library-grid" aria-label="Hidden galleries" aria-busy={openingId !== null}>
                  {hiddenRows.map(renderRow)}
                </ul>
              ) : <p class="desktop-notice">These galleries are no longer available offline.</p>
            ) : null}
          </section>
        ) : null}
      </section>
    </div>
  </main>
}
