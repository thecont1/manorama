import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { Window } from 'happy-dom'
import { flushSync } from 'hono/jsx/dom'
import { unmountTracker } from '../../test/unmount'
import OfflineLibrary from './OfflineLibrary'
import { OfflineUnlockError } from '../lib/offline-access'
import type { OfflineUnlockResult } from '../lib/offline-access'
import type { OfflineGalleryLease } from '../../native/lib/offline-gallery'
import { defaultGallerySettings } from '../../app/lib/gallery-settings'
import type { GalleryManifest, GalleryMediaItem } from '../../app/lib/imagesource'

const globals = globalThis as Record<string, unknown>
let dom: Window
let previous: Record<string, unknown>
const mounts = unmountTracker()

const frames = new Map<number, FrameRequestCallback>()
let nextFrame = 1
const drainFrames = () => {
  const pending = [...frames.entries()]
  frames.clear()
  for (const [, callback] of pending) callback(0)
}
const settle = async () => {
  for (let round = 0; round < 4; round += 1) {
    drainFrames()
    await new Promise((resolve) => setTimeout(resolve, 0))
    flushSync(() => {})
  }
  drainFrames()
}

const image = (id: string): GalleryMediaItem => ({
  id,
  filename: `${id}.jpg`,
  src: `asset://offline/${id}.jpg`,
  width: 1200,
  height: 800,
  alt: `${id} offline photograph`,
  c2pa: false,
  placeholder: 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==',
})

const leaseFor = (id: string, title: string, dispose: () => void = () => {}): OfflineGalleryLease => {
  const manifest: GalleryManifest = {
    id,
    slug: id,
    title,
    caption: '',
    date: '',
    images: [image(`${id}-frame`)],
  }
  return {
    source: 'offline',
    manifest,
    settings: defaultGallerySettings(manifest),
    committedManifest: manifest,
    dispose,
  }
}

type ScopeBehavior = {
  rows?: { id: string; title: string }[]
  hidden?: { id: string; title: string }[]
  open?: (id: string) => Promise<OfflineGalleryLease | undefined>
}

const resultFor = (behavior: ScopeBehavior, spies: {
  closes?: () => void
  locks?: () => void
} = {}) => {
  const rows = behavior.rows ?? [{ id: 'row-1', title: 'Kashmir offline' }]
  const hiddenRows = behavior.hidden ?? []
  const calls = { opened: [] as string[], closes: 0, locks: 0, reveals: 0, conceals: 0 }
  let revealed = false
  const result = {
    scope: {
      list: async () => ({ rows, hiddenCount: hiddenRows.length }),
      listHidden: async () => (revealed ? hiddenRows : []),
      open: async (id: string) => {
        calls.opened.push(id)
        const row = [...rows, ...hiddenRows].find((entry) => entry.id === id)
        if (hiddenRows.some((entry) => entry.id === id) && !revealed) return undefined
        return behavior.open ? behavior.open(id) : leaseFor(id, row?.title ?? id)
      },
      close: () => {
        calls.closes += 1
        spies.closes?.()
      },
      lock: () => {
        calls.locks += 1
        spies.locks?.()
      },
      reveal: () => {
        calls.reveals += 1
        revealed = true
      },
      conceal: () => {
        calls.conceals += 1
        revealed = false
      },
    },
  } as unknown as OfflineUnlockResult
  return { result, calls }
}

const mount = async (result: OfflineUnlockResult, props: Partial<Parameters<typeof OfflineLibrary>[0]> = {}) => {
  const container = dom.document.createElement('div')
  dom.document.body.appendChild(container)
  mounts.mount(<OfflineLibrary result={result} onGoOnline={() => {}} onSignOut={() => {}} verifyPassword={async () => undefined} {...props} />, container as unknown as HTMLElement)
  await settle()
  return container as unknown as HTMLElement
}

const buttonByText = (root: HTMLElement, text: string) =>
  [...root.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent?.trim() === text)

const setNativeValue = (input: HTMLInputElement, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, 'value')?.set
    ?? Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set
  setter?.call(input, value)
  input.dispatchEvent(new dom.Event('input', { bubbles: true }) as unknown as Event)
}
const rowButton = (root: HTMLElement, id = 'row-1') => root.querySelector<HTMLButtonElement>(`[data-offline-row="${id}"]`)

