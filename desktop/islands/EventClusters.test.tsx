import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { Window } from 'happy-dom'
import { useState } from 'hono/jsx'
import { render } from 'hono/jsx/dom'
import { overlayDepth, pushOverlay, releaseAllOverlays } from '../../app/lib/overlay-stack'
import type { EventAssetRequest, EventCluster, RawDumpStatus } from '../../packages/core/event-clustering'
import { createEventClustering, type RawDumpBridge } from '../lib/event-clustering'
import CameraRoll, { CameraRollFolderAction, LibraryPlaces } from './EventClusters'
import EventCurationViewer, { eventCurationImages } from '../../app/components/events/EventCurationViewer'
import { eventClusterGroups, formatEventDateSpan } from '../../packages/core/event-clustering'
import RollStudio from './RollStudio'
import { PhotoChoices } from '../../app/components/events/PhotoChoices'
import { setChoicePresenter } from '../../app/lib/choice-menu'
import ScanProgress from './ScanProgress'
import { indexStacks, leadFrame, wallStacks } from '../../app/components/events/roll-stacks'
import { useStackGesture, type StackEditor } from '../../app/components/events/StackControls'
import { LibraryRail } from './LibraryRail'

const at = (year: number, month: number, day: number, hour = 12) =>
  new Date(year, month - 1, day, hour, 0, 0, 0).getTime()
const lease = 'manorama-event://localhost/0123456789abcdef0123456789abcdef'

const first: EventCluster = {
  id: 'evt_0123456789abcdef0123',
  startDate: at(2026, 3, 12, 9),
  endDate: at(2026, 3, 13, 21),
  isMultiDay: true,
  coverItemId: '2026/03/a.jpg',
  itemIds: ['2026/03/a.jpg', '2026/03/b.jpg'],
  subDays: [
    { id: '2026-03-12', date: at(2026, 3, 12, 9), itemIds: ['2026/03/a.jpg'] },
    { id: '2026-03-13', date: at(2026, 3, 13, 10), itemIds: ['2026/03/b.jpg'] },
  ],
}

const second: EventCluster = {
  id: 'evt_abcdef0123456789abcd',
  startDate: at(2026, 4, 1, 8),
  endDate: at(2026, 4, 1, 20),
  isMultiDay: false,
  coverItemId: '2026/04/c.jpg',
  itemIds: ['2026/04/c.jpg'],
  subDays: [],
}

const statusFor = (configured: boolean, isAvailable = true): RawDumpStatus => ({
  configured,
  label: configured ? 'Photos Backup' : null,
  isAvailable: configured && isAvailable,
  lastIndexedAt: configured ? at(2026, 11, 22, 9) : null,
  eventCount: configured ? 2 : 0,
})

type Call = { command: string; args: Record<string, unknown> | undefined }
type FakeOptions = {
  configured?: boolean
  available?: boolean
  scan?: EventCluster[]
  folders?: RawDumpStatus['folders']
  scanRoots?: Record<string, string>
  pickError?: string
  pickErrorAddsFolder?: boolean
  statusNullAfterMutation?: boolean
  scanDelay?: boolean
  asset?: (request: EventAssetRequest) => Promise<unknown>
}

