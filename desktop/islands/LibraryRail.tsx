import type { Child } from 'hono/jsx'
import { QuietIcon, SettingsIcon } from '../../app/components/admin-icons'
import { syncQuietFade } from '../../app/components/library/quiet'

export type LibraryRequest = 'sync' | 'settings' | 'add'

const buildCommit = typeof __MANORAMA_COMMIT__ === 'string' ? __MANORAMA_COMMIT__ : 'dev'

// Both sources provide actions, not credentials. The rail must never initiate
// verification, read a catalogue, or fetch an account on its own.
export function LibraryRail({ quiet, children, onClick }: {
  quiet: boolean
  children: Child
  onClick?: (event: MouseEvent) => void
}) {
  return <aside class={quiet ? 'admin-rail lib-quiet-rail' : 'admin-rail'} onClick={onClick}>
    <div class="admin-brand">
      <img class="admin-brand-mark" src="/manorama-merged-logo.png" alt="manorama" width="280" height="94" />
      <p class="admin-version">version {buildCommit}</p>
    </div>
    {children}
  </aside>
}

export function LibraryTitle() {
  return <div class="admin-library-titlebar">
    <h1 class="admin-galleries-heading" id="galleries-heading">Library</h1>
  </div>
}

export function LibrarySettingsButton({ open, onClick }: { open: boolean; onClick: () => void }) {
  return <button type="button" class="admin-button admin-settings-pill"
    aria-label="Settings" aria-expanded={open ? 'true' : 'false'} onClick={onClick}>
    <SettingsIcon />
  </button>
}

export function LibraryActions({ quiet, onQuiet, onAdd, busy }: {
  quiet: boolean
  onQuiet: () => void
  onAdd: () => void
  busy: boolean
}) {
  const label = quiet ? 'Show the words' : 'Quiet view — hide the words'
  return <>
    <button type="button" class="admin-button lib-quiet-toggle"
      aria-pressed={quiet ? 'true' : 'false'} aria-label={label} title={label}
      onClick={() => { syncQuietFade(document.querySelector('.gallery-list')); onQuiet() }}>
      <QuietIcon />
    </button>
    <button type="button" class="admin-button admin-button--solid admin-add-pill" onClick={onAdd} disabled={busy}>
      <span aria-hidden="true">+</span> Add Gallery
    </button>
  </>
}
