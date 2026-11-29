/** The drag image is the event's own cover, miniaturized — the owner is
 *  moving photographs, and the thing in the air should look like them.
 *
 *  Two failure modes shaped this: the browser's automatic snapshot of the
 *  card cannot composite custom-scheme assets (it draws the broken-file
 *  glyph), and a drag-image node removed after one frame — or parked at
 *  negative coordinates — is gone before WebKit's asynchronous snapshotter
 *  captures it, which produces the same glyph. So the clone is rendered in
 *  the viewport corner beneath the app surface, where the snapshotter can
 *  always reach it, and it lives until dragend. The caller owns cleanup. */
export const applyEventDragImage = (
  dataTransfer: DataTransfer | null,
  cover: HTMLImageElement | null,
  label: string,
): (() => void) => {
  if (!dataTransfer || typeof document === 'undefined') return () => {}
  const chip = document.createElement('div')
  chip.className = 'event-drag-chip'
  chip.style.cssText = 'position:fixed;top:0;left:0;z-index:-1;pointer-events:none'
  if (cover?.src) {
    const img = document.createElement('img')
    img.src = cover.currentSrc || cover.src
    img.alt = ''
    chip.appendChild(img)
  } else {
    chip.textContent = label
    chip.dataset.empty = 'true'
  }
  document.body.appendChild(chip)
  dataTransfer.setDragImage(chip, 40, 40)
  return () => chip.remove()
}