const fake = (options: FakeOptions = {}) => {
  let configured = options.configured ?? true
  let available = options.available ?? true
  let folders = options.folders?.map((folder) => ({ ...folder }))
  const calls: Call[] = []
  const listeners = new Map<string, Set<(payload: unknown) => void>>()
  let mutated = false
  const scanReleases: Array<() => void> = []
  const bridge: RawDumpBridge = {
    invoke: async (command, args) => {
      calls.push({ command, args })
      if (command === 'get_raw_dump_status') {
        if (options.statusNullAfterMutation && mutated) return null
        return { ...statusFor(configured, available), ...(folders ? { folders } : {}) }
      }
      if (command === 'pick_raw_dump_root') {
        if (options.pickError) {
          if (options.pickErrorAddsFolder) {
            folders = [...(folders ?? []), { id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', label: 'Late', location: '/Volumes/Late', selected: true, isAvailable: true, needsReselection: false, itemCount: 0 }]
            configured = true
          }
          throw new Error(options.pickError)
        }
        configured = true
        available = true
        return { label: 'Photos Backup', itemCount: 3, rootPath: '/Users/example/Photos Backup' }
      }
      if (command === 'clear_raw_dump_root') { configured = false; folders = folders?.map((folder) => ({ ...folder, selected: true })) ?? folders; return null }
      if (command === 'set_raw_dump_folder') {
        mutated = true
        folders = folders?.map((folder) => folder.id === args?.id ? { ...folder, selected: args.selected === true } : folder)
        return null
      }
      if (command === 'remove_raw_dump_folder') {
        folders = folders?.filter((folder) => folder.id !== args?.id)
        configured = !!folders?.length
        return null
      }
      if (command === 'scan_raw_dump_events') {
        const result = { clusters: options.scan ?? [first, second], screenshotCount: 0, rootPath: '/Users/example/Photos Backup', ...(options.scanRoots ? { roots: options.scanRoots } : {}) }
        if (options.scanDelay) {
          for (const listener of listeners.get('manorama://raw-dump-progress') ?? []) listener({ done: 5, total: 10 })
          return new Promise((resolve) => scanReleases.push(() => resolve(result)))
        }
        return result
      }
      if (command === 'get_event_asset_image') {
        if (options.asset) return options.asset(args as unknown as EventAssetRequest)
        const request = args as unknown as EventAssetRequest
        return { items: request.ids.map((id) => ({
          id,
          url: lease,
          width: 4032,
          height: 3024,
          state: 'ready',
        })) }
      }
      if (command === 'reveal_event_asset') return null
      return null
    },
    listen: async (event, handler) => {
      if (!listeners.has(event)) listeners.set(event, new Set())
      listeners.get(event)!.add(handler)
      return () => listeners.get(event)?.delete(handler)
    },
  }
  return {
    client: createEventClustering(bridge),
    calls,
    commands: () => calls.map((call) => call.command),
    emitChanged: (payload: unknown = {}) => { for (const listener of listeners.get('manorama://raw-dump-changed') ?? []) listener(payload) },
    configure(value: boolean) { configured = value },
    availability(value: boolean) { available = value },
    replaceFolders(rows: RawDumpStatus['folders']) { folders = rows?.map((row) => ({ ...row })) },
    releaseScans() { for (const release of scanReleases.splice(0)) release() },
  }
}

const globals = globalThis as Record<string, unknown>
let dom: Window
let root: HTMLElement
let previous: Record<string, unknown>
let frames: FrameRequestCallback[] = []

const settle = async () => {
  for (let round = 0; round < 6; round += 1) {
    const queued = frames
    frames = []
    for (const callback of queued) callback(0)
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

const until = async (condition: () => boolean) => {
  for (let round = 0; round < 30 && !condition(); round += 1) await settle()
  expect(condition()).toBe(true)
}

const buttons = () => [...root.querySelectorAll<HTMLButtonElement>('button')]
const button = (text: string) => buttons().find((item) => item.textContent?.trim() === text)
const labelledButton = (label: string) => root.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)
const row = (label: string) => [...root.querySelectorAll<HTMLElement>('.m-actionrow-label')]
  .find((item) => item.textContent === label)
  ?.closest<HTMLElement>('.m-actionrow')
const click = (element: Element | null | undefined) => {
  expect(element).toBeTruthy()
  ;(element as HTMLElement).dispatchEvent(new dom.MouseEvent('click', { bubbles: true }) as unknown as Event)
}

beforeEach(() => {
  previous = Object.fromEntries([
    'window', 'document', 'MutationObserver', 'IntersectionObserver', 'requestAnimationFrame',
    'cancelAnimationFrame', 'getComputedStyle', 'HTMLElement', 'SVGElement', 'fetch',
  ].map((key) => [key, globals[key]]))
  dom = new Window({ url: 'http://localhost/', width: 1280, height: 840 })
  Object.defineProperty(dom, 'devicePixelRatio', { configurable: true, value: 2 })
  globals.window = dom
  globals.document = dom.document
  globals.MutationObserver = dom.MutationObserver
  globals.IntersectionObserver = undefined
  globals.requestAnimationFrame = ((callback: FrameRequestCallback) => { frames.push(callback); return frames.length }) as unknown as typeof requestAnimationFrame
  globals.cancelAnimationFrame = (() => {}) as unknown as typeof cancelAnimationFrame
  globals.getComputedStyle = dom.getComputedStyle.bind(dom)
  globals.HTMLElement = dom.HTMLElement
  globals.SVGElement = dom.SVGElement
  globals.fetch = async () => new Response('{}', { status: 404 })
  root = dom.document.createElement('div') as unknown as HTMLElement
  dom.document.body.appendChild(root as unknown as Parameters<typeof dom.document.body.appendChild>[0])
})

afterEach(async () => {
  render(null, root)
  await settle()
  setChoicePresenter(undefined)
  releaseAllOverlays()
  expect(overlayDepth()).toBe(0)
  for (const [key, value] of Object.entries(previous)) globals[key] = value
})

const mountMode = async (deps: ReturnType<typeof fake>, props: Partial<Parameters<typeof CameraRoll>[0]> = {}) => {
  render(<CameraRoll beforeCreate={async () => {}} client={deps.client} native {...props} />, root)
  await until(() => !!root.querySelector('[data-camera-roll-mode]'))
}

describe('Camera Roll controls', () => {
  test('the Mac sidebar collapses without unmounting navigation and remembers the choice', async () => {
    document.documentElement.dataset.macosShell = '1'
    const mount = () => render(<LibraryRail quiet={false}><span>Navigation</span></LibraryRail>, root)
    mount()
    await settle()
    const rail = root.querySelector('aside')!
    click(labelledButton('Hide Sidebar'))
    await settle()
    expect(rail.hidden).toBe(true)
    expect(root.querySelector('aside')).toBe(rail)
    render(null,root)
    await settle()
    mount()
    await settle()
    expect(root.querySelector('aside')!.hidden).toBe(true)
    click(labelledButton('Show Sidebar'))
    await settle()
    expect(root.querySelector('aside')!.hidden).toBe(false)
  })
  test('use the later middle exposure within the current wall, independent of its order', () => {
    const index = indexStacks([['4', '3', '2', '1']])
    expect(leadFrame(['1','2','3','4'], index)).toBe('3')
    expect(leadFrame(['3','1','2'], index)).toBe('2')
    expect(wallStacks(['1','other','2'], index)).toEqual([['1','2'],['other']])
    expect(leadFrame(['1','2'], index)).toBe('2')
    const chosen = indexStacks([['4','3','2','1']], ['1'])
    expect(leadFrame(['2','1','3'], chosen)).toBe('1')
    expect(leadFrame(['2','3','4'], chosen)).toBe('3')
  })
  test('Photographs opens on event cards; a place shows one tile per burst with the originals inside', async()=>{
    const ids=[second.coverItemId,...first.itemIds]
    const send=async <T,>():Promise<T>=>({token:'session',journal:{books:[],labels:{}},ready:3,total:3,
      places:[{key:1,name:'Kerala',ids,children:[]}],visits:[],stacks:[[ids[0]],ids.slice(1)]}) as T
    let opened:string[]=[]
    render(<RollStudio owner="test" send={send} client={fake().client} clusters={[first,second]}
      example={null} marked={[]} onOpen={g=>{opened=g.itemIds}} onMark={()=>{}}>
      <span>Event cards</span>
    </RollStudio>,root)
    await until(()=>!!button('Places'))
    expect(root.textContent).toContain('Event cards')
    expect(button('Events (2)')).toBeFalsy()
    expect(root.querySelectorAll('.roll-tile').length).toBe(0)
    click(button('Places'))
    await until(()=>!!labelledButton('Kerala'))
    click(labelledButton('Kerala'))
    await settle()
    expect(root.querySelectorAll('.roll-tile').length).toBe(2)
    click(labelledButton('View stack of 2 photographs'))
    expect(opened).toEqual(first.itemIds)
    click(button('Photographs'))
    await settle()
    expect(root.textContent).toContain('Event cards')
  })
  test('Shift-click and drag stacks the selection, never an outside drop or a cancelled drag', async () => {
    const edits: unknown[][] = []
    const editor: StackEditor = {index: indexStacks(), canUndo: false, busy: false, notice: '',
      edit: (...args) => edits.push(args)}
    function Wall() {
      const gesture = useStackGesture(editor, 'place')
      return <div class="roll-wall">{['a','b','c'].map(id =>
        <button key={id} {...gesture(id, () => {})}>{id}</button>)}</div>
    }
    render(<Wall />,root)
    await settle()
    const [a,b,c] = buttons()
    for (const el of [a,b]) {
      el.dispatchEvent(new dom.MouseEvent('click',{shiftKey:true,bubbles:true}) as unknown as Event)
      await settle()
    }
    const point = (type: string, x: number) => a.dispatchEvent(new dom.PointerEvent(type,
      {bubbles:true,button:0,pointerId:7,clientX:x,clientY:10}) as unknown as Event)
    let target: Element | null = null
    Object.defineProperty(dom.document,'elementFromPoint',{configurable:true,value:()=>target})
    point('pointerdown',0); point('pointermove',20); point('pointerup',20)
    expect(edits).toEqual([])
    target = c
    point('pointerdown',0); point('pointermove',20)
    expect(c.hasAttribute('data-stack-drop')).toBe(true)
    point('pointercancel',20)
    expect(c.hasAttribute('data-stack-drop')).toBe(false)
    expect(edits).toEqual([])
    point('pointerdown',0); point('pointermove',20)
    a.dispatchEvent(new dom.KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}) as unknown as Event)
    point('pointerup',20)
    await settle()
    expect(edits).toEqual([])
    expect(root.querySelectorAll('[data-stack-selected]').length).toBe(0)
    for (const el of [a,b]) {
      el.dispatchEvent(new dom.KeyboardEvent('keydown',{key:'M',shiftKey:true,bubbles:true}) as unknown as Event)
      await settle()
    }
    point('pointerdown',0); point('pointermove',20); point('pointerup',20)
    expect(edits).toEqual([['merge','c',['a','b'],false]])
    expect(dom.document.querySelector('.event-drag-preview')).toBeNull()
  })
  test('keyboard stacking joins two tiles, keeps the chosen cover, and Undo restores the wall', async () => {
    const ids = [second.coverItemId, ...first.itemIds]
    const initial = [[ids[0]],ids.slice(1)]
    const edits: Record<string,unknown>[] = []
    const send = async <T,>(_command:string, raw?:unknown):Promise<T> => {
      const args = raw as Record<string,unknown>
      if (args.action === 'open') return {token:'s',journal:{books:[],labels:{}},ready:3,total:3,
        places:[{key:1,name:'Kerala',ids,children:[]}],visits:[],stacks:initial} as T
      edits.push(args)
      return (args.operation === 'merge' ? {stacks:[ids],covers:[ids[2]],canUndo:true}
        : {stacks:initial,covers:[],canUndo:false}) as T
    }
    let active = -1
    render(<RollStudio owner="test" send={send} client={fake().client} clusters={[first,second]}
      example={null} marked={[]} onOpen={(_,i)=>{active=i}} onMark={()=>{}}>
      <span>Events</span>
    </RollStudio>,root)
    await until(()=>!!button('Places'))
    click(button('Places'))
    await until(()=>!!labelledButton('Kerala'))
    click(labelledButton('Kerala'))
    await until(()=>root.querySelectorAll('.roll-open').length===2)
    for (const el of root.querySelectorAll('.roll-open')) {
      el.dispatchEvent(new dom.KeyboardEvent('keydown',{key:'m',bubbles:true}) as unknown as Event)
      await settle()
    }
    await until(()=>!!labelledButton('View stack of 3 photographs'))
    expect(edits[0]).toMatchObject({operation:'merge',source:[ids[0]],id:ids[1]})
    click(labelledButton('View stack of 3 photographs'))
    expect(active).toBe(2)
    click(button('Undo'))
    await until(()=>root.querySelectorAll('.roll-open').length===2)
    expect(edits[1].operation).toBe('undo')
  })
  test('Escape stops a drag on one wall while another wall holds the selection', async () => {
    const edits: unknown[][] = []
    const editor: StackEditor = {index: indexStacks(), canUndo: false, busy: false, notice: '',
      edit: (...args) => edits.push(args)}
    function Wall({ids}:{ids:string[]}) {
      const gesture = useStackGesture(editor, 'collection')
      return <div class="roll-wall">{ids.map(id => <button key={id} {...gesture(id, () => {})}>{id}</button>)}</div>
    }
    render(<><Wall ids={['kept']} /><Wall ids={['a','b']} /></>,root)
    await settle()
    const [kept,a,b] = buttons()
    const key = (el: Element, name: string) =>
      el.dispatchEvent(new dom.KeyboardEvent('keydown',{key:name,bubbles:true,cancelable:true}) as unknown as Event)
    key(kept,'m')
    await settle()
    Object.defineProperty(dom.document,'elementFromPoint',{configurable:true,value:()=>b})
    const point = (type: string, x: number) => a.dispatchEvent(new dom.PointerEvent(type,
      {bubbles:true,button:0,pointerId:7,clientX:x,clientY:10}) as unknown as Event)
    point('pointerdown',0); point('pointermove',20)
    key(a,'Escape')
    point('pointerup',20)
    await settle()
    expect(edits).toEqual([])
    expect(dom.document.querySelector('.event-drag-preview')).toBeNull()
  })
  test('Escape clears a stack selection before the picker, and a busy merge keeps it', async () => {
    const edits: unknown[][] = []
    let closed = 0, busy = true
    const base = {index: indexStacks(), canUndo: false, notice: '', edit: (...args: unknown[]) => edits.push(args)}
    function Wall() {
      const gesture = useStackGesture({...base, busy}, 'place')
      return <div class="roll-wall">{['a','b'].map(id => <button key={id} {...gesture(id, () => {})}>{id}</button>)}</div>
    }
    render(<Wall />,root)
    await settle()
    const release = pushOverlay({host:root,onEscape:()=>{closed++}})
    const chosen = () => root.querySelectorAll('[data-stack-selected]').length
    const key = async (el: Element, name: string) => {
      el.dispatchEvent(new dom.KeyboardEvent('keydown',{key:name,bubbles:true,cancelable:true}) as unknown as Event)
      await settle()
    }
    await key(buttons()[0],'m')
    await key(buttons()[1],'m')
    expect(edits).toEqual([])
    expect(chosen()).toBe(1)
    await key(dom.document.body as unknown as Element,'Escape')
    expect([chosen(),closed]).toEqual([0,0])
    await key(dom.document.body as unknown as Element,'Escape')
    expect(closed).toBe(1)
    release()
  })
  test('a viewer menu acts on the photograph under the pointer, then on its own again', async () => {
    const acted: string[] = []
    render(<PhotoChoices id="current" extra={id => [['Ungroup', () => acted.push(id)]]} />,root)
    await settle()
    const dots = root.querySelector<HTMLButtonElement>('.roll-dots')!
    dots.dataset.contextPhoto = 'side'
    click(dots)
    delete dots.dataset.contextPhoto
    await settle()
    click(button('Ungroup'))
    click(dots)
    await settle()
    click(button('Ungroup'))
    expect(acted).toEqual(['side','current'])
  })
  test('a registered choice presenter receives compact separators and runs the indexed action', async () => {
    const acted: string[] = []
    let labels: (string | null)[] = []
    setChoicePresenter(async (next) => {
      labels = next
      return 2
    })
    render(<PhotoChoices id="current" extra={[
      ['One', () => acted.push('one')], null, null, ['Two', () => acted.push('two')], null,
    ]} />, root)
    await settle()
    click(root.querySelector('.roll-dots'))
    await until(() => acted.length === 1)
    expect(labels).toEqual(['One', null, 'Two'])
    expect(acted).toEqual(['two'])
    expect(root.querySelector('.roll-choices[open]')).toBeNull()
  })

  test('a native menu answer after unmount never runs the action', async () => {
    const acted: string[] = []
    let answer: ((chosen: number | null) => void) | undefined
    setChoicePresenter(async () => new Promise((resolve) => { answer = resolve }))
    render(<PhotoChoices id="current" extra={[['One', () => acted.push('one')], ['Two', () => acted.push('two')]]} />, root)
    await settle()
    click(root.querySelector('.roll-dots'))
    await until(() => !!answer)
    render(null, root)
    answer!(1)
    await settle()
    expect(acted).toEqual([])
  })

  test('a re-render while the native menu is open does not invalidate the answer', async () => {
    const acted: string[] = []
    let answer: ((chosen: number | null) => void) | undefined
    setChoicePresenter(async () => new Promise((resolve) => { answer = resolve }))
    // The re-render must come through state: a second render() into the
    // same root is an unmount and remount, where refusing the answer is
    // exactly what the generation guard is for.
    let rerender: (() => void) | undefined
    const Host = () => {
      const [note, setNote] = useState('first')
      rerender = () => setNote('second')
      return (
        <div>
          <span>{note}</span>
          <PhotoChoices id="current" extra={[['One', () => acted.push('one')], ['Two', () => acted.push('two')]]} />
        </div>
      )
    }
    render(<Host />, root)
    await settle()
    click(root.querySelector('.roll-dots'))
    await until(() => !!answer)
    rerender!()
    await settle()
    expect(root.textContent).toContain('second')
    answer!(1)
    await settle()
    expect(acted).toEqual(['two'])
  })

  test('a rejecting choice presenter falls back to the web dialog with separators', async () => {
    const acted: string[] = []
    setChoicePresenter(async () => { throw new Error('native menu unavailable') })
    render(<PhotoChoices id="current" extra={[
      ['One', () => acted.push('one')], null, null, ['Two', () => acted.push('two')], null,
    ]} />, root)
    await settle()
    click(root.querySelector('.roll-dots'))
    await until(() => !!root.querySelector('.roll-choices[open]'))
    expect(root.querySelectorAll('.roll-choices[open] hr')).toHaveLength(1)
    click(button('Two'))
    await settle()
    expect(acted).toEqual(['two'])
  })

  test('saved event groups survive a re-scan, and a merge made before the index opens says so', async () => {
    const wasMacShell = dom.document.documentElement.dataset.macosShell
    dom.document.documentElement.dataset.macosShell = '1'
    const groups = [[second.coverItemId, first.coverItemId]]
    let opens = 0
    const openArgs: Record<string, unknown>[] = []
    const fails: ((reason: Error) => void)[] = []
    ;(dom as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = { invoke: async (command: string, args?: unknown) => {
      if (command === 'vault_list') return []
      if (command !== 'roll_lab') return null
      // Every command past the first holds its answer open — and every one
      // of them must be settled in cleanup, not just the latest: roll_lab
      // commands travel inside the Vault's serialized mutation queue
      // (withCameraRoll), so one stranded promise holds up every vault
      // operation in whichever file runs next.
      if (++opens > 1) return new Promise((_, reject) => { fails.push(reject) })
      openArgs.push(args as Record<string, unknown>)
      return { vaultScope: 'camera-roll:' + 'a'.repeat(64), token: 's', ready: 0, total: 3, places: [], visits: [],
        stacks: [], journal: { books: [], labels: {}, eventGroups: groups } }
    } }
    try {
      const deps = fake()
      const actionsRef = { current: null } as NonNullable<Parameters<typeof CameraRoll>[0]['actionsRef']>
      await mountMode(deps, { owner: 'account-id', legacyOwner: 'owner-slug', actionsRef })
      await until(() => root.querySelectorAll('.event-card').length === 1)
      expect(openArgs[0]).toMatchObject({ action: 'open', owner: 'account-id', legacyOwner: 'owner-slug' })
      void actionsRef.current!.rescan()
      await until(() => opens === 2)
      expect(root.querySelectorAll('.event-card').length).toBe(1)
      click(button('Ungroup'))
      await settle()
      expect(root.textContent).toContain('Camera Roll is still opening')
      expect(root.querySelectorAll('.event-card').length).toBe(1)
    } finally {
      // The Vault queue is shared by every test in the process: an unanswered
      // command would hold up whichever file runs next. Draining once is not
      // enough — an operation queued behind a held one only invokes (and
      // registers its own rejecter) after the one ahead of it settles, so
      // drain until no new rejecter appears.
      for (let round = 0; round < 8 && fails.length; round += 1) {
        for (const fail of fails.splice(0)) fail(new Error('closed'))
        await settle()
      }
      expect(fails).toEqual([])
      if (wasMacShell === undefined) delete dom.document.documentElement.dataset.macosShell
      else dom.document.documentElement.dataset.macosShell = wasMacShell
    }
  })
  test('reopening a collection keeps its matches and a note still being saved', async () => {
    const seed = first.itemIds[0], match = second.coverItemId
    const kept = {id:'11111111-1111-4111-8111-111111111111',title:'Trees',ids:[seed],notes:{},lens:'Example',seeds:[seed]}
    const other = {...kept,id:'22222222-2222-4222-8222-222222222222',title:'Poles'}
    let hold = false
    const saves: Record<string,unknown>[] = []
    const send = async <T,>(_command:string, raw?:unknown):Promise<T> => {
      const args = raw as Record<string,unknown>
      if (args.action === 'open') return {token:'s',journal:{books:[kept,other],labels:{}},ready:3,total:3,
        places:[],visits:[],stacks:[]} as T
      if (args.action === 'search') return {ids:[match]} as T
      if (hold) return new Promise<T>(()=>{})
      saves.push(args.book as Record<string,unknown>)
      return {journal:{books:[kept,other],labels:{}}} as T
    }
    render(<RollStudio owner="test" send={send} client={fake().client} clusters={[first,second]}
      example={null} marked={[]} onOpen={()=>{}} onMark={()=>{}}><span>Events</span></RollStudio>,root)
    await until(()=>!!button('Trees'))
    click(button('Trees'))
    await until(()=>!!button('Keep'))
    click(button('Trees'))
    await settle()
    expect(button('Keep')).toBeTruthy()
    hold = true
    click(button('Keep'))
    await settle()
    const size = root.querySelectorAll('.roll-tile').length
    click(button('Poles'))
    await settle()
    click(button('Trees'))
    await settle()
    expect(button('Keep')).toBeFalsy()
    expect(root.querySelectorAll('.roll-tile').length).toBe(size)
  })
  test('a photograph starts a live collection without a form; feedback and notes survive browsing places', async () => {
    const calls: Record<string,unknown>[] = []
    const journal:{books:unknown[];labels:Record<string,string>}={books:[],labels:{}}
    const send = async <T,>(_command:string, raw?:unknown):Promise<T> => {
      const args=raw as Record<string,unknown>
      calls.push(args)
      if(args.action==='open')return {token:'test',journal,ready:3,total:3,
        places:[{key:1,name:'Bengaluru',ids:first.itemIds,children:[
          {key:2,name:'Vijayanagar',ids:[first.coverItemId],children:[]}
        ]}],visits:[{events:[first.id],names:['India','Bengaluru'],pick:1,area:10}]} as T
      expect(args.token).toBe('test')
      if(args.book)journal.books=[args.book]
      return (args.action==='search'?{ids:[second.coverItemId]}:{journal}) as T
    }
    render(<RollStudio owner="test" send={send} client={fake().client} clusters={[first,second]}
      example={{id:first.coverItemId}} marked={[]} onOpen={()=>{}} onMark={()=>{}}>
      <span>Timeline</span>
    </RollStudio>,root)
    await until(()=>!!button('Keep'))
    expect(root.querySelector('.roll-kept .roll-choices[data-escape-owner]')).toBeTruthy()
    expect(root.querySelector('input,textarea')).toBeNull()
    expect(calls.find(c=>c.action==='search')?.engine).toBe('hybrid')
    expect(journal.books[0]).toMatchObject({lens:'Example',ids:[first.coverItemId]})
    click(button('Not this'))
    await until(()=>!!button('Undo dismissal') && !button('Not this'))
    expect(calls.filter(c=>c.action==='search').at(-1)?.omit).toContain(second.coverItemId)
    expect(calls.filter(c=>c.action==='search').at(-1)?.negative).toEqual([])
    click(button('Undo dismissal'))
    await until(()=>!!button('Not this'))
    click(root.querySelector('.roll-intro .roll-book-options'))
    await settle()
    click(button('Discovery'))
    await settle()
    click(button('Not this'))
    await settle()
    expect(calls.filter(c=>c.action==='search').at(-1)?.negative).toEqual([second.coverItemId])
    click(root.querySelector('.roll-kept .roll-dots'))
    await settle()
    click(button('Add note'))
    await settle()
    const field=root.querySelector<HTMLTextAreaElement>('textarea')!
    field.value='Private note'
    field.dispatchEvent(new dom.Event('input',{bubbles:true}) as unknown as Event)
    await settle()
    click(button('Done'))
    await settle()
    expect(journal.books[0]).toMatchObject({ids:[first.coverItemId],notes:{[first.coverItemId]:'Private note'}})
    click(button('‹ Camera Roll'))
    await settle()
    expect(root.textContent).toContain('Collections')
    click(button('Places'))
    await settle()
    expect(labelledButton('Vijayanagar')).toBeNull()
    click(labelledButton('Bengaluru'))
    await settle()
    expect(labelledButton('Vijayanagar')).toBeTruthy()
    expect(root.textContent).not.toContain('Show more')
    click(button('‹ Places'))
    await settle()
    expect(labelledButton('Bengaluru')).toBeTruthy()
  })
  test('the row actions re-scan and re-pick the folder through the mode controller', async () => {
    const deps = fake()
    const actionsRef: { current: { rescan(): Promise<void>; chooseFolder(): Promise<void> } | null } = { current: null }
    await mountMode(deps, { actionsRef })
    await until(() => !!root.querySelector('.event-card-open'))
    expect(actionsRef.current).not.toBeNull()
    const scansAtOpen = deps.commands().filter((command) => command === 'scan_raw_dump_events').length
    expect(scansAtOpen).toBeGreaterThan(0)
    await actionsRef.current!.rescan()
    await until(() => deps.commands().filter((command) => command === 'scan_raw_dump_events').length > scansAtOpen)
    expect(deps.commands().filter((command) => command === 'pick_raw_dump_root')).toHaveLength(0)
    const scansBeforePick = deps.commands().filter((command) => command === 'scan_raw_dump_events').length
    await actionsRef.current!.chooseFolder()
    await until(() => deps.commands().filter((command) => command === 'scan_raw_dump_events').length > scansBeforePick)
    expect(deps.commands().filter((command) => command === 'pick_raw_dump_root')).toHaveLength(1)
  })

  test('the two places perform only the cheap capability probe, and the current one is the title', async () => {
    const deps = fake()
    let trigger: HTMLElement | null = null
    function Fixture() {
      const [place, setPlace] = useState<'library' | 'camera-roll'>('library')
      return <LibraryPlaces cameraRollAllowed={true} client={deps.client} native place={place} onPlace={(next, from) => { trigger = from; setPlace(next) }} />
    }
    render(<Fixture />, root)
    await until(() => !!button('Camera Roll'))
    expect(deps.commands()).toEqual(['get_raw_dump_status'])
    // Both places are named; the current one is the screen's heading and
    // there is no "Galleries": the Library is the galleries.
    const title = () => root.querySelector('[role="heading"][aria-level="1"]')?.textContent
    expect([...root.querySelectorAll('nav button')].map((node) => node.textContent)).toEqual(['Library', 'Camera Roll'])
    expect(title()).toBe('Library')
    expect(root.querySelector('#galleries-heading')?.textContent).toBe('Library')
    expect(button('Library')?.getAttribute('aria-current')).toBe('page')
    expect(button('Camera Roll')?.getAttribute('aria-pressed')).toBe('false')
    click(button('Camera Roll'))
    await until(() => button('Camera Roll')?.getAttribute('aria-pressed') === 'true')
    expect(title()).toBe('Camera Roll')
    expect(button('Library')?.getAttribute('aria-current')).toBeNull()
    // The galleries region keeps its label whichever place is current.
    expect(root.querySelector('#galleries-heading')?.textContent).toBe('Library')
    expect(trigger).toBe(button('Camera Roll'))
    expect(deps.commands()).toEqual(['get_raw_dump_status'])
  })

  test('unsupported shells and plain web render no Camera Roll control', async () => {
    render(<LibraryPlaces client={fake().client} native={false} place="library" onPlace={() => {}} />, root)
    await settle()
    // One place: the plain Library title and nothing to choose between.
    expect(root.querySelector('h1#galleries-heading')?.textContent).toBe('Library')
    expect(root.querySelector('button')).toBeNull()
    expect(root.textContent).not.toContain('Camera Roll')
    render(<CameraRollFolderAction client={fake().client} native={false} />, root)
    await settle()
    expect(root.innerHTML).toBe('')
  })

  test('Settings chooses and clears one folder without scanning or loading previews', async () => {
    const deps = fake({ configured: false })
    const changed: number[] = []
    render(<CameraRollFolderAction client={deps.client} native onDeclarationChanged={() => changed.push(changed.length)} />, root)
    await until(() => !!row('Folder'))
    expect(row('Folder')?.textContent).toContain('Choose folder')
    expect(root.textContent).not.toMatch(/Re-index|events|photographs/i)
    click(row('Folder'))
    await until(() => !!row('Clear folder'))
    expect(deps.commands()).toEqual(['get_raw_dump_status', 'pick_raw_dump_root', 'get_raw_dump_status'])
    expect(changed).toHaveLength(1)
    click(row('Clear folder'))
    await until(() => !!row('Folder') && !row('Clear folder'))
    expect(deps.commands()).toEqual([
      'get_raw_dump_status', 'pick_raw_dump_root', 'get_raw_dump_status',
      'clear_raw_dump_root', 'get_raw_dump_status',
    ])
    expect(changed).toHaveLength(2)
    expect(deps.commands()).not.toContain('scan_raw_dump_events')
    expect(deps.commands()).not.toContain('get_event_asset_image')
  })

  test('an unconfigured mode assigns a folder from its own sheet and never leaves it', async () => {
    const deps = fake({ configured: false })
    await mountMode(deps)
    await until(() => !!button('Choose folder'))
    click(button('Choose folder'))
    await until(() => deps.commands().includes('scan_raw_dump_events'))
    const commands = deps.commands()
    expect(commands[0]).toBe('get_raw_dump_status')
    expect(commands).toContain('pick_raw_dump_root')
    expect(commands.indexOf('scan_raw_dump_events')).toBeGreaterThan(commands.indexOf('pick_raw_dump_root'))
  })
})


describe('multi-folder Camera Roll controls', () => {
  const folderRows = (): RawDumpStatus['folders'] => [
    { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', label: 'DCIM', location: '/Volumes/One', selected: true, isAvailable: true, needsReselection: false, itemCount: 12 },
    { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', label: 'DCIM', location: '~/Pictures', selected: true, isAvailable: true, needsReselection: false, itemCount: 8 },
  ]
  const switchControl = (name: string) => [...root.querySelectorAll<HTMLElement>('[role="switch"]')]
    .find((control) => control.closest('.roll-folder-row')?.textContent?.includes(name))
  const change = (control: HTMLElement | undefined, checked: boolean) => {
    expect(control).toBeTruthy()
    if ((control!.getAttribute('aria-checked') === 'true') !== checked) control!.click()
  }

  test('the settings folder sheet opens with heading focus, saves a toggle immediately, and never scans', async () => {
    const deps = fake({ folders: folderRows() })
    render(<CameraRollFolderAction client={deps.client} native />, root)
    await until(() => !!row('Folders'))
    click(row('Folders'))
    await until(() => root.textContent?.includes('Camera Roll folders') ?? false)
    expect(document.activeElement?.textContent).toBe('Camera Roll folders')
    expect(root.textContent).toContain('/Volumes/One')
    expect(root.textContent).toContain('12 photographs')
    change(switchControl('DCIM'), false)
    await until(() => deps.commands().includes('set_raw_dump_folder'))
    await settle()
    expect(deps.commands()).not.toContain('scan_raw_dump_events')
    click(labelledButton('Close'))
    await settle()
    expect(deps.commands()).not.toContain('scan_raw_dump_events')
  })

  test('a successful toggle with a failed status reload keeps the folder rows', async () => {
    const deps = fake({ folders: folderRows(), statusNullAfterMutation: true })
    const declarations: number[] = []
    render(<CameraRollFolderAction client={deps.client} native onDeclarationChanged={() => declarations.push(declarations.length)} />, root)
    await until(() => !!row('Folders'))
    click(row('Folders'))
    await until(() => root.textContent?.includes('/Volumes/One') ?? false)
    change(switchControl('DCIM'), false)
    await until(() => deps.commands().includes('set_raw_dump_folder'))
    await settle()
    // The reload answered null — a bridge failure — and the rows stay
    // exactly as they were rather than blanking under the user's finger.
    expect(root.textContent).toContain('/Volumes/One')
    expect(root.textContent).toContain('Camera Roll folders')
    click(labelledButton('Close'))
    await settle()
    // The parent's own reload retains its status for the same reason: the
    // row keeps rendering instead of the whole action vanishing. The
    // declaration DID change, though — the host is owed its refresh even
    // though the status read failed.
    expect(row('Folders')).toBeTruthy()
    expect(declarations.length).toBeGreaterThan(0)
  })

  test('an unscanned folder omits a zero count, and reselection is not also called disconnected', async () => {
    const rows = folderRows()!
    rows[0] = { ...rows[0]!, itemCount: 0 }
    rows[1] = { ...rows[1]!, isAvailable: false, needsReselection: true }
    const deps = fake({ folders: rows })
    render(<CameraRollFolderAction client={deps.client} native />, root)
    await until(() => !!row('Folders'))
    click(row('Folders'))
    await until(() => !!button('Add folder…'))
    expect(root.textContent).not.toContain('0 photographs')
    const reselectRow = [...root.querySelectorAll('.roll-folder-row')].find((node) => node.textContent?.includes('Choose this folder again'))
    expect(reselectRow?.textContent).toContain('Choose this folder again')
    expect(reselectRow?.textContent).not.toContain('Not connected')
  })

  test('a failed add reloads declarations that changed before the error and counts as a change', async () => {
    const deps = fake({ folders: folderRows(), pickError: 'that folder is already included in DCIM', pickErrorAddsFolder: true })
    const actionsRef: { current: { rescan(): Promise<void>; chooseFolder(): Promise<void>; createFromSelection?(): void } | null } = { current: null }
    await mountMode(deps, { actionsRef })
    await until(() => !!root.querySelector('.event-card-open'))
    const scansAtOpen = deps.commands().filter((command) => command === 'scan_raw_dump_events').length
    await actionsRef.current!.chooseFolder()
    await until(() => !!button('Add folder…'))
    click(button('Add folder…'))
    await until(() => root.querySelector('[role="alert"]')?.textContent === 'that folder is already included in DCIM')
    await until(() => root.textContent?.includes('/Volumes/Late') ?? false)
    click(labelledButton('Close'))
    await until(() => deps.commands().filter((command) => command === 'scan_raw_dump_events').length === scansAtOpen + 1)
  })

  test('an add refusal is shown as the native message in the sheet', async () => {
    const deps = fake({ folders: folderRows(), pickError: 'that folder is already included in DCIM' })
    render(<CameraRollFolderAction client={deps.client} native />, root)
    await until(() => !!row('Folders'))
    click(row('Folders'))
    await until(() => !!button('Add folder…'))
    click(button('Add folder…'))
    await until(() => root.querySelector('[role="alert"]')?.textContent === 'that folder is already included in DCIM')
  })

  test('removal confirms inline, moves focus to Cancel, returns it, and removing focuses the next row', async () => {
    const deps = fake({ folders: folderRows() })
    render(<CameraRollFolderAction client={deps.client} native />, root)
    await until(() => !!row('Folders'))
    click(row('Folders'))
    await until(() => !!labelledButton('Remove DCIM'))
    const remove = labelledButton('Remove DCIM')
    click(remove)
    await until(() => root.textContent?.includes('Remove DCIM from Camera Roll? The photographs stay where they are.') ?? false)
    expect(document.activeElement?.textContent).toBe('Cancel')
    click(button('Cancel'))
    await until(() => !root.textContent?.includes('The photographs stay where they are.'))
    await settle()
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Remove DCIM')
    click(remove)
    await until(() => root.textContent?.includes('The photographs stay where they are.') ?? false)
    click(button('Remove'))
    await until(() => deps.commands().includes('remove_raw_dump_folder'))
    await settle()
    expect(root.textContent).not.toContain('/Volumes/One')
    await until(() => document.activeElement === switchControl('~/Pictures') || document.activeElement?.textContent === 'Add folder…')
    click(labelledButton('Close'))
    await settle()
    expect(deps.commands()).not.toContain('scan_raw_dump_events')
  })

  test('closing the Camera Roll folder sheet rescans once and keeps marks in remaining folders', async () => {
    const deps = fake({ folders: folderRows() })
    const counts: number[] = []
    const actionsRef: { current: { rescan(): Promise<void>; chooseFolder(): Promise<void>; createFromSelection?(): void } | null } = { current: null }
    await mountMode(deps, { actionsRef, onSelectionCountChange: (count) => counts.push(count) })
    await until(() => root.querySelectorAll('.event-card .roll-bookmark').length === 2)
    click(root.querySelector(`[data-event-card="${first.id}"] .roll-bookmark`))
    await until(() => counts.at(-1) === 1)
    const scansAtOpen = deps.commands().filter((command) => command === 'scan_raw_dump_events').length
    await actionsRef.current!.chooseFolder()
    await until(() => !!button('Add folder…'))
    change(switchControl('~/Pictures'), false)
    await until(() => deps.commands().includes('set_raw_dump_folder'))
    await settle()
    click(labelledButton('Close'))
    await until(() => deps.commands().filter((command) => command === 'scan_raw_dump_events').length > scansAtOpen)
    await settle()
    expect(deps.commands().filter((command) => command === 'scan_raw_dump_events')).toHaveLength(scansAtOpen + 1)
    expect(counts.at(-1)).toBe(1)
  })

  test('folder strips load only while the sheet is open, falling back to the newest owned member', async () => {
    const owned = {
      id: 'evt_cccc567890abcdef0123', startDate: at(2026, 4, 2, 8), endDate: at(2026, 4, 2, 20), isMultiDay: false,
      coverItemId: '2026/04/cover.jpg',
      itemIds: ['2026/04/cover.jpg', 'bbbb/2026/04/x.jpg', 'bbbb/2026/04/y.jpg'],
      subDays: [],
    }
    const rows: RawDumpStatus['folders'] = [
      { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', label: 'Main', location: '~/Pictures', selected: true, isAvailable: true, needsReselection: false, itemCount: 12, namespace: '' },
      { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', label: 'Card', location: '/Volumes/One', selected: true, isAvailable: true, needsReselection: false, itemCount: 8, namespace: 'bbbb' },
      { id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', label: 'Empty', location: '/Volumes/Two', selected: true, isAvailable: true, needsReselection: false, itemCount: 3, namespace: 'cccc' },
    ]
    const deps = fake({ folders: rows, scan: [owned] })
    const actionsRef: { current: { rescan(): Promise<void>; chooseFolder(): Promise<void>; createFromSelection?(): void } | null } = { current: null }
    await mountMode(deps, { actionsRef })
    await until(() => !!root.querySelector('.event-card-open'))
    const stripRequests = () => deps.calls.filter((call) => call.command === 'get_event_asset_image'
      && String((call.args as Record<string, unknown> | undefined)?.ids ?? '').includes('bbbb/'))
    // The cards settle without a single lease for the strip's members.
    expect(stripRequests()).toHaveLength(0)
    await actionsRef.current!.chooseFolder()
    await until(() => !!button('Add folder…'))
    await until(() => stripRequests().length > 0)
    // 'bbbb' owns no cover: its strip falls back to the newest member it
    // owns in the cluster rather than showing nothing forever.
    await until(() => {
      const row = [...root.querySelectorAll('.roll-folder-row')].find((node) => node.textContent?.includes('Card'))
      return !!row?.querySelector('.roll-folder-strip img')
    })
    const cardRow = [...root.querySelectorAll('.roll-folder-row')].find((node) => node.textContent?.includes('Card'))!
    expect(stripRequests()[0]?.args && String((stripRequests()[0]!.args as Record<string, unknown>).ids)).toContain('bbbb/2026/04/y.jpg')
    expect(cardRow.querySelectorAll('.roll-folder-strip img').length).toBeGreaterThan(0)
    // A folder owning nothing in any recent cluster reserves no strip space.
    const emptyRow = [...root.querySelectorAll('.roll-folder-row')].find((node) => node.textContent?.includes('Empty'))!
    expect(emptyRow.querySelector('.roll-folder-strip')).toBeNull()
    click(labelledButton('Close'))
    await settle()
  })

  test('adding a folder in Camera Roll scans immediately once, with the sheet still open', async () => {
    const deps = fake({ folders: folderRows() })
    const actionsRef: { current: { rescan(): Promise<void>; chooseFolder(): Promise<void>; createFromSelection?(): void } | null } = { current: null }
    await mountMode(deps, { actionsRef })
    await until(() => !!root.querySelector('.event-card-open'))
    const scansAtOpen = deps.commands().filter((command) => command === 'scan_raw_dump_events').length
    await actionsRef.current!.chooseFolder()
    await until(() => !!button('Add folder…'))
    click(button('Add folder…'))
    await until(() => deps.commands().filter((command) => command === 'scan_raw_dump_events').length === scansAtOpen + 1)
    expect(root.textContent).toContain('Camera Roll folders')
    click(labelledButton('Close'))
    await settle()
    expect(deps.commands().filter((command) => command === 'scan_raw_dump_events')).toHaveLength(scansAtOpen + 1)
  })

  test('folder scan progress renders as a determinate count', async () => {
    const deps = fake({ scanDelay: true })
    await mountMode(deps)
    await until(() => root.textContent?.includes('Reading new photographs — 5 of 10') ?? false)
    const bar = root.querySelector('[role="progressbar"][aria-label="Camera Roll scan"]')
    expect(bar?.getAttribute('aria-valuenow')).toBe('5')
    expect(bar?.getAttribute('aria-valuemax')).toBe('10')
    deps.releaseScans()
    await until(() => !root.textContent?.includes('Reading new photographs'))
  })

  test('ScanProgress delays an indeterminate scan and omits aria-valuenow', async () => {
    render(<ScanProgress busy progress={null} />, root)
    await settle()
    expect(root.textContent).not.toContain('Looking through your folders…')
    await new Promise((resolve) => setTimeout(resolve, 425))
    await settle()
    expect(root.textContent).toContain('Looking through your folders…')
    const bar = root.querySelector('[role="progressbar"]')
    expect(bar?.hasAttribute('aria-valuenow')).toBe(false)
  })

  test('a volumes nudge runs a non-forced refresh instead of raising the stale banner', async () => {
    const deps = fake()
    await mountMode(deps)
    await until(() => !!root.querySelector('.event-card-open'))
    const scans = deps.commands().filter((command) => command === 'scan_raw_dump_events').length
    deps.emitChanged({ reason: 'volumes' })
    await until(() => deps.commands().filter((command) => command === 'scan_raw_dump_events').length > scans)
    const scanCall = deps.calls.filter((call) => call.command === 'scan_raw_dump_events').at(-1)
    expect(scanCall?.args).toEqual({})
    expect(root.querySelector('.event-stale')).toBeNull()
  })

  test('folder status reaches the host as the controller learns it, including moved paths', async () => {
    const deps = fake()
    const seen: Array<RawDumpStatus | null> = []
    await mountMode(deps, { onStatusChange: (status) => seen.push(status ? JSON.parse(JSON.stringify(status)) as RawDumpStatus : null) })
    await until(() => seen.some((status) => status?.configured === true))
    const rows = folderRows()
    if (!rows) throw new Error('folder fixture missing')
    deps.replaceFolders(rows)
    deps.emitChanged({ reason: 'volumes' })
    await until(() => seen.some((status) => status?.folders?.[0]?.id === rows[0].id))
    const landed = seen.at(-1)
    expect(landed?.folders?.map((row) => row.location)).toEqual(rows.map((row) => row.location))
  })

  test('all folders off and all selected folders offline use their own recovery copy', async () => {
    const off = fake({
      available: false,
      folders: folderRows()?.map((folder) => ({ ...folder, selected: false })),
    })
    await mountMode(off)
    await until(() => root.textContent?.includes('No folders are switched on') ?? false)
    expect(button('Camera Roll folders')).toBeTruthy()

    render(null, root)
    await settle()
    const offline = fake({
      available: false,
      folders: folderRows()?.map((folder) => ({ ...folder, isAvailable: false })),
    })
    await mountMode(offline)
    await until(() => root.textContent?.includes('Your Camera Roll folders are not connected') ?? false)
    expect(button('Try again')).toBeTruthy()
  })
})


describe('Camera Roll search feedback', () => {
  type Send = NonNullable<Parameters<typeof RollStudio>[0]['send']>
  type Args = Record<string, unknown>
  const baseSession = (ready: number, total: number, books: unknown[] = [], places: unknown[] = []) => ({
    token: 's', journal: { books, labels: {} }, ready, total, places, visits: [], stacks: [],
  })
  const mountRoll = (send: Send, example: { id: string; lens?: 'Example' | 'Discovery' } | null = { id: first.coverItemId }) =>
    render(<RollStudio owner="test" send={send} client={fake().client} clusters={[first,second]}
      example={example} marked={[]} onOpen={()=>{}} onMark={()=>{}}>
      <span>Events</span>
    </RollStudio>,root)

  test('opening a search starts preparation and shows matches after the first batch', async () => {
    const calls: Args[] = []
    let prepareCalls = 0
    let releaseSecond: ((value: { ready: number; total: number }) => void) | undefined
    const send = async <T,>(_command: string, raw?: unknown): Promise<T> => {
      const args = (raw ?? {}) as Args
      calls.push(args)
      if (args.action === 'open') return baseSession(0, 3) as T
      if (args.action === 'prepare') {
        prepareCalls += 1
        if (prepareCalls === 1) return { ready: 1, total: 3 } as T
        return new Promise<T>((resolve) => {
          releaseSecond = (value) => resolve(value as T)
        })
      }
      if (args.action === 'search') return { ids: [second.coverItemId] } as T
      if (args.action === 'save') return { journal: { books: args.book ? [args.book] : [], labels: {} } } as T
      if (args.action === 'wall') return { stacks: [] } as T
      return null as T
    }
    mountRoll(send)
    await until(() => prepareCalls > 0)
    expect(root.textContent).toContain('Getting your photographs ready to search')
    expect(button('Prepare on this Mac')).toBeFalsy()
    await until(() => root.textContent?.includes('1 of 3') ?? false)
    const progress = root.querySelector('progress')
    expect(progress?.getAttribute('aria-label')).toBe('Photographs prepared for search')
    await until(() => !!button('Keep'))
    expect(root.textContent).toContain('Showing matches found so far.')
    const live = root.querySelector('.visually-hidden[role="status"]')
    expect(live?.textContent).not.toContain('1 of 3')
    expect(live?.textContent).toContain('match found')
    releaseSecond?.({ ready: 3, total: 3 })
    await settle()
    expect(calls.filter((args) => args.action === 'prepare').length).toBeGreaterThan(0)
    const actions = calls.map((args) => args.action)
    expect(actions.lastIndexOf('wall')).toBeLessThan(actions.lastIndexOf('search'))
  })

  test('a seed missing from a partial index is not an error while preparation continues', async () => {
    let searchCalls = 0
    const send = async <T,>(_command: string, raw?: unknown): Promise<T> => {
      const args = (raw ?? {}) as Args
      if (args.action === 'open') return baseSession(1, 3) as T
      if (args.action === 'prepare') return { ready: 3, total: 3 } as T
      if (args.action === 'search') {
        searchCalls += 1
        if (searchCalls === 1) throw new Error('seed is not indexed')
        return { ids: [second.coverItemId] } as T
      }
      if (args.action === 'save') return { journal: { books: args.book ? [args.book] : [], labels: {} } } as T
      if (args.action === 'wall') return { stacks: [] } as T
      return null as T
    }
    mountRoll(send)
    await until(() => !!button('Keep'))
    expect(searchCalls).toBeGreaterThan(1)
    expect(root.textContent).not.toContain('The search could not finish. Check that the original is on this Mac, then try again.')
    expect(root.querySelector('[role="alert"]')).toBeNull()
  })

  test('Pause stays paused across renders and Continue resumes from the same button element', async () => {
    let prepareCalls = 0
    const releases: ((value: { ready: number; total: number }) => void)[] = []
    const send = async <T,>(_command: string, raw?: unknown): Promise<T> => {
      const args = (raw ?? {}) as Args
      if (args.action === 'open') return baseSession(0, 3) as T
      if (args.action === 'prepare') {
        prepareCalls += 1
        if (prepareCalls === 1) return { ready: 1, total: 3 } as T
        return new Promise<T>((resolve) => {
          releases.push((value) => resolve(value as T))
        })
      }
      if (args.action === 'search') return { ids: [] } as T
      if (args.action === 'save') return { journal: { books: args.book ? [args.book] : [], labels: {} } } as T
      if (args.action === 'wall') return { stacks: [] } as T
      return null as T
    }
    mountRoll(send)
    await until(() => !!button('Pause') && releases.length === 1)
    const pauseButton = button('Pause')
    click(pauseButton)
    releases[0]({ ready: 2, total: 3 })
    await until(() => !!button('Continue'))
    expect(button('Continue')).toBe(pauseButton)
    expect(root.textContent).toContain('Paused at 2 of 3.')
    expect(prepareCalls).toBe(2)
    await settle()
    expect(prepareCalls).toBe(2)
    click(button('Continue'))
    await until(() => prepareCalls === 3)
    releases[1]?.({ ready: 3, total: 3 })
    await settle()
  })

  test('continuing preparation to completion reaches the searching state', async () => {
    const actions: string[] = []
    let rollReady = 0
    const heldPrepares: (() => void)[] = []
    const heldSearches: (() => void)[] = []
    const send = async <T,>(_command: string, raw?: unknown): Promise<T> => {
      const args = (raw ?? {}) as Args
      if (args.action) actions.push(args.action as string)
      if (args.action === 'open') return baseSession(0, 12) as T
      if (args.action === 'prepare') {
        await new Promise<void>((resolve) => heldPrepares.push(resolve))
        rollReady = Math.min(12, rollReady + 4)
        return { ready: rollReady, total: 12 } as T
      }
      if (args.action === 'search') {
        await new Promise<void>((resolve) => heldSearches.push(resolve))
        return { ids: [second.coverItemId] } as T
      }
      if (args.action === 'save') return { journal: { books: args.book ? [args.book] : [], labels: {} } } as T
      if (args.action === 'wall') return { stacks: [] } as T
      return null as T
    }
    const releasePrepare = () => { for (const r of heldPrepares.splice(0)) r() }
    const releaseSearch = () => { for (const r of heldSearches.splice(0)) r() }
    mountRoll(send)
    await until(() => !!button('Pause') && heldPrepares.length === 1)
    click(button('Pause'))
    await until(() => root.textContent?.includes('Paused at 0 of 12.') ?? false)
    releasePrepare()
    await until(() => root.textContent?.includes('Paused at 4 of 12.') ?? false)
    await until(() => heldSearches.length === 1)
    click(button('Continue'))
    releaseSearch()
    await settle()
    for (let step = 0; step < 2; step += 1) {
      await until(() => heldPrepares.length >= 1)
      releasePrepare()
      await settle()
    }
    expect(actions.filter((action) => action === 'prepare')).toHaveLength(3)
    await until(() => root.textContent?.includes('Looking for matches…') ?? false)
  })

  test('pausing one search does not pause a different collection opened afterwards', async () => {
    const otherBook = {
      id: '99999999-9999-4999-8999-999999999998', title: 'Other search', lens: 'Example',
      ids: [second.coverItemId], seeds: [second.coverItemId], notes: {},
    }
    let prepareCalls = 0
    const releases: ((value: { ready: number; total: number }) => void)[] = []
    const send = async <T,>(_command: string, raw?: unknown): Promise<T> => {
      const args = (raw ?? {}) as Args
      if (args.action === 'open') return baseSession(0, 3, [otherBook]) as T
      if (args.action === 'prepare') {
        prepareCalls += 1
        if (prepareCalls === 1) return { ready: 1, total: 3 } as T
        return new Promise<T>((resolve) => releases.push((value) => resolve(value as T)))
      }
      if (args.action === 'search') return { ids: [] } as T
      if (args.action === 'save') return { journal: { books: args.book && (args.book as { id?: string }).id !== otherBook.id ? [otherBook, args.book] : [otherBook], labels: {} } } as T
      if (args.action === 'wall') return { stacks: [] } as T
      return null as T
    }
    mountRoll(send)
    await until(() => !!button('Pause') && releases.length === 1)
    click(button('Pause'))
    releases[0]({ ready: 1, total: 3 })
    await until(() => !!button('Continue'))
    expect(prepareCalls).toBe(2)
    click(button('Other search'))
    await until(() => prepareCalls === 3)
    releases[1]?.({ ready: 3, total: 3 })
    await settle()
  })

  test('opening another collection while the paused run is still winding down restarts preparation', async () => {
    const otherBook = {
      id: '99999999-9999-4999-8999-999999999998', title: 'Other search', lens: 'Example',
      ids: [second.coverItemId], seeds: [second.coverItemId], notes: {},
    }
    let prepareCalls = 0
    const releases: ((value: { ready: number; total: number }) => void)[] = []
    const send = async <T,>(_command: string, raw?: unknown): Promise<T> => {
      const args = (raw ?? {}) as Args
      if (args.action === 'open') return baseSession(0, 3, [otherBook]) as T
      if (args.action === 'prepare') {
        prepareCalls += 1
        if (prepareCalls === 1) return { ready: 1, total: 3 } as T
        return new Promise<T>((resolve) => releases.push((value) => resolve(value as T)))
      }
      if (args.action === 'search') return { ids: [] } as T
      if (args.action === 'save') return { journal: { books: args.book && (args.book as { id?: string }).id !== otherBook.id ? [otherBook, args.book] : [otherBook], labels: {} } } as T
      if (args.action === 'wall') return { stacks: [] } as T
      return null as T
    }
    mountRoll(send)
    await until(() => !!button('Pause') && releases.length === 1)
    click(button('Pause'))
    // The book opens while the winding-down run is still busy — the exact
    // ordering that used to stall preparation for good.
    click(button('Other search'))
    // Let the book-open effect flush while the winding-down run is still
    // busy — the ordering the browser produces, where the pause-clearing
    // render lands long before the pending batch reply.
    await settle()
    releases[0]({ ready: 1, total: 3 })
    await until(() => prepareCalls === 3)
    releases[1]?.({ ready: 3, total: 3 })
    await settle()
  })

  test('searching, empty results, and a failed search all have visible states and Try again retries', async () => {
    const searches: { resolve: (value: { ids: string[] }) => void; reject: (error: Error) => void }[] = []
    const send = async <T,>(_command: string, raw?: unknown): Promise<T> => {
      const args = (raw ?? {}) as Args
      if (args.action === 'open') return baseSession(3, 3) as T
      if (args.action === 'search') {
        return new Promise<T>((resolve, reject) => {
          searches.push({ resolve: (value) => resolve(value as T), reject })
        })
      }
      if (args.action === 'save') return { journal: { books: args.book ? [args.book] : [], labels: {} } } as T
      return null as T
    }
    mountRoll(send)
    await until(() => searches.length === 1)
    expect(root.textContent).toContain('Looking for matches…')
    expect(root.querySelector('progress')?.hasAttribute('value')).toBe(false)
    searches[0].resolve({ ids: [] })
    await until(() => root.textContent?.includes('No other photographs look like this one.') ?? false)
    click(button('Refresh matches'))
    await until(() => searches.length === 2)
    expect(root.textContent).toContain('Looking for matches…')
    searches[1].reject(new Error('search failed'))
    await until(() => root.querySelector('[role="alert"]')?.textContent?.includes('The search could not finish. Check that the original is on this Mac, then try again.') ?? false)
    click(button('Try again'))
    await until(() => searches.length === 3)
    searches[2].resolve({ ids: [] })
    await until(() => root.textContent?.includes('No other photographs look like this one.') ?? false)
  })

  test('a preparation failure is an alert, never auto-restarts, and Try again resumes', async () => {
    let prepareCalls = 0
    const send = async <T,>(_command: string, raw?: unknown): Promise<T> => {
      const args = (raw ?? {}) as Args
      if (args.action === 'open') return baseSession(0, 3) as T
      if (args.action === 'prepare') {
        prepareCalls += 1
        if (prepareCalls === 1) throw new Error('vault full')
        return { ready: 3, total: 3 } as T
      }
      if (args.action === 'search') return { ids: [] } as T
      if (args.action === 'save') return { journal: { books: args.book ? [args.book] : [], labels: {} } } as T
      if (args.action === 'wall') return { stacks: [] } as T
      return null as T
    }
    mountRoll(send)
    await until(() => root.querySelector('[role="alert"]')?.textContent?.includes('Preparation stopped.') ?? false)
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('Vault space')
    expect(prepareCalls).toBe(1)
    await settle()
    expect(prepareCalls).toBe(1)
    click(button('Try again'))
    await until(() => prepareCalls === 2)
  })

  test('browsing Photographs with an unprepared index starts preparation on its own', async () => {
    const calls: Args[] = []
    const send = async <T,>(_command: string, raw?: unknown): Promise<T> => {
      const args = (raw ?? {}) as Args
      calls.push(args)
      if (args.action === 'open') return baseSession(0, 3) as T
      // A hanging first batch keeps the run in flight: the line must be a
      // progress bar under the section title, not a start button.
      if (args.action === 'prepare') return new Promise<T>(() => {})
      if (args.action === 'wall') return { stacks: [] } as T
      return null as T
    }
    mountRoll(send, null)
    await until(() => calls.some((args) => args.action === 'prepare'))
    expect(button('Prepare on this Mac')).toBeFalsy()
    await until(() => root.querySelector('[role="progressbar"]') !== null)
    const bar = root.querySelector('[role="progressbar"]')
    expect(bar?.getAttribute('aria-label')).toBe('Visual search preparation')
    expect(root.textContent).toContain('Preparing visual search on this Mac')
    expect(button('Pause')).toBeTruthy()
  })

  test('a prepared index shows no preparation line at all', async () => {
    const send = async <T,>(_command: string, raw?: unknown): Promise<T> => {
      const args = (raw ?? {}) as Args
      if (args.action === 'open') return baseSession(3, 3) as T
      return null as T
    }
    mountRoll(send, null)
    await settle()
    expect(root.textContent).not.toContain('Preparing visual search')
    expect(root.querySelector('[role="progressbar"]')).toBeNull()
  })

  test('a second search with the same generated title receives the first free numeric suffix', async () => {
    const baseTitle = `Bengaluru · ${formatEventDateSpan(first)}`
    const existing = {
      id: '11111111-1111-4111-8111-111111111111', title: baseTitle, lens: 'Example',
      ids: [first.itemIds[1]], seeds: [first.itemIds[1]], notes: {},
    }
    const saved: Args[] = []
    const places = [{ key: 1, name: 'Bengaluru', ids: first.itemIds, children: [] }]
    const send = async <T,>(_command: string, raw?: unknown): Promise<T> => {
      const args = (raw ?? {}) as Args
      if (args.action === 'open') return baseSession(3, 3, [existing], places) as T
      if (args.action === 'save') {
        if (args.book) saved.push(args.book as Args)
        return { journal: { books: [existing, ...saved], labels: {} } } as T
      }
      if (args.action === 'search') return { ids: [] } as T
      return null as T
    }
    mountRoll(send)
    await until(() => saved.length === 1)
    expect(saved[0].title).toBe(`${baseTitle} (2)`)
    expect(String(saved[0].title).length).toBeLessThanOrEqual(120)
  })

  test('a search whose saved seeds are unavailable falls back to an available member', async () => {
    const inactive = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb/2026/offline.jpg'
    const book = {
      id: '44444444-4444-4444-8444-444444444444', title: 'Fallback', lens: 'Example',
      ids: [first.coverItemId, inactive], seeds: [inactive], notes: {},
    }
    const searches: Args[] = []
    const send = async <T,>(_command: string, raw?: unknown): Promise<T> => {
      const args = (raw ?? {}) as Args
      if (args.action === 'open') return baseSession(3, 3, [book]) as T
      if (args.action === 'search') {
        searches.push(args)
        return { ids: [second.coverItemId] } as T
      }
      if (args.action === 'save') return { journal: { books: [args.book ?? book], labels: {} } } as T
      return null as T
    }
    mountRoll(send, null)
    await until(() => !!button('Fallback'))
    click(button('Fallback'))
    await until(() => searches.length === 1)
    expect(searches[0].seeds).toEqual([first.coverItemId])
    await until(() => !!button('Keep'))
    expect(root.textContent).not.toContain('Looking for matches…')
  })

  test('a partially available collection shows preparation and searching progress', async () => {
    const inactive = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb/2026/offline.jpg'
    const book = {
      id: '55555555-5555-4555-8555-555555555555', title: 'Partial progress', lens: 'Example',
      ids: [first.coverItemId, inactive], seeds: [first.coverItemId], notes: {},
    }
    let prepareCalls = 0
    let releasePreparation: ((value: { ready: number; total: number }) => void) | undefined
    const searches: { resolve: (value: { ids: string[] }) => void }[] = []
    const send = async <T,>(_command: string, raw?: unknown): Promise<T> => {
      const args = (raw ?? {}) as Args
      if (args.action === 'open') return baseSession(0, 3, [book]) as T
      if (args.action === 'prepare') {
        prepareCalls += 1
        if (prepareCalls === 1) return { ready: 1, total: 3 } as T
        return new Promise<T>((resolve) => {
          releasePreparation = (value) => resolve(value as T)
        })
      }
      if (args.action === 'search') {
        return new Promise<T>((resolve) => {
          searches.push({ resolve: (value) => resolve(value as T) })
        })
      }
      if (args.action === 'wall') return { stacks: [] } as T
      if (args.action === 'save') return { journal: { books: [args.book ?? book], labels: {} } } as T
      return null as T
    }
    mountRoll(send, null)
    await until(() => !!button('Partial progress'))
    click(button('Partial progress'))
    await until(() => prepareCalls > 0)
    expect(root.textContent).toContain('Getting your photographs ready to search')
    expect(root.textContent).toContain('1 of 3')
    await until(() => !!releasePreparation && searches.length === 1)
    releasePreparation?.({ ready: 3, total: 3 })
    await until(() => root.textContent?.includes('Looking for matches…') ?? false)
    for (const pending of searches) pending.resolve({ ids: [] })
    await settle()
  })

  test('a collection with no available members renders its warning without crashing', async () => {
    const inactive = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb/2026/offline.jpg'
    const book = {
      id: '66666666-6666-4666-8666-666666666666', title: 'Offline only', lens: 'Example',
      ids: [inactive], seeds: [inactive], notes: {},
    }
    const send = async <T,>(_command: string, raw?: unknown): Promise<T> => {
      const args = (raw ?? {}) as Args
      if (args.action === 'open') return baseSession(3, 3, [book]) as T
      if (args.action === 'save') return { journal: { books: [args.book ?? book], labels: {} } } as T
      return null as T
    }
    mountRoll(send, null)
    await until(() => !!button('Offline only'))
    click(button('Offline only'))
    await until(() => root.textContent?.includes('Some photographs in this collection are in a folder that is switched off, removed or not connected.') ?? false)
    expect(root.textContent).not.toContain('Looking for matches…')
    expect(root.textContent).not.toContain('Remove them from this collection')
  })

  test('a partially available collection searches active members without dropping unavailable ids', async () => {
    const inactive = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb/2026/offline.jpg'
    const book = {
      id: '22222222-2222-4222-8222-222222222222', title: 'Partial', lens: 'Example',
      ids: [first.coverItemId, inactive], seeds: [first.coverItemId, inactive],
      excluded: [inactive], notes: { [inactive]: 'offline note' }, previews: [],
    }
    const searches: Args[] = []
    const saved: Args[] = []
    const send = async <T,>(_command: string, raw?: unknown): Promise<T> => {
      const args = (raw ?? {}) as Args
      if (args.action === 'open') return baseSession(3, 3, [book]) as T
      if (args.action === 'search') {
        searches.push(args)
        return { ids: [second.coverItemId] } as T
      }
      if (args.action === 'save') {
        if (args.book) saved.push(args.book as Args)
        return { journal: { books: [args.book ?? book], labels: {} } } as T
      }
      if (args.action === 'wall') return { stacks: [] } as T
      return null as T
    }
    mountRoll(send, null)
    await until(() => !!button('Partial'))
    click(button('Partial'))
    await until(() => searches.length === 1)
    expect(searches[0].seeds).toEqual([first.coverItemId])
    expect(searches[0].negative).toEqual([])
    expect(searches[0].omit).toEqual([first.coverItemId])
    expect(searches[0].kept).toEqual([])
    expect(root.textContent).toContain('Some photographs in this collection are in a folder that is switched off, removed or not connected.')
    await until(() => saved.length > 0)
    expect(saved.at(-1)?.ids).toEqual([first.coverItemId, inactive])
    await until(() => !!button('Keep'))
    click(button('Keep'))
    await until(() => (saved.at(-1)?.ids as string[] | undefined)?.includes(second.coverItemId) ?? false)
    expect(saved.at(-1)?.ids).toEqual([first.coverItemId, inactive, second.coverItemId])
    click(button('Remove them from this collection'))
    await until(() => (saved.at(-1)?.ids as string[] | undefined)?.length === 2)
    expect(saved.at(-1)?.ids).toEqual([first.coverItemId, second.coverItemId])
    expect(saved.at(-1)?.notes).toEqual({})
  })

  test('collection section and rail menus expose the same choices without navigating on right-click', async () => {
    const book = {
      id: '77777777-7777-4777-8777-777777777777', title: 'Weekend', ids: [first.coverItemId], notes: {},
    }
    const send = async <T,>(_command: string, raw?: unknown): Promise<T> => {
      const args = (raw ?? {}) as Args
      if (args.action === 'open') return baseSession(3, 3, [book]) as T
      if (args.action === 'save') return { journal: { books: [args.book ?? book], labels: {} } } as T
      return null as T
    }
    mountRoll(send, null)
    await until(() => !!button('Collections'))
    click(button('Collections'))
    await until(() => !!root.querySelector('.roll-book-options'))
    click(root.querySelector('.roll-book-options'))
    await until(() => !!root.querySelector('.roll-choices[open]'))
    const sectionChoices = [...root.querySelectorAll('.roll-choices[open] button')].map((item) => item.textContent)
    expect(sectionChoices).toEqual(['Open collection', 'Rename…', 'Start a variation', 'Discovery', 'Mark collection for gallery', 'Delete collection…'])
    root.querySelector('.roll-choices[open]')?.dispatchEvent(new dom.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }) as unknown as Event)
    await until(() => !root.querySelector('.roll-choices[open]'))
    const railBook = root.querySelector('.roll-book-link')!
    railBook.dispatchEvent(new dom.MouseEvent('contextmenu', { bubbles: true, clientX: 24, clientY: 30 }) as unknown as Event)
    await until(() => !!root.querySelector('.roll-choices[open]'))
    const railChoices = [...root.querySelectorAll('.roll-choices[open] button')].map((item) => item.textContent)
    expect(railChoices).toEqual(sectionChoices)
    expect(railBook.getAttribute('aria-current')).toBeNull()
    expect(root.textContent).not.toContain('‹ Camera Roll')
    expect(railBook.getAttribute('aria-haspopup')).toBe('menu')
  })

  test('the dots menu opens below the button while right-click opens at the pointer', async () => {
    const points: { x: number; y: number }[] = []
    setChoicePresenter(async (_labels, point) => {
      points.push(point)
      return null
    })
    try {
      const book = {
        id: '99999999-9999-4999-8999-999999999999', title: 'Weekend', ids: [first.coverItemId], notes: {},
      }
      const send = async <T,>(_command: string, raw?: unknown): Promise<T> => {
        const args = (raw ?? {}) as Args
        if (args.action === 'open') return baseSession(3, 3, [book]) as T
        if (args.action === 'save') return { journal: { books: [args.book ?? book], labels: {} } } as T
        return null as T
      }
      mountRoll(send, null)
      await until(() => !!button('Collections'))
      click(button('Collections'))
      await until(() => !!root.querySelector('.roll-book-options'))
      // happy-dom rects are all zero: a pointer position can only come from
      // the event coordinates, so the two gestures are told apart exactly.
      root.querySelector('.roll-book-options')!.dispatchEvent(
        new dom.MouseEvent('click', { bubbles: true, clientX: 24, clientY: 30 }) as unknown as Event)
      await until(() => points.length === 1)
      expect(points[0]).toEqual({ x: 0, y: 0 })
      const railBook = root.querySelector('.roll-book-link')!
      railBook.dispatchEvent(new dom.MouseEvent('contextmenu', { bubbles: true, clientX: 24, clientY: 30 }) as unknown as Event)
      await until(() => points.length === 2)
      expect(points[1]).toEqual({ x: 24, y: 30 })
    } finally {
      setChoicePresenter(undefined)
    }
  })

  test('switching a collection to Discovery from the list opens it with the new lens and searches', async () => {
    let book: Args = {
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', title: 'Weekend', ids: [first.coverItemId], notes: {},
    }
    const searches: Args[] = []
    const saved: Args[] = []
    const send = async <T,>(_command: string, raw?: unknown): Promise<T> => {
      const args = (raw ?? {}) as Args
      if (args.action === 'open') return baseSession(3, 3, [book]) as T
      if (args.action === 'search') { searches.push(args); return { ids: [] } as T }
      if (args.action === 'save') {
        if (args.book) { saved.push(args.book as Args); book = args.book as Args }
        return { journal: { books: [book], labels: {} } } as T
      }
      if (args.action === 'wall') return { stacks: [] } as T
      return null as T
    }
    mountRoll(send, null)
    await until(() => !!button('Collections'))
    click(button('Collections'))
    await until(() => !!root.querySelector('.roll-book-options'))
    click(root.querySelector('.roll-book-options'))
    await until(() => !!button('Discovery'))
    click(button('Discovery'))
    await until(() => root.textContent?.includes('‹ Camera Roll') ?? false)
    await until(() => searches.length > 0)
    expect(saved.length).toBeGreaterThan(0)
    expect(saved[0].lens).toBe('Discovery')
    expect(root.querySelector('.roll-return .m-note')?.textContent).toBe('Discovery')
  })

  test('starting a variation from the list opens the variation search', async () => {
    const book = {
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', title: 'Weekend', ids: [first.coverItemId], notes: {},
    }
    const searches: Args[] = []
    const send = async <T,>(_command: string, raw?: unknown): Promise<T> => {
      const args = (raw ?? {}) as Args
      if (args.action === 'open') return baseSession(3, 3, [book]) as T
      if (args.action === 'search') { searches.push(args); return { ids: [] } as T }
      if (args.action === 'save') return { journal: { books: args.book ? [args.book] : [book], labels: {} } } as T
      if (args.action === 'wall') return { stacks: [] } as T
      return null as T
    }
    mountRoll(send, null)
    await until(() => !!button('Collections'))
    click(button('Collections'))
    await until(() => !!root.querySelector('.roll-book-options'))
    click(root.querySelector('.roll-book-options'))
    await until(() => !!button('Start a variation'))
    click(button('Start a variation'))
    await until(() => root.textContent?.includes('‹ Camera Roll') ?? false)
    await until(() => searches.length > 0)
    expect(root.querySelector('.roll-return .m-note')?.textContent).toBe('Discovery')
  })

  test('a preparation failure retries once after navigating away, without a hot loop', async () => {
    let prepareCalls = 0
    const send = async <T,>(_command: string, raw?: unknown): Promise<T> => {
      const args = (raw ?? {}) as Args
      if (args.action === 'open') return baseSession(0, 3) as T
      if (args.action === 'prepare') { prepareCalls += 1; throw new Error('vault full') }
      if (args.action === 'search') return { ids: [] } as T
      if (args.action === 'save') return { journal: { books: [], labels: {} } } as T
      return null as T
    }
    mountRoll(send, null)
    await until(() => root.textContent?.includes('Preparation stopped') ?? false)
    expect(prepareCalls).toBe(1)
    click(button('Collections'))
    await until(() => prepareCalls === 2)
    await settle()
    await settle()
    expect(prepareCalls).toBe(2)
    await until(() => root.textContent?.includes('Preparation stopped') ?? false)
  })

  test('a preparation failure replaces the title-slot bar with the alert, including empty Collections', async () => {
    const send = async <T,>(_command: string, raw?: unknown): Promise<T> => {
      const args = (raw ?? {}) as Args
      if (args.action === 'open') return baseSession(0, 3) as T
      if (args.action === 'prepare') throw new Error('vault full')
      if (args.action === 'search') return { ids: [] } as T
      if (args.action === 'save') return { journal: { books: [], labels: {} } } as T
      return null as T
    }
    mountRoll(send, null)
    // The mount lands on Photographs; once the failure settles the alert
    // owns the title slot and the bar is gone.
    await until(() => (root.textContent?.includes('Preparation stopped') ?? false)
      && !root.querySelector('[aria-label="Visual search preparation"]'))
    expect(root.textContent).not.toContain('Preparing visual search on this Mac')
    const alerts = [...root.querySelectorAll('[role="alert"]')].filter((item) => item.textContent?.includes('Preparation stopped'))
    expect(alerts.length).toBe(1)
    click(button('Collections'))
    await until(() => (root.textContent?.includes('Choose “More like this”') ?? false)
      && !root.querySelector('[aria-label="Visual search preparation"]'))
    const collectionsAlerts = [...root.querySelectorAll('[role="alert"]')].filter((item) => item.textContent?.includes('Preparation stopped'))
    expect(collectionsAlerts.length).toBe(1)
  })

  test('renaming a collection from the list stays on the list and saves once', async () => {
    let book = {
      id: '88888888-8888-4888-8888-888888888888', title: 'Weekend', ids: [first.coverItemId], notes: {},
    }
    const saved: Args[] = []
    const send = async <T,>(_command: string, raw?: unknown): Promise<T> => {
      const args = (raw ?? {}) as Args
      if (args.action === 'open') return baseSession(3, 3, [book]) as T
      if (args.action === 'save') {
        if (args.book) {
          saved.push(args.book as Args)
          book = args.book as typeof book
        }
        return { journal: { books: [book], labels: {} } } as T
      }
      return null as T
    }
    mountRoll(send, null)
    await until(() => !!button('Collections'))
    click(button('Collections'))
    await until(() => !!root.querySelector('.roll-book-options'))
    click(root.querySelector('.roll-book-options'))
    await until(() => !!button('Rename…'))
    click(button('Rename…'))
    await until(() => !!root.querySelector('input[type="text"]'))
    const field = root.querySelector<HTMLInputElement>('input[type="text"]')!
    field.value = 'Renamed weekend'
    field.dispatchEvent(new dom.Event('input', { bubbles: true }) as unknown as Event)
    await settle()
    field.dispatchEvent(new dom.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }) as unknown as Event)
    await settle()
    expect(saved).toHaveLength(1)
    expect(saved[0].title).toBe('Renamed weekend')
    expect(root.textContent).toContain('Collections')
    expect(root.textContent).toContain('Renamed weekend')
    expect(root.textContent).not.toContain('‹ Camera Roll')
    expect(root.querySelector('input[type="text"]')).toBeNull()
  })

  test('the delete choice is last after a separator, even when members are missing', async () => {
    const book = {
      id: '99999999-9999-4999-8999-999999999999', title: 'Gone', ids: ['nowhere/missing.jpg'], notes: {},
    }
    const send = async <T,>(_command: string, raw?: unknown): Promise<T> => {
      const args = (raw ?? {}) as Args
      if (args.action === 'open') return baseSession(3, 3, [book]) as T
      if (args.action === 'save') return { journal: { books: [book], labels: {} } } as T
      return null as T
    }
    mountRoll(send, null)
    await until(() => !!button('Collections'))
    click(button('Collections'))
    await until(() => !!root.querySelector('.roll-book-options'))
    click(root.querySelector('.roll-book-options'))
    await until(() => !!root.querySelector('.roll-choices[open]'))
    const labels = [...root.querySelectorAll('.roll-choices[open] button')].map((b) => b.textContent)
    expect(labels.at(-1)).toBe('Delete collection…')
    const items = [...root.querySelector('.roll-choices[open]')!.children]
    const deleteNode = items.find((node) => node.textContent === 'Delete collection…')!
    expect(items[items.indexOf(deleteNode) - 1]?.tagName).toBe('HR')
  })

  test('cancelling the delete confirmation saves nothing and keeps the row', async () => {
    const book = {
      id: '99999999-9999-4999-8999-999999999999', title: 'Keeper', ids: [first.coverItemId], notes: {},
    }
    const saves: Args[] = []
    const send = async <T,>(_command: string, raw?: unknown): Promise<T> => {
      const args = (raw ?? {}) as Args
      if (args.action === 'open') return baseSession(3, 3, [book]) as T
      if (args.action === 'save') { saves.push(args); return { journal: { books: [book], labels: {} } } as T }
      return null as T
    }
    mountRoll(send, null)
    await until(() => !!button('Collections'))
    click(button('Collections'))
    await until(() => !!root.querySelector('.roll-book-options'))
    click(root.querySelector('.roll-book-options'))
    await until(() => !!button('Delete collection…'))
    click(button('Delete collection…'))
    await until(() => root.textContent?.includes('Delete “Keeper”?') ?? false)
    click(button('Cancel'))
    await settle()
    expect(root.textContent).not.toContain('Delete “Keeper”?')
    expect(root.textContent).toContain('Keeper')
    expect(saves.filter((a) => a.deleteBook)).toHaveLength(0)
  })

  test('deleting by id removes only the right one of two same-titled collections and stays on the list', async () => {
    const one = { id: 'aaaaaaaa-0000-4000-8000-000000000001', title: 'Twins', ids: [first.coverItemId], notes: {} }
    const two = { id: 'aaaaaaaa-0000-4000-8000-000000000002', title: 'Twins', ids: [second.coverItemId], notes: {} }
    const deletes: string[] = []
    let books: typeof one[] = [one, two]
    const send = async <T,>(_command: string, raw?: unknown): Promise<T> => {
      const args = (raw ?? {}) as Args
      if (args.action === 'open') return baseSession(3, 3, books) as T
      if (args.action === 'save') {
        if (args.deleteBook) { deletes.push(args.deleteBook as string); books = books.filter((b) => b.id !== args.deleteBook) }
        return { journal: { books, labels: {} } } as T
      }
      return null as T
    }
    mountRoll(send, null)
    await until(() => !!button('Collections'))
    click(button('Collections'))
    await until(() => root.querySelectorAll('.roll-book-options').length === 2)
    click(root.querySelectorAll('.roll-book-options')[0])
    await until(() => !!button('Delete collection…'))
    click(button('Delete collection…'))
    await until(() => root.textContent?.includes('Delete “Twins”?') ?? false)
    click(button('Delete'))
    await until(() => root.querySelectorAll('.roll-book-options').length === 1)
    expect(deletes).toEqual([one.id])
    expect(root.textContent).toContain('Collections')
    expect(root.textContent).not.toContain('‹ Camera Roll')
  })

  test('deleting the open collection returns to the list', async () => {
    const book = { id: 'bbbbbbbb-0000-4000-8000-000000000001', title: 'Open one', ids: [first.coverItemId], notes: {} }
    let books = [book]
    const send = async <T,>(_command: string, raw?: unknown): Promise<T> => {
      const args = (raw ?? {}) as Args
      if (args.action === 'open') return baseSession(3, 3, books) as T
      if (args.action === 'save') {
        if (args.deleteBook) books = books.filter((b) => b.id !== args.deleteBook)
        return { journal: { books, labels: {} } } as T
      }
      if (args.action === 'search') return { ids: [] } as T
      return null as T
    }
    mountRoll(send, null)
    await until(() => !!button('Collections'))
    click(button('Collections'))
    await until(() => !!button('Open one'))
    click(button('Open one'))
    await until(() => root.textContent?.includes('‹ Camera Roll') ?? false)
    click(root.querySelector('.roll-book-options') ?? root.querySelector('.roll-dots'))
    await until(() => !!button('Delete collection…'))
    click(button('Delete collection…'))
    await until(() => root.textContent?.includes('Delete “Open one”?') ?? false)
    click(button('Delete'))
    await until(() => !(root.textContent?.includes('‹ Camera Roll') ?? true))
    expect(root.textContent).not.toContain('Open one')
  })

  test('a save still in flight when the collection is deleted never resurrects it', async () => {
    const book = { id: 'cccccccc-0000-4000-8000-000000000001', title: 'Doomed', ids: [first.coverItemId], notes: {} }
    let books = [book]
    let releaseSave: (() => void) | undefined
    let holdSaves = true
    const send = async <T,>(_command: string, raw?: unknown): Promise<T> => {
      const args = (raw ?? {}) as Args
      if (args.action === 'open') return baseSession(3, 3, books) as T
      if (args.action === 'save') {
        if (args.deleteBook) { books = books.filter((b) => b.id !== args.deleteBook); return { journal: { books, labels: {} } } as T }
        if (holdSaves) await new Promise<void>((resolve) => { releaseSave = resolve })
        return { journal: { books, labels: {} } } as T
      }
      if (args.action === 'search') return { ids: [] } as T
      return null as T
    }
    mountRoll(send, null)
    await until(() => !!button('Collections'))
    click(button('Collections'))
    await until(() => !!button('Doomed'))
    click(button('Doomed'))
    await until(() => root.textContent?.includes('‹ Camera Roll') ?? false)
    // A rename puts a save in flight; the delete queues behind it, and the
    // late answer must not resurrect the row.
    click(root.querySelector('.roll-book-options'))
    await until(() => !!button('Rename…'))
    click(button('Rename…'))
    await until(() => !!root.querySelector('input[type="text"]'))
    const field = root.querySelector<HTMLInputElement>('input[type="text"]')!
    field.value = 'Doomed'
    field.dispatchEvent(new dom.Event('input', { bubbles: true }) as unknown as Event)
    await settle()
    field.dispatchEvent(new dom.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }) as unknown as Event)
    await until(() => !!releaseSave)
    click(root.querySelector('.roll-book-options'))
    await until(() => !!button('Delete collection…'))
    click(button('Delete collection…'))
    await until(() => root.textContent?.includes('Delete “Doomed”?') ?? false)
    click(button('Delete'))
    await until(() => !(root.textContent?.includes('‹ Camera Roll') ?? true))
    expect(root.textContent).not.toContain('Doomed')
    // The held save resolves after the delete landed: the row stays gone.
    holdSaves = false
    releaseSave?.()
    await settle()
    await settle()
    expect(root.textContent).not.toContain('Doomed')
    // The list itself is the assertion — the deleted row never returns,
    // whether the owner is already looking at it or navigates back to it.
    click(button('Photographs'))
    await settle()
    click(button('Collections'))
    await settle()
    expect(root.textContent).not.toContain('Doomed')
  })

  test('a failed delete restores the row with an alert and Try again deletes it', async () => {
    const book = { id: 'dddddddd-0000-4000-8000-000000000001', title: 'Fragile', ids: [first.coverItemId], notes: {} }
    let books = [book]
    let failDeletes = true
    const sends: Args[] = []
    const send = async <T,>(_command: string, raw?: unknown): Promise<T> => {
      const args = (raw ?? {}) as Args
      if (args.action === 'open') return baseSession(3, 3, books) as T
      if (args.action === 'save') {
        if (args.deleteBook) {
          sends.push(args)
          if (failDeletes) throw new Error('disk full')
          books = books.filter((b) => b.id !== args.deleteBook)
        }
        return { journal: { books, labels: {} } } as T
      }
      return null as T
    }
    mountRoll(send, null)
    await until(() => !!button('Collections'))
    click(button('Collections'))
    await until(() => !!root.querySelector('.roll-book-options'))
    click(root.querySelector('.roll-book-options'))
    await until(() => !!button('Delete collection…'))
    click(button('Delete collection…'))
    await until(() => root.textContent?.includes('Delete “Fragile”?') ?? false)
    click(button('Delete'))
    await until(() => root.textContent?.includes('could not be deleted') ?? false)
    expect(root.textContent).toContain('Fragile')
    failDeletes = false
    click(button('Try again'))
    await until(() => !(root.textContent?.includes('Fragile') ?? true))
    expect(sends.filter((a) => a.deleteBook)).toHaveLength(2)
  })

  test('a failed deletion after a successful save restores the saved edit, not the older copy', async () => {
    const book = { id: 'ffffffff-0000-4000-8000-000000000001', title: 'Original', ids: [first.coverItemId], notes: {} }
    let books = [book]
    let releaseSave: (() => void) | undefined
    let holdSaves = true
    const send = async <T,>(_command: string, raw?: unknown): Promise<T> => {
      const args = (raw ?? {}) as Args
      if (args.action === 'open') return baseSession(3, 3, books) as T
      if (args.action === 'save') {
        if (args.deleteBook) throw new Error('disk full')
        if (holdSaves) await new Promise<void>((resolve) => { releaseSave = resolve })
        if (args.book) books = books.map((b) => (b.id === (args.book as typeof book).id ? { ...(args.book as typeof book), notes: {} } : b))
        return { journal: { books, labels: {} } } as T
      }
      if (args.action === 'search') return { ids: [] } as T
      return null as T
    }
    mountRoll(send, null)
    await until(() => !!button('Collections'))
    click(button('Collections'))
    await until(() => !!button('Original'))
    click(button('Original'))
    await until(() => root.textContent?.includes('‹ Camera Roll') ?? false)
    // Rename and hold its save; the delete queues behind it.
    click(root.querySelector('.roll-book-options'))
    await until(() => !!button('Rename…'))
    click(button('Rename…'))
    await until(() => !!root.querySelector('input[type="text"]'))
    const field = root.querySelector<HTMLInputElement>('input[type="text"]')!
    field.value = 'Renamed'
    field.dispatchEvent(new dom.Event('input', { bubbles: true }) as unknown as Event)
    await settle()
    field.dispatchEvent(new dom.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }) as unknown as Event)
    await until(() => !!releaseSave)
    click(root.querySelector('.roll-book-options'))
    await until(() => !!button('Delete collection…'))
    click(button('Delete collection…'))
    await until(() => root.textContent?.includes('Delete “Renamed”?') ?? false)
    click(button('Delete'))
    await until(() => !(root.textContent?.includes('‹ Camera Roll') ?? true))
    // The save succeeds while the deletion is pending; the deletion fails.
    holdSaves = false
    releaseSave?.()
    await until(() => root.textContent?.includes('could not be deleted') ?? false)
    // The row returns carrying the saved edit — never the pre-save copy.
    expect(root.textContent).toContain('Renamed')
    expect(root.textContent).not.toContain('Original')
  })

  test('the collections library hangs square walls whose only click enters the collection', async () => {
    const book = {
      id: 'eeeeeeee-0000-4000-8000-000000000001', title: 'Walled', ids: [first.coverItemId, first.itemIds[1]].filter(Boolean) as string[], notes: {},
    }
    const send = async <T,>(_command: string, raw?: unknown): Promise<T> => {
      const args = (raw ?? {}) as Args
      if (args.action === 'open') return baseSession(3, 3, [book]) as T
      if (args.action === 'save') return { journal: { books: [book], labels: {} } } as T
      if (args.action === 'search') return { ids: [] } as T
      return null as T
    }
    mountRoll(send, null)
    await until(() => !!button('Collections'))
    click(button('Collections'))
    await until(() => !!root.querySelector('.roll-squarewall'))
    // Photographs on the square carry no menu, no mark and none of the
    // classes the basket shortcut acts on.
    expect(root.querySelector('.roll-squarewall .roll-open')).toBeNull()
    expect(root.querySelector('.roll-squarewall .roll-bookmark')).toBeNull()
    expect(root.querySelector('.roll-squarewall .roll-tile')).toBeNull()
    expect(root.querySelector('.roll-squarewall .roll-actions')).toBeNull()
    const square = root.querySelector<HTMLButtonElement>('.roll-squarewall')!
    expect(square.getAttribute('aria-hidden')).toBe('true')
    expect(square.tabIndex).toBe(-1)
    click(square)
    await until(() => root.textContent?.includes('‹ Camera Roll') ?? false)
    expect(root.textContent).toContain('Walled')
  })

  test('a collection whose members are all missing shows Unavailable in its square and still opens', async () => {
    const book = {
      id: 'ffffffff-0000-4000-8000-000000000001', title: 'Away', ids: ['nowhere/missing.jpg'], notes: {},
    }
    const send = async <T,>(_command: string, raw?: unknown): Promise<T> => {
      const args = (raw ?? {}) as Args
      if (args.action === 'open') return baseSession(3, 3, [book]) as T
      if (args.action === 'save') return { journal: { books: [book], labels: {} } } as T
      return null as T
    }
    mountRoll(send, null)
    await until(() => !!button('Collections'))
    click(button('Collections'))
    await until(() => !!root.querySelector('.roll-squarewall'))
    await until(() => root.querySelector('.roll-squarewall')?.textContent?.includes('Unavailable') ?? false)
    click(root.querySelector('.roll-squarewall'))
    await until(() => root.textContent?.includes('‹ Camera Roll') ?? false)
  })

  test('a Command-click on a library square does not mark for the basket', async () => {
    const marked: string[][] = []
    const book = {
      id: 'aaaaaab1-0000-4000-8000-000000000001', title: 'Quiet', ids: [first.coverItemId], notes: {},
    }
    const send = async <T,>(_command: string, raw?: unknown): Promise<T> => {
      const args = (raw ?? {}) as Args
      if (args.action === 'open') return baseSession(3, 3, [book]) as T
      if (args.action === 'save') return { journal: { books: [book], labels: {} } } as T
      if (args.action === 'search') return { ids: [] } as T
      return null as T
    }
    render(<RollStudio owner="test" send={send} client={fake().client} clusters={[first,second]}
      example={null} marked={[]} onOpen={()=>{}} onMark={(ids) => marked.push(ids)}>
      <span>Events</span>
    </RollStudio>,root)
    await until(() => !!button('Collections'))
    click(button('Collections'))
    await until(() => !!root.querySelector('.roll-squarewall'))
    const img = root.querySelector('.roll-squarewall')!
    img.dispatchEvent(new dom.MouseEvent('click', { bubbles: true, metaKey: true, button: 0 }) as unknown as Event)
    await settle()
    expect(marked).toHaveLength(0)
  })

  test('an example requested before the session opens shows an opening state', async () => {
    let openResolve: ((value: unknown) => void) | undefined
    const send = async <T,>(_command: string, raw?: unknown): Promise<T> => {
      const args = (raw ?? {}) as Args
      if (args.action === 'open') {
        return new Promise<T>((resolve) => {
          openResolve = (value) => resolve(value as T)
        })
      }
      if (args.action === 'search') return { ids: [] } as T
      if (args.action === 'save') return { journal: { books: args.book ? [args.book] : [], labels: {} } } as T
      return null as T
    }
    mountRoll(send)
    await until(() => root.textContent?.includes('Opening Camera Roll…') ?? false)
    expect(root.querySelector('progress')).toBeTruthy()
    await until(() => !!openResolve)
    openResolve?.(baseSession(3, 3))
    await until(() => root.textContent?.includes('More like this') ?? false)
  })
})