beforeAll(() => {
  previous = {
    window: globals.window,
    document: globals.document,
    SVGElement: globals.SVGElement,
    HTMLElement: globals.HTMLElement,
    MutationObserver: globals.MutationObserver,
    requestAnimationFrame: globals.requestAnimationFrame,
    cancelAnimationFrame: globals.cancelAnimationFrame,
    fetch: globals.fetch,
    localStorage: globals.localStorage,
  }
  dom = new Window({ width: 1280, height: 840, url: 'http://localhost/' })
  globals.window = dom
  globals.document = dom.document
  globals.SVGElement = dom.SVGElement
  globals.HTMLElement = dom.HTMLElement
  globals.MutationObserver = dom.MutationObserver
  globals.localStorage = dom.localStorage
  globals.requestAnimationFrame = ((callback: FrameRequestCallback) => {
    const id = nextFrame++
    frames.set(id, callback)
    return id
  }) as unknown as typeof requestAnimationFrame
  globals.cancelAnimationFrame = ((id: number) => { frames.delete(id) }) as unknown as typeof cancelAnimationFrame
  globals.fetch = (async () => new Response('{}', { status: 200 })) as unknown as typeof fetch
  ;(dom.window as unknown as { matchMedia: () => { matches: boolean } }).matchMedia = () => ({ matches: false })
  ;(dom.window as unknown as { devicePixelRatio: number }).devicePixelRatio = 1
})

afterAll(() => {
  mounts.unmountAll()
  globals.window = previous.window
  globals.document = previous.document
  globals.SVGElement = previous.SVGElement
  globals.HTMLElement = previous.HTMLElement
  globals.MutationObserver = previous.MutationObserver
  globals.requestAnimationFrame = previous.requestAnimationFrame
  globals.cancelAnimationFrame = previous.cancelAnimationFrame
  globals.fetch = previous.fetch
  globals.localStorage = previous.localStorage
})

afterEach(() => {
  mounts.unmountAll()
  dom.document.body.innerHTML = ''
  dom.document.body.classList.remove('gallery-entered')
  frames.clear()
})

