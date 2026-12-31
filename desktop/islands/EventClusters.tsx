import { useContext, useEffect, useMemo, useRef, useState } from 'hono/jsx'
import { beginEventDragSession } from '../../app/components/events/drag-chip'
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
  type RawDumpStatus,
} from '../../packages/core/event-clustering'
import {
  eventClusteringClient,
  isEventClusteringAvailable,
  type EventClusteringClient,
  type EventPhoto,
} from '../lib/event-clustering'
import { useEventClustering, type EventClusteringController } from '../lib/event-clustering-state'
import { hasCameraRollStudio, hasMacosShell } from '../lib/shell'
import { PhotoWall, wallTile } from '../../app/components/ui/PhotoWall'
import CameraRollFoldersSheet from './CameraRollFoldersSheet'
import ScanProgress from './ScanProgress'
import RollStudio, { VisitCaptions, ExploreContext, CaptionOptions, enginePreference } from './RollStudio'
import type { RollEditor, RollPosition } from './RollStudio'
import { PhotoChoices } from '../../app/components/events/PhotoChoices'
import { GalleryMark, GalleryMarks, markedGroup } from '../../app/components/events/GalleryMarks'
import { GalleryBasket, useBasketShortcut } from './GalleryBasket'
import { LibraryPlacesNav, type LibraryPlace } from '../../app/components/library/LibraryPlaces'
import { LibraryTitle } from './LibraryRail'
import { isDesktopRuntime, pickGalleryFolder } from '../lib/tauri'
import EventCurationViewer from '../../app/components/events/EventCurationViewer'
import EventCreationSheet from '../../app/components/events/EventCreationSheet'
import type { CopyEventAssetsResult } from '../../packages/core/event-clustering'

const nativeGate = (native: boolean | undefined): boolean =>
  native ?? (isDesktopRuntime() || hasMacosShell())

type SharedProps = {
  client?: EventClusteringClient
  native?: boolean
  presentation?: EventPresentationOptions
}

export type { LibraryPlace }

// Shells already seen to offer Camera Roll. The rail is mounted anew when the
// saved Library gives way to the full one, and asking again from nothing would
// drop the second name for a moment and move everything below it.
const offered = new WeakSet<EventClusteringClient>()

/** Library and Camera Roll as the rail's two titled places: the current one
 *  is the heading. Unsupported shells and the plain web have one place, so
 *  they render the plain Library title and nothing to choose between. */
export function LibraryPlaces({ client, native, place, onPlace, cameraRollAllowed = false }: SharedProps & {
  cameraRollAllowed?: boolean
  place: LibraryPlace
  onPlace: (place: LibraryPlace, trigger: HTMLElement) => void
}) {
  const bridge = client ?? eventClusteringClient()
  const [available, setAvailable] = useState(() => nativeGate(native) && offered.has(bridge))
  useEffect(() => {
    if (!nativeGate(native)) return
    let live = true
    void isEventClusteringAvailable(bridge).then((supported) => {
      if (supported) offered.add(bridge)
      else offered.delete(bridge)
      if (live) setAvailable(supported)
    })
    return () => { live = false }
  }, [bridge, native])
  // Camera Roll itself keeps both names: they are the way back.
  if (!available && place === 'library') return <LibraryTitle />
  return <div class="admin-library-titlebar">
    <LibraryPlacesNav place={place} onPlace={onPlace} cameraRollAllowed={cameraRollAllowed} libraryHeadingId="galleries-heading" />
  </div>
}

