import { useEffect, useMemo, useRef, useState } from 'hono/jsx'
import GalleryShell from '../GalleryShell'
import Viewer, { type ViewerChromeControl, type ViewerChromeHandle } from '../../islands/Viewer'
import { pushOverlay } from '../../lib/overlay-stack'
import { defaultGallerySettings } from '../../../packages/core/gallery-settings'
import {
  formatEventDateSpan,
  type EventAssetDimensions,
  type EventAssetImage,
  type EventAssetRequest,
  type EventCluster,
  type EventClusterGroup,
  type EventPresentationOptions,
} from '../../../packages/core/event-clustering'
import type { GalleryImage, GalleryMediaItem } from '../../../packages/core/imagesource'

export type EventCurationPhoto = EventAssetImage & { src: string | null }

/** The small lease surface the curation viewer needs. Desktop and mobile
 *  clients both already satisfy it; the structural type keeps this island
 *  platform-free while the shells keep their own transport rules. */
export type EventCurationClient = {
  images(request: EventAssetRequest): Promise<EventCurationPhoto[]>
  reveal?(id: string): Promise<unknown>
  release?(urls: string[]): Promise<unknown>
  close(): unknown
}

const GUESSED_WIDTH = 1200
const GUESSED_HEIGHT = 800

const placeholderFor = (width: number, height: number): string =>
  `data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 ${width} ${height}'%3E%3Crect width='100%25' height='100%25' fill='%23111212'/%3E%3C/svg%3E`

const dimensionsFor = (
  id: string,
  photos: Readonly<Record<string, EventCurationPhoto>>,
  scanDimensions: Readonly<Record<string, EventAssetDimensions>>,
): EventAssetDimensions => {
  const photo = photos[id]
  if (photo?.width && photo.width > 0 && photo.height > 0) return { width: photo.width, height: photo.height }
  const known = scanDimensions[id]
  if (known) return known
  return { width: GUESSED_WIDTH, height: GUESSED_HEIGHT }
}

export const eventCurationImages = (
  group: EventClusterGroup,
  photos: Readonly<Record<string, EventCurationPhoto>>,
  scanDimensions: Readonly<Record<string, EventAssetDimensions>>,
): GalleryMediaItem[] =>
  group.itemIds.map((id, index) => {
    const dims = dimensionsFor(id, photos, scanDimensions)
    const src = photos[id]?.state === 'ready' ? photos[id].src : null
    const image: GalleryImage = {
      id,
      filename: id.split('/').pop() || `Photo ${index + 1}`,
      src: src || placeholderFor(dims.width, dims.height),
      placeholder: placeholderFor(dims.width, dims.height),
      width: dims.width,
      height: dims.height,
      alt: `Photograph ${index + 1}`,
      c2pa: true,
      fidelity: src ? 'original' : 'unknown',
    }
    return image
  })

function PickerPhoto({ id, active, selected, client, scanDimensions, onOpen, onToggle }: {
  id: string
  active: boolean
  selected: boolean
  client: EventCurationClient
  scanDimensions: Readonly<Record<string, EventAssetDimensions>>
  onOpen: () => void
  onToggle: () => void
}) {
  const [photo, setPhoto] = useState<EventCurationPhoto | null>(null)
  const ref = useRef<HTMLSpanElement | null>(null)
  useEffect(() => {
    let alive = true
    let requested = false
    const load = () => {
      if (requested) return
      requested = true
      void client.images({ ids: [id], purpose: 'thumbnail', maxPixelSize: 512 })
        .then(([item]) => { if (alive) setPhoto(item) })
        .catch(() => {})
    }
    const observer = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) { load(); observer?.disconnect() }
    }, { rootMargin: '240px' })
    if (observer && ref.current) observer.observe(ref.current)
    else load()
    return () => { alive = false; observer?.disconnect() }
  }, [id, client])
  const dims = photo && photo.width > 0 && photo.height > 0
    ? { width: photo.width, height: photo.height }
    : scanDimensions[id] ?? { width: GUESSED_WIDTH, height: GUESSED_HEIGHT }
  const dpr = typeof window === 'undefined' ? 1 : Math.max(1, window.devicePixelRatio || 1)
  return <span ref={ref} class={`viewer-filmstrip-item event-curation-cell${active ? ' is-active' : ''}${selected ? ' is-selected' : ''}`}
    style={{ aspectRatio: `${dims.width} / ${dims.height}` }}>
    <button type="button" class="event-curation-open" aria-label={active ? 'Current photograph' : 'Inspect photograph'}
      aria-current={active ? 'true' : 'false'} onClick={onOpen}>
      {photo?.src ? <img src={photo.src} alt="" loading="lazy" width={photo.width} height={photo.height}
        class={photo.src ? 'is-loaded' : ''}
        style={{ maxInlineSize: `min(100%, ${photo.width / dpr}px)`, maxBlockSize: `min(100%, ${photo.height / dpr}px)` }} />
        : <span class="event-curation-placeholder" aria-hidden="true" />}
    </button>
    <button type="button" class="event-curation-toggle" aria-pressed={selected ? 'true' : 'false'}
      aria-label={selected ? 'Unmark photograph' : 'Mark photograph'}
      onClick={(event) => { event.stopPropagation(); onToggle() }}>{selected ? '✓' : '+'}</button>
  </span>
}

