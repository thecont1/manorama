import { useEffect, useState, type Child } from 'hono/jsx'
import { hasMacosShell, shellPost } from '../lib/shell'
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
  const mac = hasMacosShell()
  const [hidden, hide] = useState(() => {
    if (!mac) return false
    try { return window.localStorage.getItem('manorama.sidebar') === 'hidden' }
    catch { return false }
  })
  useEffect(() => {
    if (mac) shellPost({ type: 'sidebar', visible: !hidden })
  }, [mac, hidden])
  useEffect(() => () => {
    if (mac) shellPost({ type: 'sidebar', visible: null })
  }, [mac])
  const label = hidden ? 'Show Sidebar' : 'Hide Sidebar'
  return <>
    {mac ? <button type="button" class="mac-sidebar-toggle" aria-label={label} title={label + ' (⌃⌘S)'}
      aria-expanded={!hidden} aria-controls="mac-library-sidebar"
      onClick={() => {
        try { window.localStorage.setItem('manorama.sidebar', hidden ? 'visible' : 'hidden') } catch {}
        hide(!hidden)
      }}>
      <svg width="19" height="16" viewBox="0 0 20 16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true">
        <rect x="1" y="1" width="18" height="14" rx="3"/>
        <path d="M7.4 1v14M3.4 4.5H5M3.4 7.5H5M3.4 10.5H5" stroke-linecap="round"/>
      </svg>
    </button> : null}
    <aside id={mac ? 'mac-library-sidebar' : undefined} hidden={hidden || undefined} class={quiet ? 'admin-rail lib-quiet-rail' : 'admin-rail'} onClick={onClick}>
    <div class="admin-brand">
      <img class="admin-brand-mark" src="/manorama-merged-logo.png" alt="manorama" width="280" height="94" />
      <p class="admin-version">version {buildCommit}</p>
    </div>
    {children}
    </aside>
  </>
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
