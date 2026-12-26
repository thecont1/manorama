import { useEffect, useRef, useState } from 'hono/jsx'
import { Capacitor } from '@capacitor/core'
import { ActionRow } from '../../app/components/ui/ActionRow'
import EventCurationViewer from '../../app/components/events/EventCurationViewer'
import EventCreationSheet, { type EventCreationOutcome } from '../../app/components/events/EventCreationSheet'
import {
  eventClusterGroups,
  mergeEventClusterIds,
  toggleSelection,
  unmergeEventClusterIds,
  type EventClusterGroup,
  type EventMergeMap,
  type EventPresentationOptions,
  dominantEventForSelection,
  formatEventDateSpan,
} from '../../packages/core/event-clustering'
import { eventClusteringClient, isEventClusteringAvailable, type EventClusteringClient } from '../lib/event-clustering'
import { useEventClustering } from '../lib/event-clustering-state'
import EventSection from './EventSection'
import '../styles/event-clustering.css'

export type LibraryPlace = 'library' | 'camera-roll'

/** The app's two places, named where a screen's title goes. The Library is
 *  the owner's galleries; Camera Roll turns the device's photographs into new
 *  ones. They are separate screens with separate jobs, so the choice is
 *  between their names and the current one is the title — not a switch
 *  hanging off a title that only ever said "Library". The heading role moves
 *  between two buttons that stay mounted, so focus survives the change.
 *  A shell without Camera Roll has one place, and that is simply its title. */
export function LibraryPlaces({ client, place, onPlace, cameraRollAllowed = false }: {
  cameraRollAllowed?: boolean
  client?: EventClusteringClient
  place: LibraryPlace
  onPlace: (place: LibraryPlace, trigger: HTMLElement) => void
}) {
  const [available, setAvailable] = useState(false)
  useEffect(() => {
    let live = true
    void isEventClusteringAvailable(client).then((supported) => { if (live) setAvailable(supported) })
    return () => { live = false }
  }, [client])
  if (!available) return <h1>Library</h1>
  const entry = (id: LibraryPlace, label: string, disabled = false) => {
    const current = place === id
    return <span class="native-place-title" role={current ? 'heading' : undefined} aria-level={current ? 1 : undefined}>
      <button type="button" class="native-place" aria-current={current ? 'page' : undefined} disabled={disabled}
        title={disabled ? `Explore ${label}` : undefined}
        onClick={(event) => onPlace(id, event.currentTarget as HTMLElement)}>{label}</button>
    </span>
  }
  return <nav class="native-places" aria-label="manorama">
    {entry('library', 'Library')}
    {entry('camera-roll', 'Camera Roll', !cameraRollAllowed)}
  </nav>
}

export function CameraRollFolderAction({ client }: { client?: EventClusteringClient }) {
  const [available, setAvailable] = useState(false)
  const [status, setStatus] = useState<Awaited<ReturnType<EventClusteringClient['status']>>>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    void isEventClusteringAvailable(client).then(async (supported) => {
      if (!live || !supported) return
      setAvailable(true)
      setStatus(await (client ?? eventClusteringClient()).status())
    }).catch(() => {})
    return () => { live = false }
  }, [client])
  if (!available) return null
  const photos = Capacitor.getPlatform() === 'ios'
  const choose = async () => {
    setBusy(true)
    setError(null)
    try {
      const bridge = client ?? eventClusteringClient()
      const picked = await bridge.pick()
      if (picked) setStatus(await bridge.status())
    } catch {
      setError(photos ? 'Could not connect to Photos. Check Photos access for Manorama.' : 'The Camera Roll folder could not be changed.')
    } finally { setBusy(false) }
  }
  const clear = async () => {
    setBusy(true)
    setError(null)
    try {
      const bridge = client ?? eventClusteringClient()
      await bridge.clear()
      setStatus(await bridge.status())
    } catch {
      setError(photos ? 'Could not disconnect Photos.' : 'The Camera Roll folder could not be cleared.')
    } finally { setBusy(false) }
  }
  return <>
    {photos ? <>
      {status?.configured ? <ActionRow label="Disconnect Camera Roll" onClick={() => void clear()} disabled={busy} />
        : status?.authorization === 'denied' ? <ActionRow label="Photos settings" onClick={() => void (client ?? eventClusteringClient()).settings().catch(() => setError('Could not open Photos settings.'))} />
        : <ActionRow label="Connect Camera Roll" value="Photos" onClick={() => void choose()} disabled={busy} />}
    </> : <>
    <ActionRow label="Camera Roll folder" value={status?.configured ? status.label || 'Folder set' : 'Choose folder'} onClick={() => { void choose() }} disabled={busy} />
    {status?.configured ? <ActionRow label="Clear Camera Roll folder" tone="destructive" onClick={() => { void clear() }} disabled={busy} /> : null}
    </>}
    {error ? <p class="m-note m-panel-note" role="alert">{error}</p> : null}
  </>
}

