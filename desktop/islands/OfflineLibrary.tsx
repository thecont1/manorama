import { useEffect, useState } from 'hono/jsx'
import type { OfflineUnlockResult } from '../lib/offline-access'

/** The first authorized offline child surface: it receives only the scoped
 *  snapshot viewer, never the online bearer or catalogue. Photograph opening
 *  is deliberately not wired here yet; listing exercises the same protected
 *  eligibility boundary that the viewer will use. */
export default function OfflineLibrary({ result, onGoOnline }: {
  result: OfflineUnlockResult
  onGoOnline: () => void
}) {
  const [rows, setRows] = useState<{ id: string; title: string }[] | null>(null)

  useEffect(() => {
    let live = true
    void result.scope.list().then((items) => { if (live) setRows(items) })
    return () => { live = false }
  }, [result.scope])

  return <main class="desktop-shell offline-library-shell">
    <div class="desktop-titlebar" data-tauri-drag-region />
    <header class="offline-library-header">
      <div>
        <p class="library-lock-kicker">Offline</p>
        <h1>Library</h1>
      </div>
      <div class="offline-library-actions">
        <button type="button" class="m-btn m-btn--primary" onClick={onGoOnline}>Go online</button>
        <button type="button" class="m-btn m-btn--secondary" onClick={() => result.scope.lock()}>Lock</button>
      </div>
    </header>
    {rows === null ? <p role="status" class="desktop-notice">Opening saved galleries…</p> :
      rows.length ? (
        <ul class="offline-library-list" aria-label="Saved galleries available offline">
          {rows.map((row) => <li key={row.id}>{row.title}</li>)}
        </ul>
      ) : <p class="desktop-notice">No saved galleries are available offline.</p>}
  </main>
}
