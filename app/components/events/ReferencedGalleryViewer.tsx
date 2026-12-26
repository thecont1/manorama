import { PhotoWall } from '../ui/PhotoWall'
import { useEffect, useMemo, useRef, useState } from 'hono/jsx'
import GalleryShell from '../GalleryShell'
import Viewer, { type ViewerChromeControl, type ViewerChromeHandle } from '../../islands/Viewer'
import { pushOverlay } from '../../lib/overlay-stack'
import { defaultGallerySettings } from '../../../packages/core/gallery-settings'
import type { EventAssetDimensions } from '../../../packages/core/event-clustering'
import type { GalleryImage, GalleryMediaItem } from '../../../packages/core/imagesource'
import type { LocalGalleryRecord } from '../../../desktop/lib/catalogue'
import { visibleItemsFor } from '../../../desktop/lib/catalogue'
import { useEventAssetWindow, type EventAssetClient } from './asset-window'
import { EventAssetPickerPhoto } from './asset-picker-photo'

const GUESSED_WIDTH = 1200
const GUESSED_HEIGHT = 800

const placeholderFor = (width: number, height: number): string =>
  `data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 ${width} ${height}'%3E%3Crect width='100%25' height='100%25' fill='%23111212'/%3E%3C/svg%3E`

/**
 * The viewer a referenced gallery opens in. A referenced record owns no
 * bytes, so nothing here is a file URL: originals arrive through the same
 * lease window the curation viewer uses, thumbnails through the same lazy
 * cells, and a member the scan can no longer serve wears the lease reply's
 * own honest state — missing, cloud-only, failed — rather than vanishing
 * from the arrangement the user froze.
 *
 * Editing is deliberately absent: reorder and hide are catalogue writes
 * against a visual grid, and a lease-backed edit grid is its own piece of
 * work rather than a corner to cut. Creation order is the order until it
 * lands; the card menu simply offers no reorder entry for these records.
 */
