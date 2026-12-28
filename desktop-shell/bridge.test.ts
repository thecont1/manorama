import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { Window as HappyWindow } from 'happy-dom'
import { installShellBridge, shellPost as bridgePost } from './bridge'
import { publishChrome, shellPost } from '../desktop/lib/shell'
import { photoMenu } from '../desktop/lib/mac-photo-menu'
import type { ViewerChromeControl, ViewerChromeHandle } from '../app/islands/Viewer'

describe('desktop-shell bridge Tauri runtime emulation', () => {
  const globals = globalThis as unknown as Record<string, unknown>
  let previousWindow: unknown
  let previousDocument: unknown
  let posted: Array<Record<string, unknown>> = []

  beforeEach(() => {
    posted = []
    previousWindow = globals.window
    previousDocument = globals.document
    const dom = new HappyWindow({ url: 'manorama://localhost/index.html' })
    ;(dom as unknown as Record<string, unknown>).webkit = {
      messageHandlers: {
        manorama: {
          postMessage: (msg: Record<string, unknown>) => {
            posted.push(msg)
          },
        },
      },
    }
    globals.window = dom
    globals.document = dom.document
    installShellBridge(dom as unknown as Window)
  })

  afterEach(() => {
    globals.window = previousWindow
    globals.document = previousDocument
  })

  test('secondary click uses the right tile, not the first menu, and leaves text editing alone', () => {
    document.body.innerHTML = '<div data-gallery-card="a"><button class="lib-card-menu"></button></div>' +
      '<div data-gallery-card="b"><img><textarea></textarea><button class="lib-card-menu"></button></div>' +
      '<div class="event-curation"><div data-stage><div data-image-id="side"><img></div></div>' +
      '<div class="event-curation-act"><button class="roll-dots"></button></div></div>'
    const right = (selector: string) => {
      const event = new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 140 })
      document.querySelector(selector)!.dispatchEvent(event)
      return event.defaultPrevented
    }
    document.addEventListener('contextmenu', photoMenu, true)
    const calls: string[] = []
    for (const b of document.querySelectorAll<HTMLButtonElement>('button')) {
      b.onclick = e => calls.push(b.parentElement!.dataset.galleryCard ?? b.dataset.contextPhoto + ':' + e.clientX)
    }
    expect(right('img')).toBe(false)
    document.documentElement.dataset.macosShell = '1'
    expect(right('textarea')).toBe(false)
    expect(right('img')).toBe(true)
    expect(right('[data-stage] img')).toBe(true)
    expect(calls).toEqual(['b', 'side:140'])
    expect(document.querySelector('.roll-dots')!.hasAttribute('data-context-photo')).toBe(false)
    document.body.insertAdjacentHTML('beforeend', '<button class="viewer-filmstrip-item"><i></i></button>' +
      '<span class="viewer-filmstrip-item event-curation-cell" id="cell"><i></i><button class="roll-dots"></button></span>')
    const count = posted.length
    expect(right('button.viewer-filmstrip-item i')).toBe(false)
    expect(right('#cell i')).toBe(true)
    expect(posted.length).toBe(count)
    document.querySelector('.roll-dots')!.remove()
    expect(right('[data-stage] img')).toBe(true)
    expect(posted.at(-1)).toEqual({type:'viewer-menu'})
  })

  test('provides transformCallback, event listen/unlisten, and delivers backend events', async () => {
    const internals = window.__TAURI_INTERNALS__!
    expect(typeof internals.transformCallback).toBe('function')
    expect(typeof internals.unregisterCallback).toBe('function')

    const { listen } = await import('@tauri-apps/api/event')
    const { onOpenUrl } = await import('@tauri-apps/plugin-deep-link')

    const coldStartUrls: string[] = []
    const liveUrls: string[][] = []

    const listenColdPromise = listen<string>('manorama://deep-link', (event) => {
      coldStartUrls.push(event.payload)
    })
    // Settle the plugin:event|listen invoke
    const coldPost = posted.at(-1)!
    expect(coldPost.cmd).toBe('plugin:event|listen')
    window.__manoramaShellSettle!({
      id: coldPost.id as number,
      ok: true,
      value: (coldPost.args as { handler: number }).handler,
    })
    const unlistenCold = await listenColdPromise

    const listenLivePromise = onOpenUrl((urls) => {
      liveUrls.push(urls)
    })
    const livePost = posted.at(-1)!
    expect(livePost.cmd).toBe('plugin:event|listen')
    window.__manoramaShellSettle!({
      id: livePost.id as number,
      ok: true,
      value: (livePost.args as { handler: number }).handler,
    })
    const unlistenLive = await listenLivePromise

    window.__manoramaShellEmit!('manorama://deep-link', 'in.thecontrarian.manorama.desktop://auth/callback?handoff=cold1')
    window.__manoramaShellEmit!('deep-link://new-url', ['in.thecontrarian.manorama.desktop://auth/callback?handoff=live1'])

    expect(coldStartUrls).toEqual(['in.thecontrarian.manorama.desktop://auth/callback?handoff=cold1'])
    expect(liveUrls).toEqual([['in.thecontrarian.manorama.desktop://auth/callback?handoff=live1']])

    // Unlistening stops delivery
    const unlistenColdPromise = unlistenCold()
    const unlistenPost = posted.at(-1)!
    expect(unlistenPost.cmd).toBe('plugin:event|unlisten')
    window.__manoramaShellSettle!({ id: unlistenPost.id as number, ok: true, value: null })
    await unlistenColdPromise

    window.__manoramaShellEmit!('manorama://deep-link', 'in.thecontrarian.manorama.desktop://auth/callback?handoff=cold2')
    expect(coldStartUrls).toHaveLength(1)

    const unlistenLivePromise = unlistenLive()
    const unlistenLivePost = posted.at(-1)!
    window.__manoramaShellSettle!({ id: unlistenLivePost.id as number, ok: true, value: null })
    await unlistenLivePromise
  })

  test('marks the document as the SwiftUI shell so CSS can skip Tauri geometry', () => {
    expect(document.documentElement.classList.contains('macos-shell')).toBe(true)
  })

  test('native chrome commands are harmless before publication and with a null ref', () => {
    const channel = window.__manoramaShell!
    const exercise = () => {
      for (const control of ['library', 'position', 'settings', 'info'] as const) channel.activateControl(control)
      channel.setChromeActive(true)
      channel.setChromeActive(false)
      channel.focusStage()
    }
    expect(exercise).not.toThrow()
    publishChrome({ current: null })
    expect(exercise).not.toThrow()
    expect(posted).toEqual([])
    expect(document.querySelector('button')).toBeNull()
  })

  test('native commands resolve the live handle without any hidden DOM buttons', () => {
    const actions: unknown[][] = []
    const handle = (name: string): ViewerChromeHandle => ({
      activate: (control) => { actions.push([name, 'activate', control]) },
      setActive: (active) => { actions.push([name, 'active', active]) },
      focusStage: () => { actions.push([name, 'stage']) },
    })
    const ref: { current: ViewerChromeHandle | null } = { current: null }
    publishChrome(ref)
    const channel = window.__manoramaShell!
    ref.current = handle('first')
    for (const control of ['library', 'position', 'settings', 'info'] as const) channel.activateControl(control)
    channel.setChromeActive(true)
    channel.setChromeActive(false)
    channel.focusStage()
    ref.current = handle('second')
    channel.activateControl('settings')
    channel.setChromeActive(true)
    channel.focusStage()
    ref.current = null
    channel.activateControl('info')
    channel.setChromeActive(false)
    channel.focusStage()
    expect(actions).toEqual([
      ['first', 'activate', 'library'], ['first', 'activate', 'position'],
      ['first', 'activate', 'settings'], ['first', 'activate', 'info'],
      ['first', 'active', true], ['first', 'active', false], ['first', 'stage'],
      ['second', 'activate', 'settings'], ['second', 'active', true], ['second', 'stage'],
    ])
    expect(posted).toEqual([])
    expect(document.body.childElementCount).toBe(0)
  })

  test('a cached inbound channel sees a republished chrome ref', () => {
    const actions: string[] = []
    const channel = window.__manoramaShell!
    publishChrome({ current: { activate: () => actions.push('old'), setActive() {}, focusStage() {} } })
    channel.activateControl('settings')
    publishChrome({ current: { activate: () => actions.push('new'), setActive() {}, focusStage() {} } })
    channel.activateControl('info')
    expect(actions).toEqual(['old', 'new'])
  })

  test('focus requests preserve the control name over the outbound WebKit channel', () => {
    const controls: ViewerChromeControl[] = ['library', 'position', 'settings', 'info']
    for (const control of controls) shellPost({ type: 'focus', control })
    bridgePost({ type: 'focus', control: 'settings' })
    expect(posted).toEqual([
      { type: 'focus', control: 'library' },
      { type: 'focus', control: 'position' },
      { type: 'focus', control: 'settings' },
      { type: 'focus', control: 'info' },
      { type: 'focus', control: 'settings' },
    ])
  })

  test('mousedown on a data-tauri-drag-region element invokes plugin:window|start_dragging', () => {
    document.body.innerHTML = `
      <div class="desktop-titlebar" data-tauri-drag-region>
        <button id="inside-btn">Action</button>
      </div>
    `
    const bar = document.querySelector('.desktop-titlebar')!
    const btn = document.getElementById('inside-btn')!

    // Clicking a button inside a drag region must NOT start dragging
    btn.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true, button: 0 }))
    expect(posted.some((m) => m.cmd === 'plugin:window|start_dragging')).toBe(false)

    // Left-clicking the drag region itself starts window dragging
    bar.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true, button: 0 }))
    expect(posted.some((m) => m.cmd === 'plugin:window|start_dragging')).toBe(true)
  })

  test('streams @tauri-apps/plugin-http responses via __bytes chunks', async () => {
    const { fetch: tauriFetch } = await import('@tauri-apps/plugin-http')

    const responsePromise = tauriFetch('https://drive-api.proton.me/drive/urls/tok', {
      method: 'POST',
      headers: { 'x-pm-appversion': 'external-drive-manorama@1.0.0-stable' },
      body: JSON.stringify({ hello: 'world' }),
    })

    // Wait for plugin:http|fetch invoke
    await new Promise((r) => setTimeout(r, 10))
    const fetchMsg = posted.find((m) => m.cmd === 'plugin:http|fetch')!
    expect(fetchMsg).toBeDefined()
    window.__manoramaShellSettle!({ id: fetchMsg.id as number, ok: true, value: 101 })

    // Wait for plugin:http|fetch_send invoke
    await new Promise((r) => setTimeout(r, 10))
    const sendMsg = posted.find((m) => m.cmd === 'plugin:http|fetch_send')!
    expect(sendMsg).toBeDefined()
    window.__manoramaShellSettle!({
      id: sendMsg.id as number,
      ok: true,
      value: {
        status: 200,
        statusText: 'OK',
        url: 'https://drive-api.proton.me/drive/urls/tok',
        headers: [['content-type', 'application/json']],
        rid: 202,
      },
    })

    const res = await responsePromise
    expect(res.status).toBe(200)

    const textPromise = res.text()
    await new Promise((r) => setTimeout(r, 10))
    const read1 = posted.filter((m) => m.cmd === 'plugin:http|fetch_read_body')[0]!
    const payloadBytes = new TextEncoder().encode('{"ok":true}')
    const chunk1 = new Uint8Array(payloadBytes.length + 1)
    chunk1.set(payloadBytes, 0)
    chunk1[payloadBytes.length] = 0 // 0 = more chunks follow
    window.__manoramaShellSettle!({
      id: read1.id as number,
      ok: true,
      value: { __bytes: btoa(String.fromCharCode(...chunk1)) },
    })

    await new Promise((r) => setTimeout(r, 10))
    const read2 = posted.filter((m) => m.cmd === 'plugin:http|fetch_read_body')[1]!
    // [1] = EOF signal for @tauri-apps/plugin-http
    window.__manoramaShellSettle!({
      id: read2.id as number,
      ok: true,
      value: { __bytes: btoa(String.fromCharCode(1)) },
    })

    expect(await textPromise).toBe('{"ok":true}')
  })
})

