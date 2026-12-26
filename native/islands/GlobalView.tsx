import type { GalleryManifest, GalleryMediaItem } from '../../app/lib/imagesource'
import { isVideoItem } from '../../app/lib/imagesource'
import { useEffect, useMemo, useRef, useState } from 'hono/jsx'
import type { NativeTier } from '../lib/billing'
import {
  offlineGalleryId,
  type GallerySelection,
  type OfflineGalleryStore,
  type OfflineGridFrame,
  type OfflineGridGallery,
  type OfflineObjectUrlProvider,
} from '../lib/offline-gallery'
import {
  GridThumbLoader,
} from '../lib/global-view'
import '../styles/global-view.css'
import { PhotoWall, wallTile } from '../../app/components/ui/PhotoWall'
import { galleryDisplayName } from '../lib/gallery-title'

type Store = Pick<OfflineGalleryStore, 'gridGallery' | 'listGridGalleries' | 'readThumbnail'>

type Props = {
  store: Store
  onlineGallery?: { selection: GallerySelection; manifest: GalleryManifest }
  downloadNote?: string
  tier: NativeTier | undefined
  /** The gallery currently open on the stage — the Free tier's whole scope. */
  current: GallerySelection | null
  /** The photograph currently on the stage, so the picker can keep the active
   * frame visibly selected while other galleries remain available to Pro. */
  active?: { selection: GallerySelection; index: number } | null
  objectUrls?: OfflineObjectUrlProvider
  onOpenFrame: (selection: GallerySelection, index: number) => void
  onClose: () => void
}

const defaultObjectUrls: OfflineObjectUrlProvider = {
  create(bytes, mimeType) {
    return URL.createObjectURL(new Blob([bytes.slice().buffer], { type: mimeType }))
  },
  revoke(url) {
    URL.revokeObjectURL(url)
  },
}

const emptyNote = (tier: NativeTier | undefined, current: GallerySelection | null): string => {
  if (tier === 'pro') return 'Nothing on this device yet. Photos from galleries you open will appear here.'
  if (!current) return 'Open a gallery first — photos from it will appear here as they become available.'
  return 'No offline copy is available for this gallery. Open it online to browse its photographs.'
}

/** One grid cell. The <img> materializes only when the cell nears the
 *  viewport — a 500-frame gallery stays a flat memory profile instead of
 *  holding every decrypted thumbnail at once. */
const FrameCell = ({
  gallery,
  frame,
  loader,
  remoteSrc,
  largerFrom,
  observe,
  active,
  onOpen,
}: {
  gallery: OfflineGridGallery
  frame: OfflineGridFrame
  loader: GridThumbLoader
  remoteSrc?: string
  largerFrom?: { thumb: string; still?: string }
  observe: ((el: Element, cb: () => void) => () => void) | null
  active: boolean
  onOpen: (selection: GallerySelection, index: number) => void
}) => {
  const [url, setUrl] = useState<string | null>(() => loader.peek(gallery.galleryId, frame) ?? null)
  const cellRef = useRef<HTMLButtonElement | null>(null)

  useEffect(() => {
    if (url !== null || !frame.entryId) return
    let cancelled = false
    const materialize = () => {
      void loader.urlFor(gallery.galleryId, frame).then((next) => {
        if (!cancelled && next) setUrl(next)
      })
    }
    const cell = cellRef.current
    if (!observe || !cell) {
      materialize()
      return () => { cancelled = true }
    }
    const unobserve = observe(cell, materialize)
    return () => {
      cancelled = true
      unobserve()
    }
  }, [])

  return (
    <button
      ref={cellRef}
      type="button"
      class={`native-global-cell ${active ? 'is-active' : ''}`}
      data-grid-frame
      data-index={frame.index}
      aria-current={active ? 'true' : undefined}
      {...wallTile(frame.width, frame.height, largerFrom?.thumb, largerFrom?.still)}
      onClick={() => onOpen({ owner: gallery.owner, slug: gallery.slug }, frame.index)}
      aria-label={`${gallery.title}, photo ${frame.index + 1} of ${gallery.frames.length}`}
    >
      {url || remoteSrc ? (
        <img
          src={url ?? remoteSrc}
          width={frame.width}
          height={frame.height}
          alt={frame.alt}
          // A remote preview is fetched as the grid reaches it; the vault's
          // own bytes are already on the device and stay eager.
          loading={url ? 'eager' : 'lazy'}
          decoding="async"
          draggable={false}
        />
      ) : null}
    </button>
  )
}

