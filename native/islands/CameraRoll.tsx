import { useEffect, useRef, useState } from 'hono/jsx'
import { ActionRow } from '../../app/components/ui/ActionRow'
import EventCurationViewer from '../../app/components/events/EventCurationViewer'
import {
  eventClusterGroups,
  mergeEventClusterIds,
  toggleSelection,
  unmergeEventClusterIds,
  type EventClusterGroup,
  type EventMergeMap,
  type EventPresentationOptions,
} from '../../packages/core/event-clustering'
import { eventClusteringClient, isEventClusteringAvailable, type EventClusteringClient } from '../lib/event-clustering'
import { useEventClustering } from '../lib/event-clustering-state'
import EventSection from './EventSection'
import '../styles/event-clustering.css'

export function CameraRollPill({ client, active, onActivate }: {
  client?: EventClusteringClient
  active: boolean
  onActivate: (trigger: HTMLElement) => void
}) {
  const [available, setAvailable] = useState(false)
  useEffect(() => {
    let live = true
    void isEventClusteringAvailable(client).then((supported) => { if (live) setAvailable(supported) })
    return () => { live = false }
  }, [client])
  if (!available) return null
  return <button type="button" class="m-btn m-btn--secondary camera-roll-pill" aria-pressed={active ? 'true' : 'false'}
    onClick={(event) => onActivate(event.currentTarget as HTMLElement)}>Camera Roll</button>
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
  const choose = async () => {
    setBusy(true)
    setError(null)
    try {
      const bridge = client ?? eventClusteringClient()
      const picked = await bridge.pick()
      if (picked) setStatus(await bridge.status())
    } catch {
      setError('The Camera Roll folder could not be changed.')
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
      setError('The Camera Roll folder could not be cleared.')
    } finally { setBusy(false) }
  }
  return <>
    <ActionRow label="Camera Roll folder" value={status?.configured ? status.label || 'Folder set' : 'Choose folder'} onClick={() => { void choose() }} disabled={busy} />
    {status?.configured ? <ActionRow label="Clear Camera Roll folder" tone="destructive" onClick={() => { void clear() }} disabled={busy} /> : null}
    {error ? <p class="m-note m-panel-note" role="alert">{error}</p> : null}
  </>
}

export default function CameraRoll({ client, presentation, onClose, onOpenSettings, onCreateGallery }: {
  client?: EventClusteringClient
  presentation?: EventPresentationOptions
  onClose: () => void
  onOpenSettings: () => void
  onCreateGallery?: (ids: string[]) => Promise<void> | void
}) {
  const events = useEventClustering(client)
  const [selected, setSelected] = useState<{ cluster: EventClusterGroup; index: number; revision: number } | null>(null)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [merges, setMerges] = useState<EventMergeMap>({})
  const [createBusy, setCreateBusy] = useState(false)
  const [createError, setCreateError] = useState<string | null>(null)
  const viewerReturnFocus = useRef<HTMLElement | null>(null)
  const validSelection = selected && selected.revision === events.sourceRevision && events.status?.configured && events.status.isAvailable
  useEffect(() => {
    if (selected && !validSelection) setSelected(null)
  }, [validSelection])
  const groups = eventClusterGroups(events.scan?.clusters ?? [], merges)
  const openEvent = (cluster: EventClusterGroup, index: number, trigger?: HTMLElement) => {
    if (!events.status?.configured || !events.status.isAvailable) return
    viewerReturnFocus.current = trigger ?? document.activeElement as HTMLElement | null
    setSelected({ cluster, index, revision: events.sourceRevision })
  }
  const create = async () => {
    if (!onCreateGallery || createBusy || !selectedIds.size) return
    setCreateBusy(true)
    setCreateError(null)
    try {
      await onCreateGallery(groups.flatMap((group) => group.itemIds).filter((id) => selectedIds.has(id)))
      setSelectedIds(new Set())
      setSelected(null)
    } catch {
      setCreateError('The gallery could not be created.')
    } finally {
      setCreateBusy(false)
    }
  }
  return <section class="camera-roll-mode" data-camera-roll-mode aria-labelledby="camera-roll-title">
    <header class="camera-roll-heading">
      <button type="button" class="m-btn m-btn--quiet" onClick={onClose} aria-label="Back to galleries">‹ Galleries</button>
      <h2 id="camera-roll-title">Camera Roll</h2>
    </header>
    {!events.status ? <p class="m-note" role="status">Reading Camera Roll…</p>
      : !events.status.configured ? <div class="lib-empty">
        <h3>No Camera Roll folder</h3>
        <button type="button" class="m-btn m-btn--primary" onClick={onOpenSettings}>Choose folder</button>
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
      clusters={events.scan?.clusters.filter((cluster) => selected.cluster.clusterIds.includes(cluster.id)) ?? [selected.cluster]}
      initialIndex={selected.index} client={events.client} scanDimensions={events.scan?.dimensions ?? {}}
      selectedIds={selectedIds} onToggleSelected={(id) => setSelectedIds((current) => toggleSelection(current, id))}
      onClearSelection={() => setSelectedIds(new Set())}
      onCreateGallery={onCreateGallery ? () => { void create() } : undefined} createBusy={createBusy} createError={createError}
      presentation={presentation}
      returnFocus={viewerReturnFocus.current} onClose={() => setSelected(null)} /> : null}
  </section>
}
