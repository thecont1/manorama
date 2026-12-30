import { createContext, useEffect, useMemo, useRef, useState, type Child } from 'hono/jsx'
import { invoke } from '@tauri-apps/api/core'
import { createPortal } from 'hono/jsx/dom'
import { desktopVault } from '../lib/vault'
import {
  formatEventDateSpan,
  type EventCluster,
  type EventClusterGroup,
} from '../../packages/core/event-clustering'
import type { EventClusteringClient, EventPhoto } from '../lib/event-clustering'
import { PhotoWall, wallTile } from '../../app/components/ui/PhotoWall'
import { GalleryMark } from '../../app/components/events/GalleryMarks'

import { PhotoChoices, type Explore } from '../../app/components/events/PhotoChoices'
import { Sheet } from '../../app/components/ui/Sheet'

import { indexStacks, leadFrame, wallStacks, type StackIndex } from '../../app/components/events/roll-stacks'
import { StackNotice, stackChoices, useStackGesture, type StackEditor, type StackGesture } from '../../app/components/events/StackControls'

type Lens = 'Example' | 'Discovery'
type Place = { key: number; name: string; ids: string[]; children: Place[] }
export const ExploreContext = createContext<Explore | undefined>(undefined)
type Options = [string, () => void][]
export const CaptionOptions = createContext<(event: string) => Options>(() => [])
export function enginePreference() {
  try {
    const name = localStorage.getItem('roll.engine')
    if (name === 'vision' || name === 'dino') return name
  } catch {}
  return 'hybrid'
}

function Next({ more, advance }: { more: boolean; advance: () => void }) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!more || !ref.current || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          observer.disconnect()
          advance()
        }
      },
      { rootMargin: '480px' }
    )
    observer.observe(ref.current)
    return () => observer.disconnect()
  }, [more, advance])
  return more ? <div ref={ref} class="roll-next" aria-hidden="true" /> : null
}

export const VisitCaptions = createContext(new Map<string, string>())
type Visit = { events: string[]; names: string[]; pick: number; area: number }
type Book = {
  lens?: Lens
  seeds?: string[]
  excluded?: string[]
  area?: string
  previews?: string[]
  id: string
  title: string
  ids: string[]
  notes: Record<string, string>
}
type Journal = { books: Book[]; labels: Record<string, string>; eventGroups?: string[][] }
type Wall = { stacks: string[][]; covers?: string[]; canUndo?: boolean }
export type RollEditor = StackEditor & {
  eventGroups: string[][]
  saveEvents: (groups: string[][]) => void
}
export type RollPosition = { destination: Destination; placeKeys: number[]; bookId?: string }
type Counts = { ready: number; total: number; skipped?: number }
type Session = Counts & Wall & {
  token: string
  places: Place[]
  visits: Visit[]
  journal: Journal
}
const destinationsList = ['Photographs', 'Places', 'Collections'] as const
type Destination = typeof destinationsList[number]
const localRoll: typeof invoke = <T,>(command: string, args?: Parameters<typeof invoke>[1]) => {
  const body = args as Record<string, unknown>
  if (body.action === 'search' || body.action === 'wall') return invoke<T>(command, args)
  return desktopVault.withCameraRoll<T>((room) => invoke(command, { ...body, room }))
}
const empty = (): Book => ({ id: crypto.randomUUID(), title: '', ids: [], notes: {} })

type Dimensions = Readonly<Record<string, { width: number; height: number }>>

/** One photograph on the Library's wall. What it says and what can be done
 *  with it are drawn over it, so neighbours hang a seam apart. */