export default function EventCurationViewer({ group, clusters, initialIndex, client, scanDimensions, selectedIds, onToggleSelected, onClearSelection, onCreateGallery, createBusy, createError, presentation, onClose, returnFocus, navigationRef, chromeRef, onChromeFocus, onPositionChange, onViewerOpenChange, readMetadata }: {
  group: EventClusterGroup
  /** Constituent scan clusters inside this group, chronological. */
  clusters: EventCluster[]
  initialIndex: number
  client: EventCurationClient
  scanDimensions: Readonly<Record<string, EventAssetDimensions>>
  selectedIds: ReadonlySet<string>
  onToggleSelected: (id: string) => void
  onClearSelection: () => void
  onCreateGallery?: () => void
  createBusy?: boolean
  createError?: string | null
  presentation?: EventPresentationOptions
  onClose: () => void
  returnFocus?: HTMLElement | null
  navigationRef?: { current: { goTo(index: number): void } | null }
  chromeRef?: { current: ViewerChromeHandle | null }
  onChromeFocus?: (control: ViewerChromeControl) => void
  onPositionChange?: (position: { index: number; total: number }) => void
  onViewerOpenChange?: (open: boolean, close?: () => void) => void
  readMetadata?: (image: GalleryImage, assetUrl?: string) => Promise<import('../../lib/imagesource').ExifData | undefined>
}) {
  const [photos, setPhotos] = useState<Record<string, EventCurationPhoto>>({})
  const photosRef = useRef<Record<string, EventCurationPhoto>>({})
  const [current, setCurrent] = useState(initialIndex)
  const [picker, setPicker] = useState(false)
  const [busy, setBusy] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const hostRef = useRef<HTMLDivElement | null>(null)
  const pickerRef = useRef<HTMLElement | null>(null)
  const activation = useRef<{ release(): void } | null>(null)
  const pickerActivation = useRef<{ release(): void } | null>(null)
  const finished = useRef(false)
  const live = useRef(true)
  const generation = useRef(0)
  const currentRef = useRef(initialIndex)
  const localNavigation = useRef<{ goTo(index: number): void } | null>(null)
  const navigation = navigationRef ?? localNavigation
  const onCloseRef = useRef(onClose)
  const onViewerOpenChangeRef = useRef(onViewerOpenChange)
  onCloseRef.current = onClose
  onViewerOpenChangeRef.current = onViewerOpenChange

  const settings = useMemo(() => ({
    ...defaultGallerySettings({ slug: group.id, title: formatEventDateSpan(group, presentation), caption: '', date: '', images: [] }),
    defaultMode: 'single' as const,
  }), [group.id, group.startDate, group.endDate])
  const images = useMemo(() => eventCurationImages(group, photos, scanDimensions), [group, photos, scanDimensions])
  const indexById = useMemo(() => new Map(group.itemIds.map((id, index) => [id, index])), [group])
  const currentId = group.itemIds[current] ?? group.itemIds[0]
  const currentPhoto = currentId ? photos[currentId] : undefined
  const currentSelected = currentId ? selectedIds.has(currentId) : false

  const closePicker = () => { pickerActivation.current?.release(); setPicker(false) }
  const closeViewer = () => {
    pickerActivation.current?.release()
    activation.current?.release()
    onCloseRef.current()
  }

  const releasePhotos = (items: EventCurationPhoto[]) => {
    const urls = items.flatMap((item) => item.url ? [item.url] : [])
    if (urls.length && client.release) void client.release(urls).catch(() => {})
  }

  const requestWindow = async (index: number) => {
    if (!group.itemIds.length) return
    const token = ++generation.current
    const start = Math.max(0, index - 1)
    const ids = group.itemIds.slice(start, Math.min(group.itemIds.length, index + 2))
    const missing = ids.filter((id) => photosRef.current[id]?.state !== 'ready')
    if (!missing.length) return
    setBusy(true)
    setActionError(null)
    try {
      const items = await client.images({ ids: missing, purpose: 'viewer' })
      if (!live.current || generation.current !== token) {
        releasePhotos(items)
        return
      }
      const merged = { ...photosRef.current }
      for (const item of items) merged[item.id] = item
      // Viewer originals are the expensive lease. Keep a small moving window;
      // thumbnails have their own transport and are not part of this map.
      const keep = new Set(group.itemIds.slice(Math.max(0, index - 4), Math.min(group.itemIds.length, index + 5)))
      const dropped: EventCurationPhoto[] = []
      for (const [id, item] of Object.entries(merged)) {
        if (!keep.has(id)) {
          dropped.push(item)
          delete merged[id]
        }
      }
      photosRef.current = merged
      releasePhotos(dropped)
      setPhotos(merged)
    } catch {
      if (live.current && generation.current === token) {
        const failed = { ...photosRef.current }
        for (const id of missing) failed[id] = { id, url: null, src: null, width: 0, height: 0, state: 'failed' }
        photosRef.current = failed
        setPhotos(failed)
      }
    } finally {
      if (live.current && generation.current === token) setBusy(false)
    }
  }

  useEffect(() => {
    const host = hostRef.current
    if (!host?.isConnected || activation.current || finished.current) return
    live.current = true
    const releaseOverlay = pushOverlay({ host, onEscape: closeViewer, returnFocus })
    onViewerOpenChangeRef.current?.(true, closeViewer)
    host.focus()
    const observer = new MutationObserver(() => { if (!host.isConnected) activation.current?.release() })
    observer.observe(document.body, { childList: true, subtree: true })
    activation.current = { release() {
      activation.current = null
      finished.current = true
      observer.disconnect()
      live.current = false
      generation.current++
      onViewerOpenChangeRef.current?.(false)
      void client.close()
      releaseOverlay()
    } }
    void requestWindow(currentRef.current)
  })

  useEffect(() => {
    const host = pickerRef.current
    if (picker && host?.isConnected && !pickerActivation.current) {
      const releaseOverlay = pushOverlay({ host, onEscape: closePicker })
      host.querySelector<HTMLButtonElement>('button')?.focus()
      const observer = new MutationObserver(() => { if (!host.isConnected) pickerActivation.current?.release() })
      observer.observe(document.body, { childList: true, subtree: true })
      pickerActivation.current = { release() {
        pickerActivation.current = null
        observer.disconnect()
        releaseOverlay()
      } }
    } else if (!picker) pickerActivation.current?.release()
  })

  const move = (index: number) => {
    if (index < 0 || index >= group.itemIds.length || index === currentRef.current) return
    currentRef.current = index
    setCurrent(index)
    void requestWindow(index)
  }

  const reveal = async () => {
    if (!currentId || !client.reveal) return
    setActionError(null)
    try { await client.reveal(currentId) }
    catch { if (live.current) setActionError('This photograph could not be revealed.') }
  }

  return <div ref={hostRef} class="event-curation" role="dialog" aria-modal="true" aria-label="Camera Roll curation" tabIndex={-1}>
    <div>
      <GalleryShell settings={settings} mediaCount={{ stills: group.itemIds.length, videos: 0 }} entered landmark={false}>
        <Viewer slug={group.id} galleryTitle={settings.title} images={images} settings={settings}
          allowFullscreen={false} onReturnToGalleries={closeViewer} initialIndex={initialIndex}
          navigationRef={navigation} chromeRef={chromeRef} onChromeFocus={onChromeFocus}
          onOpenGlobalView={() => setPicker(true)} nativePickerOpen={picker}
          readMetadata={readMetadata ? (image) => readMetadata(image, photosRef.current[image.id]?.url ?? undefined) : undefined}
          onPositionChange={(position: { imageId: string; index: number }) => {
            move(position.index)
            onPositionChange?.({ index: position.index, total: group.itemIds.length })
          }} />
        {currentPhoto?.state !== 'ready' ? <section class="event-curation-status" aria-label="Photograph availability" data-event-placeholder>
          <p role="status">{busy ? 'Opening photograph…' : currentPhoto?.state === 'cloudOnly' ? 'Not downloaded' : currentPhoto?.state === 'missing' ? 'Photo unavailable' : currentPhoto?.state === 'failed' ? 'Couldn’t open this photograph' : 'Opening photograph…'}</p>
          <div class="event-curation-status-actions">
            {!busy && currentPhoto?.state === 'failed' ? <button type="button" class="admin-button" onClick={() => { void requestWindow(current) }}>Try again</button> : null}
            {!busy && client.reveal && (currentPhoto?.state === 'cloudOnly' || currentPhoto?.state === 'missing') ? <button type="button" class="admin-button admin-button--solid" onClick={() => { void reveal() }}>Reveal in folder</button> : null}
          </div>
          {actionError ? <p role="alert">{actionError}</p> : null}
        </section> : null}
      </GalleryShell>
    </div>

    <footer class="event-curation-actions" aria-label="Camera Roll selection" data-magnifier-ignore>
      <span class="event-curation-count">{selectedIds.size === 1 ? '1 photograph marked' : `${selectedIds.size} photographs marked`}</span>
      {currentId ? <button type="button" class="event-curation-mark" aria-pressed={currentSelected ? 'true' : 'false'}
        onClick={() => onToggleSelected(currentId)}>{currentSelected ? 'Unmark this photograph' : 'Mark this photograph'}</button> : null}
      {onCreateGallery ? <button type="button" class="event-curation-create" disabled={!selectedIds.size || createBusy}
        onClick={onCreateGallery}>{createBusy ? 'Creating…' : `Create gallery${selectedIds.size ? ` (${selectedIds.size})` : ''}`}</button> : null}
      {selectedIds.size ? <button type="button" class="event-curation-clear" disabled={createBusy} onClick={onClearSelection}>Clear</button> : null}
      {createError ? <span class="event-curation-error" role="alert">{createError}</span> : null}
    </footer>

    {picker ? <section ref={pickerRef} class="viewer-filmstrip event-curation-picker" role="dialog" aria-modal="true" aria-label="Camera Roll photo picker">
      <header class="viewer-picker-top">
        <div class="viewer-picker-title">
          <span class="viewer-picker-mode">Camera Roll picker</span>
          <p class="viewer-picker-desc">Open a photograph to inspect it. Use + to mark it for the gallery.</p>
        </div>
        <div class="viewer-picker-actions">
          <button type="button" onClick={closePicker}>Close photo picker</button>
        </div>
      </header>
      <div class="viewer-filmstrip-frame event-curation-picker-frame">
        {clusters.map((cluster) => <section class="event-curation-section" key={cluster.id} aria-label={formatEventDateSpan(cluster, presentation)}>
          <header class="event-curation-section-heading">
            <strong>{formatEventDateSpan(cluster, presentation)}</strong>
            <span>{cluster.itemIds.length === 1 ? '1 photograph' : `${cluster.itemIds.length} photographs`}</span>
          </header>
          <div class="viewer-filmstrip-track event-curation-track">
            {cluster.itemIds.map((id) => {
              const index = indexById.get(id) ?? -1
              return <PickerPhoto key={id} id={id} active={index === current} selected={selectedIds.has(id)} client={client}
                scanDimensions={scanDimensions}
                onOpen={() => {
                  closePicker()
                  if (index >= 0) {
                    navigation.current?.goTo(index)
                    move(index)
                  }
                }}
                onToggle={() => onToggleSelected(id)} />
            })}
          </div>
        </section>)}
      </div>
      <footer class="viewer-picker-header">
        <strong>Camera Roll<span class="viewer-picker-meta">{selectedIds.size === 1 ? '1 marked' : `${selectedIds.size} marked`}</span></strong>
        <div class="viewer-picker-actions">
          {onCreateGallery ? <button type="button" disabled={!selectedIds.size || createBusy} onClick={onCreateGallery}>{createBusy ? 'Creating…' : `Create gallery${selectedIds.size ? ` (${selectedIds.size})` : ''}`}</button> : null}
          {selectedIds.size ? <button type="button" disabled={createBusy} onClick={onClearSelection}>Clear</button> : null}
        </div>
      </footer>
    </section> : null}
  </div>
}