export type CameraRollCreation = {
  ids: string[]
  title: string
  outcome: EventCreationOutcome
  /** Scan-time displayed dims for the chosen ids — the parent never sees
   *  the scan itself, so the honest pixel boxes travel with the decision. */
  dimensions: Readonly<Record<string, { width: number; height: number }>>
  /** The scan the selection was made against — a linked registration
   *  validates membership against exactly this scan, no other. */
  scan: import('../../packages/core/event-clustering').RawDumpScanResult
}

export default function CameraRoll({ client, presentation, actionsRef, onReadyChange, onCreateGallery }: {
  client?: EventClusteringClient
  presentation?: EventPresentationOptions
  /** The host row's action wiring: the scan controller lives inside the
   *  mode while the row lives in the host's rail. */
  actionsRef?: { current: { rescan(): Promise<void>; chooseFolder(): Promise<void> } | null }
  onReadyChange?: (ready: boolean) => void
  /** Receives the whole creation decision — the ids in selection order,
   *  the title as typed, and what keeping the photographs means. What a
   *  linked or copied gallery is made of is the parent's business. */
  onCreateGallery?: (creation: CameraRollCreation) => Promise<void> | void
}) {
  const events = useEventClustering(client)
  const photos = Capacitor.getPlatform() === 'ios'
  const ready = !!events.status?.configured && events.status.isAvailable
  useEffect(() => {
    onReadyChange?.(ready)
    return () => onReadyChange?.(false)
  }, [ready, onReadyChange])
  if (actionsRef) actionsRef.current = {
    rescan: async () => { await events.refresh(true) },
    // The folder is re-assignable straight from the mode row — the pick
    // is the whole interaction, and a successful pick earns its scan.
    chooseFolder: async () => {
      try {
        if (await events.client.pick()) {
          // A new folder is a new library, as on desktop.
          setSelectedIds(new Set())
          setCreateOpen(false)
          await events.refresh()
        }
      } catch { /* the controller surfaces read failures in its own error state */ }
    },
  }
  const [selected, setSelected] = useState<{ cluster: EventClusterGroup; index: number; revision: number } | null>(null)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [merges, setMerges] = useState<EventMergeMap>({})
  const [createBusy, setCreateBusy] = useState(false)
  const [createError, setCreateError] = useState<string | null>(null)
  const [createOpen, setCreateOpen] = useState(false)
  const [createTitle, setCreateTitle] = useState('')
  const [createOutcome, setCreateOutcome] = useState<EventCreationOutcome>('linked')
  const viewerReturnFocus = useRef<HTMLElement | null>(null)
  const validSelection = selected && selected.revision === events.sourceRevision && events.status?.configured && events.status.isAvailable
  useEffect(() => {
    if (selected && !validSelection) setSelected(null)
  }, [validSelection])
  // Recency-first, as on desktop: the scan's ascending order is the
  // clustering's contract, not the owner's reading order.
  const groups = eventClusterGroups(events.scan?.clusters ?? [], merges).sort((a, b) => b.startDate - a.startDate)
  const openEvent = (cluster: EventClusterGroup, index: number, trigger?: HTMLElement) => {
    if (!events.status?.configured || !events.status.isAvailable) return
    viewerReturnFocus.current = trigger ?? document.activeElement as HTMLElement | null
    setSelected({ cluster, index, revision: events.sourceRevision })
  }
  const chosen = groups.flatMap((group) => group.itemIds).filter((id) => selectedIds.has(id))
  const openCreate = () => {
    const dominant = dominantEventForSelection(events.scan?.clusters ?? [], selectedIds)
    setCreateTitle((dominant ? formatEventDateSpan(dominant, presentation) : 'Camera Roll selection').slice(0, 120))
    setCreateError(null)
    setCreateOpen(true)
  }
  const create = async () => {
    if (!onCreateGallery || createBusy || !chosen.length) return
    const title = createTitle.trim().slice(0, 120)
    if (!title) return
    setCreateBusy(true)
    setCreateError(null)
    try {
      if (!events.scan) return
      const dimensions: Record<string, { width: number; height: number }> = {}
      for (const id of chosen) {
        const dims = events.scan.dimensions?.[id]
        if (dims) dimensions[id] = dims
      }
      await onCreateGallery({ ids: chosen, title, outcome: createOutcome, dimensions, scan: events.scan })
      setSelectedIds(new Set())
      setCreateOpen(false)
      setSelected(null)
    } catch (reason) {
      setCreateError(reason instanceof Error ? reason.message : 'The gallery could not be created.')
    } finally {
      setCreateBusy(false)
    }
  }
  return <section class="camera-roll-mode" data-camera-roll-mode aria-label="Camera Roll">
    {!events.status && events.error ? <div class="lib-empty">
        <p class="m-note" role="alert">{events.error}</p>
        <button type="button" class="m-btn m-btn--secondary" disabled={events.busy} onClick={() => void events.refresh(true)}>Try again</button>
      </div>
      : !events.status ? <p class="m-note" role="status">Reading Camera Roll…</p>
      : photos && !events.status.configured ? <div class="lib-empty">
        <h3>Camera Roll</h3>
        {events.status.authorization === 'restricted' ? <p>Photos access is restricted on this device.</p>
          : events.status.authorization === 'denied' ? <>
            <p>Allow Manorama to access Photos, then return here.</p>
            <button type="button" class="m-btn m-btn--secondary" onClick={() => void events.client.settings().catch(() => {})}>Photos settings</button>
            <button type="button" class="m-btn m-btn--quiet" disabled={events.busy} onClick={() => void events.pick()}>Try again</button>
          </> : <>
            <p>Group photographs from Photos into events on this device. Your originals stay in Photos.</p>
            <button type="button" class="m-btn m-btn--primary" disabled={events.busy} onClick={() => void events.pick()}>
              {events.busy ? 'Connecting…' : events.status.authorization === 'notDetermined' ? 'Allow Photos access' : 'Connect Photos'}
            </button>
            {events.error ? <p role="alert">{events.error}</p> : null}
          </>}
      </div>
      : !events.status.configured ? <div class="lib-empty">
        <h3>No Camera Roll folder</h3>
        <button type="button" class="m-btn m-btn--primary" disabled={events.busy} onClick={() => void events.pick()}>Choose folder</button>
        {events.error ? <p role="alert">{events.error}</p> : null}
      </div>
      : !events.status.isAvailable ? <div class="lib-empty">
        <h3>Camera Roll is unavailable</h3>
        <button type="button" class="m-btn m-btn--secondary" onClick={() => { void events.client.settings().catch(() => {}) }}>Photos settings</button>
        <button type="button" class="m-btn m-btn--quiet" onClick={() => { void events.refresh(true) }}>Try again</button>
      </div>
      : <EventSection events={events} groups={groups} onOpen={openEvent} presentation={presentation}
        onMerge={(sourceId, targetId) => setMerges((current) => mergeEventClusterIds(current, sourceId, targetId))}
        onUnmerge={(group) => setMerges((current) => unmergeEventClusterIds(current, group.clusterIds))} />}
    {validSelection && selected ? <EventCurationViewer key={selected.cluster.clusterIds.join('|')} group={selected.cluster}
      initialIndex={selected.index} client={events.client} scanDimensions={events.scan?.dimensions ?? {}}
      selectedIds={selectedIds} onToggleSelected={(id) => setSelectedIds((current) => toggleSelection(current, id))}
      onAssetsMutated={() => { void events.refresh(true) }}
      onClearSelection={() => setSelectedIds(new Set())}
      onCreateGallery={onCreateGallery ? openCreate : undefined} createBusy={createBusy} createError={createError}
      presentation={presentation}
      returnFocus={viewerReturnFocus.current} onClose={() => setSelected(null)} /> : null}
    {createOpen ? <EventCreationSheet
      title={createTitle} onTitleChange={setCreateTitle}
      outcome={createOutcome} onOutcomeChange={setCreateOutcome}
      busy={createBusy} error={createError}
      copyNote="Original files are copied byte-for-byte; large selections can use significant space on this device."
      confirmLabel="Create gallery"
      canConfirm={chosen.length > 0}
      onCancel={() => setCreateOpen(false)}
      onConfirm={() => { void create() }} /> : null}
  </section>
}
