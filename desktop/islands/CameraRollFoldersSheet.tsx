import { useEffect, useRef, useState } from 'hono/jsx'
import Sheet from '../../app/components/ui/Sheet'
import type { RawDumpStatus } from '../../packages/core/event-clustering'
import type { EventClusteringClient } from '../lib/event-clustering'

const folderListShape = (status: RawDumpStatus | null) => (status?.folders ?? [])
  .map((folder) => [
    folder.id, folder.label, folder.location, folder.selected,
    folder.isAvailable, folder.needsReselection, folder.itemCount,
  ].join('\u0000'))
  .join('\u0001')

export default function CameraRollFoldersSheet({ open, status, client, onClose }: {
  open: boolean
  status: RawDumpStatus | null
  client: EventClusteringClient
  onClose: (changed: boolean) => void
}) {
  const [current, setCurrent] = useState<RawDumpStatus | null>(status)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [confirming, setConfirming] = useState<string | null>(null)
  const changed = useRef(false)
  const cancelConfirm = useRef<HTMLButtonElement | null>(null)
  const addButton = useRef<HTMLButtonElement | null>(null)
  const removeButtons = useRef(new Map<string, HTMLButtonElement>())
  const rowCheckboxes = useRef(new Map<string, HTMLInputElement>())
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
      : request.row ? rowCheckboxes.current.get(request.row)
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
    await run(async () => {
      if (await client.pick()) changed.current = true
    })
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

  return <Sheet open={open} onClose={close} title="Camera Roll folders">
    <div class="roll-folder-list" role="list">
      {folders.map((folder) => <div class="roll-folder-row" role="listitem" key={folder.id}>
        <label class="roll-folder-choice">
          <input
            ref={(element: HTMLInputElement | null) => {
              if (element) rowCheckboxes.current.set(folder.id, element)
              else rowCheckboxes.current.delete(folder.id)
            }}
            type="checkbox"
            checked={folder.selected}
            disabled={busy}
            onChange={(event) => { void toggle(folder.id, (event.currentTarget as HTMLInputElement).checked) }}
          />
          <span class="roll-folder-name">{folder.label}</span>
        </label>
        <span class="roll-folder-meta">
          {folder.location}{folder.itemCount ? ` · ${folder.itemCount.toLocaleString()} ${folder.itemCount === 1 ? 'photograph' : 'photographs'}` : ''}
          {!folder.isAvailable && !folder.needsReselection ? ' · Not connected' : ''}
        </span>
        <div class="roll-folder-actions">
          {folder.needsReselection ? <button type="button" class="admin-button" disabled={busy} onClick={() => { void add() }}>Choose this folder again</button> : null}
          {confirming === folder.id ? <span class="roll-folder-confirm">
            <span>Remove {folder.label} from Camera Roll? The photographs stay where they are.</span>
            <button type="button" class="admin-button admin-button--solid" disabled={busy} onClick={() => { void remove(folder.id) }}>Remove</button>
            <button type="button" class="admin-button" ref={cancelConfirm} disabled={busy} onClick={() => {
              focusRequest.current = { remove: folder.id }
              setConfirming(null)
            }}>Cancel</button>
          </span> : <button
            type="button"
            class="admin-button"
            aria-label={`Remove ${folder.label}`}
            disabled={busy}
            ref={(element: HTMLButtonElement | null) => {
              if (element) removeButtons.current.set(folder.id, element)
              else removeButtons.current.delete(folder.id)
            }}
            onClick={() => setConfirming(folder.id)}
          >Remove</button>}
        </div>
      </div>)}
    </div>
    {error ? <p class="m-note" role="alert">{error}</p> : null}
    <div class="roll-folder-add">
      <button type="button" class="admin-button admin-button--solid" ref={addButton} disabled={busy} onClick={() => { void add() }}>Add folder…</button>
    </div>
  </Sheet>
}