describe('Camera Roll rail', () => {
  test('activation replaces gallery contents and closing restores them', async () => {
    const deps = fake()
    function Fixture() {
      const [mode, setMode] = useState<'library' | 'camera-roll'>('library')
      return <>
        <LibraryPlaces cameraRollAllowed={true} client={deps.client} native place={mode} onPlace={(next) => setMode(next)} />
        <section data-test-rail>{mode === 'camera-roll'
          ? <CameraRoll beforeCreate={async () => {}} client={deps.client} native />
          : <div data-gallery-list>Cloud galleries</div>}</section>
      </>
    }
    render(<Fixture />, root)
    await until(() => !!button('Camera Roll'))
    expect(root.querySelector('[data-gallery-list]')).not.toBeNull()
    expect(deps.commands()).toEqual(['get_raw_dump_status'])
    click(button('Camera Roll'))
    await until(() => root.querySelectorAll('.event-card').length === 2)
    expect(root.querySelector('[data-gallery-list]')).toBeNull()
    expect(deps.commands().filter((command) => command === 'scan_raw_dump_events')).toHaveLength(1)
    // The mode owns no back chrome of its own — the toggle is the way back.
    expect(root.querySelector('[aria-label="Back to galleries"]')).toBeNull()
    click(button('Library'))
    await until(() => !!root.querySelector('[data-gallery-list]'))
    expect(root.querySelector('.event-card')).toBeNull()
  })

  test('localized event lists retain list, group and combined accessible names', async () => {
    const deps = fake()
    await mountMode(deps, { presentation: {
      locale: 'de-DE', calendar: 'gregory',
      messages: {
        photographCount: { one: '{count} Foto', other: '{count} Fotos' }, multiDay: 'Mehrtägig',
        daysIn: 'Tage in {date}', eventDay: '{day} ({event})',
      },
    } })
    await until(() => root.querySelectorAll('.event-card img').length === 2)
    expect(root.querySelector('.event-grid')?.getAttribute('role')).toBe('list')
    expect(root.textContent).toContain('2 Fotos')
    expect(root.textContent).not.toContain('Mehrtägig')
    expect(root.querySelector('.event-days')).toBeNull()
    // Most recent first: the April event leads the list, the multi-day
    // March event follows — position is the product rule under test.
    const opens = [...root.querySelectorAll<HTMLElement>('.event-card-open')]
    expect(opens[0]?.closest('[data-event-card]')?.getAttribute('data-event-card')).toBe('evt_abcdef0123456789abcd')
    expect(opens[1]?.closest('[data-event-card]')?.getAttribute('data-event-card')).toBe('evt_0123456789abcdef0123')
    expect(root.querySelector('[data-event-card="evt_0123456789abcdef0123"] .event-card-open')?.getAttribute('aria-label')).toMatch(/^12\.\s*–\s*13\. März 2026 und 2 Fotos$/)
    const css = readFileSync(new URL('../styles.css', import.meta.url), 'utf8')
    expect(css).toContain('overflow-wrap: anywhere')
  })

  test('the drag handle spells draggable as the string true — the empty attribute parses as auto and no drag ever starts', async () => {
    const deps = fake()
    await mountMode(deps)
    await until(() => !!root.querySelector('.event-card-open'))
    expect(root.querySelector('.event-card-open')?.getAttribute('draggable')).toBe('true')
  })

  test('event covers are lazy, intrinsic and use only native-returned URLs', async () => {
    const deps = fake()
    await mountMode(deps)
    await until(() => root.querySelectorAll('.event-card img').length === 2)
    const image = root.querySelector<HTMLImageElement>('.event-card img')!
    expect(image.getAttribute('src')).toBe(lease)
    expect(image.getAttribute('srcset')).toBeNull()
    expect(image.getAttribute('loading')).toBe('lazy')
    expect(image.width).toBe(4032)
    expect(image.height).toBe(3024)
    expect(image.style.maxInlineSize).toBe('min(100%, 2016px)')
    expect(image.style.maxBlockSize).toBe('min(100%, 1512px)')
    const requests = deps.calls.filter((call) => call.command === 'get_event_asset_image')
    expect(requests.every((call) => call.args?.purpose === 'thumbnail' && call.args?.allowNetwork === false)).toBe(true)
    expect(requests.every((call) => !String(call.args?.ids).includes('/Users/example'))).toBe(true)
  })

  test('ready covers adopt intrinsic ratios and small images are never upscaled', async () => {
    const dimensions: Record<string, { width: number; height: number }> = {
      '2026/03/a.jpg': { width: 1200, height: 1800 },
      '2026/04/c.jpg': { width: 64, height: 64 },
    }
    const deps = fake({ asset: async (request) => ({ items: request.ids.map((id) => ({
      id,
      url: lease,
      ...dimensions[id],
      state: 'ready',
    })) }) })
    await mountMode(deps)
    await until(() => root.querySelectorAll('.event-card img').length === 2)
    // Recency-first: the April square leads, the March portrait follows.
    const square = root.querySelector<HTMLImageElement>('.event-card img')!
    const portrait = root.querySelectorAll<HTMLImageElement>('.event-card img')[1]
    const aspect = (image: HTMLElement) => image.closest<HTMLElement>('.event-card')!.dataset.wallAspect
    expect(aspect(portrait)).toBe(String(1200 / 1800))
    expect(aspect(square)).toBe('1')
    expect(portrait.style.maxInlineSize).toBe('min(100%, 600px)')
    expect(portrait.style.maxBlockSize).toBe('min(100%, 900px)')
    expect(square.style.maxInlineSize).toBe('min(100%, 32px)')
    expect(square.style.maxBlockSize).toBe('min(100%, 32px)')
    const css = readFileSync(new URL('../styles.css', import.meta.url), 'utf8')
    const coverRule = css.match(/\.event-card-cover \{([^}]*)\}/)?.[1]
    expect(coverRule).toBeDefined()
    expect(coverRule).not.toContain('overflow: hidden')
    expect(coverRule).not.toContain('border-radius')
  })

  test('repeated request cancellation retries the cover instead of reporting a failure', async () => {
    let attempts = 0
    const deps = fake({ asset: async (request) => {
      attempts += 1
      if (attempts <= 2) throw new Error('Event photograph request cancelled')
      return { items: request.ids.map((id) => ({
        id,
        url: lease,
        width: 4032,
        height: 3024,
        state: 'ready',
      })) }
    } })
    await mountMode(deps)
    await until(() => root.querySelectorAll('.event-card img').length === 2)
    expect(attempts).toBe(6)
    expect(root.textContent).not.toContain('Preview unavailable')
  })

  test('persistent request cancellation stops after a bounded number of attempts', async () => {
    let attempts = 0
    const deps = fake({ asset: async () => {
      attempts += 1
      throw new Error('Event photograph request cancelled')
    } })
    await mountMode(deps)
    await until(() => root.textContent?.includes('Preview unavailable') === true)
    expect(attempts).toBe(6)
    await settle()
    expect(attempts).toBe(6)
  })

  test('a card opens the photograph matrix, drilling into the strip and back without rescanning', async () => {
    const deps = fake()
    const host: { open: boolean; close: (() => void) | null; positions: { index: number; total: number }[] } = { open: false, close: null, positions: [] }
    await mountMode(deps, {
      onViewerOpenChange: (open, close) => { host.open = open; host.close = close ?? null },
      onPositionChange: (position) => host.positions.push(position),
    })
    await until(() => !!root.querySelector('[data-event-card] .event-card-open'))
    const card = root.querySelector<HTMLButtonElement>('[data-event-card="evt_0123456789abcdef0123"] .event-card-open')!
    click(card)
    // The matrix is the event's root view: it opens without mounting the
    // strip, so no viewer-original leases are requested yet.
    await until(() => !!root.querySelector('.event-curation .viewer-filmstrip'))
    expect(host.open).toBe(true)
    expect(typeof host.close).toBe('function')
    expect(deps.calls.filter((call) => call.command === 'get_event_asset_image' && call.args?.purpose === 'viewer')).toHaveLength(0)
    expect(root.querySelectorAll('.event-curation .viewer-filmstrip-track .event-curation-open')).toHaveLength(2)
    // Drilling into a cell opens the strip viewer at that frame, with the
    // production chrome pills — and only now do viewer leases flow.
    click(root.querySelectorAll<HTMLButtonElement>('.event-curation .event-curation-open')[1])
    await until(() => !!root.querySelector('.event-curation [data-chrome-library]'))
    expect(root.querySelector('.event-curation .viewer-filmstrip')).toBeNull()
    expect(deps.calls.filter((call) => call.command === 'get_event_asset_image' && call.args?.purpose === 'viewer').map((call) => call.args?.ids)).toEqual([['2026/03/a.jpg', '2026/03/b.jpg']])
    expect(host.positions.at(-1)).toEqual({ index: 1, total: 2 })
    // The library pill returns to the matrix rather than leaving — the
    // strip is the drill-in and the matrix is home.
    click(root.querySelector<HTMLButtonElement>('.event-curation [data-chrome-library]')!)
    await until(() => !!root.querySelector('.event-curation .viewer-filmstrip'))
    expect(root.querySelector('.event-curation [data-chrome-library]')).toBeNull()
    expect(host.open).toBe(true)
    // The matrix's own Close is the way out, and focus returns to the card.
    click(button('Close'))
    await until(() => !root.querySelector('.event-curation'))
    expect(host.open).toBe(false)
    expect(host.close).toBeNull()
    expect(dom.document.activeElement).toBe(card)
    expect(deps.commands().filter((command) => command === 'scan_raw_dump_events')).toHaveLength(1)
  })

  test('cloud-only photographs expose reveal, never an implicit download', async () => {
    const deps = fake({ asset: async (request) => ({ items: request.ids.map((id) => ({
      id,
      url: request.purpose === 'thumbnail' ? lease : null,
      width: request.purpose === 'thumbnail' ? 4032 : 0,
      height: request.purpose === 'thumbnail' ? 3024 : 0,
      state: request.purpose === 'thumbnail' ? 'ready' : 'cloudOnly',
    })) }) })
    await mountMode(deps)
    await until(() => !!root.querySelector('.event-card-open'))
    click(root.querySelector('[data-event-card="evt_0123456789abcdef0123"] .event-card-open'))
    await until(() => !!root.querySelector('.event-curation .viewer-filmstrip'))
    click(root.querySelector('.event-curation .event-curation-open'))
    await until(() => !!root.querySelector('[data-event-placeholder]'))
    expect(root.textContent).toContain('Not downloaded')
    expect(root.textContent).not.toMatch(/Download this photo|Download photo/i)
    const assetCalls = deps.calls.filter((call) => call.command === 'get_event_asset_image')
    expect(assetCalls.every((call) => call.args?.allowNetwork === false)).toBe(true)
    click(button('Reveal in folder'))
    await until(() => deps.commands().includes('reveal_event_asset'))
    expect(deps.calls.find((call) => call.command === 'reveal_event_asset')?.args).toEqual({ id: '2026/03/a.jpg' })
  })

  test('a source revision closes a stale viewer and offers a re-scan', async () => {
    const deps = fake()
    await mountMode(deps)
    await until(() => !!root.querySelector('.event-card-open'))
    click(root.querySelector('.event-card-open'))
    await until(() => !!root.querySelector('.event-curation'))
    deps.emitChanged()
    await until(() => !root.querySelector('.event-curation') && !!button('Re-scan'))
    expect(root.textContent).toContain('Folder changed since this was indexed')
    expect(overlayDepth()).toBe(0)
    click(button('Re-scan'))
    await until(() => !button('Re-scan'))
    expect(deps.commands().filter((command) => command === 'scan_raw_dump_events')).toHaveLength(2)
  })

  test('the matrix cursor steps by arrow keys with focus and wraparound', async () => {
    const deps = fake()
    await mountMode(deps)
    await until(() => !!root.querySelector('.event-card-open'))
    click(root.querySelector('[data-event-card="evt_0123456789abcdef0123"] .event-card-open'))
    await until(() => !!root.querySelector('.event-curation-picker'))
    const cells = () => [...root.querySelectorAll<HTMLElement>('.event-curation-open')]
    expect(cells()).toHaveLength(2)
    const key = (name: string) => cells()[0].dispatchEvent(new dom.KeyboardEvent('keydown', { key: name, bubbles: true }) as unknown as Event)
    // The matrix opens on the first photograph; Right steps forward and
    // focus follows the cursor, Left from the first wraps to the last.
    key('ArrowRight')
    await until(() => cells()[1].getAttribute('aria-current') === 'true')
    expect(dom.document.activeElement ?? document.activeElement).toBe(cells()[1])
    key('ArrowRight')
    await until(() => cells()[0].getAttribute('aria-current') === 'true')
    key('ArrowLeft')
    await until(() => cells()[1].getAttribute('aria-current') === 'true')
    key('Home')
    await until(() => cells()[0].getAttribute('aria-current') === 'true')
    key('End')
    await until(() => cells()[1].getAttribute('aria-current') === 'true')
    // The cursor's cell drills into the strip through its own activation.
    click(cells()[1])
    // The matrix itself carries the filmstrip class, so the wait must name
    // the strip's own chrome — only the drilled-in strip renders it.
    await until(() => !!root.querySelector('.event-curation [data-chrome-library], .event-curation [data-chrome-position]'))
  })

  test('a one-photograph event drills straight into the strip and its way back is the Library', async () => {
    const deps = fake()
    const host: { open: boolean; close: (() => void) | null } = { open: false, close: null }
    await mountMode(deps, {
      onViewerOpenChange: (open, close) => { host.open = open; host.close = close ?? null },
    })
    await until(() => !!root.querySelector('.event-card-open'))
    click(root.querySelector('[data-event-card="evt_abcdef0123456789abcd"] .event-card-open'))
    // No matrix worth the name: the strip's chrome answers directly, and
    // the picker never mounts.
    await until(() => !!root.querySelector('.event-curation [data-chrome-library]'))
    expect(root.querySelector('.event-curation-picker')).toBeNull()
    // The library pill leaves the event entirely — stepping back to a
    // one-cell matrix would be a detour, not a home.
    click(root.querySelector<HTMLButtonElement>('.event-curation [data-chrome-library]')!)
    await until(() => !root.querySelector('.event-curation'))
    expect(host.open).toBe(false)
    expect(root.querySelector('.event-curation-picker')).toBeNull()
  })

  test('the matrix mark toggles the selection without opening the photograph', async () => {
    const deps = fake()
    await mountMode(deps)
    await until(() => !!root.querySelector('.event-card-open'))
    click(root.querySelector('[data-event-card="evt_0123456789abcdef0123"] .event-card-open'))
    await until(() => !!root.querySelector('.event-curation-picker'))
    const first_mark = root.querySelector<HTMLButtonElement>('.event-curation-picker .event-cell-action[aria-pressed]')!
    expect(first_mark.getAttribute('aria-pressed')).toBe('false')
    click(first_mark)
    await until(() => first_mark.getAttribute('aria-pressed') === 'true')
    // The matrix stays — marking is not navigation — and the strip's bar
    // would count one marked photograph the moment anyone drills in.
    expect(root.querySelector('.event-curation-picker')).toBeTruthy()
    expect(root.querySelector('.event-curation [data-chrome-library]')).toBeNull()
    click(first_mark)
    await until(() => first_mark.getAttribute('aria-pressed') === 'false')
  })

  test('the strip rotates the photograph in place and re-asks the shell', async () => {
    const deps = fake()
    await mountMode(deps)
    await until(() => !!root.querySelector('.event-card-open'))
    click(root.querySelector('[data-event-card="evt_0123456789abcdef0123"] .event-card-open'))
    await until(() => !!root.querySelector('.event-curation-picker'))
    click(root.querySelectorAll<HTMLButtonElement>('.event-curation .event-curation-open')[1])
    await until(() => !!root.querySelector('.event-curation [data-chrome-library]'))
    // The strip's act bar carries the quiet rotate beside the mark.
    const rotate = root.querySelector<HTMLButtonElement>('.event-curation-rotate')!
    expect(rotate).toBeTruthy()
    expect(rotate.textContent).toBe('Rotate')
    const leasesBefore = deps.calls.filter((call) => call.command === 'get_event_asset_image').length
    click(rotate)
    await until(() => deps.commands().includes('rotate_event_asset'))
    expect(deps.calls.find((call) => call.command === 'rotate_event_asset')?.args).toEqual({ id: '2026/03/b.jpg' })
    // The turned original is stale the moment the write lands: the window
    // forgets the ready lease and re-asks, or the stage keeps painting the
    // unrotated pixels.
    await until(() => deps.calls.filter((call) => call.command === 'get_event_asset_image').length > leasesBefore)
  })

  test('wall marks gather just the displayed originals and review creates one linked Library gallery', async () => {
    const deps = fake()
    let created: string[] = []
    await mountMode(deps, { onRegisterCreatedGallery: async () => {},
      onRegisterReferencedGallery: async ids => { created = ids } })
    await until(() => root.querySelectorAll('.event-card .roll-bookmark').length === 2)
    for (const id of [first.id, second.id]) {
      click(root.querySelector(`[data-event-card="${id}"] .roll-bookmark`))
      await settle()
    }
    expect(root.querySelector('.event-curation')).toBeNull()
    expect(deps.calls.some(c => c.args?.purpose === 'viewer')).toBe(false)
    click(button('Review (2)'))
    await until(() => root.querySelectorAll('.event-curation-open').length === 2)
    expect(root.textContent).toContain('Marked photographs')
    click(root.querySelector('.viewer-picker-create'))
    await until(() => overlayDepth() === 2)
    document.dispatchEvent(new dom.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }) as unknown as Event)
    await until(() => overlayDepth() === 1)
    expect(root.querySelector('.event-curation-picker')).toBeTruthy()
    click(root.querySelector('.viewer-picker-create'))
    await until(() => !!root.querySelector('.event-create-sheet'))
    click(root.querySelector('.event-create-actions .admin-button--solid'))
    await until(() => created.length === 2)
    expect(created).toEqual([second.coverItemId,first.coverItemId])
    expect(root.querySelector('.roll-selection')).toBeNull()
    expect(deps.commands()).not.toContain('copy_event_assets')
  })
  test('Command-click toggles an event cover and a picker frame without opening either', async () => {
    const deps = fake()
    const slot = document.createElement('div')
    slot.id = 'roll-basket'
    document.body.appendChild(slot)
    const cmd = (el: Element) => el.dispatchEvent(new dom.MouseEvent('click',
      { metaKey: true, bubbles: true, cancelable: true }) as unknown as Event)
    await mountMode(deps, { onRegisterCreatedGallery: async () => {} })
    await until(()=>!!root.querySelector('.event-card-open'))
    const card = root.querySelector(`[data-event-card="${first.id}"] .event-card-open`)!
    cmd(card)
    await until(()=>slot.querySelectorAll('.basket-print').length===1)
    expect(root.querySelector('.event-curation')).toBeNull()
    cmd(card)
    await until(()=>!slot.querySelector('.basket-print'))
    click(card)
    await until(()=>!!root.querySelector('.event-curation-open'))
    cmd(root.querySelectorAll('.event-curation-open')[1])
    await until(()=>!!root.querySelector('.event-cell-action.is-marked'))
    expect(root.querySelector('[data-stage]')).toBeNull()
    click(button('Close'))
    await until(()=>!!slot.querySelector('.basket-print'))
    expect(slot.textContent).toContain('Basket (1)')
    expect(deps.calls.some(c=>c.args?.purpose==='viewer')).toBe(false)
    click(card)
    await until(()=>!!root.querySelector('.event-curation-open'))
    click(root.querySelector('.event-curation-open'))
    await until(()=>!!root.querySelector('[data-stage] .viewer-frame[aria-current="true"]'))
    const frame = root.querySelector('[data-stage] .viewer-frame[aria-current="true"]')!
    for (const type of ['pointerdown', 'pointerup']) frame.dispatchEvent(new dom.PointerEvent(type,
      {metaKey:true,button:0,pointerId:1,bubbles:true}) as unknown as Event)
    cmd(frame)
    await until(()=>!!button('Create gallery (2)'))
  })
  test('a wall opens the production viewer at the chosen photograph and returns without an extra picker', async () => {
    const deps = fake()
    let current = -1, closed = false
    render(<EventCurationViewer group={eventClusterGroups([first])[0]} initialIndex={1}
      startInViewer displayTitle="Kerala" client={deps.client} scanDimensions={{}} selectedIds={new Set()}
      onToggleSelected={()=>{}} onClearSelection={()=>{}} onClose={()=>{closed=true}}
      onPositionChange={p=>{current=p.index}} />,root)
    await until(()=>!!root.querySelector('[data-chrome-library]') && current === 1)
    expect(root.querySelector('.event-curation-picker')).toBeNull()
    click(root.querySelector('[data-chrome-library]'))
    await until(()=>closed)
  })
  test('the mode reports its mark count and opens creation through the actions channel', async () => {
    const deps = fake()
    const counts: number[] = []
    const actionsRef: { current: { rescan(): Promise<void>; chooseFolder(): Promise<void>; createFromSelection?(): void } | null } = { current: null }
    await mountMode(deps, { actionsRef, onSelectionCountChange: (count) => counts.push(count), onRegisterCreatedGallery: async () => {} })
    await until(() => !!root.querySelector('.event-card-open'))
    expect(typeof actionsRef.current?.createFromSelection).toBe('function')
    // No marks, no entrance — a creation with nothing marked is nonsense.
    actionsRef.current?.createFromSelection?.()
    expect(root.querySelector('#event-create-title')).toBeNull()
    click(root.querySelector('[data-event-card="evt_0123456789abcdef0123"] .event-card-open'))
    await until(() => !!root.querySelector('.event-curation-picker'))
    click(root.querySelector<HTMLButtonElement>('.event-cell-action[aria-pressed]')!)
    await until(() => counts.at(-1) === 1)
    // Creation through the channel opens the same sheet the strip's button
    // would — one instrument, two entrances.
    actionsRef.current?.createFromSelection?.()
    await until(() => !!root.querySelector('#event-create-title'))
  })

  test('the event matrix is the production picker surface with the active photograph marked', async () => {
    const deps = fake()
    await mountMode(deps)
    await until(() => !!root.querySelector('.event-card-open'))
    click(root.querySelector('[data-event-card="evt_0123456789abcdef0123"] .event-card-open'))
    await until(() => !!root.querySelector('.event-curation-picker'))
    // Flat across the event, production classes only. The cell's one action
    // is the mark — a hover away rather than a drill-in deep, per the owner's
    // direction — and it never swallows the photograph's own activation.
    const track = root.querySelector('.event-curation-picker .viewer-filmstrip-track')
    expect(track?.classList.contains('event-curation-track')).toBe(false)
    expect(track?.querySelectorAll('.event-curation-open')).toHaveLength(2)
    expect(track?.querySelector('.event-curation-toggle')).toBeNull()
    expect(track?.querySelectorAll('.event-cell-action[aria-pressed]')).toHaveLength(2)
    expect(track?.querySelector('.event-curation-open[aria-current="true"]')?.getAttribute('aria-label')).toBe('Current photograph')
    // The remembered size is the matrix's own custom property, not only the
    // slider's live drag — without it the stylesheet default wins on mount.
    expect(root.querySelector<HTMLElement>('.event-curation-picker')?.style.getPropertyValue('--picker-item-h')).toBe('12dvh')
    // Where Reorder would sit in a gallery's picker, the camera roll
    // communicates that photographs can be marked into a Local gallery.
    expect(root.querySelector('.event-curation-picker .viewer-picker-actions')?.textContent).toContain('Local gallery')
    const css = readFileSync(new URL('../styles.css', import.meta.url), 'utf8')
    expect(css).toMatch(/\.event-curation-cell \{[\s\S]*?display: block;/)
    expect(css).not.toMatch(/\.event-curation-toggle/)
  })
})

