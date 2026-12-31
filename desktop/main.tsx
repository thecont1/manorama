import { render } from 'hono/jsx/dom'
import Catalogue from './islands/Catalogue'
import { photoMenu } from './lib/mac-photo-menu'
import { setChoicePresenter } from '../app/lib/choice-menu'
import { hasMacosShell } from './lib/shell'
import './styles.css'
import '../app/styles/canvas.css'

const root = document.getElementById('app')
if (!root) throw new Error('Desktop app root is missing')
// body.manorama-desktop is a static class in index.html — the marker must be
// present before first paint, not after module evaluation.

const apiBase = import.meta.env.VITE_API_BASE || 'https://manorama.xyz'

if (hasMacosShell()) {
  setChoicePresenter(async (labels, point) => {
    const { invoke } = await import('@tauri-apps/api/core')
    const chosen = await invoke('show_choice_menu', { items: labels, x: point.x, y: point.y })
    return typeof chosen === 'number' ? chosen : null
  })
}

document.addEventListener('contextmenu', photoMenu, true)
render(<Catalogue apiBase={apiBase} />, root)
