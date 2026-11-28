import { useEffect, useMemo, useRef, useState } from 'hono/jsx'
import { ActionGroup, ActionRow } from '../../app/components/ui/ActionRow'
import type { ViewerChromeControl, ViewerChromeHandle } from '../../app/islands/Viewer'
import {
  deviceEventPresentation,
  dominantEventForSelection,
  eventClusterGroups,
  formatEventCardLabel,
  formatEventDateSpan,
  formatEventFrameCount,
  formatEventPreviewState,
  galleryFolderNameForTitle,
  mergeEventClusterIds,
  unmergeEventClusterIds,
  orderedSelection,
  selectedByteTotal,
  toggleSelection,
  type EventCluster,
  type EventClusterGroup,
  type EventMergeMap,
  type EventPresentationOptions,
  type RawDumpScanResult,
} from '../../packages/core/event-clustering'
import {
  eventClusteringClient,
  isEventClusteringAvailable,
  type EventClusteringClient,
  type EventPhoto,
} from '../lib/event-clustering'
import { useEventClustering, type EventClusteringController } from '../lib/event-clustering-state'
import { hasMacosShell } from '../lib/shell'
import { isDesktopRuntime, pickGalleryFolder } from '../lib/tauri'
import EventCurationViewer from '../../app/components/events/EventCurationViewer'
import type { CopyEventAssetsResult } from '../../packages/core/event-clustering'

const nativeGate = (native: boolean | undefined): boolean =>
  native ?? (isDesktopRuntime() || hasMacosShell())

type SharedProps = {
  client?: EventClusteringClient
  native?: boolean
  presentation?: EventPresentationOptions
}

export function CameraRollPill({ client, native, active, onActivate }: SharedProps & {
  active: boolean
  onActivate: (trigger: HTMLElement) => void
}) {
  const bridge = client ?? eventClusteringClient()
  const [available, setAvailable] = useState(false)
  useEffect(() => {
    if (!nativeGate(native)) return
    let live = true
    void isEventClusteringAvailable(bridge).then((supported) => { if (live) setAvailable(supported) })
    return () => { live = false }
  }, [bridge, native])
  if (!available) return null
  return <button type="button" class="admin-button camera-roll-pill" aria-pressed={active ? 'true' : 'false'}
    onClick={(event) => onActivate(event.currentTarget as HTMLElement)}>Camera Roll</button>
}

export function CameraRollFolderAction({ client, native, onDeclarationChanged }: SharedProps & {
  onDeclarationChanged?: () => void
}) {
  const bridge = client ?? eventClusteringClient()
  const [status, setStatus] = useState<Awaited<ReturnType<EventClusteringClient['status']>>>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const generation = useRef(0)
  const mounted = useRef(false)
  useEffect(() => {
    if (!nativeGate(native)) return
    mounted.current = true
    void bridge.status().then((next) => { if (mounted.current) setStatus(next) }).catch(() => {})
    return () => { mounted.current = false; generation.current++ }
  }, [bridge, native])
  if (!nativeGate(native) || status === null) return null

  const choose = async () => {
    const token = ++generation.current
    setBusy(true)
    setError(null)
    try {
      const picked = await bridge.pick()
      if (!mounted.current || token !== generation.current || !picked) return
      const next = await bridge.status()
      if (!mounted.current || token !== generation.current) return
      setStatus(next)
      onDeclarationChanged?.()
    } catch {
      if (mounted.current && token === generation.current) setError('The Camera Roll folder could not be changed.')
    } finally {
      if (mounted.current && token === generation.current) setBusy(false)
    }
  }
  const clear = async () => {
    const token = ++generation.current
    setBusy(true)
    setError(null)
    try {
      await bridge.clear()
      if (!mounted.current || token !== generation.current) return
      const next = await bridge.status()
      if (!mounted.current || token !== generation.current) return
      setStatus(next)
      onDeclarationChanged?.()
    } catch {
      if (mounted.current && token === generation.current) setError('The Camera Roll folder could not be cleared.')
    } finally {
      if (mounted.current && token === generation.current) setBusy(false)
    }
  }

  return <ActionGroup label="Camera Roll" class="camera-roll-settings">
    <ActionRow label="Folder" value={status.configured ? status.label || 'Folder set' : 'Choose folder'} onClick={() => { void choose() }} disabled={busy} />
    {status.configured ? <ActionRow label="Clear folder" tone="destructive" onClick={() => { void clear() }} disabled={busy} /> : null}
    {error ? <p class="m-note m-panel-note" role="alert">{error}</p> : null}
  </ActionGroup>
}

