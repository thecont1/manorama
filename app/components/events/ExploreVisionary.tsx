import { useLayoutEffect, useRef, useState } from 'hono/jsx'
import type { Child } from 'hono/jsx/dom'
import { Sheet } from '../ui/Sheet'
import { Button } from '../ui/Button'

type Scanner = {
  pick(): Promise<unknown>
  scan(force: boolean): Promise<{ clusters: { itemIds: string[] }[] }>
}

// Only the confirmation crosses the network. Even an empty successful scan
// is not a first use: the owner needs something they can actually browse.
export async function tryCameraRoll(scanner: Scanner, confirm: () => Promise<string>, current: () => boolean) {
  if (!await scanner.pick() || !current()) return null
  const result = await scanner.scan(true)
  if (!current()) return null
  if (!result.clusters.some(group => group.itemIds.length > 0)) return 'empty'
  return confirm()
}

export async function confirmIndex(base: string, token: string) {
  const response = await fetch(base + '/api/account/camera-roll-trial', {
    method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ indexed: true }),
  })
  if (!response.ok) throw new Error('Activation unavailable')
  const { trialEndsAt } = await response.json() as { trialEndsAt?: string }
  if (!trialEndsAt || !(Date.parse(trialEndsAt) > Date.now())) throw new Error('Invalid deadline')
  return trialEndsAt
}

const events = [['0005', '0060', '0100'], ['0141', '0142', '0145']]

export function ExploreVisionary({ onClose, start, onStarted, children }: {
  onClose(): void
  start?: (current: () => boolean) => Promise<string | null>
  onStarted(deadline: string): void
  children?: Child
}) {
  const [group, setGroup] = useState(0)
  const [selected, setSelected] = useState<string[]>([])
  const [preview, setPreview] = useState(false)
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState('')
  const active = useRef(true)
  const pending = useRef(false)
  useLayoutEffect(() => { active.current = true; return () => { active.current = false } }, [])
  const begin = async () => {
    if (!start || pending.current) return
    pending.current = true
    setBusy(true)
    setNote('')
    try {
      const deadline = await start(() => active.current)
      if (!active.current) return
      if (deadline === 'empty') setNote('No photographs to group. Your month hasn’t started.')
      else if (deadline) onStarted(deadline)
    } catch {
      if (active.current) setNote('Could not confirm your month. Check folder access and your connection, then try again.')
    } finally {
      pending.current = false
      if (active.current) setBusy(false)
    }
  }
  return <Sheet open title="Explore Visionary" onClose={() => { active.current = false; onClose() }}>
    <div style={{ display: 'grid', gap: '14px', lineHeight: '1.45' }}>
      <p>Both plans include unlimited galleries and your choice of Vault size. With Visionary, Camera Roll helps you find photographs that belong together.</p>
      <strong>{preview ? 'Italy · Sample gallery' : 'Camera Roll · Italy'}</strong>
      {preview ? null : <>
        <p>Camera Roll groups photographs into events. Pick favourites from either sample event to make a gallery. Nothing is saved.</p>
        <div style={{ display: 'flex', gap: '8px' }}>
          {events.map((_, i) => <button type="button" class="m-btn m-btn--quiet" aria-pressed={group === i} onClick={() => setGroup(i)}>
            {group === i ? <strong>Event {i + 1}</strong> : 'Event ' + (i + 1)}
          </button>)}
        </div>
      </>}
      <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap', alignItems: 'center' }}>
        {(preview ? selected : events[group]).map(id => {
          const marked = selected.includes(id)
          const photo = <img src={'/home-demo/italy-' + id + (preview ? '-lg.jpg' : '-sm.jpg')} alt={'Italy, photograph ' + id} style={{ display: 'block', maxWidth: '100%', width: 'auto', maxHeight: preview ? '36vh' : '130px', height: 'auto', margin: 'auto' }} />
          return preview ? photo : <button type="button" aria-pressed={marked} style={{ width: '31%', padding: '3px', background: marked ? '#ff1485' : 'transparent', border: 'none' }}
            onClick={() => setSelected(marked ? selected.filter(item => item !== id) : [...selected, id])}>{photo}</button>
        })}
      </div>
      <Button variant="secondary" disabled={!selected.length} onClick={() => setPreview(!preview)}>
        {preview ? 'Back to events' : 'Preview sample gallery (' + selected.length + ')'}
      </Button>
      {start ? <>
        <p>Choose a folder to try your own photographs. Your free month starts when Camera Roll finds its first event. No automatic subscription. Galleries you make stay yours.</p>
        <Button variant="primary" disabled={busy} onClick={() => void begin()}>{busy ? 'Looking for events…' : 'Try my photographs for one month'}</Button>
      </> : <p>The sample is always available. Exploring it never starts a trial.</p>}
      {note ? <p role="status">{note}</p> : null}
      {children}
    </div>
  </Sheet>
}
