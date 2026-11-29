/** The browser's automatic drag snapshot cannot composite the cover —
 *  event assets arrive over the shell's custom scheme and the snapshotter
 *  draws its broken-image glyph instead. The drag image is therefore an
 *  honest chip: the event's dates and count, the only facts that matter
 *  while the gesture is in the air. The chip lives offscreen for the one
 *  frame the snapshot takes, then leaves. */
export const applyEventDragImage = (dataTransfer: DataTransfer | null, label: string) => {
  if (!dataTransfer || typeof document === 'undefined') return
  const chip = document.createElement('div')
  chip.className = 'event-drag-chip'
  chip.textContent = label
  chip.style.cssText = 'position:fixed;top:-200px;left:-200px;pointer-events:none;z-index:-1'
  document.body.appendChild(chip)
  dataTransfer.setDragImage(chip, 12, 12)
  requestAnimationFrame(() => chip.remove())
}