describe('event viewer contract and host wiring', () => {
  test('unavailable members remain truthful vector blanks until native replies', () => {
    const group = eventClusterGroups([first])[0]
    const images = eventCurationImages(group, {
      '2026/03/a.jpg': { id: '2026/03/a.jpg', url: null, src: null, width: 0, height: 0, state: 'cloudOnly' },
      '2026/03/b.jpg': { id: '2026/03/b.jpg', url: lease, src: lease, width: 4032, height: 3024, state: 'ready' },
    }, {})
    expect(images[0]).toMatchObject({ width: 1200, height: 800, fidelity: 'unknown' })
    expect(images[0].src).toMatch(/^data:image\/svg\+xml/)
    expect(images[1]).toMatchObject({ src: lease, width: 4032, height: 3024, fidelity: 'original' })
  })

  test('Catalogue mounts the controller only in Camera Roll mode and Settings owns one folder action', () => {
    const source = readFileSync(new URL('./Catalogue.tsx', import.meta.url), 'utf8')
    expect(source).toContain('<LibraryPlaces')
    expect(source).toContain('cameraRollOpen && !settingsOpen && !settingsClosing')
    expect(source.match(/<CameraRollFolderAction\s*\/>/g)).toHaveLength(1)
    expect(source).toContain('onViewerOpenChange={handleEventViewerOpenChange}')
    expect(source).not.toMatch(/eventGalleryRecord|RawDumpSettings|EventOpenTarget|useEventClustering/)
  })
})
