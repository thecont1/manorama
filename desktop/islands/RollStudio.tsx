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
import { layoutSquareWall, squareWallFadeMask } from '../../packages/core/photo-wall'
import { GalleryMark } from '../../app/components/events/GalleryMarks'

import { PhotoChoices, useChoiceMenu, type Choices, type Explore } from '../../app/components/events/PhotoChoices'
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

type SearchStatusState = 'opening' | 'preparing' | 'searching' | 'paused' | 'none' | 'matches' | 'error'

function RollSearchStatus({
  state,
  count,
  total,
  hasMatches,
  matchCount,
  noneText,
  error,
  pause,
  resume,
  retryFailed,
}: {
  state: SearchStatusState
  count: number
  total: number
  hasMatches: boolean
  matchCount: number
  noneText: string
  error: string
  pause: () => void
  resume: () => void
  retryFailed: () => void
}) {
  const progressing = state === 'opening' || state === 'preparing' || state === 'searching'
  const action: [string, () => void] | null =
    state === 'preparing' ? ['Pause', pause] :
    state === 'paused' ? ['Continue', resume] :
    state === 'error' ? ['Try again', retryFailed] : null
  return (
    <div class="roll-search-status" data-state={state}>
      <div class="roll-search-copy" role={state === 'error' ? 'alert' : undefined}>
        {state === 'opening' ? <p>Opening Camera Roll…</p> : null}
        {state === 'preparing' ? (
          <>
            <p>Getting your photographs ready to search</p>
            <p class="roll-search-count">
              {count.toLocaleString()} of {total.toLocaleString()}
            </p>
            {hasMatches ? <p>Showing matches found so far.</p> : null}
          </>
        ) : null}
        {state === 'searching' ? <p>Looking for matches…</p> : null}
        {state === 'paused' ? (
          <p>
            Paused at {count.toLocaleString()} of {total.toLocaleString()}.
          </p>
        ) : null}
        {state === 'none' ? <p>{noneText}</p> : null}
        {state === 'matches' ? <p>{matchCount.toLocaleString()} {matchCount === 1 ? 'match' : 'matches'} found.</p> : null}
        {state === 'error' ? <p>{error}</p> : null}
      </div>
      <progress
        class="roll-search-progress"
        aria-label={state === 'preparing' ? 'Photographs prepared for search' : 'Search progress'}
        value={state === 'preparing' ? count : undefined}
        max={Math.max(total, 1)}
        hidden={!progressing || undefined}
      />
      <button
        type="button"
        class="roll-link"
        hidden={!action || undefined}
        onClick={() => action?.[1]()}
      >
        {action?.[0] ?? 'Continue'}
      </button>
    </div>
  )
}

type Dimensions = Readonly<Record<string, { width: number; height: number }>>

/** A collection's photographs as one square wall. It is only a picture of the
 *  collection: the button around it is the way in. */