export function CameraRollFolderAction({ client, native, onDeclarationChanged }: SharedProps & {
  onDeclarationChanged?: () => void
}) {
  const bridge = client ?? eventClusteringClient()
  const [status, setStatus] = useState<Awaited<ReturnType<EventClusteringClient['status']>>>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [foldersOpen, setFoldersOpen] = useState(false)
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
    <ActionRow label={status.folders ? 'Folders' : 'Folder'} value={status.configured ? status.label || 'Folder set' : 'Choose folder'} onClick={() => {
      if (status.folders && status.configured) setFoldersOpen(true)
      else void choose()
    }} disabled={busy} />
    {hasCameraRollStudio() ? <ActionRow label="Visual search" control={
      <select aria-label="Visual search engine" value={enginePreference()}
        onChange={e => localStorage.setItem('roll.engine', (e.target as HTMLSelectElement).value)}>
        <option value="hybrid">Hybrid (default)</option>
        <option value="dino">DINOv2</option>
        <option value="vision">Apple Vision</option>
      </select>}/> : null}
    {status.configured && !status.folders ? <ActionRow label="Clear folder" tone="destructive" onClick={() => { void clear() }} disabled={busy} /> : null}
    {error ? <p class="m-note m-panel-note" role="alert">{error}</p> : null}
    {status.folders ? <CameraRollFoldersSheet open={foldersOpen} status={status} client={bridge} onClose={(changed) => {
      setFoldersOpen(false)
      void bridge.status().then((next) => {
        // An absent answer is a bridge failure, not an undeclared roll —
        // wiping the status would crash the row that renders it. The
        // declaration still changed, so the refresh is owed regardless of
        // whether this read landed.
        if (next) setStatus(next)
        if (changed) onDeclarationChanged?.()
      })
    }} /> : null}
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

function EventCard({ cluster, dimensions, client, revision, onOpen, presentation, clubbed, onMerge, onUnmerge, lifted, dropTarget, settling, onLiftStart, onLiftEnd, onTargetEnter, onTargetLeave, mergeArmed, onMergeKey }: {
  cluster: EventClusterGroup
  dimensions?: { width: number; height: number }
  client: EventClusteringClient
  revision: number
  onOpen: (event: EventClusterGroup, index: number, trigger?: HTMLElement) => void
  presentation: EventPresentationOptions
  clubbed: boolean
  onMerge: (sourceId: string, targetId: string) => void
  onUnmerge: (cluster: EventClusterGroup) => void
  lifted: boolean
  dropTarget: boolean
  settling: boolean
  onLiftStart: (id: string) => void
  onLiftEnd: () => void
  onTargetEnter: (id: string) => void
  onTargetLeave: (id: string) => void
  mergeArmed: boolean
  onMergeKey: (key: string) => void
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
      const pending = request.current ??= client.images({ ids: [cluster.coverItemId], purpose: 'thumbnail', maxPixelSize: 1024 })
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
  const dragCleanup = useRef<(() => void) | null>(null)
  useEffect(() => () => { dragCleanup.current?.() }, [])
  const span = formatEventDateSpan(cluster, presentation)
  const captions = useContext(VisitCaptions)
  const explore = useContext(ExploreContext)
  const correction = useContext(CaptionOptions)
  const caption = cluster.clusterIds.length===1 ? captions.get(cluster.id) : undefined
  const dpr = typeof window === 'undefined' ? 1 : Math.max(1, window.devicePixelRatio || 1)
  // The scan already knows the cover's proportions, so a tile keeps its place
  // when the photograph arrives.
  const size = dimensions ?? (cover?.width && cover.height ? cover : { width: 3, height: 2 })
  return <div ref={ref} role="listitem" data-event-card={cluster.id} {...wallTile(size.width, size.height)}
    class={`event-card${clubbed ? ' event-card--clubbed' : ''}${lifted ? ' event-card--lifted' : ''}${dropTarget ? ' event-card--drop-target' : ''}${settling ? ' event-card--settling' : ''}${mergeArmed ? ' event-card--merge-armed' : ''}`}
    onDragEnter={(event: DragEvent) => { event.preventDefault(); onTargetEnter(cluster.id) }}
    onDragOver={(event: DragEvent) => { event.preventDefault(); onTargetEnter(cluster.id) }}
    onDragLeave={(event: DragEvent) => {
      // Leaving for a child is not leaving — the magnetism must not flicker
      // as the pointer crosses the cover and the captions inside the card.
      const into = event.relatedTarget as Node | null
      if (into && (event.currentTarget as HTMLElement).contains(into)) return
      onTargetLeave(cluster.id)
    }}
    onDrop={(event: DragEvent) => {
      event.preventDefault()
      const sourceId = event.dataTransfer?.getData('text/plain')
      if (sourceId && sourceId !== cluster.id) onMerge(sourceId, cluster.id)
      onTargetLeave(cluster.id)
    }}>
    <button type="button" class="event-card-open" draggable="true"
      onDragStart={(event: DragEvent) => {
        event.dataTransfer?.setData('text/plain', cluster.id)
        if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move'
        const coverImg = (event.currentTarget as HTMLElement).querySelector<HTMLImageElement>('.event-card-cover img')
        dragCleanup.current = beginEventDragSession(event, coverImg, `${span} · ${formatEventFrameCount(cluster, presentation)}`)
        onLiftStart(cluster.id)
      }}
      onDragEnd={() => { dragCleanup.current?.(); dragCleanup.current = null; onLiftEnd() }}
      onKeyDown={(event: KeyboardEvent) => {
        if (event.key === 'm' || event.key === 'M' || event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          onMergeKey(event.key)
        }
      }}
      onClick={(event) => onOpen(cluster, 0, event.currentTarget as HTMLElement)} aria-label={formatEventCardLabel(cluster, cover?.state, presentation)}>
      <span class="event-card-cover">
        {cover?.src ? <img src={cover.src} alt="" loading="lazy" width={cover.width} height={cover.height} draggable={false}
          style={{ maxInlineSize: `min(100%, ${cover.width / dpr}px)`, maxBlockSize: `min(100%, ${cover.height / dpr}px)`, aspectRatio: `${cover.width} / ${cover.height}` }} />
          : <span class="m-note">{formatEventPreviewState(cover?.state, presentation)}</span>}
      </span>
      <span class="roll-label">
        <strong>{caption ?? span}</strong>
        <span>{caption ? `${span} · ` : ''}{formatEventFrameCount(cluster, presentation)}{clubbed ? ' · clubbed' : ''}</span>
      </span>
    </button>
    <GalleryMark id={cluster.coverItemId} cover />
    {explore ? <PhotoChoices id={cluster.coverItemId} explore={explore}
      extra={clubbed ? [['Ungroup',()=>onUnmerge(cluster)]] : correction(cluster.id)}/> :
      clubbed ? <button type="button" class="event-card-unmerge" onClick={() => onUnmerge(cluster)}>Ungroup</button> : null}
  </div>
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
  // The merge choreography: the lifted card ghosts in place, the card under
  // the pointer magnetizes, and the merged card settles into the grid with
  // the halo of what it absorbed. Only a card other than the lifted one is
  // ever a target.
  const [liftedId, setLiftedId] = useState<string | null>(null)
  const [targetId, setTargetId] = useState<string | null>(null)
  const [settledId, setSettledId] = useState<string | null>(null)
  // The keyboard merge: M arms the focused card, M on a second card clubs
  // them, Escape disarms — the drag gesture's keyboard-operable peer.
  const [armedMergeId, setArmedMergeId] = useState<string | null>(null)
  const mergeWithSettle = (sourceId: string, target: string) => {
    setLiftedId(null)
    setTargetId(null)
    setSettledId(target)
    onMerge(sourceId, target)
  }
  const mergeKey = (cluster: EventClusterGroup) => (key: string) => {
    if (key === 'Escape') { setArmedMergeId(null); return }
    if (armedMergeId === null) setArmedMergeId(cluster.id)
    else if (armedMergeId === cluster.id) setArmedMergeId(null)
    else if (!cluster.clusterIds.includes(armedMergeId)) {
      mergeWithSettle(armedMergeId, cluster.id)
      setArmedMergeId(null)
    }
  }
  if (events.error) return <div class="lib-empty">
    <p class="m-note" role="alert">{events.error}</p>
    <button type="button" class="admin-button" onClick={() => { void events.refresh() }}>Try again</button>
  </div>
  if (!events.scan) return null
  if (!events.scan.clusters.length) return <p class="m-note">No events in this folder.</p>
  return <>
    {events.stale ? <div class="event-stale" role="status">
      <span>Folder changed since this was indexed.</span>
      <button type="button" class="admin-button" aria-label="Re-scan the changed folder" disabled={events.busy} onClick={() => { void events.refresh(true) }}>Re-scan</button>
    </div> : null}
    <p class="m-note event-merge-hint">Drag one event onto another to group them, or press M on the source, then M on the target.</p>
    <span class="visually-hidden" role="status">{armedMergeId ? 'Merge source chosen. Focus the target event and press M to club them, or Escape to cancel.' : ''}</span>
    <PhotoWall class="event-grid" role="list">{groups.map((cluster) =>
      <EventCard key={cluster.clusterIds.join('|')} cluster={cluster} dimensions={events.scan?.dimensions?.[cluster.coverItemId]} client={events.client} revision={events.sourceRevision}
        clubbed={cluster.clusterIds.length > 1} onMerge={mergeWithSettle} onUnmerge={onUnmerge}
        lifted={liftedId !== null && cluster.clusterIds.includes(liftedId)}
        dropTarget={targetId !== null && targetId !== liftedId && cluster.id === targetId}
        settling={settledId !== null && cluster.clusterIds.includes(settledId) && cluster.clusterIds.length > 1}
        onLiftStart={(id) => { setLiftedId(id); setTargetId(null) }}
        onLiftEnd={() => { setLiftedId(null); setTargetId(null) }}
        onTargetEnter={(id) => { if (liftedId && !cluster.clusterIds.includes(liftedId)) setTargetId(id) }}
        mergeArmed={armedMergeId !== null && cluster.clusterIds.includes(armedMergeId)}
        onMergeKey={mergeKey(cluster)}
        onTargetLeave={(id) => { setTargetId((current) => current === id ? null : current) }}
        onOpen={onOpen} presentation={formatted} />)}</PhotoWall>
  </>
}

export type EventGalleryRegistration = (rootPath: string, title: string, copy: CopyEventAssetsResult) => Promise<void>
export type EventViewerOpenChange = (open: boolean, close?: () => void) => void

export default function CameraRoll({ owner, legacyOwner, client, native, presentation, actionsRef, onSelectionCountChange, navigationRef, chromeRef, onChromeFocus, onPositionChange, onViewerOpenChange, onRegisterCreatedGallery, onRegisterReferencedGallery, onPublishCreatedGallery, onStatusChange, beforeCreate }: SharedProps & {
  owner?: string
  legacyOwner?: string
  beforeCreate: () => Promise<void>
  /** The host row's action wiring: the mode registers what its chrome can
   *  do here, because the scan controller lives inside the mode while the
   *  row lives in the host's rail. */
  actionsRef?: { current: { rescan(): Promise<void>; chooseFolder(): Promise<void>; createFromSelection?(): void } | null }
  /** Hosts may mirror the count without owning the selection. */
  onSelectionCountChange?: (count: number) => void
  navigationRef?: { current: { goTo(index: number): void } | null }
  chromeRef?: { current: ViewerChromeHandle | null }
  onChromeFocus?: (control: ViewerChromeControl) => void
  onPositionChange?: (position: { index: number; total: number }) => void
  onViewerOpenChange?: EventViewerOpenChange
  onRegisterCreatedGallery?: EventGalleryRegistration
  onRegisterReferencedGallery?: (ids: string[], title: string, scan: RawDumpScanResult) => Promise<void>
  /** Fires after a publish-outcome creation registers its copy — the
   *  parent opens the publish flow for the fresh record. */
  onPublishCreatedGallery?: (rootPath: string) => void
  /** Folder status as the controller learns it — the host re-points
   *  linked galleries at where their folders resolve now. */
  onStatusChange?: (status: RawDumpStatus | null) => void
}) {
  const events = useEventClustering(client ?? eventClusteringClient(), nativeGate(native))
  // A volumes change re-reads the status inside the controller; the rows
  // it lands carry where each folder resolves now, which is exactly what
  // linked galleries serve from.
  useEffect(() => {
    onStatusChange?.(events.status)
  }, [events.status])
  const [example, setExample] = useState<{ id:string; lens:'Example'|'Discovery'; revision:number } | null>(null)
  const experiment = hasCameraRollStudio() && !!owner
  const lab = experiment && events.scan && !events.busy && !events.stale
  const [editor, setEditor] = useState<RollEditor>()
  // The studio unmounts for every re-scan. Keep what it last said, so saved
  // groups and stacks stay on the wall until the next session opens.
  const [saved, setSaved] = useState<{ owner?: string; editor: RollEditor } | null>(null)
  const [notReady, setNotReady] = useState(false)
  const receiveEditor = (next: RollEditor | undefined) => {
    setEditor(next)
    if (next) { setSaved({ owner, editor: next }); setNotReady(false) }
  }
  const known = editor ?? (saved?.owner === owner ? saved?.editor : undefined)
  useEffect(() => {
    if (!notReady) return
    const timer = setTimeout(() => setNotReady(false), 5500)
    return () => clearTimeout(timer)
  }, [notReady])
  const position = useRef<RollPosition | null>(null)
  const [selected, setSelected] = useState<{ cluster: EventClusterGroup; index: number; revision: number; expanded: boolean; direct?: boolean; title?: string } | null>(null)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const toggleMark = (id: string) => setSelectedIds(current => toggleSelection(current, id))
  const rollRoot = useBasketShortcut(toggleMark)
  useEffect(() => {
    onSelectionCountChange?.(selectedIds.size)
  }, [selectedIds.size])
  const [temporary, setMerges] = useState<EventMergeMap>({})
  const merges = useMemo(() => {
    if (!experiment) return temporary
    if (!known || !events.scan) return {}
    const eventOf = new Map(events.scan.clusters.flatMap(e => e.itemIds.map(id => [id,e.id] as const)))
    let joined: EventMergeMap = {}
    for (const anchors of known.eventGroups) {
      const ids = anchors.map(id => eventOf.get(id)).filter((id): id is string => !!id)
      for (const id of ids.slice(1)) joined = mergeEventClusterIds(joined, ids[0], id)
    }
    return joined
  }, [temporary, experiment, known?.eventGroups, events.scan])
  const [createOpen, setCreateOpen] = useState(false)
  const [createTitle, setCreateTitle] = useState('')
  const [createBusy, setCreateBusy] = useState(false)
  const [createError, setCreateError] = useState<string | null>(null)
  const [createOutcome, setCreateOutcome] = useState<'linked' | 'copy' | 'publish'>('linked')
  const viewerReturnFocus = useRef<HTMLElement | null>(null)
  const validSelection = selected !== null && selected.revision === events.sourceRevision
    && events.status?.configured === true && events.status.isAvailable
  useEffect(() => { if (selected && !validSelection) setSelected(null) }, [validSelection])
  // A volumes refresh deliberately keeps the revision so an open viewer
  // survives a drive coming and going — but only while the drive takes
  // none of the viewer's members with it. A group still listing
  // photographs the scan no longer holds is navigation into reads that
  // can only fail, so the viewer closes exactly when its members leave.
  useEffect(() => {
    if (!selected || !events.scan) return
    const present = new Set(events.scan.clusters.flatMap((cluster) => cluster.itemIds as string[]))
    if ((selected.cluster.itemIds as string[]).some((id) => !present.has(id))) setSelected(null)
  }, [events.scan])
  const [folderBusy, setFolderBusy] = useState(false)
  const [foldersOpen, setFoldersOpen] = useState(false)
  const groups = useMemo(
    // Recency-first is the Camera Roll's product rule: the scan projection
    // sorts ascending because chronology is the clustering's own contract,
    // but the owner opens the roll to see what just happened.
    () => eventClusterGroups(events.scan?.clusters ?? [], merges).sort((a, b) => b.startDate - a.startDate),
    [events.scan, merges],
  )
  const dumpOrder = useMemo(() => groups.flatMap((group) => group.itemIds), [groups])
  useEffect(() => {
    if (!events.scan || events.busy || events.stale) return
    const known = new Set(dumpOrder)
    setSelectedIds(current => [...current].every(id => known.has(id)) ? current : new Set([...current].filter(id => known.has(id))))
  }, [events.scan, events.busy, events.stale])
  const chosen = useMemo(() => orderedSelection(selectedIds, dumpOrder), [selectedIds, dumpOrder])
  const copyTotal = useMemo(() => selectedByteTotal(new Set(chosen), events.scan?.byteSizes ?? {}), [chosen, events.scan])
  const [folderPreviews, setFolderPreviews] = useState<Record<string, string[]> | undefined>(undefined)
  useEffect(() => {
    const folders = events.status?.folders
    // The strip exists only for the open sheet: loading it after every
    // scan would lease original files the owner never asked to see.
    if (!foldersOpen || !folders?.length || !events.scan) {
      setFolderPreviews(undefined)
      return
    }
    const owners = new Map(folders.map((folder) => [folder.namespace ?? '', folder.id] as const))
    const owned = (id: string): string | undefined => {
      const first = id.split('/', 1)[0]
      return owners.get(first && owners.has(first) ? first : '')
    }
    const wanted = new Map<string, string[]>()
    const clusters = [...events.scan.clusters].sort((a, b) => b.endDate - a.endDate)
    for (const cluster of clusters) {
      // The cover first when this folder owns it, otherwise the newest of
      // its own members in the cluster — a small folder merged into other
      // events owns no covers and would otherwise never appear.
      const membersByFolder = new Map<string, string[]>()
      for (const id of cluster.itemIds) {
        const folderId = owned(id)
        if (!folderId) continue
        const list = membersByFolder.get(folderId) ?? []
        list.push(id)
        membersByFolder.set(folderId, list)
      }
      for (const [folderId, ownedIds] of membersByFolder) {
        const cover = owned(cluster.coverItemId) === folderId ? cluster.coverItemId : null
        const pick = cover ?? ownedIds[ownedIds.length - 1]
        const ids = wanted.get(folderId) ?? []
        if (pick && ids.length < 3 && !ids.includes(pick)) ids.push(pick)
        wanted.set(folderId, ids)
      }
    }
    if (![...wanted.values()].some((ids) => ids.length)) {
      setFolderPreviews({})
      return
    }
    let alive = true
    void Promise.all([...wanted.entries()].map(async ([folderId, ids]) => {
      if (!ids.length) return [folderId, []] as const
      const images = await events.client.images({ ids, purpose: 'thumbnail', maxPixelSize: 256 }).catch(() => [])
      return [folderId, images.map((image) => image.src).filter((src): src is string => !!src)] as const
    })).then((entries) => {
      if (alive) setFolderPreviews(Object.fromEntries(entries))
    })
    return () => { alive = false }
  }, [events.client, events.scan, events.status?.folders, foldersOpen])
  // The folder is assignable here, in the sheet it belongs to — sending the
  // owner to Settings for it was friction without a reason.
  const chooseFolder = async () => {
    if (folderBusy) return
    setFolderBusy(true)
    try {
      if (await events.client.pick()) {
        // A new folder is a new library: the selection and any open
        // creation belong to the folder that was.
        setSelectedIds(new Set())
        setMerges({})
        setSaved(null)
        position.current = null
        setCreateOpen(false)
        await events.refresh()
      }
    } catch { /* the controller surfaces read failures in its own error state */ }
    finally { setFolderBusy(false) }
  }
  const folderAction = async () => {
    if (events.status?.folders && events.status.configured) setFoldersOpen(true)
    else await chooseFolder()
  }
  const closeFolders = (changed: boolean) => {
    setFoldersOpen(false)
    if (!changed) return
    setCreateOpen(false)
    void events.refresh()
  }
  const folderAdded = () => {
    setCreateOpen(false)
    void events.refresh()
  }
  if (actionsRef) actionsRef.current = {
    rescan: async () => { await events.refresh(true) },
    chooseFolder: folderAction,
    createFromSelection: () => { if (selectedIds.size && onRegisterCreatedGallery) openCreate() },
  }
  if (!nativeGate(native)) return null
  const openEvent = (cluster: EventClusterGroup, index: number, trigger?: HTMLElement, expanded = false, direct = false, title?: string) => {
    if (!events.status?.configured || !events.status.isAvailable) return
    viewerReturnFocus.current = trigger ?? document.activeElement as HTMLElement | null
    setSelected({ cluster, index, revision: events.sourceRevision, expanded, direct, title })
  }
  const saveGroups = (next: EventMergeMap) => {
    if (!experiment) { setMerges(next); return }
    if (!lab || !editor || !events.scan) { setNotReady(true); return }
    const anchors = new Map(events.scan.clusters.map(e => [e.id,e.coverItemId]))
    editor.saveEvents(eventClusterGroups(events.scan.clusters, next)
      .filter(group => group.clusterIds.length > 1)
      .map(group => group.clusterIds.map(id => anchors.get(id)!)))
  }
  const mergeCards = (sourceId: string, targetId: string) => {
    if (!groups.some(group => group.id === sourceId)) return
    saveGroups(mergeEventClusterIds(merges, sourceId, targetId))
  }
  const unmergeCard = (group: EventClusterGroup) => {
    saveGroups(unmergeEventClusterIds(merges, group.clusterIds))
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
      await beforeCreate()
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
      if (createOutcome === 'publish' && onPublishCreatedGallery) {
        // Publishing graduates by construction — the copy just made IS the
        // graduation — so the share sheet opens against the fresh record
        // with no further extraction.
        onPublishCreatedGallery(copy.rootPath)
      }
    } catch (error) {
      // The reason matters — a swallowed "could not be created" leaves the
      // owner with no recourse and us with nothing to fix. The message is
      // the honest one wherever the failure carries one.
      console.error('[camera-roll] creation failed', error)
      const reason = error instanceof Error && error.message ? error.message : null
      setCreateError(reason ? `The gallery could not be created — ${reason}` : 'The gallery could not be created.')
    } finally {
      setCreateBusy(false)
    }
  }
  return <section ref={rollRoot} class="camera-roll-mode" data-camera-roll-mode aria-labelledby="camera-roll-title">
    <h2 id="camera-roll-title" class={lab ? 'visually-hidden' : 'lib-section-title camera-roll-section-title'}>Camera Roll{events.scan ? <span class="lib-section-count"> ({groups.length})</span> : null}</h2>
    <ScanProgress busy={events.busy} progress={events.progress} />
    {notReady ? <div class="roll-feedback" role="status">Camera Roll is still opening. Group those events again in a moment.</div> : null}
    <GalleryMarks.Provider value={{ ids: selectedIds, toggle: toggleMark }}>
    {!events.status ? <p class="m-note" role="status">Reading Camera Roll…</p>
      : !events.status.configured ? <div class="lib-empty">
        <p class="m-note">No Camera Roll folder</p>
        <button type="button" class="admin-button admin-button--solid" disabled={folderBusy} onClick={() => { void chooseFolder() }}>Choose folder</button>
      </div>
      : !events.status.isAvailable ? <div class="lib-empty">
        {events.status.folders?.length && events.status.folders.every((folder) => !folder.selected) ? <>
          <p class="m-note">No folders are switched on</p>
          <button type="button" class="admin-button admin-button--solid" onClick={() => setFoldersOpen(true)}>Camera Roll folders</button>
        </> : events.status.folders?.length && events.status.folders.some((folder) => folder.selected) && events.status.folders.every((folder) => !folder.isAvailable || !folder.selected) ? <>
          <p class="m-note">Your Camera Roll folders are not connected</p>
          <button type="button" class="admin-button" onClick={() => { void events.refresh(true) }}>Try again</button>
        </> : <>
          <p class="m-note">Camera Roll is unavailable</p>
          <button type="button" class="admin-button" onClick={() => { void events.refresh(true) }}>Try again</button>
        </>}
      </div>
      : lab && owner && events.scan ?
        <RollStudio key={owner+':'+events.sourceRevision} owner={owner} legacyOwner={legacyOwner} client={events.client}
          clusters={events.scan.clusters} marked={chosen} dimensions={events.scan.dimensions}
          position={position} onEditor={receiveEditor} onOpen={(group, index, expanded, direct, title) => openEvent(group, index, undefined, expanded, direct, title)}
          example={example?.revision===events.sourceRevision ? example : null}
          onMark={ids => setSelectedIds(new Set(ids))}>
          <EventSection events={events} groups={groups} onOpen={openEvent} presentation={presentation} onMerge={mergeCards} onUnmerge={unmergeCard} />
        </RollStudio>
      : <EventSection events={events} groups={groups} onOpen={openEvent} presentation={presentation} onMerge={mergeCards} onUnmerge={unmergeCard} />}
    </GalleryMarks.Provider>
    {chosen.length && !validSelection && !createOpen && events.scan && !events.busy && onRegisterCreatedGallery ?
      <GalleryBasket ids={selectedIds} client={events.client} clear={() => setSelectedIds(new Set())} create={openCreate}
        review={() => {
          const group = markedGroup(groups, chosen)
          if (group) openEvent(group, 0, undefined, true, false, 'Marked photographs')
        }} /> : null}
    {validSelection && selected ? <EventCurationViewer key={selected.cluster.clusterIds.join('|')} group={selected.cluster}
      startInViewer={selected.direct} displayTitle={selected.title}
      initialIndex={selected.index} client={events.client} scanDimensions={events.scan?.dimensions ?? {}}
      stackIndex={experiment && !selected.expanded ? known?.index : undefined}
      stackEditor={lab ? editor : undefined}
      onExample={lab ? (id,lens) => setExample({id,lens,revision:events.sourceRevision}) : undefined}
      selectedIds={selectedIds} onToggleSelected={(id) => setSelectedIds((current) => toggleSelection(current, id))}
      onClearSelection={() => setSelectedIds(new Set())}
      onCreateGallery={onRegisterCreatedGallery ? openCreate : undefined} createBusy={createBusy} createError={createError}
      presentation={presentation}
      returnFocus={viewerReturnFocus.current} onClose={() => setSelected(null)}
      navigationRef={navigationRef} chromeRef={chromeRef} onChromeFocus={onChromeFocus}
      onPositionChange={onPositionChange} onAssetsMutated={() => { void events.refresh(true) }} onViewerOpenChange={onViewerOpenChange}
      readMetadata={async (_image, assetUrl) => {
        if (!assetUrl) return undefined
        const { readEmbeddedMetadata } = await import('../../packages/core/embedded-metadata')
        const { readEventAssetRange } = await import('../lib/event-clustering')
        return readEmbeddedMetadata((start, length) => readEventAssetRange(assetUrl, start, length)).catch(() => undefined)
      }} /> : null}
    {createOpen ? <EventCreationSheet
      title={createTitle} onTitleChange={setCreateTitle}
      outcome={createOutcome} onOutcomeChange={setCreateOutcome}
      busy={createBusy} error={createError}
      copyNote={copyTotal.bytes > 0
        ? `${copyTotal.complete ? 'About' : 'At least'} ${formatBytes(copyTotal.bytes)} of disk space will be used.`
        : 'Original files are copied byte-for-byte; large selections can use significant disk space.'}
      allowPublish={Boolean(onPublishCreatedGallery)}
      publishNote={copyTotal.bytes > 0
        ? `${copyTotal.complete ? 'About' : 'At least'} ${formatBytes(copyTotal.bytes)} will be copied, then uploaded to your provider.`
        : 'The photos are copied, then uploaded to your provider byte-for-byte.'}
      confirmLabel={createOutcome === 'linked' ? 'Create gallery' : 'Choose destination'}
      canConfirm={chosen.length > 0 && (createOutcome !== 'linked' || Boolean(onRegisterReferencedGallery))}
      onCancel={() => setCreateOpen(false)}
      onConfirm={() => { void confirmCreate() }} /> : null}
    {events.status?.folders ? <CameraRollFoldersSheet
      open={foldersOpen}
      status={events.status}
      client={events.client}
      onClose={closeFolders}
      onAdded={folderAdded}
      previews={folderPreviews}
      scanning={events.busy}
      scanProgress={events.progress} /> : null}
  </section>
}
