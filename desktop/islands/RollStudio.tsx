import { createContext, useEffect, useMemo, useRef, useState, type Child } from 'hono/jsx'
import { invoke } from '@tauri-apps/api/core'
import {
  formatEventDateSpan,
  type EventCluster,
  type EventClusterGroup,
} from '../../packages/core/event-clustering'
import type { EventClusteringClient, EventPhoto } from '../lib/event-clustering'
import { PhotoWall, wallTile } from '../../app/components/ui/PhotoWall'

export const VisitCaptions = createContext(new Map<string, string>())
type Visit = { events: string[]; names: string[]; pick: number; area: number }
type Book = { id: string; title: string; ids: string[]; notes: Record<string, string> }
type Journal = { books: Book[]; labels: Record<string, string> }
type Counts = { ready: number; total: number; skipped?: number }
type Session = Counts & { token: string; visits: Visit[]; journal: Journal }
type Mode = 'Events' | 'Example' | 'Discovery' | 'Places' | 'Collections'
const empty = (): Book => ({ id: crypto.randomUUID(), title: '', ids: [], notes: {} })

type Dimensions = Readonly<Record<string, { width: number; height: number }>>

/** One photograph on the Library's wall. What it says and what can be done
 *  with it are drawn over it, so neighbours hang a seam apart. */
function WallPhoto({ client, id, dimensions, open, label, actions, state }: {
  client: EventClusteringClient
  id: string
  dimensions: Dimensions
  open: () => void
  label?: Child
  actions?: Child
  state?: 'added' | 'rejected'
}) {
  const [photo, setPhoto] = useState<EventPhoto | null>(null)
  useEffect(() => {
    let live = true
    void client
      .images({ ids: [id], purpose: 'thumbnail', maxPixelSize: 1024 })
      .then(([p]) => {
        if (live) setPhoto(p)
      })
      .catch(() => {})
    return () => {
      live = false
    }
  }, [id, client])
  const scale = window.devicePixelRatio || 1
  const size = dimensions[id] ?? (photo?.width && photo.height ? photo : { width: 3, height: 2 })
  return (
    <div role="listitem" class={'roll-tile' + (state ? ' is-' + state : '')} {...wallTile(size.width, size.height)}>
      <button type="button" class="roll-open" aria-label="View photograph" onClick={open}>
        {photo?.src ? (
          <img
            src={photo.src}
            alt=""
            style={{
              maxInlineSize: 'min(100%, ' + photo.width / scale + 'px)',
              maxBlockSize: 'min(100%, ' + photo.height / scale + 'px)',
            }}
          />
        ) : photo ? (
          <span class="m-note">Unavailable</span>
        ) : null}
      </button>
      {label ? <div class="roll-label">{label}</div> : null}
      {actions ? <div class="roll-actions">{actions}</div> : null}
    </div>
  )
}

