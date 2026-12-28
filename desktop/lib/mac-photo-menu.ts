import { hasMacosShell, shellPost } from './shell'

// Resolve the owner at the pointer, not the focused tile. A neighbouring
// frame can be visible in Strip without being the current photograph.
export function photoMenu(event: MouseEvent) {
  if (!hasMacosShell() || event.defaultPrevented) return
  const target = event.target as HTMLElement | null
  if (!target?.closest || target.closest('input, textarea, select, [contenteditable], dialog, .m-sheet')) return
  const tile = target.closest('.roll-tile, .event-card, .event-curation-cell, [data-gallery-card], .offline-library-card')
  const stage = target.closest('[data-stage]')
  const picker = target.closest('.viewer-filmstrip-item')
  if (!tile && !stage && !picker) return
  if (stage && target.closest('button, a, [data-video-controls]')) return
  const menu = tile?.querySelector<HTMLButtonElement>('.roll-dots, .lib-card-menu')
    ?? stage?.closest('.event-curation')?.querySelector<HTMLButtonElement>('.event-curation-act .roll-dots')
  const ready = menu && !menu.disabled
  // A picker tile with nothing to offer keeps WebKit's own menu; swallowing
  // the click would leave the pointer dead.
  if (!ready && !stage) return
  event.preventDefault()
  if (ready) {
    if (menu.classList.contains('roll-dots')) {
      const id = stage && target.closest<HTMLElement>('[data-image-id]')?.dataset.imageId
      if (id) menu.dataset.contextPhoto = id
      try {
        menu.dispatchEvent(new window.MouseEvent('click', {
          bubbles: true, button: 2, clientX: event.clientX, clientY: event.clientY,
        }))
      } finally { delete menu.dataset.contextPhoto }
    } else menu.click()
    return
  }
  if (stage) shellPost({ type: 'viewer-menu' })
}
