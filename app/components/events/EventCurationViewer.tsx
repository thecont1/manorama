import { useEffect, useMemo, useRef, useState } from 'hono/jsx'
import GalleryShell from '../GalleryShell'
import Viewer, { type ViewerChromeControl, type ViewerChromeHandle } from '../../islands/Viewer'
import { pushOverlay } from '../../lib/overlay-stack'
import { defaultGallerySettings } from '../../../packages/core/gallery-settings'
import { formatMediaCount } from '../../../packages/core/imagesource'
import {
  formatEventDateSpan,
  type EventAssetDimensions,
  type EventClusterGroup,
  type EventPresentationOptions,
} from '../../../packages/core/event-clustering'
import type { GalleryImage, GalleryMediaItem } from '../../../packages/core/imagesource'
import { BROWSE_HINT, loadPickerItemH, PickerSizer, savePickerItemH } from '../viewer/PickerEditor'
import { useEventAssetWindow, type EventAssetClient, type EventAssetPhoto } from './asset-window'
import { PhotoWall } from '../ui/PhotoWall'
import { PhotoChoices, type Explore } from './PhotoChoices'
import { EventAssetPickerPhoto } from './asset-picker-photo'
import { leadFrame, wallStacks, type StackIndex } from './roll-stacks'
import { StackNotice, stackChoices, useStackGesture, type StackEditor } from './StackControls'

export type EventCurationPhoto = EventAssetPhoto

/** The small lease surface the curation viewer needs. Desktop and mobile
 *  clients both already satisfy it; the structural type keeps this island
 *  platform-free while the shells keep their own transport rules. */
export type EventCurationClient = EventAssetClient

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