function CollectionSquare({
  client,
  ids,
  dimensions,
}: {
  client: EventClusteringClient
  ids: string[]
  dimensions: Dimensions
}) {
  const node = useRef<HTMLSpanElement>(null)
  const [side, setSide] = useState(0)
  const [photos, setPhotos] = useState<Record<string, EventPhoto | null>>({})
  const measured = useRef<Record<string, { width: number; height: number }>>({})
  useEffect(() => {
    const element = node.current
    if (!element) return
    if (typeof ResizeObserver === 'undefined') {
      setSide(element.clientWidth || 480)
      return
    }
    const observer = new ResizeObserver((entries) => {
      const width = entries.at(-1)?.contentRect.width ?? 0
      if (width > 0) setSide(width)
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  useEffect(() => {
    let live = true
    let request = 0
    const load = () => {
      const ticket = ++request
      void client
        .images({ ids, purpose: 'thumbnail', maxPixelSize: 2048 })
        .then((items) => {
          if (!live || ticket !== request) return
          const next: Record<string, EventPhoto | null> = {}
          items.forEach((item, index) => {
            const id = ids[index]!
            if (item?.width && item.height) measured.current[id] = { width: item.width, height: item.height }
            next[id] = item ?? null
          })
          setPhotos(next)
        })
        .catch(() => {
          if (live && ticket === request) setPhotos({})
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
                setPhotos({})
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
  }, [client, ids.join('\0')])
  const scale = window.devicePixelRatio || 1
  const aspects = ids.map((id) => {
    const size = dimensions[id] ?? measured.current[id]
    return size && size.width > 0 && size.height > 0 ? size.width / size.height : 1
  })
  const aspectsKey = aspects.map((aspect) => aspect.toFixed(4)).join(',')
  const wall = useMemo(() => {
    if (!(side > 0)) return null
    // The scale-up cap keeps every frame inside the honest pixels of the
    // 2048px thumbnails — a bitmap is never rendered larger than itself.
    // The floor is 1: rows are laid out exactly the square's width, so a
    // cap below it is unsatisfiable rather than careful, and the solver
    // answers null — a blank square over a populated collection. Scale 1
    // is the cover-fill floor; the cap only ever binds above it.
    const honest = 2048 / (window.devicePixelRatio || 1)
    return layoutSquareWall(aspects, side, 2, Math.min(2, Math.max(1, honest / side)))
  }, [side, aspectsKey])
  return (
    <span ref={node} class="roll-squarewall-wall">
      {wall
        ? wall.boxes.map((box, index) => {
            const id = ids[wall.order[index] ?? index]!
            const photo = photos[id]
            // The ellipsis answers only the bottom boundary: the wall hangs
            // from the top, so the first photograph is always whole, and a
            // frame the bottom edge cuts fades out exactly where it is cut.
            const fade = squareWallFadeMask(box, side, side * 0.13)
            return (
              <span
                key={id}
                class="roll-squarewall-frame"
                style={{
                  left: `${(box.x / side) * 100}%`,
                  top: `${(box.y / side) * 100}%`,
                  width: `${(box.width / side) * 100}%`,
                  height: `${(box.height / side) * 100}%`,
                }}
              >
                <span
                  class="roll-squarewall-cover"
                  style={fade ? { 'mask-image': fade, '-webkit-mask-image': fade } : undefined}
                >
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
                  ) : null}
                </span>
              </span>
            )
          })
        : null}
      {!ids.length ? <span class="m-note roll-squarewall-absent">Unavailable</span> : null}
    </span>
  )
}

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
  const [editor, edit] = useState<{ book: Book; id?: string; text: string } | null>(null)
  const [confirmDelete, setConfirmDelete] = useState<Book | null>(null)
  const [deleteFailed, setDeleteFailed] = useState<Book | null>(null)
  const [failed, retry] = useState<Book | null>(null)
  const [message, say] = useState('')
  const [searchError, setSearchError] = useState('')
  const [searchRetryAppend, setSearchRetryAppend] = useState(false)
  const [prepError, setPrepError] = useState('')
  const [busy, setBusy] = useState(false)
  const [running, setRunning] = useState(false)
  const [pausedBook, setPausedBook] = useState<string | null>(null)
  const [prepDone, setPrepDone] = useState(0)
  const [limit, setLimit] = useState(24)
  const [lastPass, setLastPass] = useState<string | null>(null)
  const [stackBusy, setStackBusy] = useState(false)
  const [notice, notify] = useState('')
  const [draftVersion, setDraftVersion] = useState(0)
  const editing = useRef(false)
  const preserve = useRef<string[]>([])
  const live = useRef(true),
    run = useRef(false),
    generation = useRef(0)
  const activeSearch = useRef<number | null>(null)
  const queuedSearch = useRef<boolean | null>(null)
  const searchNow = useRef<((append: boolean) => Promise<void>) | undefined>(undefined)
  const prepBusy = useRef(false)
  const prepDoneKey = useRef('')
  const prepFailed = useRef(false)
  const continueRequested = useRef(false)
  const pausedFor = useRef<string | null>(null)
  const preparationBook = useRef<string | null>(null)
  const firstPreparedSearch = useRef<string | null>(null)
  const opening = useRef(0)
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
  // Ids being deleted. The row vanishes the moment the owner confirms; the
  // journal answers later. Anything still in flight for one of these ids —
  // a note, a lens switch, a late save — must never resurrect it.
  const deleted = useRef(new Set<string>())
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
    activeSearch.current = null
    queuedSearch.current = null
    setBusy(false)
    show([])
    finish(false)
    say('')
    setSearchError('')
    setPrepError('')
    // A failure latches only for the view that saw it: navigating away and
    // back retries preparation once instead of saying "preparing" forever.
    prepFailed.current = false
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
    opening.current += 1
    if (next?.lens && pausedFor.current && next.id !== pausedFor.current) {
      pausedFor.current = null
      setPausedBook(null)
      // Opening another collection lifts the pause, but a run still
      // winding down from that pause would otherwise end preparation with
      // it: the effect that would restart the work fires while prepBusy
      // is still set and never fires again. This is the same signal a
      // Continue landing mid-run sends, and the finally honours it the
      // same way.
      if (prepBusy.current) continueRequested.current = true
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
    if (deleted.current.has(next.id)) return
    drafts.current.set(next.id, next)
    if (book?.id === next.id) setBook(next)
    setDraftVersion((n) => n + 1)
    writes.current = writes.current.then(async () => {
      try {
        const { journal } = await call<{ journal: Journal }>('save', { book: next })
        if (drafts.current.get(next.id) === next) drafts.current.delete(next.id)
        // Apply the journal even when deletion is pending: the list keeps
        // filtering the marked book, and if the deletion fails the saved
        // edit — not the older journal copy — is what returns.
        if (live.current) {
          setSession((s) => s && { ...s, journal })
          retry((old) => (old?.id === next.id ? null : old))
        }
      } catch {
        if (live.current && !deleted.current.has(next.id)) retry(next)
      }
    })
  }
  function deleteCollection(target: Book) {
    const id = target.id
    deleted.current.add(id)
    drafts.current.delete(id)
    retry((old) => (old?.id === id ? null : old))
    edit((old) => (old?.book.id === id ? null : old))
    setConfirmDelete((old) => (old?.id === id ? null : old))
    setDeleteFailed(null)
    if (position?.current?.bookId === id) position.current = { ...position.current, bookId: undefined }
    // Deleting the open collection goes back to the list; reset() inside
    // openBook bumps the generation, so a search still in flight for it is
    // invalidated with everything else.
    if (latest.current?.id === id) openBook(null)
    setDraftVersion((n) => n + 1)
    writes.current = writes.current.then(async () => {
      try {
        const { journal } = await call<{ journal: Journal }>('save', { deleteBook: id })
        if (live.current) setSession((s) => s && { ...s, journal })
      } catch {
        deleted.current.delete(id)
        if (live.current) {
          setDeleteFailed(target)
          setDraftVersion((n) => n + 1)
        }
      }
    })
  }
  function begin(ids: string[], lens: Lens, variation = false) {
    if (!ids.length || !session) return
    const e = members.get(ids[0])
    if (!e) return
    const place = session.places?.find((p) => p.ids.includes(ids[0]))?.name ?? captions.get(e.id)
    const baseTitle = [place, formatEventDateSpan(e)].filter(Boolean).join(' · ').slice(0, 120)
    const books = [...drafts.current.values(), ...session.journal.books.filter((b) => !drafts.current.has(b.id))].filter((b) => !deleted.current.has(b.id))
    const titles = new Set(books.map((b) => b.title))
    let title = baseTitle
    for (let copy = 2; titles.has(title); copy += 1) {
      const suffix = ` (${copy})`
      title = baseTitle.slice(0, 120 - suffix.length) + suffix
    }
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
  // A search queued behind a pending one must run on this render's engine
  // and membership, not the stale closure the pending request captured.
  searchNow.current = search
  const sessionNow = useRef(session)
  sessionNow.current = session
  const resultsNow = useRef(results)
  resultsNow.current = results
  const present = (ids: string[]) => {
    resultsNow.current = ids
    show(ids)
  }
  async function search(append = false) {
    const currentBook = latest.current
    const currentSession = sessionNow.current
    if (!currentSession || !currentBook?.lens || pending.current) return
    const available = currentBook.ids.filter((id) => members.has(id))
    if (!available.length) return
    const guidedSearch = currentBook.lens === 'Discovery'
    const original = (currentBook.seeds ?? available).filter((id) => available.includes(id))
    const seeds = guidedSearch
      ? [...new Set([original[0] ?? available[0], ...available.slice(-19)])].filter((id) => members.has(id))
      : original.slice(0, 20).filter((id) => members.has(id))
    if (!seeds.length) seeds.push(available[0])
    const ticket = ++generation.current
    pending.current = true
    activeSearch.current = ticket
    setBusy(true)
    setSearchError('')
    const negative = (currentBook.excluded ?? []).filter((id) => members.has(id))
    // Only refresh from the point of the decision onwards. Throwing away
    // several pages above the pointer would catapult the reader to the top.
    const before = resultsNow.current
    const prefix = (append ? before : preserve.current.filter(id => !available.includes(id) && !negative.includes(id))).filter((id) => members.has(id))
    preserve.current = []
    try {
      const answer = await call<{ ids: string[] }>('search', {
        seeds,
        engine,
        area: currentBook.area ?? 'all',
        negative: guidedSearch ? negative : [],
        kept: guidedSearch ? available : [],
        omit: [...available, ...negative, ...prefix],
      })
      if (ticket !== generation.current) return
      const current = latest.current
      if (!current || current.id !== currentBook.id) return
      const ids = answer.ids.filter(
        (id) => members.has(id) && !current.ids.includes(id) && !current.excluded?.includes(id)
      )
      const next = [...new Set([...prefix, ...ids])]
      present(next)
      finish(!ids.length || answer.ids.length < 24 || (append && next.length === before.length))
      if (!append) {
        const previews = next.slice(0, 6)
        if (JSON.stringify(previews) !== JSON.stringify(current.previews ?? []))
          store({ ...current, previews })
      }
    } catch {
      if (ticket === generation.current && live.current && !prepBusy.current) {
        finish(true)
        setSearchRetryAppend(append)
        setSearchError('The search could not finish. Check that the original is on this Mac, then try again.')
      }
    } finally {
      if (activeSearch.current === ticket) {
        pending.current = false
        activeSearch.current = null
        if (live.current) setBusy(false)
        const again = queuedSearch.current
        queuedSearch.current = null
        if (again !== null && live.current) void searchNow.current?.(again)
      }
    }
  }
  function requestSearch(append = false) {
    if (pending.current) {
      queuedSearch.current = append
      ++generation.current
      return
    }
    // Preparation outlives the render that started it: a search fired from
    // inside that loop must use the engine the user sees now, not the one
    // this closure captured then.
    void searchNow.current?.(append)
  }
  const requestedSearch = useRef('')
  useEffect(() => {
    if (!book?.lens || !session) {
      requestedSearch.current = ''
      return
    }
    const key = JSON.stringify([book.id, book.lens, book.area ?? 'all', feedback, pass, prepDone, engine, session.token])
    if (requestedSearch.current === key) return
    requestedSearch.current = key
    finish(false)
    const incomplete = session.ready + (session.skipped ?? 0) < session.total
    if (!incomplete || session.ready > 0) requestSearch(false)
  }, [book?.id, book?.lens, book?.area, feedback, pass, prepDone, engine, session?.token])
  // Preparation is not a decision the owner should have to make: adding a
  // folder starts it, opening the roll continues it, and only an explicit
  // Pause says otherwise. A failure still waits for its own retry rather
  // than looping, and a busy run is left alone rather than re-entered.
  useEffect(() => {
    if (!session) return
    if (session.ready + (session.skipped ?? 0) >= session.total) return
    // The completion marker is synchronous: a render still carrying the
    // pre-completion counts must not start a second run while the first
    // one's final state update is on its way.
    if (prepDoneKey.current === `${session.token}:${session.total}`) return
    if (pausedFor.current || prepBusy.current || prepError || prepFailed.current) return
    void prepare()
  }, [book?.id, pausedBook, session?.token, session?.ready, session?.skipped, session?.total, prepError])
  async function prepare() {
    if (prepBusy.current) {
      // A Continue landing while the first run waits on its wall reply
      // would otherwise be swallowed by the finally below, leaving the
      // roll half-prepared with nothing running.
      run.current = true
      continueRequested.current = true
      if (live.current) setRunning(true)
      return
    }
    prepBusy.current = true
    run.current = true
    setRunning(true)
    setPrepError('')
    let complete = false
    try {
      while (run.current && live.current) {
        const settled = sessionNow.current
        if (settled && prepDoneKey.current === `${settled.token}:${settled.total}`) {
          complete = true
          break
        }
        if (latest.current?.lens) preparationBook.current = latest.current.id
        const c = await call<Counts>('prepare', { seeds: (latest.current?.ids ?? []).filter((id) => members.has(id)).slice(0, 20) })
        if (!live.current) break
        setSession((s) => s && { ...s, ...c })
        const currentBook = latest.current
        if (currentBook?.lens && firstPreparedSearch.current !== currentBook.id) {
          firstPreparedSearch.current = currentBook.id
          requestSearch(false)
        }
        if (c.ready + (c.skipped ?? 0) >= c.total) {
          prepDoneKey.current = `${settled?.token ?? ''}:${c.total}`
          complete = true
          break
        }
      }
      if (live.current) {
        const wall = await call<Wall>('wall')
        if (live.current) setSession((s) => s && { ...s, ...wall })
      }
      if (complete && live.current) setPrepDone((n) => n + 1)
    } catch {
      prepFailed.current = true
      if (live.current) setPrepError('Preparation stopped. Check Vault space, then try again.')
    } finally {
      run.current = false
      prepBusy.current = false
      if (live.current) setRunning(false)
      if (continueRequested.current) {
        continueRequested.current = false
        if (!pausedFor.current && live.current) void prepare()
      }
    }
  }
  function pausePreparation() {
    run.current = false
    // Away from any search the pause still needs a key — 'roll' is the
    // whole-library preparation the owner is looking at.
    const id = book?.id ?? preparationBook.current ?? 'roll'
    pausedFor.current = id
    setPausedBook(id)
  }
  function continuePreparation() {
    prepFailed.current = false
    pausedFor.current = null
    setPausedBook(null)
    setPrepError('')
    void prepare()
  }
  function retryFailure() {
    if (prepError) {
      continuePreparation()
      return
    }
    setSearchError('')
    requestSearch(searchRetryAppend)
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
  const books = useMemo(() => session?.journal.books.map((b) => drafts.current.get(b.id) ?? b).filter((b) => !deleted.current.has(b.id)) ?? [], [session?.journal.books, draftVersion])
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
  const collectionMenu = useChoiceMenu('Collection options')
  const [menuBook, setMenuBook] = useState<string | null>(null)
  function bookChoices(source: Book): Choices {
    const current = drafts.current.get(source.id) ?? source
    const available = current.ids.filter((id) => members.has(id))
    const missingMembers = available.length !== current.ids.length
    const choices: Choices = []
    if (book?.id !== current.id) choices.push(['Open collection', () => openBook(current)])
    choices.push(null, ['Rename…', () => edit({ book: current, text: current.title })], null)
    if (available.length && !missingMembers) {
      const discovery = current.lens === 'Discovery'
      const switchLens = () => {
        show([])
        // Store before opening: openBook reads drafts.current, and a
        // store after it would leave the old lens open through a stale
        // book?.id closure.
        store({ ...current, lens: discovery ? 'Example' : 'Discovery' })
        if (book?.id !== current.id) openBook(drafts.current.get(current.id) ?? current)
      }
      choices.push(
        ['Start a variation', () => begin(available, 'Discovery', true)],
        [discovery ? 'Follow the original example' : 'Discovery', switchLens],
        null,
        ['Mark collection for gallery', () => onMark([...new Set([...marked, ...available])])]
      )
      if (marked.length) choices.push(['Add marked', () => store({ ...current, ids: [...new Set([...current.ids, ...marked])] })])
    }
    choices.push(null, ['Delete collection…', () => setConfirmDelete(current)])
    return choices
  }
  function openCollectionChoices(current: Book, event: { type?: string; clientX?: number; clientY?: number; preventDefault: () => void; stopPropagation?: () => void; currentTarget: EventTarget | null }, trigger?: HTMLElement) {
    event.preventDefault()
    event.stopPropagation?.()
    const source = drafts.current.get(current.id) ?? current
    const control = trigger ?? (event.currentTarget as HTMLElement | null)
    const rect = control?.getBoundingClientRect()
    // Only a contextmenu gesture owns the pointer: a click on the dots
    // also carries clientX, and its menu belongs below the button.
    const pointer = event.type === 'contextmenu' && !!(event.clientX || event.clientY)
    setMenuBook(source.id)
    collectionMenu.open(bookChoices(source), {
      x: pointer ? event.clientX! : rect?.left ?? 0,
      y: pointer ? event.clientY! : rect?.bottom ?? 0,
      flip: pointer ? event.clientY! : rect?.top ?? 0,
      webX: pointer ? event.clientX! : rect?.left ?? 0,
    }, control ?? undefined)
  }
  function finishEditor() {
    if (!editor) return
    const current = drafts.current.get(editor.book.id) ?? books.find((b) => b.id === editor.book.id) ?? editor.book
    store(
      editor.id
        ? { ...current, notes: { ...current.notes, [editor.id]: editor.text } }
        : { ...current, title: editor.text.trim() }
    )
    edit(null)
  }
  const navigation = (
    <nav class="roll-destinations" aria-label="Browse Camera Roll">
      {destinationsList.map((name) => (
        <button
          key={name}
          type="button"
          aria-current={!book && destination === name ? 'page' : undefined}
          onClick={() => navigate(name)}
        >
          {name}
        </button>
      ))}
      {books.map((b) => (
        <button
          key={b.id}
          type="button"
          class={'roll-book-link' + (collectionMenu.isOpen && menuBook === b.id ? ' is-menu-open' : '')}
          aria-current={book?.id === b.id ? 'page' : undefined}
          aria-haspopup="menu"
          onClick={() => openBook(b)}
          onContextMenu={(e) => openCollectionChoices(b, e, e.currentTarget as HTMLElement)}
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
  const preparedCount = session ? session.ready + (session.skipped ?? 0) : 0
  const needsPreparation = !!(session && book?.lens && included.length && preparedCount < session.total)
  const pausedForBook = !!book && pausedBook === book.id
  const preparing = !!(
    session && book?.lens && included.length && !pausedForBook && !prepError && (running || needsPreparation)
  )
  const searching = !!(
    book?.lens && included.length && !pausedForBook && !preparing && !prepError && !searchError &&
    (busy || (!end && !results.length))
  )
  const noneFound = !!(
    book?.lens && end && !results.length && !searchError && !prepError && !preparing && !pausedForBook
  )
  const seedSource = book?.seeds?.length ? book.seeds : included
  const seedCount = seedSource.filter((id) => included.includes(id)).length
  const noneText = seedCount > 1
    ? 'No other photographs look like these.'
    : book?.area === 'near'
    ? 'No similar photographs nearby.'
    : book?.area === 'trip'
    ? 'No similar photographs from this trip.'
    : 'No other photographs look like this one.'
  const statusError = prepError || searchError
  const statusState: SearchStatusState | null = !book?.lens || !included.length
    ? null
    : statusError
    ? 'error'
    : pausedForBook
    ? 'paused'
    : preparing
    ? 'preparing'
    : searching
    ? 'searching'
    : noneFound
    ? 'none'
    : results.length
    ? 'matches'
    : null
  const liveText = !book?.lens
    ? ''
    : pausedForBook
    ? 'Preparation paused'
    : statusError
    ? ''
    : results.length
    ? `${results.length} ${results.length === 1 ? 'match' : 'matches'} found`
    : preparing
    ? 'Preparing photographs for search'
    : searching
    ? 'Looking for matches'
    : noneFound
    ? 'No matches found'
    : ''
  // Visual-search preparation, spelled out as what it is: the roll is being
  // read on this Mac so matches can be found. It renders BELOW a section
  // title — never above one — because a title that jumps when the count
  // appears is a title the owner cannot trust to stay put.
  const prepTotal = session?.total ?? 0
  const prepReady = session?.ready ?? 0
  const prepIncomplete = session ? prepReady + (session.skipped ?? 0) < prepTotal : false
  const prepLine = session && (!book?.lens || !included.length) && (running || prepIncomplete || prepError) ? (
    prepError ? (
      <p role="alert" class="roll-prep-alert">
        {prepError} {text('Try again', continuePreparation)}
      </p>
    ) : (
    <div class="roll-prep">
      {prepTotal ? (
        <div class="m-meter roll-prep-meter">
          <div
            class="m-meter-track"
            role="progressbar"
            aria-label="Visual search preparation"
            aria-valuemin={0}
            aria-valuemax={prepTotal}
            aria-valuenow={prepReady}
            aria-valuetext={`${prepReady.toLocaleString()} of ${prepTotal.toLocaleString()}`}
          >
            <div class="m-meter-fill" style={`width:${Math.min(100, (prepReady / prepTotal) * 100)}%`} />
          </div>
        </div>
      ) : null}
      <span class="roll-prep-copy">
        {pausedBook ? 'Visual search preparation paused — ' : 'Preparing visual search on this Mac — '}
        {prepReady.toLocaleString()} of {prepTotal.toLocaleString()}
        {session.skipped ? `, ${session.skipped} unavailable` : ''}
      </span>
      {!pausedBook && running
        ? text('Pause', pausePreparation)
        : text('Resume', continuePreparation)}
    </div>
    )
  ) : null
  return (
    <div ref={top} class="roll-studio">
      <StackNotice editor={controls} />
      <p class="visually-hidden" role="status">{liveText}</p>
      {!session && example && !message ? (
        <RollSearchStatus
          state="opening"
          count={0}
          total={1}
          hasMatches={false}
          matchCount={0}
          noneText=""
          error=""
          pause={() => {}}
          resume={() => {}}
          retryFailed={() => {}}
        />
      ) : null}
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
      {deleteFailed ? (
        <p role="alert">
          “{deleteFailed.title}” could not be deleted. {text('Try again', () => deleteCollection(deleteFailed))}
        </p>
      ) : null}
      {message ? <p role="status">{message}</p> : null}
      {book ? (
        <>
          <div class="roll-line roll-return">
            {text('‹ Camera Roll', () => openBook(null))}
            <span class="m-note">{book.lens ?? 'Collection'}</span>
            {book.lens && included.length ? text('Refresh matches', () => refine(n => n + 1), busy) : null}
            {lastPass ? text('Undo dismissal', () => {
              store({ ...book, excluded: book.excluded?.filter(id => id !== lastPass) })
              setLastPass(null)
            }) : null}
          </div>
          <div class={included.length === 1 ? 'roll-intro roll-intro-single' : 'roll-intro'}>
            <div class="roll-line">
              <h2 class="lib-section-title">{book.title}</h2>
              <button
                type="button"
                class="roll-dots roll-book-options"
                aria-label={`Options for ${book.title}`}
                aria-haspopup="menu"
                onClick={(e) => openCollectionChoices(book, e, e.currentTarget as HTMLElement)}
              >
                •••
              </button>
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
                              () => edit({ book, id, text: book.notes[id] ?? '' }),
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
                                        ids: book.ids.filter((x) => x !== id),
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
          {prepLine}
          {missing ? <p role="alert">
            Some photographs in this collection are in a folder that is switched off, removed or not connected.
            {included.length ? <> {text('Remove them from this collection', () => {
              const notes = Object.fromEntries(Object.entries(book.notes).filter(([id]) => included.includes(id)))
              store({ ...book, notes, ids: included, seeds: book.seeds?.filter((id) => included.includes(id)), previews: book.previews?.filter((id) => included.includes(id)) })
            })}</> : null}
          </p> : null}
          <Next more={limit < kept.length} advance={() => setLimit((n) => n + 36)} />
          {book.lens && included.length ? (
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
              {statusState ? (
                <RollSearchStatus
                  state={statusState}
                  count={preparedCount}
                  total={session?.total ?? 1}
                  hasMatches={!!results.length}
                  matchCount={results.length}
                  noneText={noneText}
                  error={statusError}
                  pause={pausePreparation}
                  resume={continuePreparation}
                  retryFailed={retryFailure}
                />
              ) : null}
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
                            store({ ...book, ids: [...new Set([...book.ids, id])] })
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
              <Next more={!!results.length && !end && !busy} advance={() => requestSearch(true)} />
            </>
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
          {prepLine}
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
              {prepLine}
              <div class="roll-shelf">
              {books.map((b) => {
                const leads = wallStacks(
                  [...new Set([...b.ids, ...(b.previews ?? []).filter((id) => !b.excluded?.includes(id))])]
                    .filter((id) => members.has(id)), stackIndex
                ).slice(0, 9).map(group => leadFrame(group, stackIndex))
                return (
                  <div
                    key={b.id}
                    class="roll-book"
                    onContextMenu={(e) => openCollectionChoices(b, e, e.currentTarget as HTMLElement)}
                  >
                    <div class="roll-line roll-book-heading">
                      <button
                        type="button"
                        class="roll-link roll-book-title"
                        title={b.title}
                        onClick={() => openBook(b)}
                      >
                        {b.title}
                      </button>
                      <button
                        type="button"
                        class="roll-dots roll-book-options"
                        aria-label={`Options for ${b.title}`}
                        aria-haspopup="menu"
                        onClick={(e) => openCollectionChoices(b, e, e.currentTarget as HTMLElement)}
                      >
                        •••
                      </button>
                    </div>
                    <button
                      type="button"
                      class="roll-squarewall"
                      aria-hidden="true"
                      tabIndex={-1}
                      onClick={() => openBook(b)}
                    >
                      <CollectionSquare client={client} ids={leads} dimensions={dimensions} />
                    </button>
                  </div>
                )
              })}
              </div>
            </section>
          ) : null}
          {destination === 'Collections' && !books.length ? (
            <>
              {prepLine}
              <p>Choose “More like this” on a photograph to start a collection.</p>
            </>
          ) : null}
          {session && destination === 'Places' ? (
            <section>
              <h2 class="lib-section-title">Places</h2>
              {prepLine}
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
                {marked.length && session ? text('More like these', () => begin(marked, 'Example')) : null}
              </div>
              {prepLine}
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
      {editor ? (
        <Sheet open title={editor.id ? 'Private note' : 'Rename collection'} onClose={() => edit(null)}>
          <label class="event-create-field">
            {editor.id ? 'Note' : 'Name'}
            {editor.id ? (
              <textarea
                rows={5}
                maxLength={5000}
                value={editor.text}
                onInput={(e) => edit({ ...editor, text: (e.target as HTMLTextAreaElement).value })}
              />
            ) : (
              <input
                type="text"
                maxLength={120}
                value={editor.text}
                onInput={(e) => edit({ ...editor, text: (e.target as HTMLInputElement).value })}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && editor.text.trim()) {
                    e.preventDefault()
                    finishEditor()
                  }
                  if (e.key === 'Escape') edit(null)
                }}
              />
            )}
          </label>
          {text('Done', finishEditor, !editor.id && !editor.text.trim())}
        </Sheet>
      ) : null}
      {confirmDelete ? (
        <DeleteCollectionSheet
          book={confirmDelete}
          onCancel={() => setConfirmDelete(null)}
          onDelete={() => deleteCollection(confirmDelete)}
        />
      ) : null}
      {collectionMenu.dialog}
    </div>
  )
}

function DeleteCollectionSheet({ book, onCancel, onDelete }: { book: Book; onCancel: () => void; onDelete: () => void }) {
  const cancel = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    // Cancel carries the initial focus, as the folder removal does: the
    // destructive answer is never the one a stray keypress lands on.
    cancel.current?.focus()
  }, [])
  return (
    <Sheet open title={`Delete “${book.title}”?`} onClose={onCancel}>
      <p>The collection, its choices and its notes are deleted. Your photographs stay where they are.</p>
      <div class="roll-folder-confirm-actions">
        <button type="button" class="m-btn m-btn--destructive" onClick={onDelete}>Delete</button>
        <button type="button" class="m-btn m-btn--secondary" ref={cancel} onClick={onCancel}>Cancel</button>
      </div>
    </Sheet>
  )
}