describe('desktop-shell bridge API proxy and asset URLs', () => {
  const globals = globalThis as unknown as Record<string, unknown>
  let calls: { input: RequestInfo | URL; init?: RequestInit }[]
  let previousWindow: unknown
  let previousDocument: unknown

  beforeEach(() => {
    calls = []
    previousWindow = globals.window
    previousDocument = globals.document
    const dom = new HappyWindow({ url: 'manorama://localhost/index.html' })
    // happy-dom gives a custom scheme an opaque ("null") origin where
    // WebKit reports the registered scheme's real one — the proxy builds
    // its rewritten URL off this, so the test overrides it to what the
    // shell actually answers.
    Object.defineProperty(dom.location, 'origin', { value: 'manorama://localhost' })
    // The fetch spy must be in place before install — the bridge binds
    // whatever it finds on the window as its outer transport.
    ;(dom as unknown as { fetch: unknown }).fetch = (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ input, init })
      return Promise.resolve(new Response('{}'))
    }
    globals.window = dom
    globals.document = dom.document
    installShellBridge(dom as unknown as Window)
  })

  afterEach(() => {
    globals.window = previousWindow
    globals.document = previousDocument
  })

  const sentUrl = (call: { input: RequestInfo | URL }) =>
    call.input instanceof Request ? call.input.url : String(call.input)

  test('convertFileSrc percent-encodes spaces, #, and % inside the path', () => {
    const src = window.__TAURI_INTERNALS__!.convertFileSrc('/Users/me/Pics/a b#c%d.jpg')
    expect(src).toBe('manorama://media/local/%2FUsers%2Fme%2FPics%2Fa%20b%23c%25d.jpg')
  })

  test('an API call is rewritten onto the shell origin, query included', async () => {
    await window.fetch('https://manorama.xyz/api/galleries?page=2')
    expect(sentUrl(calls[0]!)).toBe('manorama://localhost/api/galleries?page=2')
    await window.fetch('https://www.manorama.xyz/api/account')
    expect(sentUrl(calls[1]!)).toBe('manorama://localhost/api/account')
  })

  test('a GET Request keeps its method, headers, and signal through the rewrite', async () => {
    const request = new Request('https://manorama.xyz/api/me', {
      headers: { authorization: 'Bearer tok', 'x-app': 'desktop' },
    })
    await window.fetch(request)
    const sent = calls[0]!.input as Request
    expect(sent).toBeInstanceOf(Request)
    expect(sent.url).toBe('manorama://localhost/api/me')
    expect(sent.method).toBe('GET')
    expect(sent.headers.get('authorization')).toBe('Bearer tok')
    expect(sent.headers.get('x-app')).toBe('desktop')
    expect(sent.signal).toBeInstanceOf(AbortSignal)
    expect(sent.signal.aborted).toBe(false)
  })

  test('a non-API host passes through untouched', async () => {
    await window.fetch('https://example.com/api/x')
    expect(sentUrl(calls[0]!)).toBe('https://example.com/api/x')
  })

  test('init options travel with the rewritten target', async () => {
    await window.fetch('https://manorama.xyz/api/galleries', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    expect(sentUrl(calls[0]!)).toBe('manorama://localhost/api/galleries')
    expect(calls[0]!.init?.method).toBe('POST')
  })
})
