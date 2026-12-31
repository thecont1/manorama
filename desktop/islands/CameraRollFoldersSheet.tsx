import { useEffect, useRef, useState } from 'hono/jsx'
import Sheet from '../../app/components/ui/Sheet'
import { Switch } from '../../app/components/ui/Switch'
import type { RawDumpStatus } from '../../packages/core/event-clustering'
import type { EventClusteringClient } from '../lib/event-clustering'
import ScanProgress from './ScanProgress'

const folderListShape = (status: RawDumpStatus | null) => (status?.folders ?? [])
  .map((folder) => [
    folder.id, folder.label, folder.location, folder.selected,
    folder.isAvailable, folder.needsReselection, folder.itemCount,
  ].join('\u0000'))
  .join('\u0001')

export default function CameraRollFoldersSheet({ open, status, client, onClose, onAdded, previews, scanning = false, scanProgress = null }: {
  open: boolean
  status: RawDumpStatus | null
  client: EventClusteringClient
  onClose: (changed: boolean) => void
  onAdded?: () => void
  previews?: Record<string, string[]>
  scanning?: boolean
  scanProgress?: { done: number; total: number } | null
}) {
  const [current, setCurrent] = useState<RawDumpStatus | null>(status)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [confirming, setConfirming] = useState<string | null>(null)
  const changed = useRef(false)
  const cancelConfirm = useRef<HTMLButtonElement | null>(null)
  const addButton = useRef<HTMLButtonElement | null>(null)
  const removeButtons = useRef(new Map<string, HTMLButtonElement>())
  const rowSwitches = useRef(new Map<string, HTMLElement>())
  const focusRequest = useRef<{ remove?: string; row?: string; add?: boolean } | null>(null)
  const folders = current?.folders ?? []
  const wasOpen = useRef(false)
  const seenPropShape = useRef(folderListShape(status))

  useEffect(() => {
    if (open && !wasOpen.current) {
      changed.current = false
      setCurrent(status)
      seenPropShape.current = folderListShape(status)
      setError(null)
      setConfirming(null)
    }
    wasOpen.current = open
  }, [open])

  // A drive leaving or returning reloads the parent's status while the
  // sheet is open; only a genuinely new prop may overwrite the local copy,
  // or a row the user just toggled would flip back under their finger.
  useEffect(() => {
    const shape = folderListShape(status)
    if (shape === seenPropShape.current) return
    seenPropShape.current = shape
    if (open && !busy && status) setCurrent(status)
  }, [status, open, busy])

  useEffect(() => {
    if (confirming) {
      cancelConfirm.current?.focus()
      return
    }
    const request = focusRequest.current
    if (!request) return
    const target = request.remove ? removeButtons.current.get(request.remove)
      : request.row ? rowSwitches.current.get(request.row)
      : request.add ? addButton.current
      : null
    if (target) {
      target.focus()
      focusRequest.current = null
    }
  }, [confirming, current])

  const reload = async () => {
    // An absent answer means the bridge failed, not that the declaration
    // vanished — an unconfigured shell still answers with an object. Keep
    // the rows rather than blanking the sheet on a transient read.
    const next = await client.status()
    if (next) setCurrent(next)
  }

  const message = (reason: unknown, fallback: string) =>
    reason instanceof Error && reason.message ? reason.message : fallback

  const run = async (work: () => Promise<void>) => {
    if (busy) return false
    const before = folderListShape(current)
    setBusy(true)
    setError(null)
    try {
      await work()
      await reload()
      return true
    } catch (reason) {
      const next = await client.status().catch(() => null)
      if (next) {
        setCurrent(next)
        if (folderListShape(next) !== before) changed.current = true
      }
      setError(message(reason, 'The Camera Roll folders could not be changed.'))
      return false
    } finally {
      setBusy(false)
    }
  }

  const add = async () => {
    let picked = false
    const ok = await run(async () => {
      picked = !!(await client.pick())
      if (picked) changed.current = true
    })
    if (ok && picked) {
      changed.current = false
      onAdded?.()
    }
  }

  const toggle = async (id: string, selected: boolean) => {
    await run(async () => {
      await client.setFolder(id, selected)
      changed.current = true
    })
  }

  const remove = async (id: string) => {
    const index = folders.findIndex((folder) => folder.id === id)
    const next = folders[index + 1]?.id
    const ok = await run(async () => {
      await client.removeFolder(id)
      changed.current = true
    })
    if (ok) {
      focusRequest.current = next ? { row: next } : { add: true }
      setConfirming(null)
    }
  }

  const close = () => onClose(changed.current)
  const duplicateLabels = new Map<string, number>()
  for (const folder of folders) duplicateLabels.set(folder.label, (duplicateLabels.get(folder.label) ?? 0) + 1)

  const stateFor = (folder: (typeof folders)[number]) => {
    if (!folder.isAvailable && !folder.needsReselection) return 'Not connected. Its photographs return when the drive does.'
    if (!folder.selected) {
      const count = folder.itemCount ? ` ${folder.itemCount.toLocaleString()} ${folder.itemCount === 1 ? 'photograph' : 'photographs'} waiting.` : ''
      return `Switched off.${count}`
    }
    if (folder.itemCount) return `${folder.itemCount.toLocaleString()} ${folder.itemCount === 1 ? 'photograph' : 'photographs'}`
    if (scanning) return 'Reading photographs…'
    return ''
  }

  return <Sheet
    open={open}
    onClose={close}
    // A close mid-mutation would report the pre-change state and skip the
    // parent's refresh; busy clears in `run`'s finally, so dismissal is
    // only ever held for the operation itself.
    dismissible={!busy}
    title="Camera Roll folders"
    footer={<>
      <div class="roll-folder-add">
        <button type="button" class="m-btn m-btn--primary" ref={addButton} disabled={busy} onClick={() => { void add() }}>Add folder…</button>
      </div>
      <p class="m-note roll-folder-note">Removing a folder never deletes its photographs.</p>
    </>}
  >
    <p class="m-note roll-folder-intro">Photographs from every folder here share one timeline.</p>
    {folders.length ? <div class="roll-folder-list" role="list">
      {folders.map((folder) => {
        const state = stateFor(folder)
        const pathId = `roll-folder-path-${folder.id}`
        // undefined while the scan's covers are still loading — the strip
        // space is reserved so nothing jumps — but a folder that turns out
        // to own nothing collapses to no strip at all.
        const strip = folder.isAvailable && folder.selected ? (previews ? previews[folder.id] ?? [] : undefined) : null
        return <div class="roll-folder-row" role="listitem" key={folder.id} data-connected={folder.isAvailable ? 'true' : 'false'}>
          <div class="roll-folder-head">
            <div class="roll-folder-text">
              <span class="roll-folder-name">{folder.label}</span>
              <span class="roll-folder-path" id={pathId}>{folder.location}</span>
              {state ? <span class="roll-folder-state">{state}</span> : null}
              {strip !== null && (strip === undefined || strip.length > 0) ? <span class="roll-folder-strip" aria-hidden="true">
                {(strip ?? []).slice(0, 3).map((src, index) => <img key={`${index}:${src}`} src={src} alt="" />)}
              </span> : null}
              {folder.needsReselection ? <div class="roll-folder-actions">
                <button type="button" class="m-btn m-btn--secondary" disabled={busy} onClick={() => { void add() }}>Choose this folder again</button>
              </div> : null}
              {confirming !== folder.id ? <button
                type="button"
                class="roll-folder-remove"
                aria-label={`Remove ${folder.label}`}
                disabled={busy}
                ref={(element: HTMLButtonElement | null) => {
                  if (element) removeButtons.current.set(folder.id, element)
                  else removeButtons.current.delete(folder.id)
                }}
                onClick={() => setConfirming(folder.id)}
              >Remove</button> : null}
            </div>
            <span class="roll-folder-switch" ref={(element: HTMLSpanElement | null) => {
              const control = element?.querySelector('button')
              if (control) rowSwitches.current.set(folder.id, control)
              else rowSwitches.current.delete(folder.id)
            }}>
              <Switch
                checked={folder.selected}
                disabled={busy}
                label={folder.label}
                describedBy={(duplicateLabels.get(folder.label) ?? 0) > 1 ? pathId : undefined}
                onChange={(next) => { void toggle(folder.id, next) }}
              />
            </span>
          </div>
          {confirming === folder.id ? <div class="roll-folder-confirm">
            <span>Remove {folder.label} from Camera Roll? The photographs stay where they are.</span>
            <span class="roll-folder-confirm-actions">
              <button type="button" class="m-btn m-btn--primary roll-folder-remove-confirm" disabled={busy} onClick={() => { void remove(folder.id) }}>Remove</button>
              <button type="button" class="m-btn m-btn--secondary" ref={cancelConfirm} disabled={busy} onClick={() => {
                focusRequest.current = { remove: folder.id }
                setConfirming(null)
              }}>Cancel</button>
            </span>
          </div> : null}
        </div>
      })}
    </div> : <p class="m-note roll-folder-empty">Add the folder where your photographs land.</p>}
    {scanning ? <ScanProgress busy={scanning} progress={scanProgress} /> : null}
    {error ? <p class="m-note" role="alert">{error}</p> : null}
  </Sheet>
}