export default function RollStudio({
  owner,
  client,
  clusters,
  example,
  marked,
  dimensions = {},
  onOpen,
  onMark,
  children,
  send = invoke,
}: {
  send?: typeof invoke
  owner: string
  client: EventClusteringClient
  clusters: EventCluster[]
  example: { id: string } | null
  marked: string[]
  dimensions?: Dimensions
  onOpen: (group: EventClusterGroup, index: number) => void
  onMark: (ids: string[]) => void
  children: Child
}) {
  const [session, setSession] = useState<Session | null>(null)
  const [mode, setMode] = useState<Mode>('Events')
  const [book, setBook] = useState<Book>(empty)
  const [seed, setSeed] = useState<string[]>([])
  const [negative, reject] = useState<string[]>([])
  const [results, show] = useState<string[]>([])
  const [engine, setEngine] = useState('dino')
  const [area, setArea] = useState('all')
  const [message, say] = useState('')
  const [busy, setBusy] = useState(false)
  const [running, setRunning] = useState(false)
  const [limit, setLimit] = useState(24)
  const [returns, setReturns] = useState(false)
  const [dirty, edit] = useState(false)
  const [noting, note] = useState<string | null>(null)
  const live = useRef(true),
    run = useRef(false),
    generation = useRef(0)
  const byId = useMemo(() => new Map(clusters.map((e) => [e.id, e])), [clusters])
  const members = useMemo(
    () => new Map(clusters.flatMap((e) => e.itemIds.map((id) => [id, e] as const))),
    [clusters]
  )
  useEffect(() => {
    live.current = true
    void send<Session>('roll_lab', { action: 'open', owner })
      .then((s) => {
        if (live.current) setSession(s)
      })
      .catch(() => say('Search and places could not open. Rescan Camera Roll.'))
    return () => {
      live.current = false
      run.current = false
      generation.current++
    }
  }, [])
  const call = <T,>(action: string, args: Record<string, unknown> = {}) =>
    send<T>('roll_lab', { owner, token: session?.token, action, ...args })
  const switchMode = (m: Mode) => {
    generation.current++
    setBusy(false)
    setMode(m)
    note(null)
    setLimit(24)
    say('')
  }
  function start(ids: string[]) {
    if (!ids.length || ids.length > 20) {
      say('Choose between 1 and 20 examples.')
      return
    }
    switchMode('Example')
    setSeed(ids)
    reject([])
    show([])
    setArea('all')
    if (!book.ids.length) {
      setBook({ ...empty(), ids })
      edit(true)
    }
  }
  useEffect(() => {
    if (example && members.has(example.id)) start([example.id])
  }, [example])
  async function search(append = false) {
    if (!session || !seed.length) return
    const ticket = ++generation.current
    setBusy(true)
    say('')
    try {
      const seeds = mode === 'Discovery' ? [...new Set([...seed, ...book.ids.slice(-19)])].slice(0, 20) : seed
      const next = await call<{ ids: string[] }>('search', {
        seeds,
        negative: mode === 'Discovery' ? negative.slice(-40) : [],
        omit: [...book.ids, ...negative, ...(append ? results : [])],
        engine,
        area,
      })
      if (ticket !== generation.current) return
      const ids = next.ids.filter((id) => members.has(id))
      show(append ? [...results, ...ids] : ids)
      if (!ids.length) say('No further matches in the prepared photographs for this scope.')
    } catch {
      if (ticket === generation.current)
        say('Prepare the examples first. Cloud-only files cannot be searched.')
    } finally {
      if (ticket === generation.current) setBusy(false)
    }
  }
  const visual = mode === 'Discovery' || mode === 'Example'
  useEffect(() => {
    if (visual && session && seed.length && session.ready) void search()
  }, [seed, mode, area, engine, session?.token, !!session?.ready])
  async function prepare() {
    if (run.current) return
    run.current = true
    setRunning(true)
    say('')
    try {
      while (run.current && live.current) {
        const c = await call<Counts>('prepare', { seeds: seed })
        if (!live.current) break
        setSession((s) => s && { ...s, ...c })
        if (c.ready + (c.skipped ?? 0) >= c.total) break
      }
    } catch {
      say('Preparation stopped. Rescan Camera Roll to retry.')
    } finally {
      run.current = false
      if (live.current) setRunning(false)
    }
  }
  async function save(args: Record<string, unknown>) {
    try {
      const { journal } = await call<{ journal: Journal }>('save', args)
      if (!live.current) return
      setSession((s) => s && { ...s, journal })
      if (args.book) {
        edit(false)
        say('Collection saved on this Mac.')
      }
    } catch {
      say('Could not save on this Mac.')
    }
  }
  function change(next: Partial<Book>) {
    setBook({ ...book, ...next })
    edit(true)
    say('')
  }
  function load(b: Book) {
    if (dirty && book.ids.length) {
      say('Save your current collection before starting another.')
      return
    }
    setBook(b)
    reject([])
    setSeed([])
    show([])
    setLimit(24)
    say('')
  }
  function view(ids: string[], id: string) {
    const e = members.get(id)
    if (!e) return
    onOpen(
      { ...e, clusterIds: [e.id], coverItemId: id, itemIds: ids, subDays: null, isMultiDay: false },
      ids.indexOf(id)
    )
  }
  const row = {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: '10px',
    marginBlock: '12px',
  } as const
  const btn = (label: string, fn: () => void, disabled = false, active = false) => (
    <button
      type="button"
      class={active ? 'admin-button admin-button--solid' : 'admin-button'}
      disabled={disabled}
      onClick={fn}
    >
      {label}
    </button>
  )
  const act = (label: string, fn: () => void, disabled = false) => (
    <button type="button" class="roll-action" disabled={disabled} onClick={fn}>
      {label}
    </button>
  )
  const add = (ids: string[]) => change({ ids: [...new Set([...book.ids, ...ids])] })
  const { visits, captions } = useMemo(() => {
    const all = session?.visits.slice().reverse() ?? []
    const captions = new Map<string, string>()
    const groups = new Map<number, Visit[]>()
    for (const v of all) {
      for (const id of v.events) captions.set(id, session?.journal.labels[v.events[0]] ?? v.names[v.pick])
      const list = groups.get(v.area) ?? []
      list.push(v)
      groups.set(v.area, list)
    }
    const repeated = [...groups.values()]
      .filter((list) => list.length > 1)
      .map((list) => ({
        ...list[0],
        events: list
          .slice()
          .reverse()
          .flatMap((v) => v.events),
      }))
    return { visits: returns ? repeated : all, captions }
  }, [session?.visits, session?.journal, returns])
  const included = book.ids.filter((id) => members.has(id))
  return (
    <>
      {session ? (
        <nav aria-label="Camera Roll views" style={row}>
          {(['Events', 'Example', 'Discovery', 'Places', 'Collections'] as Mode[]).map((m) =>
            btn(
              m === 'Collections' && book.ids.length ? m + ' (' + book.ids.length + ')' : m,
              () => switchMode(m),
              false,
              m === mode
            )
          )}
        </nav>
      ) : null}
      {message ? (
        <p role="status" class="m-note">
          {message}
        </p>
      ) : null}
      {!session && !message ? <p class="m-note">Reading visits…</p> : null}
      {session && (visual || running) ? (
        <div style={row}>
          <span class="m-note">
            {session.ready} of {session.total} searchable
            {session.skipped ? ', ' + session.skipped + ' unavailable' : ''}
          </span>
          {running
            ? btn('Pause', () => {
                run.current = false
              })
            : session.ready < session.total
            ? btn('Prepare on this Mac', () => void prepare())
            : null}
        </div>
      ) : null}
      {session && visual ? (
        <>
          <div style={row}>
            {marked.length
              ? btn('Use marked photographs', () => {
                  start(marked)
                  if (mode === 'Discovery') setMode('Discovery')
                })
              : null}
            <select
              aria-label="Visual engine"
              value={engine}
              onChange={(e) => setEngine((e.target as HTMLSelectElement).value)}
            >
              <option value="dino">DINOv2</option>
              <option value="vision">Apple Vision</option>
              <option value="hybrid">Hybrid (experimental)</option>
            </select>
            <select
              aria-label="Search scope"
              value={area}
              onChange={(e) => setArea((e.target as HTMLSelectElement).value)}
            >
              <option value="all">Everywhere</option>
              <option value="near">Near here (1 km)</option>
              <option value="trip">This trip</option>
            </select>
            {seed.length ? btn('Refresh matches', () => void search(), busy || !session.ready) : null}
          </div>
          {!seed.length ? (
            <p class="m-note">Open a photograph in Events and choose Find more like this.</p>
          ) : (
            <div style={row}>
              <PhotoWall class="roll-wall roll-seed" role="list">
                <WallPhoto key={seed[0]} id={seed[0]} client={client} dimensions={dimensions} open={() => view(seed, seed[0])} />
              </PhotoWall>
              <span>
                {mode === 'Discovery'
                  ? 'Point at a photograph to add or reject it. Your choices guide the next matches.'
                  : 'Matches follow your original example.'}
              </span>
            </div>
          )}
          {results.length ? (
            <PhotoWall class="roll-wall" role="list">
              {results.map((id) => {
                const added = book.ids.includes(id)
                const rejected = negative.includes(id)
                return (
                  <WallPhoto
                    key={id}
                    id={id}
                    client={client}
                    dimensions={dimensions}
                    open={() => view(results, id)}
                    state={added ? 'added' : rejected ? 'rejected' : undefined}
                    actions={
                      <>
                        {rejected ? null : act(added ? 'Added' : 'Add', () => add([id]), added || busy)}
                        {added
                          ? null
                          : act(
                              rejected ? 'Undo' : 'Not this',
                              () => reject(rejected ? negative.filter((n) => n !== id) : [...negative, id]),
                              busy
                            )}
                      </>
                    }
                  />
                )
              })}
            </PhotoWall>
          ) : null}
          {results.length ? (
            <div style={row}>{btn('More matches', () => void search(true), busy)}</div>
          ) : null}
          {busy ? <p role="status">Finding photographs…</p> : null}
        </>
      ) : null}
      {session && mode === 'Places' ? (
        <>
          <div style={row}>
            {btn('Visits', () => setReturns(false), false, !returns)}
            {btn('Places you return to', () => setReturns(true), false, returns)}
          </div>
          {!visits.length ? (
            <p>{returns ? 'No repeated visits yet.' : 'No visits with embedded locations.'}</p>
          ) : null}
          <PhotoWall class="roll-wall" role="list">
            {visits.slice(0, limit).map((v) => {
              const events = v.events.map((id) => byId.get(id)).filter((e): e is EventCluster => !!e)
              if (!events.length) return null
              const ids = events.flatMap((e) => e.itemIds),
                first = events[0],
                last = events[events.length - 1]
              const at = v.names.indexOf(session.journal.labels[first.id])
              const pos = returns || at < 0 ? v.pick : at
              const adjust = (n: number) => void save({ event: first.id, label: v.names[n] })
              return (
                <WallPhoto
                  key={first.id}
                  id={first.coverItemId}
                  client={client}
                  dimensions={dimensions}
                  open={() =>
                    onOpen(
                      {
                        ...first,
                        clusterIds: v.events,
                        itemIds: ids,
                        endDate: last.endDate,
                        isMultiDay: events.length > 1 || first.isMultiDay,
                      },
                      0
                    )
                  }
                  label={
                    <>
                      <strong>{v.names[pos]}</strong>
                      <span>
                        {formatEventDateSpan({
                          ...first,
                          endDate: last.endDate,
                          isMultiDay: events.length > 1 || first.isMultiDay,
                        })}
                      </span>
                    </>
                  }
                  actions={
                    returns ? null : (
                      <>
                        {act('Broader', () => adjust(pos - 1), pos === 0)}
                        {act('Narrower', () => adjust(pos + 1), pos === v.names.length - 1)}
                      </>
                    )
                  }
                />
              )
            })}
          </PhotoWall>
          {limit < visits.length ? btn('Show more visits', () => setLimit(limit + 24)) : null}
          <p class="m-note">
            © OpenStreetMap contributors, Overture Maps Foundation. Divisions 2026-12-16.0 (ODbL 1.0).
            Includes geoBoundaries, Esri Community Maps contributors and LINZ (CC BY 4.0).
          </p>
        </>
      ) : null}
      {session && mode === 'Collections' ? (
        <>
          <div style={row}>
            {session.journal.books.map((b) => btn(b.title, () => load(b), false, book.id === b.id))}
            {btn('New collection', () => load(empty()))}
            {included.length ? btn('Start a variation', () => {
              if (dirty) { say('Save your collection before starting a variation.'); return }
              setBook({ ...book, id: crypto.randomUUID(), title: '' })
              reject([])
              edit(true)
              say('')
            }) : null}
          </div>
          <div style={row}>
            <input
              placeholder="Collection name"
              aria-label="Collection name"
              maxLength={120}
              value={book.title}
              onInput={(e) => change({ title: (e.target as HTMLInputElement).value })}
            />
            {marked.length ? btn('Add marked', () => add(marked)) : null}
            {btn(
              'Save collection',
              () => void save({ book: { ...book, title: book.title.trim() } }),
              !dirty || !book.title.trim() || !included.length || included.length !== book.ids.length
            )}
            {included.length ? btn('Mark collection for gallery', () => onMark(included)) : null}
            {included.length
              ? btn('New suggestions', () => {
                  start(included.slice(0, 20))
                  setMode('Discovery')
                })
              : null}
          </div>
          {included.length !== book.ids.length ? (
            <p>Some originals are unavailable. Reconnect them before saving.</p>
          ) : null}
          {dirty && included.length ? <p class="m-note">Save before leaving Camera Roll or rescanning.</p> : null}
          {!included.length ? (
            <p class="m-note">Add photographs from a search or mark them in Events.</p>
          ) : null}
          {noting && included.includes(noting) ? (
            <section
              class="event-create-sheet"
              role="dialog"
              aria-modal="true"
              aria-label="Private note"
              onKeyDown={(e: KeyboardEvent) => {
                if (e.key !== 'Escape') return
                e.stopPropagation()
                note(null)
              }}
            >
              <div class="event-create-card">
                <label class="event-create-field">
                  <span>Private note</span>
                  <textarea
                    autofocus
                    rows={5}
                    maxLength={5000}
                    value={book.notes[noting] ?? ''}
                    onInput={(e) =>
                      change({ notes: { ...book.notes, [noting]: (e.target as HTMLTextAreaElement).value } })
                    }
                  />
                </label>
                <div class="event-create-actions">{btn('Done', () => note(null))}</div>
              </div>
            </section>
          ) : null}
          <PhotoWall class="roll-wall" role="list">
            {included.slice(0, limit).map((id) => (
              <WallPhoto
                key={id}
                id={id}
                client={client}
                dimensions={dimensions}
                open={() => view(included, id)}
                label={book.notes[id] ? <span>{book.notes[id]}</span> : undefined}
                actions={
                  <>
                    {act(book.notes[id] ? 'Edit note' : 'Add note', () => note(id))}
                    {act('Remove', () => {
                      const notes = { ...book.notes }
                      delete notes[id]
                      change({ notes, ids: book.ids.filter((i) => i !== id) })
                    })}
                  </>
                }
              />
            ))}
          </PhotoWall>
          {limit < included.length ? btn('Show more photographs', () => setLimit(limit + 24)) : null}
        </>
      ) : null}
      {mode === 'Events' || !session ? (
        <VisitCaptions.Provider value={captions}>{children}</VisitCaptions.Provider>
      ) : null}
    </>
  )
}