export default function ReferencedGalleryViewer({ record, client, initialIndex, scanDimensions, onClose, returnFocus, navigationRef, chromeRef, onChromeFocus, onPositionChange, onStageGround, onViewerOpenChange, readMetadata }: {
  record: LocalGalleryRecord
  client: EventAssetClient
  initialIndex: number
  /** Live scan dims when the scan is loaded — a refinement over the dims
   *  frozen into the record at creation, never a requirement. */
  scanDimensions?: Readonly<Record<string, EventAssetDimensions>>
  onClose: () => void
  returnFocus?: HTMLElement | null
  navigationRef?: { current: { goTo(index: number): void } | null }
  chromeRef?: { current: ViewerChromeHandle | null }
  onChromeFocus?: (control: ViewerChromeControl) => void
  onStageGround?: (ground: 'light' | 'dark' | null) => void
  onPositionChange?: (position: { index: number; total: number }) => void
  onViewerOpenChange?: (open: boolean, close?: () => void) => void
  readMetadata?: (image: GalleryImage, assetUrl?: string) => Promise<import('../../lib/imagesource').ExifData | undefined>
}) {
  const items = useMemo(() => visibleItemsFor(record), [record])
  const itemIds = useMemo(() => items.map((item) => item.id), [items])
  const { photos, photoFor, busy, requestWindow, closeWindow, isLive } = useEventAssetWindow(client, itemIds)
  const [current, setCurrent] = useState(initialIndex)
  const [picker, setPicker] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const hostRef = useRef<HTMLDivElement | null>(null)
  const pickerRef = useRef<HTMLElement | null>(null)
  const activation = useRef<{ release(): void } | null>(null)
  const pickerActivation = useRef<{ release(): void } | null>(null)
  const finished = useRef(false)
  const currentRef = useRef(initialIndex)
  const localNavigation = useRef<{ goTo(index: number): void } | null>(null)
  const navigation = navigationRef ?? localNavigation
  const onCloseRef = useRef(onClose)
  const onViewerOpenChangeRef = useRef(onViewerOpenChange)
  onCloseRef.current = onClose
  onViewerOpenChangeRef.current = onViewerOpenChange

  const settings = useMemo(() => ({
    ...defaultGallerySettings({ slug: record.id, title: record.title, caption: record.caption ?? '', date: '', images: [] }),
    defaultMode: 'single' as const,
  }), [record.id, record.title, record.caption])
  const images = useMemo((): GalleryMediaItem[] => items.map((item, index) => {
    const photo = photos[item.id]
    const dims = photo && photo.width > 0 && photo.height > 0
      ? { width: photo.width, height: photo.height }
      : scanDimensions?.[item.id]
        ?? (item.width && item.height ? { width: item.width, height: item.height } : { width: GUESSED_WIDTH, height: GUESSED_HEIGHT })
    const src = photo?.state === 'ready' ? photo.src : null
    return {
      id: item.id,
      filename: item.name,
      src: src || placeholderFor(dims.width, dims.height),
      placeholder: placeholderFor(dims.width, dims.height),
      width: dims.width,
      height: dims.height,
      alt: item.name || `Photograph ${index + 1}`,
      c2pa: true,
      fidelity: src ? 'original' : 'unknown',
    }
  }), [items, photos, scanDimensions])
  const indexById = useMemo(() => new Map(itemIds.map((id, index) => [id, index])), [itemIds])
  const currentId = itemIds[current] ?? itemIds[0]
  const currentPhoto = currentId ? photos[currentId] : undefined

  const closePicker = () => { pickerActivation.current?.release(); setPicker(false) }
  const closeViewer = () => {
    pickerActivation.current?.release()
    activation.current?.release()
    onCloseRef.current()
  }

  useEffect(() => {
    const host = hostRef.current
    if (!host?.isConnected || activation.current || finished.current) return
    const releaseOverlay = pushOverlay({ host, onEscape: closeViewer, returnFocus })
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
    if (index < 0 || index >= itemIds.length || index === currentRef.current) return
    currentRef.current = index
    setCurrent(index)
    void requestWindow(index)
  }

  const reveal = async () => {
    if (!currentId || !client.reveal) return
    setActionError(null)
    try { await client.reveal(currentId) }
    catch { if (isLive()) setActionError('This photograph could not be revealed.') }
  }

  return <div ref={hostRef} class="event-curation" role="dialog" aria-modal="true" aria-label={record.title} tabIndex={-1}>
    <div>
      <GalleryShell settings={settings} mediaCount={{ stills: itemIds.length, videos: 0 }} entered landmark={false}>
        <Viewer slug={record.id} galleryTitle={settings.title} images={images} settings={settings}
          allowFullscreen={false} onReturnToGalleries={closeViewer} initialIndex={initialIndex}
          navigationRef={navigation} chromeRef={chromeRef} onChromeFocus={onChromeFocus} onStageGround={onStageGround}
          onOpenGlobalView={() => setPicker(true)} nativePickerOpen={picker}
          readMetadata={readMetadata ? (image) => readMetadata(image, photoFor(image.id)?.url ?? undefined) : undefined}
          onPositionChange={(position: { imageId: string; index: number }) => {
            move(position.index)
            onPositionChange?.({ index: position.index, total: itemIds.length })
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
    </div>

    {picker ? <section ref={pickerRef} class="viewer-filmstrip event-curation-picker" role="dialog" aria-modal="true" aria-label={`${record.title} photo picker`}>
      <header class="viewer-picker-top">
        <div class="viewer-picker-title">
          <span class="viewer-picker-mode">{record.title}</span>
          <p class="viewer-picker-desc">Open a photograph to inspect it.</p>
        </div>
        <div class="viewer-picker-actions">
          <button type="button" onClick={closePicker}>Close photo picker</button>
        </div>
      </header>
      <div class="viewer-filmstrip-frame event-curation-picker-frame">
        <PhotoWall class="viewer-filmstrip-track">
          {itemIds.map((id) => {
            const index = indexById.get(id) ?? -1
            return <EventAssetPickerPhoto key={id} id={id} active={index === current} client={client}
              scanDimensions={scanDimensions ?? {}}
              onOpen={() => {
                closePicker()
                if (index >= 0) {
                  navigation.current?.goTo(index)
                  move(index)
                }
              }} />
          })}
        </PhotoWall>
      </div>
    </section> : null}
  </div>
}