const MAX_COVER_CANCELLATIONS = 2

const formatBytes = (bytes: number): string => {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  const power = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)))
  const value = bytes / 1024 ** power
  return `${value >= 10 || power === 0 ? Math.round(value) : value.toFixed(1)} ${units[power]}`
}

function EventCard({ cluster, client, revision, onOpen, presentation, clubbed, onMerge, onUnmerge }: {
  cluster: EventClusterGroup
  client: EventClusteringClient
  revision: number
  onOpen: (event: EventClusterGroup, index: number, trigger?: HTMLElement) => void
  presentation: EventPresentationOptions
  clubbed: boolean
  onMerge: (sourceId: string, targetId: string) => void
  onUnmerge: (cluster: EventClusterGroup) => void
}) {
  const [cover, setCover] = useState<EventPhoto | null>(null)
  const ref = useRef<HTMLElement | null>(null)
  const request = useRef<Promise<EventPhoto[]> | null>(null)
  const retryState = useRef({ client, id: cluster.coverItemId, revision, cancellations: 0, terminal: false })
  useEffect(() => {
    if (retryState.current.client !== client || retryState.current.id !== cluster.coverItemId
      || retryState.current.revision !== revision) {
      retryState.current = { client, id: cluster.coverItemId, revision, cancellations: 0, terminal: false }
      request.current = null
    }
    if (retryState.current.terminal) return
    setCover(null)
    let alive = true
    const load = () => {
      if (retryState.current.terminal) return
      const pending = request.current ??= client.images({ ids: [cluster.coverItemId], purpose: 'thumbnail', maxPixelSize: 512 })
      void pending.then(([item]) => {
        if (!alive) return
        request.current = null
        retryState.current.terminal = true
        setCover(item)
      }).catch((reason) => {
        if (!alive) return
        request.current = null
        if (reason instanceof Error && reason.message === 'Event photograph request cancelled'
          && retryState.current.cancellations < MAX_COVER_CANCELLATIONS) {
          retryState.current.cancellations += 1
          load()
          return
        }
        retryState.current.terminal = true
        setCover({ id: cluster.coverItemId, url: null, src: null, width: 0, height: 0, state: 'failed' })
      })
    }
    const observer = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) { load(); observer?.disconnect() }
    }, { rootMargin: '200px' })
    if (observer && ref.current) observer.observe(ref.current)
    else load()
    return () => { alive = false; observer?.disconnect() }
  }, [client, cluster.coverItemId, revision])
  const span = formatEventDateSpan(cluster, presentation)
  const dpr = typeof window === 'undefined' ? 1 : Math.max(1, window.devicePixelRatio || 1)
  const intrinsicCover = cover !== null && cover.src !== null && cover.width > 0 && cover.height > 0
  return <li ref={ref} class="lib-compact-card event-card" data-event-card={cluster.id}
    onDragOver={(event: DragEvent) => { event.preventDefault() }}
    onDrop={(event: DragEvent) => {
      event.preventDefault()
      const sourceId = event.dataTransfer?.getData('text/plain')
      if (sourceId && sourceId !== cluster.id) onMerge(sourceId, cluster.id)
    }}>
    <button type="button" class="event-card-open" draggable
      onDragStart={(event: DragEvent) => {
        event.dataTransfer?.setData('text/plain', cluster.id)
        if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move'
      }}
      onClick={(event) => onOpen(cluster, 0, event.currentTarget as HTMLElement)} aria-label={formatEventCardLabel(cluster, cover?.state, presentation)}>
      <span class="event-card-cover" style={intrinsicCover ? {
        aspectRatio: `${cover.width} / ${cover.height}`,
        maxInlineSize: `min(100%, ${cover.width / dpr}px, calc(var(--event-cover-max-block) * ${cover.width / cover.height}))`,
      } : undefined}>
        {cover?.src ? <img src={cover.src} alt="" loading="lazy" width={cover.width} height={cover.height} draggable={false}
          style={{ maxInlineSize: `min(100%, ${cover.width / dpr}px)`, maxBlockSize: `min(100%, ${cover.height / dpr}px)`, aspectRatio: `${cover.width} / ${cover.height}` }} />
          : <span class="m-note">{formatEventPreviewState(cover?.state, presentation)}</span>}
      </span>
      <strong>{span}</strong>
      <span class="m-note">{formatEventFrameCount(cluster, presentation)}{clubbed ? ' · clubbed' : ''}</span>
    </button>
    {clubbed ? <button type="button" class="event-card-unmerge" onClick={() => onUnmerge(cluster)}>Ungroup</button> : null}
  </li>
}