// Event and stack covers open the picker. Individual frames on a wall
// already have a browsing context: enter the real viewer at that frame.
export default function EventCurationViewer({ startInViewer, displayTitle, onExample, stackIndex, stackEditor, group, initialIndex, client, scanDimensions, selectedIds, onToggleSelected, onClearSelection, onCreateGallery, createBusy, createError, presentation, onClose, returnFocus, navigationRef, chromeRef, onChromeFocus, onPositionChange, onViewerOpenChange, readMetadata, onAssetsMutated }: {
  startInViewer?: boolean
  displayTitle?: string
  stackEditor?: StackEditor
  stackIndex?: StackIndex
  onExample?: Explore
  group: EventClusterGroup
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
  /** The camera roll's one write — a clockwise quarter-turn of the
   *  original. Absent where the shell cannot answer it. */
  onAssetsMutated?: () => void
}) {
  const { photos, photoFor, busy, requestWindow, invalidate, closeWindow, isLive } = useEventAssetWindow(client, group.itemIds)
  // A one-photograph event has no matrix worth the name — one cell is not a
  // picker, it is a detour. The card drills straight into the strip, and
  // every step that would return to the matrix leaves the event instead.
  const singleton = group.itemIds.length === 1
  const [view, setView] = useState<'matrix' | 'strip'>(singleton || startInViewer ? 'strip' : 'matrix')
  const visitedPicker = useRef(!startInViewer)
  const [current, setCurrent] = useState(initialIndex)
  const [expanded, setExpanded] = useState(false)
  const gesture = useStackGesture(stackEditor, group, expanded || !stackIndex)
  const groups = useMemo(() => wallStacks(group.itemIds, stackIndex), [group.itemIds, stackIndex])
  const cellsForWall = useMemo(() => {
    const positions = new Map(group.itemIds.map((id, i) => [id, i]))
    const visible = expanded ? group.itemIds.map(id => [id]) : groups
    return visible.map(frames => {
      const id = leadFrame(frames, stackIndex)
      return { id, index: positions.get(id)!, frames }
    })
  }, [group.itemIds, groups, expanded, stackIndex])
  const [pickerItemH, setPickerItemHState] = useState(loadPickerItemH)
  const setPickerItemH = (height: number) => { savePickerItemH(height); setPickerItemHState(height) }
  const [actionError, setActionError] = useState<string | null>(null)
  const hostRef = useRef<HTMLDivElement | null>(null)
  const matrixFrameRef = useRef<HTMLDivElement | null>(null)
  const activation = useRef<{ release(): void } | null>(null)
  const finished = useRef(false)
  const currentRef = useRef(initialIndex)
  const viewRef = useRef<'matrix' | 'strip'>('matrix')
  viewRef.current = view
  const localNavigation = useRef<{ goTo(index: number): void } | null>(null)
  const navigation = navigationRef ?? localNavigation
  const onCloseRef = useRef(onClose)
  const onViewerOpenChangeRef = useRef(onViewerOpenChange)
  onCloseRef.current = onClose
  onViewerOpenChangeRef.current = onViewerOpenChange

  const title = useMemo(() => displayTitle ?? formatEventDateSpan(group, presentation), [displayTitle, group, presentation])
  const settings = useMemo(() => ({
    ...defaultGallerySettings({ slug: group.id, title, caption: '', date: '', images: [] }),
    // The clicked original, not a neighbour under the strip midpoint,
    // must own Mark and Reveal even when only its placeholder is ready.
    defaultMode: 'single' as const,
  }), [group.id, title])
  const images = useMemo(() => eventCurationImages(group, photos, scanDimensions), [group, photos, scanDimensions])
  const currentId = group.itemIds[current] ?? group.itemIds[0]
  const currentPhoto = currentId ? photos[currentId] : undefined
  const currentSelected = currentId ? selectedIds.has(currentId) : false

  const closeViewer = () => {
    activation.current?.release()
    onCloseRef.current()
  }
  const openMatrix = () => { visitedPicker.current = true; setView('matrix') }
  // The strip's way back: the matrix when there is one, the Library when
  // the event never had one.
  const leaveStrip = () => { if (singleton || !visitedPicker.current) closeViewer(); else openMatrix() }

  // Escape follows the same hierarchy as the chrome pills: in the strip it
  // steps back to the matrix; in the matrix it leaves the event. The overlay
  // is pushed once at mount, so the handler reads the live view through a ref.
  useEffect(() => {
    const host = hostRef.current
    if (!host?.isConnected || activation.current || finished.current) return
    const releaseOverlay = pushOverlay({
      host,
      onEscape: () => { if (viewRef.current === 'strip') leaveStrip(); else closeViewer() },
      returnFocus,
    })
    onViewerOpenChangeRef.current?.(true, closeViewer)
    host.focus()
    const observer = new MutationObserver(() => { if (!host.isConnected) activation.current?.release() })
    observer.observe(document.body, { childList: true, subtree: true })
    activation.current = { release() {
      activation.current = null
      finished.current = true
      observer.disconnect()
      closeWindow()
      onViewerOpenChangeRef.current?.(false)
      releaseOverlay()
    } }
  })

  // The lease window hydrates on the first drill-in and stays warm for the
  // rest of the session — re-entering the strip at a held photograph must be
  // instant, and the ±4 window is the bounded cost either way. Matrix cells
  // ride their own thumbnail transport and never touch this map.
  useEffect(() => {
    if (view === 'strip') void requestWindow(currentRef.current)
  }, [view])

  // Returning to the matrix restores context: the active cell scrolls back
  // into view and focus lands on it, so the drill-out reads as a return to
  // where the matrix was left rather than a fresh screen.
  useEffect(() => {
    if (view !== 'matrix') return
    const frame = matrixFrameRef.current
    const active = frame?.querySelector<HTMLElement>('[aria-current="true"]') ?? frame?.querySelector<HTMLElement>('.event-curation-open')
    active?.scrollIntoView({ block: 'center', inline: 'nearest' })
    if (!hostRef.current?.contains(document.activeElement) || document.activeElement === hostRef.current) active?.focus()
  }, [view])

  const move = (index: number) => {
    if (index < 0 || index >= group.itemIds.length || index === currentRef.current) return
    currentRef.current = index
    setCurrent(index)
    if (viewRef.current === 'strip') void requestWindow(index)
  }

  // The matrix steps its cursor by keyboard exactly like the production
  // picker: Left and Right move through the filmstrip order with
  // wraparound, Home and End jump to the edges, and focus with the scroll
  // follows the cursor — the cell under it drills in with Enter or Space
  // through its own native button activation. The listener lives on the
  // host so it catches keys wherever focus sits inside the dialog, and the
  // strip is never disturbed: its own arrows belong to the embedded viewer.
  const stepMatrix = (key: string) => {
    const frame = matrixFrameRef.current
    const cells = frame ? [...frame.querySelectorAll<HTMLElement>('.event-curation-open')] : []
    if (!cells.length) return
    const at = Math.max(0, cells.findIndex((el) => el.getAttribute('aria-current') === 'true'))
    const next = key === 'Home' ? 0 : key === 'End' ? cells.length - 1 : (at + (key === 'ArrowRight' ? 1 : -1) + cells.length) % cells.length
    move(cellsForWall[next].index)
    cells[next]?.focus()
    cells[next]?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }
  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    const onKey = (event: KeyboardEvent) => {
      if (viewRef.current !== 'matrix') return
      if (event.repeat || event.metaKey || event.ctrlKey || event.altKey) return
      if (event.defaultPrevented) return
      const target = event.target as HTMLElement | null
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight' || event.key === 'Home' || event.key === 'End') {
        event.preventDefault()
        stepMatrix(event.key)
      }
    }
    host.addEventListener('keydown', onKey)
    return () => host.removeEventListener('keydown', onKey)
  })

  const openStrip = (index: number) => {
    if (index >= 0) {
      currentRef.current = index
      setCurrent(index)
    }
    setView('strip')
  }

  // The rotation tick remounts a cell after its original turns: the lease
  // cache key carries the file's modified time, so fresh pixels answer the
  // remount immediately with their corrected dimensions.
  const [rotationTick, setRotationTick] = useState<Record<string, number>>({})
  const [rotateBusy, setRotateBusy] = useState<string | null>(null)
  const clientRotate = (client as { rotate?: (id: string) => Promise<void> }).rotate
  const rotate = (id: string) => {
    if (!clientRotate || rotateBusy) return
    setRotateBusy(id)
    setActionError(null)
    void clientRotate(id).then(() => {
      setRotationTick((current) => ({ ...current, [id]: (current[id] ?? 0) + 1 }))
      // The index must never disagree with the folder it describes — the
      // rotation changed both the orientation and the display dimensions.
      onAssetsMutated?.()
    }).catch((reason) => {
      if (isLive()) setActionError(reason instanceof Error && reason.message ? reason.message : 'This photograph could not be rotated.')
    }).finally(() => setRotateBusy(null))
  }

  const reveal = async () => {
    if (!currentId || !client.reveal) return
    setActionError(null)
    try { await client.reveal(currentId) }
    catch { if (isLive()) setActionError('This photograph could not be revealed.') }
  }

  return <div ref={hostRef} class="event-curation" role="dialog" aria-modal="true" aria-label={`${title} — Camera Roll`} tabIndex={-1}>
    <StackNotice editor={stackEditor} />
    {view === 'strip' ? <div>
      <GalleryShell settings={settings} mediaCount={{ stills: group.itemIds.length, videos: 0 }} entered landmark={false}>
        <Viewer slug={group.id} galleryTitle={settings.title} images={images} settings={settings}
          allowFullscreen={false} onReturnToGalleries={leaveStrip} initialIndex={currentRef.current}
          navigationRef={navigation} chromeRef={chromeRef} onChromeFocus={onChromeFocus}
          onOpenGlobalView={singleton ? closeViewer : openMatrix} nativePickerOpen={false}
          readMetadata={readMetadata ? (image) => readMetadata(image, photoFor(image.id)?.url ?? undefined) : undefined}
          onPositionChange={(position: { imageId: string; index: number }) => {
            move(position.index)
            onPositionChange?.({ index: position.index, total: group.itemIds.length })
          }} />
        {currentPhoto?.state !== 'ready' ? <section class="event-curation-status" aria-label="Photograph availability" data-event-placeholder>
          <p role="status">{busy ? 'Opening photograph…' : currentPhoto?.state === 'cloudOnly' ? 'Not downloaded' : currentPhoto?.state === 'missing' ? 'Photo unavailable' : currentPhoto?.state === 'failed' ? 'Couldn’t open this photograph' : 'Opening photograph…'}</p>
          <div class="event-curation-status-actions">
            {!busy && currentPhoto?.state === 'failed' ? <button type="button" class="admin-button" onClick={() => { setActionError(null); void requestWindow(current) }}>Try again</button> : null}
            {!busy && client.reveal && (currentPhoto?.state === 'cloudOnly' || currentPhoto?.state === 'missing') ? <button type="button" class="admin-button admin-button--solid" onClick={() => { void reveal() }}>Reveal in folder</button> : null}
          </div>
          {actionError ? <p role="alert">{actionError}</p> : null}
        </section> : null}
      </GalleryShell>

      <footer class="event-curation-actions" aria-label="Camera Roll selection" data-magnifier-ignore>
        {/* Two beats, not four pills: the selection's state on the left —
            the count is information, not a button, and Clear is its quiet
            reset — the photograph's action on the right, where the one loud
            element is the goal the whole bar exists for. */}
        <div class="event-curation-bar">
        <div class="event-curation-state">
          <span class="event-curation-count">{selectedIds.size === 1 ? '1 photograph marked' : `${selectedIds.size} photographs marked`}</span>
          {selectedIds.size ? <button type="button" class="event-curation-clear" disabled={createBusy} onClick={onClearSelection}>Clear</button> : null}
        </div>
        <span class="event-curation-divider" aria-hidden="true" />
        <div class="event-curation-act">
          {currentId && onExample ? <PhotoChoices id={currentId} extra={(id) => stackChoices(stackEditor,id)} explore={(id,lens)=>{closeViewer(); onExample(id,lens)}}/> : null}
          {currentId && clientRotate ? <button type="button" class="event-curation-rotate" disabled={rotateBusy !== null}
            title="Rotate photograph clockwise"
            onClick={() => rotate(currentId)}>{rotateBusy === currentId ? 'Rotating…' : 'Rotate'}</button> : null}
          {currentId ? <button type="button" class="event-curation-mark" aria-pressed={currentSelected ? 'true' : 'false'}
            onClick={() => onToggleSelected(currentId)}>{currentSelected ? 'Unmark this photograph' : 'Mark this photograph'}</button> : null}
          {onCreateGallery ? <button type="button" class="event-curation-create" disabled={!selectedIds.size || createBusy}
            onClick={onCreateGallery}>{createBusy ? 'Creating…' : `Create gallery${selectedIds.size ? ` (${selectedIds.size})` : ''}`}</button> : null}
        </div>
        </div>
        {createError ? <span class="event-curation-error" role="alert">{createError}</span> : null}
        {actionError ? <span class="event-curation-error" role="alert">{actionError}</span> : null}
      </footer>
    </div> : null}

    {view === 'matrix' ? <section class="viewer-filmstrip event-curation-picker" style={{ '--picker-item-h': `${pickerItemH}dvh` }} aria-label={`${title} photographs`}>
      <div class="viewer-picker-top">
        <div class="viewer-picker-title">
          <strong class="viewer-picker-mode">Photo Picker</strong>
          <p class="viewer-picker-desc">{BROWSE_HINT}</p>
        </div>
      </div>
      <div ref={matrixFrameRef} class="viewer-filmstrip-frame">
        <PhotoWall class="viewer-filmstrip-track">
          {cellsForWall.map(({ id, index, frames }) => (
            <EventAssetPickerPhoto key={`${id}:${rotationTick[id] ?? 0}`} id={id} active={frames.includes(currentId)} client={client}
              frameCount={frames.length} gesture={stackEditor ? gesture : undefined} stackEditor={stackEditor}
              scanDimensions={scanDimensions} maxPixelSize={pickerItemH > 14 ? 1024 : 512}
              explore={onExample ? (photo,lens)=>{closeViewer(); onExample(photo,lens)} : undefined}
              marked={selectedIds.has(id)} onToggleMark={() => onToggleSelected(id)}
              onRotate={clientRotate ? () => rotate(id) : undefined} rotateBusy={rotateBusy === id}
              onOpen={() => openStrip(index)} />
          ))}
        </PhotoWall>
      </div>
      <footer class="viewer-picker-header">
        <strong>
          <span>{title}</span>
          <span class="viewer-picker-meta">{formatMediaCount({ stills: group.itemIds.length, videos: 0 })}</span>
        </strong>
        <div class="viewer-picker-actions">
          {groups.length < group.itemIds.length ? <button type="button" class="viewer-picker-end"
            onClick={() => setExpanded(!expanded)}>{expanded ? 'Group similar photographs' : 'Show every frame'}</button> : null}
          <PickerSizer value={pickerItemH} onChange={setPickerItemH} />
          {selectedIds.size ? <>
            <span class="viewer-picker-meta">{selectedIds.size === 1 ? '1 marked' : `${selectedIds.size} marked`}</span>
            {onCreateGallery ? <button type="button" class="viewer-picker-create" disabled={createBusy}
              onClick={onCreateGallery}>{createBusy ? 'Creating…' : 'Create gallery'}</button> : null}
          </> : <span class="event-picker-hint">Bookmark photographs for a Local gallery</span>}
          <button type="button" class="viewer-picker-end" onClick={closeViewer}>Close</button>
        </div>
      </footer>
    </section> : null}
  </div>
}