function WallPhoto({
  client,
  id,
  dimensions,
  open,
  label,
  actions,
  state,
  title,
  gesture,
}: {
  gesture?: StackGesture
  client: EventClusteringClient
  id: string
  dimensions: Dimensions
  open: () => void
  title?: string
  label?: Child
  actions?: Child
  state?: 'added' | 'rejected'
}) {
  const node = useRef<HTMLDivElement>(null)
  const [photo, setPhoto] = useState<EventPhoto | null | undefined>(undefined)
  const measured = useRef<{ width: number; height: number } | null>(null)
  useEffect(() => {
    let live = true
    let request = 0
    const load = () => {
      const ticket = ++request
      void client
        .images({ ids: [id], purpose: 'thumbnail', maxPixelSize: 1024 })
        .then(([p]) => {
          if (!live || ticket !== request) return
          if (p?.width && p.height) measured.current = { width: p.width, height: p.height }
          setPhoto(p ?? null)
        })
        .catch(() => {
          if (live && ticket === request) setPhoto(null)
        })
    }
    const observer =
      typeof IntersectionObserver === 'undefined'
        ? null
        : new IntersectionObserver(
            (entries) => {
              if (!live) return
              if (entries.at(-1)?.isIntersecting) load()
              else if (request) {
                // Keep geometry, not decoded images, far behind the reader.
                request++
                setPhoto(undefined)
              }
            },
            { rootMargin: '900px' }
          )
    if (observer && node.current) observer.observe(node.current)
    else load()
    return () => {
      observer?.disconnect()
      live = false
    }
  }, [id, client])
  const scale = window.devicePixelRatio || 1
  const size = dimensions[id] ?? measured.current ?? { width: 3, height: 2 }
  return (
    <div
      ref={node}
      role="listitem"
      class={'roll-tile' + (state ? ' is-' + state : '')}
      {...wallTile(size.width, size.height)}
    >
      <button type="button" class="roll-open" aria-label={title ?? 'View photograph'} {...(gesture ? gesture(id, open) : { onClick: open })}>
        {photo?.src ? (
          <img
            draggable={false}
            src={photo.src}
            alt=""
            style={{
              maxInlineSize: 'min(100%, ' + photo.width / scale + 'px)',
              maxBlockSize: 'min(100%, ' + photo.height / scale + 'px)',
            }}
          />
        ) : photo !== undefined ? (
          <span class="m-note">Unavailable</span>
        ) : null}
      </button>
      {label ? <div class="roll-label">{label}</div> : null}
      <GalleryMark id={id} cover={!!title} />
      {actions ? <div class="roll-actions">{actions}</div> : null}
    </div>
  )
}

