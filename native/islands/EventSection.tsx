import { useEffect, useRef, useState } from 'hono/jsx'
import { beginEventDragSession } from '../../app/components/events/drag-chip'
import { GalleryMark } from '../../app/components/events/GalleryMarks'
import {
  deviceEventPresentation,
  eventClusterGroups,
  formatEventCardLabel,
  formatEventDateSpan,
  formatEventFrameCount,
  formatEventPreviewState,
  formatSelectedPhotoCount,
  type EventClusterGroup,
  type EventPresentationOptions,
} from '../../packages/core/event-clustering'
import type { EventClusteringController } from '../lib/event-clustering-state'
import type { EventClusteringClient, EventPhoto } from '../lib/event-clustering'
import '../styles/event-clustering.css'

function EventCard({ cluster, client, revision, onOpen, presentation, clubbed, onMerge, onUnmerge, lifted, dropTarget, settling, onLiftStart, onLiftEnd, onTargetEnter, onTargetLeave, mergeArmed, onMergeKey }: { cluster: EventClusterGroup; client: EventClusteringClient; revision: number; onOpen: (event: EventClusterGroup, index: number, trigger?: HTMLElement) => void; presentation: EventPresentationOptions; clubbed: boolean; onMerge: (sourceId: string, targetId: string) => void; onUnmerge: (cluster: EventClusterGroup) => void; lifted: boolean; dropTarget: boolean; settling: boolean; onLiftStart: (id: string) => void; onLiftEnd: () => void; onTargetEnter: (id: string) => void; onTargetLeave: (id: string) => void; mergeArmed: boolean; onMergeKey: (key: string) => void }) {
  const [cover, setCover] = useState<EventPhoto | null>(null)
  const ref = useRef<HTMLElement | null>(null)
  useEffect(() => {
    setCover(null)
    let alive = true
    let requested = false
    let retried = false
    const load = () => {
      if (requested) return
      requested = true
      void client.images({ ids: [cluster.coverItemId], purpose: 'thumbnail', maxPixelSize: 512 }).then(([item]) => { if (alive) setCover(item) }).catch((reason) => {
        if (!alive) return
        // Viewer navigation cancels the shared transport generation; the independent cover can retry once.
        if (!retried && reason instanceof Error && reason.message === 'Event photograph request cancelled') {
          retried = true
          requested = false
          load()
          return
        }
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
  const dpr = typeof window === 'undefined' ? 1 : Math.max(1, window.devicePixelRatio || 1)
  return <li ref={ref} data-event-card={cluster.id}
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
        {cover?.src ? <img src={cover.src} alt="" loading="lazy" width={cover.width} height={cover.height}
          style={{ maxInlineSize: `min(100%, ${cover.width / dpr}px)`, maxBlockSize: `min(100%, ${cover.height / dpr}px)`, aspectRatio: `${cover.width} / ${cover.height}` }} />
          : <span class="m-note">{formatEventPreviewState(cover?.state, presentation)}</span>}
      </span>
      <strong>{span}</strong><span class="m-note">{formatEventFrameCount(cluster, presentation)}{clubbed ? ' · clubbed' : ''}</span>
    </button>
    <GalleryMark id={cluster.coverItemId} cover />
    {clubbed ? <button type="button" class="event-card-unmerge" onClick={() => onUnmerge(cluster)}>Ungroup</button> : null}
  </li>
}

export default function EventSection({ events, groups, onOpen, presentation, onMerge, onUnmerge }: { events: EventClusteringController; groups?: EventClusterGroup[]; onOpen: (event: EventClusterGroup, index: number, trigger?: HTMLElement) => void; presentation?: EventPresentationOptions; onMerge?: (sourceId: string, targetId: string) => void; onUnmerge?: (cluster: EventClusterGroup) => void }) {
  const [accessError, setAccessError] = useState<string | null>(null)
  if (!events.status?.configured) return null
  const limited = events.status.authorization === 'limited'
  const resolved = presentation ?? deviceEventPresentation()
  const formatted = { ...resolved, messages: { ...resolved.messages, cloudOnly: resolved.messages?.cloudOnly ?? 'In iCloud' } }
  const shownGroups = groups ?? eventClusterGroups(events.scan?.clusters ?? [])
  const mergeCardsRaw = onMerge ?? (() => {})
  // The merge choreography: the lifted card ghosts in place, the card under
  // the pointer magnetizes, and the merged card settles into the grid with
  // the halo of what it absorbed. Only a card other than the lifted one is
  // ever a target.
  const [liftedId, setLiftedId] = useState<string | null>(null)
  const [targetId, setTargetId] = useState<string | null>(null)
  const [settledId, setSettledId] = useState<string | null>(null)
  const [armedMergeId, setArmedMergeId] = useState<string | null>(null)
  const mergeCards = (sourceId: string, target: string) => {
    // The merge ends the gesture: the source element unmounts in the rekey
    // before dragend can reach it, so the lift must be cleared here or the
    // merged group — which now includes the source — keeps the vacant slot.
    setLiftedId(null)
    setTargetId(null)
    setSettledId(target)
    mergeCardsRaw(sourceId, target)
  }
  const mergeKey = (cluster: EventClusterGroup) => (key: string) => {
    if (key === 'Escape') { setArmedMergeId(null); return }
    if (armedMergeId === null) setArmedMergeId(cluster.id)
    else if (armedMergeId === cluster.id) setArmedMergeId(null)
    else if (!cluster.clusterIds.includes(armedMergeId)) {
      mergeCards(armedMergeId, cluster.id)
      setArmedMergeId(null)
    }
  }
  const unmergeCard = onUnmerge ?? (() => {})
  return <section class="native-account event-section" aria-labelledby="native-events-title" data-event-section>
    <h3 class="lib-section-title" id="native-events-title">Event groups</h3>
    {limited ? <>
      <p class="m-note">{formatSelectedPhotoCount(events.status.selectedPhotoCount, formatted)}</p>
      <button type="button" class="m-btn m-btn--quiet" onClick={() => {
        setAccessError(null)
        void events.client.limitedPicker().then(() => events.refresh(true)).catch(() => setAccessError('Selected photos could not be changed.'))
      }}>Choose photos</button>
      {accessError ? <p class="m-note" role="alert">{accessError}</p> : null}
    </> : null}
    {!events.status.isAvailable ? <p class="m-note">Photos access is not available. Review the event source below.</p>
      : events.error ? <><p class="m-note" role="alert">{events.error}</p><button type="button" class="m-btn m-btn--quiet" onClick={() => { void events.refresh() }}>Try again</button></>
      : !events.scan ? <p class="m-note" role="status">Reading events…</p>
      : !events.scan.clusters.length ? <p class="m-note">No events in the selected photos.</p>
      : <><p class="m-note event-merge-hint">Drag one event onto another to club them for this session — or press M on the source, then M on the target.</p><ul class="event-grid" role="list">{shownGroups.map((cluster) => <EventCard key={cluster.clusterIds.join('|')} cluster={cluster} client={events.client} revision={events.sourceRevision} clubbed={cluster.clusterIds.length > 1} onMerge={mergeCards} onUnmerge={unmergeCard}
          lifted={liftedId !== null && cluster.clusterIds.includes(liftedId)}
          dropTarget={targetId !== null && targetId !== liftedId && cluster.id === targetId}
          settling={settledId !== null && cluster.clusterIds.includes(settledId) && cluster.clusterIds.length > 1}
          onLiftStart={(id) => { setLiftedId(id); setTargetId(null) }}
          onLiftEnd={() => { setLiftedId(null); setTargetId(null) }}
          onTargetEnter={(id) => { if (liftedId && !cluster.clusterIds.includes(liftedId)) setTargetId(id) }}
          onTargetLeave={(id) => { setTargetId((current) => current === id ? null : current) }}
          mergeArmed={armedMergeId !== null && cluster.clusterIds.includes(armedMergeId)} onMergeKey={mergeKey(cluster)} onOpen={onOpen} presentation={formatted} />)}</ul></>}
  </section>
}