/** The vault-backed index of every frame this device holds. Opt-in, offline,
 *  and honest about what it is: a private contact sheet, never uploaded. */
/** The grid's frames for a manifest: the manifest's own order, carrying the
 *  vault entry and mime type of every photograph the cached gallery already
 *  knows. Dimensions, alt text and index always come from the manifest. */
const manifestFrames = (
  images: readonly GalleryMediaItem[],
  cached?: OfflineGridGallery,
): OfflineGridFrame[] => {
  const known = new Map((cached?.frames ?? []).map((frame) => [frame.id, frame]))
  return images.map((image, index) => {
    const saved = known.get(image.id)
    return {
      id: image.id,
      entryId: saved?.entryId ?? '',
      mimeType: saved?.mimeType ?? '',
      video: isVideoItem(image),
      width: image.width,
      height: image.height,
      alt: image.alt,
      index,
    }
  })
}

export default function GlobalView({
  store,
  onlineGallery,
  downloadNote,
  tier,
  current,
  active = null,
  objectUrls = defaultObjectUrls,
  onOpenFrame,
  onClose,
}: Props) {
  const [galleries, setGalleries] = useState<OfflineGridGallery[] | null>(null)
  const [loadError, setLoadError] = useState(false)
  // A cache fill writes metadata last, so an empty read while a gallery is
  // open is usually "in flight", not "nothing". Retry briefly before showing
  // the empty note — then say it honestly.
  const [retriesLeft, setRetriesLeft] = useState(6)
  const gridRef = useRef<HTMLElement | null>(null)
  const callbacksRef = useRef(new Map<Element, () => void>())
  const observerRef = useRef<IntersectionObserver | null>(null)
  const loader = useMemo(
    () => new GridThumbLoader({ read: (galleryId, entryId) => store.readThumbnail(galleryId, entryId), objectUrls }),
    [store, objectUrls],
  )

  useEffect(() => {
    if (galleries !== null) return
    let active = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const load = async () => {
      try {
        let found: OfflineGridGallery[]
        if (tier === 'pro') {
          found = await store.listGridGalleries()
        } else if (!current || (current.owner === '' && current.slug === '')) {
          // A Local gallery has no vault identity to read — its frames are
          // projected from the open manifest below, not the store.
          found = []
        } else {
          const grid = await store.gridGallery(await offlineGalleryId(current))
          found = grid ? [grid] : []
        }
        if (!active) return
        if (found.length === 0 && current && !onlineGallery && (current.owner !== '' || current.slug !== '') && retriesLeft > 0) {
          timer = setTimeout(() => setRetriesLeft((left) => left - 1), 700)
          return
        }
        // A Local gallery's identity is an empty owner+slug — it lives
        // beside the vault, not in it, so there is nothing to merge into.
        // Skipping the merge keeps every offline gallery the store found.
        const mergeable = onlineGallery
          && (onlineGallery.selection.owner !== '' || onlineGallery.selection.slug !== '')
        if (mergeable) {
          // A cached copy of this same gallery already knows which vault entry
          // holds each photograph's saved bytes. Merging the online manifest
          // must not throw that away: a frame rebuilt with an empty entryId
          // reads as "never downloaded", which strands every saved thumbnail
          // the moment the network drops. Match by identity, keep what is
          // known, and let only genuinely new photographs start empty.
          const cached = found.find((gallery) => gallery.owner === onlineGallery.selection.owner && gallery.slug === onlineGallery.selection.slug)
          found = found.filter((gallery) => gallery !== cached)
          found.unshift({
            galleryId: cached?.galleryId ?? await offlineGalleryId(onlineGallery.selection),
            ...onlineGallery.selection,
            title: onlineGallery.manifest.title,
            frames: manifestFrames(onlineGallery.manifest.images, cached),
          })
        } else if (onlineGallery) {
          // The open gallery is Local: it has no vault id, so project its
          // manifest under a stable non-vault key — added on top of whatever
          // the store returned rather than substituted for it, so the saved
          // galleries survive intact.
          found.unshift({
            galleryId: 'local-current',
            ...onlineGallery.selection,
            title: onlineGallery.manifest.title,
            frames: manifestFrames(onlineGallery.manifest.images),
          })
        }
        setGalleries(found)
      } catch {
        if (!active) return
        // The single-entry fallback is for a published gallery whose vault
        // read failed — never for a Local one, where it would replace the
        // whole found list with only the Local entry.
        if (onlineGallery && (onlineGallery.selection.owner !== '' || onlineGallery.selection.slug !== '')) {
          setGalleries([{ galleryId: 'online-current', ...onlineGallery.selection, title: onlineGallery.manifest.title, frames: manifestFrames(onlineGallery.manifest.images) }])
        } else setLoadError(true)
      }
    }
    void load()
    return () => {
      active = false
      if (timer) clearTimeout(timer)
    }
  }, [galleries, retriesLeft, tier, current, store, onlineGallery])

  useEffect(() => () => loader.release(), [loader])

  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined' || !gridRef.current) return
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) callbacksRef.current.get(entry.target)?.()
        }
      },
      // Materialize ahead of the fold so a fast scroll never shows a blank row.
      { root: gridRef.current, rootMargin: '320px' },
    )
    observerRef.current = observer
    for (const el of callbacksRef.current.keys()) observer.observe(el)
    return () => {
      observer.disconnect()
      observerRef.current = null
    }
  }, [galleries])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const observe = typeof IntersectionObserver === 'undefined'
    ? null
    : (el: Element, cb: () => void) => {
        callbacksRef.current.set(el, cb)
        observerRef.current?.observe(el)
        return () => {
          callbacksRef.current.delete(el)
          observerRef.current?.unobserve(el)
        }
      }

  const frameCount = galleries?.reduce((sum, gallery) => sum + gallery.frames.length, 0) ?? 0
  const currentGallery = galleries?.find((gallery) => gallery.owner === current?.owner && gallery.slug === current?.slug)
  const pickerTitle = currentGallery
    ? galleryDisplayName(currentGallery)
    : current?.slug
      ? galleryDisplayName({ slug: current.slug })
      : 'Your gallery'
  const pickerMeta = currentGallery
    ? `${currentGallery.frames.length} photos`
    : `${frameCount} photos`

  return (
    <section class="native-global-view" role="dialog" aria-modal="true" aria-label={`${pickerTitle} photographs`} data-global-view>
      <header class="native-global-header">
        <div>
          <h1>{pickerTitle}</h1>
          <p class="native-global-picker-meta">{pickerMeta}</p>
        </div>
        <div class="native-global-header-actions">
          <button type="button" class="native-global-close" onClick={onClose} aria-label="Close photo picker">
            Close
          </button>
        </div>
      </header>

      {downloadNote ? <p class="native-global-note" role="status">{downloadNote}</p> : null}
      {loadError ? (
        <p class="native-global-note" role="alert">
          The photos on this device could not be read.
        </p>
      ) : galleries === null ? (
        <p class="native-global-note">Loading your photos…</p>
      ) : galleries.length === 0 ? (
        <p class="native-global-note">{emptyNote(tier, current)}</p>
      ) : (
        <div class="native-global-scroll" ref={gridRef} data-global-scroll>
          {galleries.map((gallery) => {
            // Matched by id: a saved copy can predate a reorder, and the same
            // position online may now be another photograph.
            const online = gallery.owner === onlineGallery?.selection.owner && gallery.slug === onlineGallery?.selection.slug
              ? new Map(onlineGallery.manifest.images.map((item) => [item.id, item]))
              : undefined
            return <section class="native-global-gallery" key={gallery.galleryId}>
              <PhotoWall class="native-global-grid" role="list">
                {gallery.frames.map((frame) => {
                  const image = online?.get(frame.id)
                  const video = image ? isVideoItem(image) : false
                  const thumb = image && (isVideoItem(image) ? image.poster.src : image.variants?.[0]?.src ?? image.src)
                  return <FrameCell
                    key={frame.id}
                    gallery={gallery}
                    frame={frame}
                    loader={loader}
                    // A frame with saved bytes paints from the vault first;
                    // the remote URL is a preview for the ones with none.
                    remoteSrc={frame.entryId ? undefined : thumb}
                    // Saved thumbnails are small. While their gallery is open
                    // online the wall may paint a sharper copy over one; the
                    // vault keeps what it holds.
                    largerFrom={image && !image.media && thumb ? { thumb, still: video ? undefined : image.src } : undefined}
                    observe={observe}
                    active={active?.selection.owner === gallery.owner && active.selection.slug === gallery.slug && active.index === frame.index}
                    onOpen={onOpenFrame}
                  />
                })}
              </PhotoWall>
            </section>
          })}
        </div>
      )}
    </section>
  )
}