export default function RollStudio({
  owner,
  legacyOwner,
  client,
  clusters,
  eventCount = clusters.length,
  example,
  marked,
  dimensions = {},
  onOpen,
  onEditor,
  position,
  onMark,
  children,
  send = localRoll,
}: {
  send?: typeof invoke
  owner: string
  legacyOwner?: string
  client: EventClusteringClient
  clusters: EventCluster[]
  eventCount?: number
  example: { id: string; lens?: Lens } | null
  marked: string[]
  dimensions?: Dimensions
  onOpen: (group: EventClusterGroup, index: number, expanded?: boolean, direct?: boolean, title?: string) => void
  onEditor?: (editor: RollEditor | undefined) => void
  position?: { current: RollPosition | null }
  onMark: (ids: string[]) => void
  children: Child
}) {
  const [session, setSession] = useState<Session | null>(null)
  const [book, setBook] = useState<Book | null>(null)
  const [places, path] = useState<Place[]>([])
  const [results, show] = useState<string[]>([])
  const [end, finish] = useState(false)
  const [destination, go] = useState<Destination>('Photographs')
  const [showKeptFrames, setShowKeptFrames] = useState(false)
  const [rail, setRail] = useState<HTMLElement | null>(null)
  const [pass, refine] = useState(0)
  const [editor, edit] = useState<{ id?: string; text: string } | null>(null)
  const [failed, retry] = useState<Book | null>(null)
  const [message, say] = useState('')
  const [busy, setBusy] = useState(false)
  const [running, setRunning] = useState(false)
  const [limit, setLimit] = useState(24)
  const [lastPass, setLastPass] = useState<string | null>(null)
  const [stackBusy, setStackBusy] = useState(false)
  const [notice, notify] = useState('')
  const editing = useRef(false)
  const preserve = useRef<string[]>([])
  const live = useRef(true),
    run = useRef(false),
    generation = useRef(0)
  const members = useMemo(
    () => new Map(clusters.flatMap((e) => e.itemIds.map((id) => [id, e] as const))),
    [clusters]
  )
  useEffect(() => {
    live.current = true
    setRail(document.getElementById('roll-destinations'))
    void send<Session>('roll_lab', { action: 'open', owner, ...(legacyOwner ? { legacyOwner } : {}) })
      .then((s) => {
        if (!live.current) return
        const previous = position?.current
        if (previous) {
          go(previous.destination)
          const restored: Place[] = []
          let options = s.places
          for (const key of previous.placeKeys) {
            const match = options.find(p => p.key === key)
            if (!match) break
            restored.push(match)
            options = match.children
          }
          path(restored)
          setBook(s.journal.books.find(b => b.id === previous.bookId) ?? null)
        }
        setSession(s)
      })
      .catch(() => say('The Camera Roll index could not open. Check Vault space and rescan.'))
    return () => {
      live.current = false
      run.current = false
      generation.current++
      onEditor?.(undefined)
    }
  }, [])
  useEffect(() => {
    if (position && session) position.current = { destination, placeKeys: places.map(p => p.key), bookId: book?.id }
  }, [session?.token, destination, places, book?.id])
  const call = <T,>(action: string, args: Record<string, unknown> = {}) =>
    send<T>('roll_lab', { owner, token: session?.token, action, ...args })
  const top = useRef<HTMLDivElement>(null)
  const writes = useRef(Promise.resolve())
  const pending = useRef(false)
  const drafts = useRef(new Map<string, Book>())
  const engine = enginePreference()
  const captions = useMemo(() => {
    const map = new Map<string, string>()
    for (const v of session?.visits ?? [])
      for (const id of v.events) map.set(id, session?.journal.labels[v.events[0]] ?? v.names[v.pick])
    return map
  }, [session?.visits, session?.journal.labels])
  function captionOptions(event: string): Options {
    const visit = session?.visits.find((v) => v.events.includes(event))
    if (!visit) return []
    const pos = visit.names.indexOf(captions.get(event) ?? '')
    const adjust = (label: string) => () => {
      writes.current = writes.current.then(async () => {
        try {
          const { journal } = await call<{ journal: Journal }>('save', { event: visit.events[0], label })
          if (live.current) setSession((s) => s && { ...s, journal })
        } catch {
          if (live.current) say('The place name could not be saved.')
        }
      })
    }
    const options: Options = []
    if (pos > 0) options.push(['Broader: ' + visit.names[pos - 1], adjust(visit.names[pos - 1])])
    if (pos >= 0 && pos + 1 < visit.names.length)
      options.push(['Narrower: ' + visit.names[pos + 1], adjust(visit.names[pos + 1])])
    return options
  }
  function reset() {
    preserve.current = []
    ++generation.current
    pending.current = false
    setBusy(false)
    show([])
    finish(false)
    say('')
    edit(null)
    setLastPass(null)
    setLimit(24)
    top.current?.scrollIntoView?.({ block: 'start' })
  }
  function openBook(wanted: Book | null) {
    // The journal lags a save in flight; its copy would undo that change.
    const next = wanted && (drafts.current.get(wanted.id) ?? wanted)
    // Nothing about the query changes, so nothing would refill the results.
    if (next && next.id === book?.id) {
      top.current?.scrollIntoView?.({ block: 'start' })
      return
    }
    reset()
    setBook(next)
    setShowKeptFrames(false)
    path([])
  }
  function navigate(next: Destination) {
    openBook(null)
    go(next)
  }
  function store(next: Book) {
    drafts.current.set(next.id, next)
    setBook(next)
    writes.current = writes.current.then(async () => {
      try {
        const { journal } = await call<{ journal: Journal }>('save', { book: next })
        if (drafts.current.get(next.id) === next) drafts.current.delete(next.id)
        if (live.current) {
          setSession((s) => s && { ...s, journal })
          retry((old) => (old?.id === next.id ? null : old))
        }
      } catch {
        if (live.current) retry(next)
      }
    })
  }
  function begin(ids: string[], lens: Lens, variation = false) {
    if (!ids.length || !session) return
    const e = members.get(ids[0])
    if (!e) return
    const place = session.places?.find((p) => p.ids.includes(ids[0]))?.name ?? captions.get(e.id)
    const title = [place, formatEventDateSpan(e)].filter(Boolean).join(' · ').slice(0, 120)
    const books = [...drafts.current.values(), ...session.journal.books.filter((b) => !drafts.current.has(b.id))]
    const same = books.find(
      (b) => b.lens === lens && ids.length === 1 && b.seeds?.length === 1 && b.seeds[0] === ids[0]
    )
    if (same && !variation) {
      openBook(same)
      return
    }
    const next = { ...empty(), title, lens, ids, seeds: ids.slice(0, 20) }
    openBook(next)
    store(next)
  }
  const explore: Explore = (id, lens) => begin([id], lens)
  const handled = useRef<typeof example>(null)
  useEffect(() => {
    if (example && session && example !== handled.current) {
      handled.current = example
      explore(example.id, example.lens ?? 'Example')
    }
  }, [example, session?.token])
  const included = useMemo(() => book?.ids.filter((id) => members.has(id)) ?? [], [book?.ids, members])
  const missing = !!book && included.length !== book.ids.length
  const guided = book?.lens === 'Discovery'
  const feedback = JSON.stringify([included, book?.excluded])
  const latest = useRef(book)
  latest.current = book
  async function search(append = false) {
    if (!session?.ready || !book?.lens || pending.current || missing) return
    const ticket = ++generation.current
    pending.current = true
    setBusy(true)
    say('')
    const original = (book.seeds ?? included).filter((id) => included.includes(id))
    const seeds = guided
      ? [...new Set([original[0] ?? included[0], ...included.slice(-19)])]
      : original.slice(0, 20)
    const negative = book.excluded ?? []
    // Only refresh from the point of the decision onwards. Throwing away
    // several pages above the pointer would catapult the reader to the top.
    const prefix = append ? results : preserve.current.filter(id => !included.includes(id) && !negative.includes(id))
    preserve.current = []
    try {
      const answer = await call<{ ids: string[] }>('search', {
        seeds: seeds.length ? seeds : [included[0]],
        engine,
        area: book.area ?? 'all',
        negative: guided ? negative : [],
        kept: guided ? included : [],
        omit: [...included, ...negative, ...prefix],
      })
      if (ticket !== generation.current) return
      const current = latest.current
      if (!current || current.id !== book.id) return
      const ids = answer.ids.filter(
        (id) => members.has(id) && !current.ids.includes(id) && !current.excluded?.includes(id)
      )
      const next = [...new Set([...prefix, ...ids])]
      show(next)
      finish(!ids.length || answer.ids.length < 24 || (append && next.length === results.length))
      if (!append) {
        const previews = next.slice(0, 6)
        if (JSON.stringify(previews) !== JSON.stringify(current.previews ?? []))
          store({ ...current, previews })
      }
    } catch {
      if (ticket === generation.current) {
        finish(true)
        say('No matches yet. Check that the original is on this Mac and prepared for search.')
      }
    } finally {
      if (ticket === generation.current) {
        pending.current = false
        setBusy(false)
      }
    }
  }
  useEffect(() => {
    ++generation.current
    pending.current = false
    setBusy(false)
    finish(false)
    if (book?.lens && session?.ready) void search()
  }, [book?.id, book?.lens, book?.area, feedback, pass, !!session?.ready, running, engine, session?.stacks])
  async function prepare() {
    if (run.current) return
    run.current = true
    setRunning(true)
    say('')
    try {
      while (run.current && live.current) {
        const c = await call<Counts>('prepare', { seeds: latest.current?.ids.slice(0, 20) ?? [] })
        if (!live.current) break
        setSession((s) => s && { ...s, ...c })
        if (c.ready + (c.skipped ?? 0) >= c.total) break
      }
      if (live.current) {
        const wall = await call<Wall>('wall')
        if (live.current) setSession((s) => s && { ...s, ...wall })
      }
    } catch {
      say('Preparation stopped. Check Vault space and rescan to retry.')
    } finally {
      run.current = false
      if (live.current) setRunning(false)
    }
  }
  function view(ids: string[], id: string, expanded = false, title?: string) {
    const e = members.get(id)
    if (!e) return
    onOpen(
      { ...e, clusterIds: [e.id], coverItemId: id, itemIds: ids, subDays: null, isMultiDay: false },
      ids.indexOf(id), expanded, !expanded, title ?? (book ? book.title : place?.name)
    )
  }

  const place = places.at(-1)
  const tile = (
    id: string,
    ids: string[],
    actions?: Child,
    label?: Child,
    open = () => view(ids, id),
    title?: string,
    state?: 'added' | 'rejected',
    gesture?: StackGesture
  ) => (
    <WallPhoto
      key={id}
      id={id}
      dimensions={dimensions}
      client={client}
      open={open}
      actions={actions}
      label={label}
      title={title}
      state={state}
      gesture={gesture}
    />
  )
  const text = (label: string, run: () => void, disabled = false) => (
    <button type="button" class="roll-link" disabled={disabled} onClick={run}>
      {label}
    </button>
  )
  const destinations = (items: Place[]) => (
    <PhotoWall class="roll-wall roll-map" role="list">
      {items.slice(0, limit).map((p) => {
        // Prefer the middle of a substantial outing, not an airport at
        // either end. This only chooses the cover, never the reading order.
        const outings = new Map<string, string[]>()
        for (const item of p.ids) {
          const key = members.get(item)?.id ?? item
          if (!outings.has(key)) outings.set(key, [])
          outings.get(key)!.push(item)
        }
        const outing = [...outings.values()].sort((a, b) => b.length - a.length)[0]
        const id = outing[Math.floor(outing.length / 2)]
        return tile(
          id,
          p.ids,
          <PhotoChoices id={id} explore={explore} extra={[['View photographs', () => view(p.ids, id, false, p.name)]]} />,
          <>
            <strong>{p.name}</strong>
            <span>
              {p.ids.length.toLocaleString()} {p.ids.length === 1 ? 'photograph' : 'photographs'}
            </span>
          </>,
          () => {
            reset()
            path([...places, p])
          },
          p.name
        )
      })}
    </PhotoWall>
  )
  const credit = (
    <p class="m-note roll-credit">
      © OpenStreetMap contributors, Overture Maps Foundation. Divisions 2026-12-16.0 (ODbL 1.0). Includes
      geoBoundaries, Esri Community Maps contributors and LINZ (CC BY 4.0).
    </p>
  )
  const books = session?.journal.books ?? []
  const roots = session?.places ?? []
  const stackIndex = useMemo(() => indexStacks(session?.stacks, session?.covers), [session?.stacks, session?.covers])
  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => notify(''), 5500)
    return () => clearTimeout(timer)
  }, [notice])
  const controls = useMemo<RollEditor | undefined>(() => session ? {
    index: stackIndex, busy: stackBusy, notice, canUndo: !!session.canUndo,
    eventGroups: session.journal.eventGroups ?? [],
    saveEvents(eventGroups) {
      writes.current = writes.current.then(async () => {
        try {
          const { journal } = await call<{journal: Journal}>('save', { eventGroups })
          if (live.current) setSession(s => s && { ...s, journal })
        } catch { if (live.current) notify('Event changes could not be saved.') }
      })
    },
    edit(operation, id, source, individual) {
      if (editing.current || !live.current) return
      editing.current = true
      setStackBusy(true)
      notify('')
      writes.current = writes.current.then(async () => {
        try {
          const wall = await call<Wall>('stack', { operation, id, source, individual })
          if (!live.current) return
          setSession(s => s && { ...s, ...wall })
          notify(({ merge: 'Stacked', cover: 'Representative changed', ungroup: 'Ungrouped',
            remove: 'Removed from stack', undo: 'Stack edit undone' })[operation])
        } catch {
          if (live.current) notify('Stack unchanged. Could not save to the Vault.')
        } finally {
          editing.current = false
          if (live.current) setStackBusy(false)
        }
      })
    },
  } : undefined, [stackIndex, session?.token, session?.canUndo, session?.journal.eventGroups, notice, stackBusy])
  useEffect(() => { onEditor?.(controls) }, [controls])
  const placeGesture = useStackGesture(controls, place)
  const keptGesture = useStackGesture(controls, book?.id, showKeptFrames)
  const resultGesture = useStackGesture(controls, results)
  const keptGroups = useMemo(() => wallStacks(included, stackIndex), [included, stackIndex])
  const kept = showKeptFrames ? included : keptGroups.map(group => leadFrame(group, stackIndex))
  const navigation = (
    <nav class="roll-destinations" aria-label="Browse Camera Roll">
      {destinationsList.map((name) => (
        <button
          key={name}
          type="button"
          aria-current={!book && destination === name ? 'page' : undefined}
          onClick={() => navigate(name)}
        >
          {name}{' '}
          <span>
            (
            {name === 'Photographs'
              ? eventCount.toLocaleString()
              : name === 'Places'
              ? roots.length
              : books.length}
            )
          </span>
        </button>
      ))}
      {books.map((b) => (
        <button
          key={b.id}
          type="button"
          class="roll-book-link"
          aria-current={book?.id === b.id ? 'page' : undefined}
          onClick={() => openBook(b)}
        >
          {b.title}
        </button>
      ))}
    </nav>
  )
  const all = place?.ids ?? []
  const placeGroups = useMemo(() => wallStacks(place?.ids ?? [], stackIndex), [place, stackIndex])
  const placeLeads = useMemo(() => placeGroups.map(group => leadFrame(group, stackIndex)), [placeGroups, stackIndex])
  const matches = useMemo(() => wallStacks(results, stackIndex).map(([id]) => id), [results, stackIndex])
  const action = (label: string, run: () => void) => (
    <button type="button" class="roll-action" onClick={run}>
      {label}
    </button>
  )
  return (
    <div ref={top} class="roll-studio">
      <StackNotice editor={controls} />
      {rail ? createPortal(navigation, rail) : navigation}
      {rail ? (
        <div class="roll-compact-nav">
          <select
            aria-label="Browse Camera Roll"
            value={book ? 'Collections' : destination}
            onChange={(e) => navigate((e.target as HTMLSelectElement).value as Destination)}
          >
            {destinationsList.map((name) => (
              <option value={name}>{name}</option>
            ))}
          </select>
        </div>
      ) : null}
      {failed ? (
        <p role="alert">
          Changes to {failed.title} haven’t been saved. {text('Try again', () => store(failed))}
        </p>
      ) : null}
      {message ? <p role="status">{message}</p> : null}
      {session &&
      (running || ((book?.lens || destination === 'Photographs') && session.ready < session.total)) ? (
        <div class="roll-line m-note">
          {session.ready.toLocaleString()} of {session.total.toLocaleString()} searchable
          {session.skipped ? ', ' + session.skipped + ' unavailable' : ''}
          {running
            ? text('Pause', () => {
                run.current = false
              })
            : text('Prepare on this Mac', () => void prepare())}
        </div>
      ) : null}
      {book ? (
        <>
          <div class="roll-line roll-return">
            {text('‹ Camera Roll', () => openBook(null))}
            <span class="m-note">{book.lens ?? 'Collection'}</span>
            {book.lens && !missing ? text('Refresh matches', () => refine(n => n + 1), busy) : null}
            {lastPass ? text('Undo dismissal', () => {
              store({ ...book, excluded: book.excluded?.filter(id => id !== lastPass) })
              setLastPass(null)
            }) : null}
          </div>
          <div class={included.length === 1 ? 'roll-intro roll-intro-single' : 'roll-intro'}>
            <div class="roll-line">
              <h2 class="lib-section-title">{book.title}</h2>
              <PhotoChoices
                id={included[0]}
                title="Collection options"
                extra={[
                  ['Rename…', () => edit({ text: book.title })],
                  ...(included.length
                    ? ([
                        ['Start a variation', () => begin(included, 'Discovery', true)],
                        [
                          guided ? 'Follow the original example' : 'Discovery',
                          () => {
                            show([])
                            store({ ...book, lens: guided ? 'Example' : 'Discovery' })
                          },
                        ],
                        ['Mark collection for gallery', () => onMark([...new Set([...marked, ...included])])],
                        ...(marked.length
                          ? [
                              [
                                'Add marked',
                                () => store({ ...book, ids: [...new Set([...book.ids, ...marked])] }),
                              ],
                            ]
                          : []),
                      ] as [string, () => void][])
                    : []),
                ]}
              />
            </div>
            {keptGroups.length < included.length
              ? text(showKeptFrames ? 'Group similar photographs' : 'Show every frame', () => setShowKeptFrames(!showKeptFrames))
              : null}
            <PhotoWall class="roll-wall roll-kept" role="list">
              {kept.slice(0, limit).map((id) =>
                tile(
                  id,
                  kept,
                  <PhotoChoices
                    id={id}
                    explore={explore}
                    extra={
                      missing
                        ? []
                        : [
                            ...stackChoices(controls, id),
                            [
                              book.notes[id] ? 'Edit note' : 'Add note',
                              () => edit({ id, text: book.notes[id] ?? '' }),
                            ],
                            ...(included.length > 1
                              ? [
                                  [
                                    'Remove from collection',
                                    () => {
                                      const notes = { ...book.notes }
                                      delete notes[id]
                                      store({
                                        ...book,
                                        notes,
                                        ids: included.filter((x) => x !== id),
                                        seeds: book.seeds?.filter((x) => x !== id),
                                      })
                                    },
                                  ] as [string, () => void],
                                ]
                              : []),
                          ]
                    }
                  />,
                  book.notes[id] ? <span>{book.notes[id]}</span> : undefined,
                  undefined, undefined, undefined, keptGesture
                )
              )}
            </PhotoWall>
          </div>
          {missing ? <p role="alert">Reconnect the missing originals to edit this collection.</p> : null}
          <Next more={limit < kept.length} advance={() => setLimit((n) => n + 36)} />
          {book.lens && !missing ? (
            <>
              <div class="roll-line">
                <h3>{guided ? 'Following your choices' : 'More like this'}</h3>
                {book.excluded?.length || included.length > 1
                  ? text(
                      'Refine collection',
                      () => {
                        if (!guided) store({ ...book, lens: 'Discovery' })
                        show([])
                        refine((n) => n + 1)
                      },
                      busy
                    )
                  : null}
                <select
                  aria-label="Where to look"
                  value={book.area ?? 'all'}
                  onChange={(e) => {
                    show([])
                    store({ ...book, area: (e.target as HTMLSelectElement).value })
                  }}
                >
                  <option value="all">Everywhere</option>
                  <option value="near">Nearby</option>
                  <option value="trip">This trip</option>
                </select>
              </div>
              <PhotoWall class="roll-wall" role="list">
                {matches.map((id) => {
                  const kept = included.includes(id),
                    no = book.excluded ?? [],
                    rejected = no.includes(id)
                  return tile(
                    id,
                    matches,
                    <>
                      {kept ? (
                        <span class="roll-action">Kept</span>
                      ) : rejected ? (
                        action('Undo', () => store({ ...book, excluded: no.filter((x) => x !== id) }))
                      ) : (
                        <>
                          {action('Keep', () => {
                            preserve.current = results.slice(0, results.indexOf(id))
                            store({ ...book, ids: [...included, id] })
                          })}
                          {action('Not this', () => {
                            preserve.current = results.slice(0, results.indexOf(id))
                            setLastPass(id)
                            store({
                              ...book,
                              excluded: [...no, id],
                              previews: book.previews?.filter((x) => x !== id),
                            })
                          })}
                        </>
                      )}
                      <PhotoChoices id={id} explore={explore} extra={stackChoices(controls, id)} />
                    </>,
                    undefined,
                    undefined,
                    undefined,
                    kept ? 'added' : rejected ? 'rejected' : undefined, resultGesture
                  )
                })}
              </PhotoWall>
              {busy ? (
                <p class="m-note" role="status">
                  Looking through your photographs…
                </p>
              ) : null}
              {end && !results.length && !message ? <p class="m-note">No other matches here.</p> : null}
              <Next more={!!results.length && !end && !busy} advance={() => void search(true)} />
            </>
          ) : null}
          {editor ? (
            <Sheet open title={editor.id ? 'Private note' : 'Rename collection'} onClose={() => edit(null)}>
              <label class="event-create-field">
                {editor.id ? 'Note' : 'Name'}
                <textarea
                  rows={editor.id ? 5 : 1}
                  maxLength={editor.id ? 5000 : 120}
                  value={editor.text}
                  onInput={(e) => edit({ ...editor, text: (e.target as HTMLTextAreaElement).value })}
                />
              </label>
              {text(
                'Done',
                () => {
                  store(
                    editor.id
                      ? { ...book, notes: { ...book.notes, [editor.id]: editor.text } }
                      : { ...book, title: editor.text.trim() }
                  )
                  edit(null)
                },
                !editor.id && !editor.text.trim()
              )}
            </Sheet>
          ) : null}
        </>
      ) : place ? (
        <>
          <div class="roll-line roll-return">
            {text('‹ Places', () => {
              reset()
              path([])
            })}
            {places.slice(0, -1).map((p, i) =>
              text(p.name, () => {
                reset()
                path(places.slice(0, i + 1))
              })
            )}
          </div>
          <h2 class="lib-section-title">
            {place.name} <span class="lib-hidden-count">({all.length.toLocaleString()})</span>
          </h2>
          {place.children.length ? (
            <>
              <details class="roll-parts" open>
                <summary>Within {place.name}</summary>
                {destinations(place.children)}
                <Next more={limit < place.children.length} advance={() => setLimit((n) => n + 24)} />
              </details>
              <h3>Photographs</h3>
            </>
          ) : null}
          <PhotoWall class="roll-wall" role="list">
            {placeGroups.slice(0, limit).map((frames) => {
              const id = leadFrame(frames, stackIndex)
              if (frames.length === 1) return tile(id, placeLeads, <PhotoChoices id={id} explore={explore} extra={stackChoices(controls,id)} />,
                undefined, undefined, undefined, undefined, placeGesture)
              const open = () => view(frames, id, true)
              return tile(id, frames,
                <PhotoChoices id={id} explore={explore} extra={[['View photograph', () => view(placeLeads, id)], [`See all ${frames.length} frames`, open], ...stackChoices(controls,id)]} />,
                <strong class="roll-stack">{frames.length} frames</strong>, open,
                `View stack of ${frames.length} photographs`, undefined, placeGesture)
            })}
          </PhotoWall>
          <Next more={limit < placeGroups.length} advance={() => setLimit((n) => n + 36)} />
          {credit}
        </>
      ) : (
        <>
          {destination === 'Collections' && books.length ? (
            <section>
              <h2 class="lib-section-title">Collections</h2>
              {books.map((b) => {
                const strip = wallStacks(
                  [...new Set([...b.ids, ...(b.previews ?? []).filter((id) => !b.excluded?.includes(id))])]
                    .filter((id) => members.has(id)), stackIndex
                ).slice(0, 6).map(group => leadFrame(group, stackIndex))
                return (
                  <div key={b.id} class="roll-book">
                    {text(b.title, () => openBook(b))}
                    <PhotoWall class="roll-wall roll-strip" role="list">
                      {strip.map((id) =>
                        tile(
                          id,
                          strip,
                          <PhotoChoices
                            id={id}
                            explore={explore}
                            extra={[['Open collection', () => openBook(b)], ['View photograph', () => view(strip, id, false, b.title)]]}
                          />,
                          undefined,
                          () => openBook(b),
                          b.title
                        )
                      )}
                    </PhotoWall>
                  </div>
                )
              })}
            </section>
          ) : null}
          {destination === 'Collections' && !books.length ? (
            <p>Choose “More like this…” on a photograph to start a collection.</p>
          ) : null}
          {session && destination === 'Places' ? (
            <section>
              <h2 class="lib-section-title">Places</h2>
              <>
                {roots.length ? (
                  destinations(roots)
                ) : (
                  <p class="m-note">No photographs with a recorded location.</p>
                )}
                <Next more={limit < roots.length} advance={() => setLimit((n) => n + 24)} />
                {credit}
              </>
            </section>
          ) : null}
          {destination === 'Photographs' ? (
            <section>
              <div class="roll-line">
                <h2 class="lib-section-title">Photographs</h2>
                {marked.length && session ? text('More like these…', () => begin(marked, 'Example')) : null}
              </div>
              {
                <ExploreContext.Provider value={session ? explore : undefined}>
                  <CaptionOptions.Provider value={captionOptions}>
                    <VisitCaptions.Provider value={captions}>{children}</VisitCaptions.Provider>
                  </CaptionOptions.Provider>
                </ExploreContext.Provider>
              }
            </section>
          ) : null}
        </>
      )}
    </div>
  )
}
