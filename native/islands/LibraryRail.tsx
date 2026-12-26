import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'hono/jsx'
import { cacheFillRegistry } from '../lib/cache-fill'
import {
  gridPreviewSrcFor,
  mimeTypeForItem,
  railCoverIdentityFor,
  railPreviewSrcFor,
  type LibraryMediaCell,
  type LibraryMediaLease,
  type LibraryMediaLoader,
} from '../lib/library-media'
import { coverEntryId, thumbnailEntryId } from '../lib/thumbs'
import { deviceImageDpr } from '../../packages/core/image-staging'
import type { MediaReference } from '../../packages/core/encrypted-source'
import { HeicImg } from '../../app/components/ui/HeicImg'
import { libraryPaintMetrics } from '../lib/library-metrics'
import { libraryIdentityFor } from '../lib/library-acquisition'
import { motifs } from '../../scripts/doodle-lab/motifs'

// Sample the same drawings as the wallpaper, at a much larger scale.
// The Vault id already ends in a uniformly distributed digest. Using it
// as the draw keeps a gallery recognisable across remounts and restarts.
const drawings = motifs.filter(motif => motif.family !== 'marks')
// Draw the paper colour from a different part of the digest so a motif
// can appear on several colours without changing on scroll or relaunch.
const papers = [
  '#e99b80', '#a4c4e5', '#dbafce', '#9dcbb4', '#e6bf72', '#bcafe2',
  '#e995a6', '#87c7cd', '#c2cd85', '#ebae79', '#a6b5d6', '#d7c3a2',
]
export function coverPaper(id: string) {
  const seed = Number.parseInt(id.slice(-16, -8), 16)
  return papers[(Number.isFinite(seed) ? seed : 0) % papers.length]
}
export function coverDrawing(id: string) {
  const seed = Number.parseInt(id.slice(-8), 16)
  return drawings[(Number.isFinite(seed) ? seed : 0) % drawings.length]
}

function DoodleCover({ id }: { id: string }) {
  const motif = coverDrawing(id)
  const svg = useRef<SVGSVGElement>(null)
  useLayoutEffect(() => {
    const node = svg.current
    if (!node || typeof node.getBBox !== 'function') return
    // getBBox excludes the stroke. Round joins and caps extend exactly
    // half a stroke at the extrema; include that ink without extra padding.
    const { x, y, width, height } = node.getBBox()
    if (width && height) node.setAttribute('viewBox', [x - .75, y - .75, width + 1.5, height + 1.5].join(' '))
  }, [motif])
  return <svg ref={svg} class="native-cover-doodle" aria-hidden="true" focusable="false" preserveAspectRatio="xMidYMid meet"
    viewBox={`-2 -2 ${motif.width + 4} ${motif.height + 4}`} fill="none" stroke="currentColor"
    stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
    {motif.paths.map(d => <path key={d} d={d} />)}
  </svg>
}

export type RailImage = {
  savedFrame?: boolean
  libraryOnly?: string
  encryptedCover?: boolean
  id: string
  filename: string
  src: string
  width: number
  height: number
  alt: string
  placeholder?: string
  variants?: readonly { src: string; format?: string; media?: MediaReference }[]
  contentVersion?: string
  media?: MediaReference
  type?: 'video'
  poster?: { src: string }
}

export type ResolvedEncryptedCover = {
  image: RailImage
  url: string
  entryId: string
  mimeType: string
  identity?: string
}

type Props = {
  /** Vault identity of the gallery — also the cache-fill subscription key. */
  galleryId: string
  images: readonly RailImage[]
  loader: LibraryMediaLoader
  title: string
  /** index is the tapped thumbnail's position; strip background opens 0. */
  onOpen(index: number): void
  encryptedGalleryId?: string
  onEncryptedCoverResolved?: (cover: ResolvedEncryptedCover) => void
  /** This device holds no key for the gallery: the tile unlocks, not opens. */
  needsKey?: boolean
  /** Bumps when a gallery key arrives, so a cover that gave up tries again. */
  keyEpoch?: number
  /** The details surface's preview strip — it never scrolls, so the mounted
   *  window is exactly the cells the visible width can hold (plus the small
   *  lookahead the collapse-cap grants cells still waiting on bytes). */
  preview?: boolean
}