function EventSection({ events, groups, onOpen, presentation, onMerge, onUnmerge }: {
  events: EventClusteringController
  groups: EventClusterGroup[]
  onOpen: (event: EventClusterGroup, index: number, trigger?: HTMLElement) => void
  presentation?: EventPresentationOptions
  onMerge: (sourceId: string, targetId: string) => void
  onUnmerge: (cluster: EventClusterGroup) => void
}) {
  const formatted = presentation ?? deviceEventPresentation()
  if (events.error) return <div class="lib-empty">
    <p class="m-note" role="alert">{events.error}</p>
    <button type="button" class="admin-button" onClick={() => { void events.refresh() }}>Try again</button>
  </div>
  if (!events.scan) return <p class="m-note" role="status">Reading events…</p>
  if (!events.scan.clusters.length) return <p class="m-note">No events in this folder.</p>
  return <>
    {events.stale ? <div class="event-stale" role="status">
      <span>Folder changed since this was indexed.</span>
      <button type="button" class="admin-button" disabled={events.busy} onClick={() => { void events.refresh(true) }}>Re-scan</button>
    </div> : null}
    <p class="m-note event-merge-hint">Drag one event onto another to club them for this session.</p>
    <ul class="lib-compact-grid event-grid" role="list">{groups.map((cluster) =>
      <EventCard key={cluster.clusterIds.join('|')} cluster={cluster} client={events.client} revision={events.sourceRevision}
        clubbed={cluster.clusterIds.length > 1} onMerge={onMerge} onUnmerge={onUnmerge}
        onOpen={onOpen} presentation={formatted} />)}</ul>
  </>
}

export type EventGalleryRegistration = (rootPath: string, title: string, copy: CopyEventAssetsResult) => Promise<void>
export type EventViewerOpenChange = (open: boolean, close?: () => void) => void