describe('OfflineLibrary', () => {
  test('saved rows are keyboard-focusable actions rather than bare text', async () => {
    const { result } = resultFor({ rows: [{ id: 'row-1', title: 'Kashmir offline' }] })
    const container = await mount(result)
    const row = rowButton(container)
    expect(row).not.toBeNull()
    expect(row?.getAttribute('type')).toBe('button')
    expect(container.querySelector('.offline-library-list')).not.toBeNull()
    expect(buttonByText(container, 'Go online')).not.toBeNull()
    expect(buttonByText(container, 'Sign out')).not.toBeNull()
    expect(buttonByText(container, 'Lock')).not.toBeNull()
  })

  test('opening a row mounts the scoped read-only viewer and keeps offline actions available', async () => {
    const { result, calls } = resultFor({ rows: [{ id: 'row-1', title: 'Kashmir offline' }] })
    const container = await mount(result)
    rowButton(container)!.click()
    await settle()

    expect(calls.opened).toEqual(['row-1'])
    expect(container.querySelector('.gallery-shell')).not.toBeNull()
    expect(container.querySelector('.viewer-stage')).not.toBeNull()
    const offlineActions = container.querySelector('.offline-viewer-actions')
    expect(offlineActions).not.toBeNull()
    const topChrome = offlineActions?.closest('[data-chrome-top]')
    expect(topChrome).not.toBeNull()
    expect(topChrome?.hasAttribute('inert')).toBe(true)
    expect(topChrome?.getAttribute('aria-hidden')).toBe('true')
    dom.document.body.classList.add('gallery-entered')
    container.querySelector<HTMLButtonElement>('.m-chrome-skip')!.click()
    await settle()
    const revealedChrome = container.querySelector('.offline-viewer-actions')?.closest('[data-chrome-top]')
    expect(revealedChrome?.classList.contains('is-visible')).toBe(true)
    expect(revealedChrome?.hasAttribute('inert')).toBe(false)
    expect(revealedChrome?.hasAttribute('aria-hidden')).toBe(false)
    expect(container.textContent).toContain('Offline')
    for (const label of ['Go online', 'Sign out', 'Lock']) {
      const action = buttonByText(container, label)
      expect(action).not.toBeNull()
      expect(action?.classList.contains('m-chrome-pill')).toBe(true)
      expect(action?.classList.contains('m-btn')).toBe(false)
    }
    expect(container.querySelector('[data-settings-role]')).toBeNull()
    expect(container.textContent).not.toContain('More Settings')
    expect(container.textContent).not.toContain('Reorder')
  })

  test('the viewer Library exit closes the scoped lease and returns to the eligible rows', async () => {
    const { result, calls } = resultFor({ rows: [{ id: 'row-1', title: 'Kashmir offline' }] })
    const container = await mount(result)
    rowButton(container)!.click()
    await settle()

    container.querySelector<HTMLElement>('[data-veil-chrome] [data-chrome-library]')?.click()
    await settle()
    expect(calls.closes).toBe(1)
    expect(container.querySelector('.gallery-shell')).toBeNull()
    expect(rowButton(container)).not.toBeNull()
  })

  test('a row the scope cannot open stays listed with an explanatory local error', async () => {
    const { result, calls } = resultFor({
      rows: [{ id: 'row-1', title: 'Kashmir offline' }],
      open: async () => undefined,
    })
    const container = await mount(result)
    rowButton(container)!.click()
    await settle()

    expect(calls.opened).toEqual(['row-1'])
    expect(container.querySelector('.gallery-shell')).toBeNull()
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('not available offline')
    expect(rowButton(container)).not.toBeNull()
  })

  test('no hidden section renders when the scope reports no hidden rows', async () => {
    const { result } = resultFor({ rows: [{ id: 'row-1', title: 'Kashmir offline' }] })
    const container = await mount(result)
    expect(container.querySelector('.offline-hidden-toggle')).toBeNull()
  })

  test('the hidden section toggle asks for the Library password instead of listing titles', async () => {
    const { result, calls } = resultFor({
      rows: [{ id: 'row-1', title: 'Kashmir offline' }],
      hidden: [{ id: 'hidden-1', title: 'Hidden album' }],
    })
    const container = await mount(result)
    const toggle = container.querySelector<HTMLButtonElement>('.offline-hidden-toggle')
    expect(toggle).not.toBeNull()
    expect(toggle?.getAttribute('aria-expanded')).toBe('false')
    expect(toggle?.textContent).toContain('(1)')
    expect(container.textContent).not.toContain('Hidden album')

    toggle!.click()
    await settle()
    expect(container.querySelector('.m-sheet')).not.toBeNull()
    expect(container.querySelector<HTMLInputElement>('input[type="password"]')).not.toBeNull()
    expect(container.textContent).not.toContain('Hidden album')
    expect(calls.reveals).toBe(0)
  })

  test('a wrong password keeps the section concealed and reports the failure', async () => {
    const { result, calls } = resultFor({
      rows: [{ id: 'row-1', title: 'Kashmir offline' }],
      hidden: [{ id: 'hidden-1', title: 'Hidden album' }],
    })
    const container = await mount(result, {
      verifyPassword: async () => { throw new OfflineUnlockError('incorrect-password', 'Incorrect Library password') },
    })
    container.querySelector<HTMLButtonElement>('.offline-hidden-toggle')!.click()
    await settle()
    const input = container.querySelector<HTMLInputElement>('input[type="password"]')!
    setNativeValue(input, 'wrong password')
    await settle()
    container.querySelector<HTMLButtonElement>('form.offline-hidden-form button[type="submit"], .m-sheet button[type="submit"]')!.click()
    await settle()
    expect(calls.reveals).toBe(0)
    expect(container.textContent).not.toContain('Hidden album')
    expect(container.querySelector('.m-sheet [role="alert"], .m-sheet .offline-hidden-note')?.textContent).toContain('Incorrect Library password')
  })

  test('the correct password reveals hidden rows and collapsing conceals them again', async () => {
    const { result, calls } = resultFor({
      rows: [{ id: 'row-1', title: 'Kashmir offline' }],
      hidden: [{ id: 'hidden-1', title: 'Hidden album' }],
    })
    const verified: string[] = []
    const container = await mount(result, {
      verifyPassword: async (password: string) => { verified.push(password) },
    })
    container.querySelector<HTMLButtonElement>('.offline-hidden-toggle')!.click()
    await settle()
    const input = container.querySelector<HTMLInputElement>('input[type="password"]')!
    setNativeValue(input, 'correct library password')
    await settle()
    container.querySelector<HTMLButtonElement>('.m-sheet button[type="submit"]')!.click()
    await settle()

    expect(verified).toEqual(['correct library password'])
    expect(calls.reveals).toBe(1)
    expect(container.querySelector('.m-sheet')).toBeNull()
    expect(container.querySelector<HTMLButtonElement>('.offline-hidden-toggle')?.getAttribute('aria-expanded')).toBe('true')
    const hiddenRow = container.querySelector<HTMLButtonElement>('[data-offline-row="hidden-1"]')
    expect(hiddenRow).not.toBeNull()

    container.querySelector<HTMLButtonElement>('.offline-hidden-toggle')!.click()
    await settle()
    expect(calls.conceals).toBe(1)
    expect(container.querySelector('[data-offline-row="hidden-1"]')).toBeNull()
    expect(container.querySelector<HTMLButtonElement>('.offline-hidden-toggle')?.getAttribute('aria-expanded')).toBe('false')
  })

  test('a revealed hidden row opens through the same scoped viewer', async () => {
    const { result, calls } = resultFor({
      rows: [{ id: 'row-1', title: 'Kashmir offline' }],
      hidden: [{ id: 'hidden-1', title: 'Hidden album' }],
    })
    const container = await mount(result)
    container.querySelector<HTMLButtonElement>('.offline-hidden-toggle')!.click()
    await settle()
    setNativeValue(container.querySelector<HTMLInputElement>('input[type="password"]')!, 'correct library password')
    await settle()
    container.querySelector<HTMLButtonElement>('.m-sheet button[type="submit"]')!.click()
    await settle()

    container.querySelector<HTMLButtonElement>('[data-offline-row="hidden-1"]')!.click()
    await settle()
    expect(calls.opened).toEqual(['hidden-1'])
    expect(container.querySelector('.viewer-stage')).not.toBeNull()
  })

  test('a refresh that crosses concealment never republishes hidden rows', async () => {
    const { result } = resultFor({
      rows: [{ id: 'row-1', title: 'Kashmir offline' }],
      hidden: [{ id: 'hidden-1', title: 'Hidden album' }],
    })
    let releaseRefresh!: () => void
    const refreshGate = new Promise<void>((resolve) => { releaseRefresh = resolve })
    const scope = result.scope as unknown as { listHidden: () => Promise<{ id: string; title: string }[]> }
    const originalListHidden = scope.listHidden.bind(scope)
    let hiddenLists = 0
    scope.listHidden = async () => {
      hiddenLists += 1
      const hidden = await originalListHidden()
      if (hiddenLists === 2) await refreshGate
      return hidden
    }
    const container = await mount(result, { verifyPassword: async () => undefined })
    container.querySelector<HTMLButtonElement>('.offline-hidden-toggle')!.click()
    await settle()
    setNativeValue(container.querySelector<HTMLInputElement>('input[type="password"]')!, 'correct library password')
    await settle()
    container.querySelector<HTMLButtonElement>('.m-sheet button[type="submit"]')!.click()
    await settle()
    expect(container.querySelector('[data-offline-row="hidden-1"]')).not.toBeNull()

    // Closing any viewer refreshes the Library in place. Park that refresh
    // inside its second listHidden call, conceal the section, then let the
    // older fetch answer: its rows belong to the abandoned reveal state.
    rowButton(container, 'row-1')!.click()
    await settle()
    container.querySelector<HTMLElement>('[data-veil-chrome] [data-chrome-library]')!.click()
    await settle()
    expect(hiddenLists).toBe(2)
    container.querySelector<HTMLButtonElement>('.offline-hidden-toggle')!.click()
    await settle()
    expect(container.querySelector('[data-offline-row="hidden-1"]')).toBeNull()
    releaseRefresh()
    await settle()
    expect(container.querySelector('[data-offline-row="hidden-1"]')).toBeNull()
    expect(container.querySelector<HTMLButtonElement>('.offline-hidden-toggle')?.getAttribute('aria-expanded')).toBe('false')
  })

  test('dismissing the sheet during a pending verification never reveals hidden rows', async () => {
    const { result, calls } = resultFor({
      rows: [{ id: 'row-1', title: 'Kashmir offline' }],
      hidden: [{ id: 'hidden-1', title: 'Hidden album' }],
    })
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const container = await mount(result, { verifyPassword: async () => { await gate } })
    container.querySelector<HTMLButtonElement>('.offline-hidden-toggle')!.click()
    await settle()
    setNativeValue(container.querySelector<HTMLInputElement>('input[type="password"]')!, 'correct library password')
    await settle()
    container.querySelector<HTMLButtonElement>('.m-sheet button[type="submit"]')!.click()
    await settle()
    // The check is still pending — dismiss the sheet through its scrim,
    // then let the verification resolve. The dead attempt must not move
    // the reveal flag or publish a single hidden title.
    container.querySelector<HTMLElement>('.m-scrim')!.click()
    await settle()
    release()
    await settle()
    expect(calls.reveals).toBe(0)
    expect(container.textContent).not.toContain('Hidden album')
    expect(container.querySelector('.m-sheet')).toBeNull()
    expect(container.querySelector<HTMLButtonElement>('.offline-hidden-toggle')?.getAttribute('aria-expanded')).toBe('false')
  })

  test('dismissing the sheet while hidden rows list conceals the abandoned reveal at once', async () => {
    const { result, calls } = resultFor({
      rows: [{ id: 'row-1', title: 'Kashmir offline' }],
      hidden: [{ id: 'hidden-1', title: 'Hidden album' }],
    })
    // The password resolves at once; the listHidden await is where the
    // dismissal lands. The reveal already happened, so dismissal itself —
    // not the dead continuation — is what undoes it.
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const scope = result.scope as unknown as { listHidden: () => Promise<{ id: string; title: string }[]> }
    const originalListHidden = scope.listHidden.bind(scope)
    scope.listHidden = async () => { await gate; return originalListHidden() }
    const container = await mount(result, { verifyPassword: async () => undefined })
    container.querySelector<HTMLButtonElement>('.offline-hidden-toggle')!.click()
    await settle()
    setNativeValue(container.querySelector<HTMLInputElement>('input[type="password"]')!, 'correct library password')
    await settle()
    container.querySelector<HTMLButtonElement>('.m-sheet button[type="submit"]')!.click()
    await settle()
    container.querySelector<HTMLElement>('.m-scrim')!.click()
    await settle()
    expect(calls.reveals).toBe(1)
    expect(calls.conceals).toBe(1)
    release()
    await settle()
    expect(calls.conceals).toBe(1)
    expect(container.textContent).not.toContain('Hidden album')
    expect(container.querySelector<HTMLButtonElement>('.offline-hidden-toggle')?.getAttribute('aria-expanded')).toBe('false')
  })

  test('a stale first attempt never conceals a newer hidden reveal', async () => {
    const { result, calls } = resultFor({
      rows: [{ id: 'row-1', title: 'Kashmir offline' }],
      hidden: [{ id: 'hidden-1', title: 'Hidden album' }],
    })
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve })
    const scope = result.scope as unknown as { listHidden: () => Promise<{ id: string; title: string }[]> }
    const originalListHidden = scope.listHidden.bind(scope)
    let lists = 0
    scope.listHidden = async () => {
      lists += 1
      if (lists === 1) await firstGate
      return originalListHidden()
    }
    const container = await mount(result, { verifyPassword: async () => undefined })
    const submit = async () => {
      container.querySelector<HTMLButtonElement>('.offline-hidden-toggle')!.click()
      await settle()
      setNativeValue(container.querySelector<HTMLInputElement>('input[type="password"]')!, 'correct library password')
      await settle()
      container.querySelector<HTMLButtonElement>('.m-sheet button[type="submit"]')!.click()
      await settle()
    }

    await submit()
    container.querySelector<HTMLElement>('.m-scrim')!.click()
    await settle()
    expect(calls.conceals).toBe(1)

    // The owner immediately proves the password again. That newer reveal is
    // visible before the first attempt's listHidden continuation returns.
    await submit()
    expect(calls.reveals).toBe(2)
    expect(container.querySelector('[data-offline-row="hidden-1"]')).not.toBeNull()

    releaseFirst()
    await settle()
    expect(calls.conceals).toBe(1)
    expect(container.querySelector('[data-offline-row="hidden-1"]')).not.toBeNull()
    expect(container.querySelector<HTMLButtonElement>('.offline-hidden-toggle')?.getAttribute('aria-expanded')).toBe('true')
  })

  test('a truly empty Library points at online Settings → Update offline Library', async () => {
    const { result } = resultFor({ rows: [], hidden: [] })
    const container = await mount(result)
    expect(container.textContent).toContain('No galleries are saved for offline viewing yet')
    expect(container.textContent).toContain('Settings → Update offline Library')
  })

  test('a Hidden-only Library never contradicts itself with an empty message', async () => {
    const { result } = resultFor({ rows: [], hidden: [{ id: 'hidden-1', title: 'Hidden album' }] })
    const container = await mount(result)
    expect(container.textContent).not.toContain('No galleries are saved for offline viewing yet')
    expect(container.textContent).not.toContain('No saved galleries are available offline')
    // The Hidden section itself is still there — the Library is not empty.
    expect(container.querySelector('.offline-hidden-toggle')).not.toBeNull()
  })
})