const fallbackRowHeight = () =>
  typeof window === 'undefined' ? 330 : Math.min(330, window.innerHeight * .5)

/** One rail cell: an aspect-true placeholder that materializes media only
 *  while it sits inside the visible window (plus one viewport of overscan on
 *  either side). Cells with no bytes anywhere keep the stored placeholder —
 *  nothing is fetched or decoded to invent a tone. */
const RailCell = ({
  galleryId,
  image,
  index,
  left,
  width,
  height,
  visible,
  loader,
  onLoaded,
  onOpen,
  compact = false,
  clipped = false,
  encryptedGalleryId,
  onEncryptedCoverResolved,
  onLocked,
}: {
  compact?: boolean
  onLocked?: (locked: boolean) => void
  galleryId: string
  image: RailImage
  index: number
  left: number
  width: number
  /** The row height — every image in a strip is the same height. */
  height?: number
  visible: boolean
  /** Preview cells mounted past the clip paint nothing — keep them out of
   *  the Tab order so keyboard traversal never lands on an invisible thumb. */
  clipped?: boolean
  loader: LibraryMediaLoader
  encryptedGalleryId?: string
  onEncryptedCoverResolved?: (cover: ResolvedEncryptedCover) => void
  onLoaded?(index: number, dims: { width: number; height: number }): void
  onOpen(index: number): void
}) => {
  const [src, setSrc] = useState<string | undefined>(undefined)
  const [leaseKind, setLeaseKind] = useState<LibraryMediaLease['kind'] | undefined>(undefined)
  const [failed, setFailed] = useState(false)
  const [encryptedPaint, setEncryptedPaint] = useState<{ ref: string; url: string } | undefined>(undefined)
  const [natural, setNatural] = useState<{ src: string; width: number; height: number } | null>(null)
  const leaseRef = useRef<LibraryMediaLease | null>(null)
  const paintPendingRef = useRef(false)
  const paintSettleRef = useRef<((kind: 'vault' | 'remote' | 'failed' | 'abandoned') => void) | null>(null)
  const encryptedCell = image.media?.kind === 'encrypted' || image.variants?.[0]?.media?.kind === 'encrypted'
  const rendition = compact ? gridPreviewSrcFor(image) : railPreviewSrcFor(image)
  const cell: LibraryMediaCell = {
    galleryId,
    entryId: thumbnailEntryId(image.id),
    coverId: image.savedFrame ? undefined : coverEntryId(image.id, compact ? 'grid' : undefined),
    mimeType: mimeTypeForItem(image),
    // An encrypted item's rendition is a dead URL — it cannot paint in an
    // <img> and a plain fetch of it can never succeed, so handing it to the
    // loader would only burn the per-session cover attempt the decrypted
    // byte write (ensureCoverBytes) shares. The identity keeps the rendition
    // stamp regardless: it is a version marker, not a fetchable address.
    remote: encryptedCell || image.libraryOnly || image.savedFrame ? undefined : rendition,
    identity: railCoverIdentityFor(image, rendition),
    libraryIdentity: image.libraryOnly ?? (compact ? libraryIdentityFor(image) : undefined),
    libraryOnly: Boolean(image.libraryOnly),
  }

  useEffect(() => {
    if (!visible) { setSrc(undefined); setLeaseKind(undefined); return }
    let cancelled = false
    // One pending paint per visibility epoch: the settle lands exactly once —
    // in markLoaded, in markError, or here when the cell leaves the viewport
    // or the vault proves it holds nothing before anything painted.
    paintPendingRef.current = true
    libraryPaintMetrics.tileRequested()
    const settlePaint = (kind: 'vault' | 'remote' | 'failed' | 'abandoned') => {
      if (!paintPendingRef.current) return
      paintPendingRef.current = false
      libraryPaintMetrics.tileSettled(kind)
    }
    paintSettleRef.current = settlePaint
    let request = 0
    setFailed(false)
    onLocked?.(false)
    const acquire = async () => {
      const current = ++request
      const lease = await loader.acquire(cell)
      if (cancelled || current !== request) {
        lease?.release()
        return
      }
      leaseRef.current?.release()
      leaseRef.current = lease ?? null
      setSrc(lease?.src)
      setLeaseKind(lease?.kind ?? 'none')
      // No bytes anywhere and no encrypted session to paint through means no
      // <img> ever mounts — the paint cannot be waited on forever.
      if ((!encryptedCell || !encryptedGalleryId) && (!lease || lease.kind === 'none')) {
        setFailed(true)
        settlePaint('failed')
      }
    }
    void acquire()
    const off = cacheFillRegistry.subscribe(galleryId, (item) => {
      // A cover fill publishes its `cover:` id; a kept-gallery fill the
      // `thumb:` id — either landing means better bytes exist now.
      if (item.entryId === cell.entryId || item.entryId === cell.coverId) void acquire()
    })
    return () => {
      cancelled = true
      off()
      settlePaint('abandoned')
      paintSettleRef.current = null
      leaseRef.current?.release()
      leaseRef.current = null
    }
    // The cell identity is stable for a mounted thumb; `cell` rebuilds per
    // render but describes the same frame.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, galleryId, image.id, cell.identity, cell.libraryIdentity, encryptedGalleryId, loader])

  const encryptedMedia = image.media?.kind === 'encrypted' ? image.media : undefined
  const encryptedPreviewMedia = image.variants?.[0]?.media?.kind === 'encrypted' ? image.variants[0].media : undefined
  const encryptedReference = encryptedPreviewMedia ?? encryptedMedia
  const encryptedReferenceKey = encryptedReference ? JSON.stringify(encryptedReference) : ''
  const vaultSrc = leaseKind === 'vault' ? src : undefined
  const paintedSrc = encryptedMedia ? (vaultSrc ?? (encryptedPaint?.ref === encryptedReferenceKey ? encryptedPaint.url : undefined)) : src
  const dimensions = natural && natural.src === paintedSrc ? natural : image
  const dpr = deviceImageDpr(typeof window === 'undefined' ? 1 : window.devicePixelRatio)
  // Only self-contained data-SVG placeholders may paint — a remote URL in a
  // CSS url() would fetch an arbitrary tracker (same safePlaceholder rule the
  // manifest validator enforces). Delivered as a custom property so the
  // url() never passes through a declaration parser on the way in.
  const placeholderPaint = image.placeholder?.startsWith('data:image/svg+xml') && !/["<>\\\n\r]/.test(image.placeholder)
    ? `url("${image.placeholder}")`
    : undefined
  const pixelCeiling = natural && natural.src === paintedSrc ? dimensions : image
  const cellStyle: Record<string, string> = compact
    ? { aspectRatio: `${image.width} / ${image.height}`, maxWidth: `${pixelCeiling.width / dpr}px`, maxHeight: `${pixelCeiling.height / dpr}px` }
    : {
        position: 'absolute',
        left: `${left}px`,
        width: `${width}px`,
        height: height !== undefined ? `${height}px` : '100%',
        '--ar': `${image.width} / ${image.height}`,
      }
  if (placeholderPaint) cellStyle['--ph'] = placeholderPaint
  const markLoaded = (event: Event) => {
    setFailed(false)
    onLocked?.(false)
    const img = event.currentTarget as HTMLImageElement
    if (img.naturalWidth && img.naturalHeight) {
      const painted = img.currentSrc || img.src
      // currentSrc is absolute even if the rendition URL was relative.
      setNatural({ src: paintedSrc ?? painted, width: img.naturalWidth, height: img.naturalHeight })
      // The vault-share measurement cares about where the painted bytes came
      // from, not how the cell was asking when it started: a blob the vault
      // minted is a device paint, everything else cost the network.
      paintSettleRef.current?.(vaultSrc !== undefined && painted === vaultSrc ? 'vault' : 'remote')
      onLoaded?.(index, { width: img.naturalWidth, height: img.naturalHeight })
    }
  }
  const markError = () => {
    setFailed(true)
    setSrc(undefined)
    setLeaseKind('none')
    paintSettleRef.current?.('failed')
    // A failed thumb still resolves the cell at its manifest size —
    // the window calculation advances past it instead of pinning the
    // lookahead cluster on a zero-width gap.
    onLoaded?.(index, { width: Math.max(1, image.width), height: Math.max(1, image.height) })
  }
  const media = encryptedCell && leaseKind === undefined ? null : encryptedCell ? (
        <HeicImg
          src={vaultSrc ?? ''}
          preview={vaultSrc}
          media={vaultSrc ? undefined : encryptedMedia}
          previewMedia={vaultSrc ? undefined : encryptedPreviewMedia}
          galleryId={encryptedGalleryId}
          filename={image.filename}
          alt=""
          width={image.width}
          height={image.height}
          draggable={false}
          decoding="async"
          class="on"
          onLoad={markLoaded}
          onMissingKey={() => onLocked?.(true)}
          onError={markError}
          onResolvedUrl={(url: string, preview: boolean) => {
            setEncryptedPaint((previous) => previous?.ref === encryptedReferenceKey && previous.url === url ? previous : { ref: encryptedReferenceKey, url })
            if (preview && cell.coverId) {
              onEncryptedCoverResolved?.({
                image,
                url,
                entryId: cell.coverId,
                mimeType: cell.mimeType,
                identity: cell.identity,
              })
            }
          }}
        />
      ) : src ? <img src={src} alt="" width={image.width} height={image.height} draggable={false} decoding="async" class="on"
        onLoad={markLoaded}
        onError={markError}
      /> : null
  const doodle = (encryptedCell || image.encryptedCover) && failed
  if (compact) return (
    <span class={doodle ? 'lib-th native-library-cover native-doodle-cover' : 'lib-th native-library-cover'}
      style={doodle ? { '--cover-paper': coverPaper(galleryId) } : cellStyle} data-rail-cell data-at={index}>
      {media}
      {doodle ? <DoodleCover id={galleryId} /> : failed ? <span class="native-cover-note">{navigator.onLine === false ? 'Cover offline' : 'Preview unavailable'}</span> : null}
    </span>
  )
  return (
    <button type="button" class="lib-th" data-rail-cell data-at={index}
      tabIndex={clipped ? -1 : undefined} inert={clipped || undefined} style={cellStyle}
      aria-label={image.alt || `Photograph ${index + 1}`} aria-hidden={clipped || undefined}
      onClick={() => onOpen(index)}
    >{media}</button>
  )
}

export const LibraryCover = ({ galleryId, images, loader, title, onOpen, encryptedGalleryId, onEncryptedCoverResolved, needsKey = false, keyEpoch = 0 }: Props) => {
  const [locked, setLocked] = useState(false)
  const host = useRef<HTMLSpanElement>(null)
  const [visible, setVisible] = useState(false)
  const image = images[0]
  useEffect(() => {
    if (!host.current || typeof IntersectionObserver === 'undefined') { setVisible(true); return }
    const observer = new IntersectionObserver((entries) => setVisible(Boolean(entries.at(-1)?.isIntersecting)))
    observer.observe(host.current)
    return () => observer.disconnect()
  }, [])
  return (
    <button type="button" class="lib-card-title native-tile-open" data-lib-cover="true" data-needs-key={needsKey ? 'true' : undefined}
      aria-label={needsKey || locked ? `Unlock ${title}` : `Open ${title}`} title={title} onClick={() => onOpen(0)}>
      <span ref={host} class="native-library-cover-slot">
        {image ? <RailCell key={JSON.stringify([galleryId, image.id, image.libraryOnly ?? libraryIdentityFor(image), keyEpoch])} compact galleryId={galleryId} image={image} index={0} left={0} width={0}
          visible={visible} loader={loader} onOpen={onOpen} encryptedGalleryId={encryptedGalleryId} onLocked={setLocked}
          onEncryptedCoverResolved={onEncryptedCoverResolved} /> : <span class="native-cover-note">No preview</span>}
      </span>
      <span class="native-tile-label"><span class="lib-card-title-text">{title}</span></span>
    </button>
  )
}

const firstOffsetAt = (offsets: readonly number[], target: number) => {
  let low = 0
  let high = offsets.length - 1
  let answer = Math.max(0, offsets.length - 1)
  while (low <= high) {
    const middle = Math.floor((low + high) / 2)
    if (offsets[middle]! >= target) {
      answer = middle
      high = middle - 1
    } else {
      low = middle + 1
    }
  }
  return answer
}

/** A virtualised aspect-true rail. Only the visible window plus one viewport
 * on either side is mounted or read; the spacer preserves the full scroll
 * geometry and every image keeps its own proportions. */
export const LibraryRail = ({ galleryId, images, loader, title, onOpen, encryptedGalleryId, onEncryptedCoverResolved, preview = false }: Props) => {
  const railRef = useRef<HTMLDivElement>(null)
  const [rowHeight, setRowHeight] = useState(fallbackRowHeight)
  const [railOnscreen, setRailOnscreen] = useState(() => typeof IntersectionObserver === 'undefined')
  // Ids whose bytes have decoded this session, with the bitmap's own size.
  // Cells reserve no space before that — the strip is always a contiguous
  // cluster of real photographs at their honest rendition size, the same
  // contract the desktop strip's width:auto flow produces.
  const [loaded, setLoaded] = useState<ReadonlyMap<string, { width: number; height: number }>>(() => new Map())
  const [range, setRange] = useState({ start: 0, end: Math.min(images.length - 1, 7) })
  const dragRef = useRef<{ x: number; scroll: number; moved: boolean } | null>(null)

  const layout = useMemo(() => {
    const widths = images.map((image) => {
      const dims = loaded.get(image.id)
      // Every image in the strip rides at the strip's height — the decoded
      // bitmap owns the aspect, the row owns the height. Undecoded cells
      // estimate from the manifest until their bytes land.
      if (dims) return rowHeight * dims.width / dims.height
      return image.height > 0 && image.width > 0 ? rowHeight * image.width / image.height : rowHeight
    })
    const offsets: number[] = []
    let totalWidth = 0
    let estTotal = 0
    for (let index = 0; index < images.length; index++) {
      offsets.push(totalWidth)
      totalWidth += loaded.has(images[index]!.id) ? widths[index]! : 0
      estTotal += widths[index]!
    }
    return { widths, offsets, totalWidth, estTotal }
  }, [images, rowHeight, loaded])
  const layoutRef = useRef(layout)
  layoutRef.current = layout
  const rowHeightRef = useRef(rowHeight)
  rowHeightRef.current = rowHeight
  const scheduleLayoutUpdateRef = useRef<(() => void) | null>(null)

  useEffect(() => {
    const rail = railRef.current
    if (!rail) return
    let frame = 0
    const update = () => {
      frame = 0
      const currentLayout = layoutRef.current
      const measuredHeight = rail.clientHeight
      if (measuredHeight > 0 && Math.abs(measuredHeight - rowHeightRef.current) > .5) {
        setRowHeight(measuredHeight)
        return
      }
      // Before layout the rail measures zero; falling back to totalWidth
      // would mount every cell. Bound the overscan to the device width until
      // a real measurement arrives.
      const viewport = rail.clientWidth || window.innerWidth
      const left = preview ? 0 : rail.scrollLeft
      // A cell straddling the overscan boundary starts before it but still
      // paints inside it — keep it mounted or the strip shows a gap.
      const first = firstOffsetAt(currentLayout.offsets, left - viewport)
      const straddler = first > 0 && currentLayout.offsets[first - 1]! + (currentLayout.widths[first - 1] ?? 0) > left - viewport
      const start = preview ? 0 : Math.max(0, straddler ? first - 1 : first)
      // A preview mounts only what the frame can show — one viewport of strip,
      // no overscan. The scrollable rail reads a viewport further ahead.
      let end = firstOffsetAt(currentLayout.offsets, preview ? viewport : left + viewport * 2)
      // Every unloaded cell collapses onto the cluster's end offset, so a
      // target past it finds the last index — cap the lookahead to a handful
      // of cells waiting there instead. Never below start: a scroll beyond
      // the cluster still owns its window.
      if (currentLayout.offsets[end]! >= currentLayout.totalWidth && currentLayout.totalWidth < currentLayout.estTotal) {
        end = Math.max(start, Math.min(end, firstOffsetAt(currentLayout.offsets, currentLayout.totalWidth) + 7))
      }
      end = Math.min(currentLayout.offsets.length - 1, end)
      setRange((previous) => previous.start === start && previous.end === end ? previous : { start, end })
    }
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update)
    }
    scheduleLayoutUpdateRef.current = schedule
    update()
    rail.addEventListener('scroll', schedule, { passive: true })
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule)
    observer?.observe(rail)
    window.addEventListener('resize', schedule)
    return () => {
      if (scheduleLayoutUpdateRef.current === schedule) scheduleLayoutUpdateRef.current = null
      if (frame) cancelAnimationFrame(frame)
      rail.removeEventListener('scroll', schedule)
      observer?.disconnect()
      window.removeEventListener('resize', schedule)
    }
  }, [galleryId, preview])

  useEffect(() => {
    scheduleLayoutUpdateRef.current?.()
  }, [layout])

  useEffect(() => {
    const rail = railRef.current
    if (!rail || typeof IntersectionObserver === 'undefined') return
    const gate = new IntersectionObserver((entries) => {
      setRailOnscreen(Boolean(entries.at(-1)?.isIntersecting))
    })
    gate.observe(rail)
    return () => gate.disconnect()
  }, [galleryId])

  const visible = useMemo(() => {
    const mounted = new Set<number>()
    if (railOnscreen) for (let index = range.start; index <= range.end; index += 1) mounted.add(index)
    return mounted
  }, [railOnscreen, range.start, range.end])

  const onPointerDown = (event: PointerEvent) => {
    if (preview || event.pointerType !== 'mouse' || event.button !== 0) return
    const rail = railRef.current
    if (!rail) return
    dragRef.current = { x: event.clientX, scroll: rail.scrollLeft, moved: false }
  }
  const onPointerMove = (event: PointerEvent) => {
    const drag = dragRef.current
    const rail = railRef.current
    if (!drag || !rail) return
    const dx = event.clientX - drag.x
    if (!drag.moved && Math.abs(dx) > 6) {
      drag.moved = true
      rail.classList.add('lib-rail--dragging')
      rail.setPointerCapture?.(event.pointerId)
    }
    if (drag.moved) rail.scrollLeft = drag.scroll - dx
  }
  const endDrag = () => {
    dragRef.current = null
    railRef.current?.classList.remove('lib-rail--dragging')
  }
  const suppressClickRef = useRef(false)
  const openAt = (index: number) => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false
      return
    }
    onOpen(index)
  }

  return (
    <div
      ref={railRef}
      class={preview ? 'lib-rail lib-rail--preview' : 'lib-rail'}
      role="group"
      aria-label={`${title} — photographs`}
      data-rail-preview={preview || undefined}
      data-rail-total={images.length}
      data-window-start={range.start}
      data-window-end={range.end}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={() => {
        if (dragRef.current?.moved) suppressClickRef.current = true
        endDrag()
      }}
      onPointerCancel={endDrag}
      onClick={(event: MouseEvent) => {
        if ((event.target as HTMLElement).closest('[data-rail-cell]')) return
        openAt(0)
      }}
    >
      <div class="lib-rail-spacer" style={{ width: `${Math.ceil(layout.totalWidth)}px`, height: '100%', position: 'relative' }}>
        {images.slice(range.start, range.end + 1).map((image, offset) => {
          const index = range.start + offset
          return (
            <RailCell
              key={image.id}
              galleryId={galleryId}
              image={image}
              index={index}
              left={layout.offsets[index]!}
              width={loaded.has(image.id) ? layout.widths[index] : 0}
              height={rowHeight}
              visible={visible.has(index)}
              clipped={preview && !visible.has(index)}
              loader={loader}
              encryptedGalleryId={encryptedGalleryId}
              onEncryptedCoverResolved={onEncryptedCoverResolved}
              onLoaded={(at, dims) => setLoaded((previous) => {
                const stored = previous.get(images[at]!.id)
                return stored && stored.width === dims.width && stored.height === dims.height
                  ? previous
                  : new Map(previous).set(images[at]!.id, dims)
              })}
              onOpen={openAt}
            />
          )
        })}
      </div>
    </div>
  )
}