export default function CameraRoll({ client, native, presentation, onClose, navigationRef, chromeRef, onChromeFocus, onPositionChange, onViewerOpenChange, onRegisterCreatedGallery, onRegisterReferencedGallery }: SharedProps & {
  onClose: () => void
  navigationRef?: { current: { goTo(index: number): void } | null }
  chromeRef?: { current: ViewerChromeHandle | null }
  onChromeFocus?: (control: ViewerChromeControl) => void
  onPositionChange?: (position: { index: number; total: number }) => void
  onViewerOpenChange?: EventViewerOpenChange
  onRegisterCreatedGallery?: EventGalleryRegistration
  onRegisterReferencedGallery?: (ids: string[], title: string, scan: RawDumpScanResult) => Promise<void>
}) {
  const events = useEventClustering(client ?? eventClusteringClient(), nativeGate(native))
  const [selected, setSelected] = useState<{ cluster: EventClusterGroup; index: number; revision: number } | null>(null)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [merges, setMerges] = useState<EventMergeMap>({})
  const [createOpen, setCreateOpen] = useState(false)
  const [createTitle, setCreateTitle] = useState('')
  const [createBusy, setCreateBusy] = useState(false)
  const [createError, setCreateError] = useState<string | null>(null)
  const [createOutcome, setCreateOutcome] = useState<'linked' | 'copy'>('linked')
  const viewerReturnFocus = useRef<HTMLElement | null>(null)
  const validSelection = selected !== null && selected.revision === events.sourceRevision
    && events.status?.configured === true && events.status.isAvailable
  useEffect(() => { if (selected && !validSelection) setSelected(null) }, [validSelection])
  const [folderBusy, setFolderBusy] = useState(false)
  const groups = useMemo(() => eventClusterGroups(events.scan?.clusters ?? [], merges), [events.scan, merges])
  const dumpOrder = useMemo(() => groups.flatMap((group) => group.itemIds), [groups])
  const chosen = useMemo(() => orderedSelection(selectedIds, dumpOrder), [selectedIds, dumpOrder])
  const copyTotal = useMemo(() => selectedByteTotal(new Set(chosen), events.scan?.byteSizes ?? {}), [chosen, events.scan])
  // The folder is assignable here, in the sheet it belongs to — sending the
  // owner to Settings for it was friction without a reason.
  const chooseFolder = async () => {
    if (folderBusy) return
    setFolderBusy(true)
    try {
      if (await events.client.pick()) await events.refresh()
    } catch { /* the controller surfaces read failures in its own error state */ }
    finally { setFolderBusy(false) }
  }
  if (!nativeGate(native)) return null
  const openEvent = (cluster: EventClusterGroup, index: number, trigger?: HTMLElement) => {
    if (!events.status?.configured || !events.status.isAvailable) return
    viewerReturnFocus.current = trigger ?? document.activeElement as HTMLElement | null
    setSelected({ cluster, index, revision: events.sourceRevision })
  }
  const mergeCards = (sourceId: string, targetId: string) => {
    setMerges((current) => mergeEventClusterIds(current, sourceId, targetId))
  }
  const unmergeCard = (group: EventClusterGroup) => {
    setMerges((current) => unmergeEventClusterIds(current, group.clusterIds))
  }
  const openCreate = () => {
    const dominant = dominantEventForSelection(events.scan?.clusters ?? [], selectedIds)
    setCreateTitle((dominant ? formatEventDateSpan(dominant, presentation) : 'Camera Roll selection').slice(0, 120))
    setCreateError(null)
    setCreateOpen(true)
  }
  const finishCreation = () => {
    setSelectedIds(new Set())
    setCreateOpen(false)
    setSelected(null)
  }
  const confirmCreate = async () => {
    if (!onRegisterCreatedGallery || createBusy) return
    const ids = chosen
    const title = createTitle.trim().slice(0, 120)
    if (!ids.length || !title) return
    setCreateBusy(true)
    setCreateError(null)
    try {
      if (createOutcome === 'linked') {
        if (!onRegisterReferencedGallery || !events.scan) return
        await onRegisterReferencedGallery(ids, title, events.scan)
        finishCreation()
        return
      }
      const parentPath = await pickGalleryFolder()
      if (!parentPath) return
      const copy = await events.client.copyAssets({ ids, parentPath, folderName: galleryFolderNameForTitle(title) })
      if (!copy.copied) {
        setCreateError('None of those photographs could be copied.')
        return
      }
      await onRegisterCreatedGallery(copy.rootPath, title, copy)
      finishCreation()
    } catch {
      setCreateError('The gallery could not be created.')
    } finally {
      setCreateBusy(false)
    }
  }
  return <section class="camera-roll-mode" data-camera-roll-mode aria-labelledby="camera-roll-title">
    <header class="camera-roll-heading">
      <button type="button" class="camera-roll-back" aria-label="Back to galleries" onClick={onClose}>‹ Galleries</button>
      <div class="camera-roll-titlebar">
        <h2 id="camera-roll-title">Camera Roll</h2>
        {events.status ? <button type="button" class="camera-roll-folder-action" disabled={folderBusy}
          onClick={() => { void chooseFolder() }}>
          {events.status.configured ? 'Change folder' : 'Choose folder'}
        </button> : null}
      </div>
    </header>
    {!events.status ? <p class="m-note" role="status">Reading Camera Roll…</p>
      : !events.status.configured ? <div class="lib-empty">
        <p class="m-note">No Camera Roll folder</p>
        <button type="button" class="admin-button admin-button--solid" disabled={folderBusy} onClick={() => { void chooseFolder() }}>Choose folder</button>
      </div>
      : !events.status.isAvailable ? <div class="lib-empty">
        <p class="m-note">Camera Roll is unavailable</p>
        <button type="button" class="admin-button" onClick={() => { void events.refresh(true) }}>Try again</button>
      </div>
      : <EventSection events={events} groups={groups} onOpen={openEvent} presentation={presentation} onMerge={mergeCards} onUnmerge={unmergeCard} />}
    {validSelection && selected ? <EventCurationViewer key={selected.cluster.clusterIds.join('|')} group={selected.cluster}
      clusters={events.scan?.clusters.filter((cluster) => selected.cluster.clusterIds.includes(cluster.id)) ?? [selected.cluster]}
      initialIndex={selected.index} client={events.client} scanDimensions={events.scan?.dimensions ?? {}}
      selectedIds={selectedIds} onToggleSelected={(id) => setSelectedIds((current) => toggleSelection(current, id))}
      onClearSelection={() => setSelectedIds(new Set())}
      onCreateGallery={onRegisterCreatedGallery ? openCreate : undefined} createBusy={createBusy} createError={createError}
      presentation={presentation}
      returnFocus={viewerReturnFocus.current} onClose={() => setSelected(null)}
      navigationRef={navigationRef} chromeRef={chromeRef} onChromeFocus={onChromeFocus}
      onPositionChange={onPositionChange} onViewerOpenChange={onViewerOpenChange}
      readMetadata={async (_image, assetUrl) => {
        if (!assetUrl) return undefined
        const { readEmbeddedMetadata } = await import('../../packages/core/embedded-metadata')
        const { readEventAssetRange } = await import('../lib/event-clustering')
        return readEmbeddedMetadata((start, length) => readEventAssetRange(assetUrl, start, length)).catch(() => undefined)
      }} /> : null}
    {createOpen ? <section class="event-create-sheet" role="dialog" aria-modal="true" aria-labelledby="event-create-title">
      <div class="event-create-card">
        <h3 id="event-create-title">Create gallery</h3>
        <label class="event-create-field">
          <span>Gallery title</span>
          <input value={createTitle} maxlength={120} autofocus onInput={(event) => setCreateTitle((event.currentTarget as HTMLInputElement).value)} />
        </label>
        <fieldset class="event-create-outcomes">
          <label class="event-create-outcome">
            <input type="radio" name="event-create-outcome" checked={createOutcome === 'linked'} onChange={() => setCreateOutcome('linked')} />
            <span>
              <strong>Keep linked</strong>
              <small>The gallery stays connected to the Camera Roll. No copies, no extra space — the photos live where they already are.</small>
            </span>
          </label>
          <label class="event-create-outcome">
            <input type="radio" name="event-create-outcome" checked={createOutcome === 'copy'} onChange={() => setCreateOutcome('copy')} />
            <span>
              <strong>Keep a copy</strong>
              <small>The photos are copied into their own folder, byte-for-byte. The gallery is independent — deleting from the Camera Roll changes nothing.</small>
            </span>
          </label>
        </fieldset>
        {createOutcome === 'copy' ? <p class="m-note">{copyTotal.bytes > 0
          ? `${copyTotal.complete ? 'About' : 'At least'} ${formatBytes(copyTotal.bytes)} of disk space will be used.`
          : 'Original files are copied byte-for-byte; large selections can use significant disk space.'}</p> : null}
        {createError ? <p class="m-note" role="alert">{createError}</p> : null}
        <div class="event-create-actions">
          <button type="button" class="admin-button" disabled={createBusy} onClick={() => setCreateOpen(false)}>Cancel</button>
          <button type="button" class="admin-button admin-button--solid" disabled={createBusy || !createTitle.trim() || !chosen.length
            || (createOutcome === 'linked' && !onRegisterReferencedGallery)}
            onClick={() => { void confirmCreate() }}>{createBusy ? 'Creating…' : createOutcome === 'copy' ? 'Choose destination' : 'Create gallery'}</button>
        </div>
      </div>
    </section> : null}
  </section>
}
