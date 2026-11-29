/** The merge drag's preview is painted by the page, not the OS.
 *
 *  Every OS-level avenue in a WKWebView is a dead end: the automatic
 *  snapshot cannot composite custom-scheme assets and draws the shell's
 *  broken-file glyph, and setDragImage's offscreen stand-in captures just
 *  as little. Native drag kit cannot redecorate a drag the web content
 *  owns. What always works is what drag libraries do — the native image is
 *  a transparent pixel (nothing to composite, so nothing can fail), and
 *  the preview the owner actually sees is an in-page element tracking the
 *  pointer through dragover, rendered by the same engine that paints the
 *  covers without complaint. */
const TRANSPARENT_PIXEL =
  'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'

export const beginEventDragSession = (
  dragEvent: DragEvent,
  cover: HTMLImageElement | null,
  label: string,
): (() => void) => {
  const { dataTransfer } = dragEvent
  if (!dataTransfer || typeof document === 'undefined') return () => {}

  // The native drag image becomes nothing — a 1×1 transparent GIF parked
  // offscreen for the snapshotter's lifetime.
  const pixel = document.createElement('img')
  pixel.src = TRANSPARENT_PIXEL
  pixel.alt = ''
  pixel.style.cssText = 'position:fixed;top:-400px;left:-400px;pointer-events:none'
  document.body.appendChild(pixel)
  dataTransfer.setDragImage(pixel, 0, 0)

  // The visible preview: the event's own cover, miniaturized, with its
  // dates beneath — the print the owner is carrying.
  const preview = document.createElement('div')
  preview.className = 'event-drag-preview'
  if (cover?.src) {
    const img = document.createElement('img')
    img.src = cover.currentSrc || cover.src
    img.alt = ''
    preview.appendChild(img)
  }
  const caption = document.createElement('span')
  caption.textContent = label
  preview.appendChild(caption)
  preview.style.cssText = 'position:fixed;top:0;left:0;z-index:1000;pointer-events:none;will-change:transform'
  document.body.appendChild(preview)

  const track = (x: number, y: number) => {
    preview.style.transform = `translate3d(${x - 48}px, ${y - 48}px, 0)`
  }
  track(dragEvent.clientX, dragEvent.clientY)
  // dragover bubbles continuously as the pointer travels — it is the only
  // drag event whose coordinates the page may read mid-gesture.
  const follow = (event: Event) => {
    const drag = event as DragEvent
    if (drag.clientX || drag.clientY) track(drag.clientX, drag.clientY)
  }
  document.addEventListener('dragover', follow, true)

  return () => {
    document.removeEventListener('dragover', follow, true)
    preview.remove()
    pixel.remove()
  }
}
