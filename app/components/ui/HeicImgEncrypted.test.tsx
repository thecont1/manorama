import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test'
import { Window } from 'happy-dom'
import { useState } from 'hono/jsx'
import { unmountTracker } from '../../../test/unmount'
import type { MediaReference } from '../../../packages/core/encrypted-source'

const globals = globalThis as any
let dom: Window
let previous: Record<string, unknown>
let released = false

// The acquisition mock runs through a swappable cell so the rejection tests
// can make it fail — or hold it pending — without touching the resolution
// behavior every other test relies on. `acquireBehavior.current` always
// returns to the default in a finally.
type AcquiredDisplay = { url: string; release: () => void }
const defaultAcquire = async (): Promise<AcquiredDisplay> => ({ url: 'blob:decrypted', release: () => { released = true } })
const acquireBehavior: { current: () => Promise<AcquiredDisplay> } = { current: defaultAcquire }

beforeAll(() => {
  previous = { window: globals.window, document: globals.document, raf: globals.requestAnimationFrame }
  dom = new Window({ url: 'http://localhost/' })
  globals.window = dom
  globals.document = dom.document
  globals.requestAnimationFrame = ((callback: FrameRequestCallback) => { callback(0); return 1 })
  mock.module('../../lib/encrypted-display', () => ({
    acquireEncryptedDisplay: () => acquireBehavior.current(),
    releaseEncryptedGallery: () => {},
    releaseAllEncryptedDisplays: () => {},
  }))
})
// Mounts leave through the tracker: its drop removes the child via a
// flushed state update, so reconciliation runs effect cleanup — a root
// render(null) skips it exactly like wiping innerHTML does.
const mounts = unmountTracker()

afterAll(() => {
  mounts.unmountAll()
  Object.assign(globals, previous)
  mock.restore()
})

describe('HeicImg encrypted media', () => {
  test('uses the client resolver and releases its blob on unmount', async () => {
    const { HeicImg } = await import('./HeicImg')
    const media: MediaReference = { kind: 'encrypted', provider: 'mega', sourceKind: 'folder', sourceId: 'source', nodeId: 'node', previewId: 'preview' }
    const Harness = () => {
      const [show, setShow] = useState(true)
      return <><button type="button" onClick={() => setShow(false)}>hide</button>{show ? <HeicImg src="" media={media} galleryId="0123456789abcdef" filename="a.jpg" alt="" /> : null}</>
    }
    const container = dom.document.createElement('div') as unknown as HTMLElement
    mounts.mount(<Harness />, container)
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(container.querySelector('img')?.getAttribute('src')).toBe('blob:decrypted')
    container.querySelector('button')!.dispatchEvent(new dom.Event('click', { bubbles: true }) as unknown as Event)
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(released).toBe(true)
  })

  test('a decode-path cell releases the decrypted original once it is consumed', async () => {
    released = false
    const prevFetch = globals.fetch
    const prevCreate = URL.createObjectURL
    // A non-ftyp head answers "already renderable" — the real decode path
    // runs: fetch the materialized blob, mint a URL for it, then release.
    globals.fetch = (async () => new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))) as unknown as typeof fetch
    URL.createObjectURL = (() => 'blob:decoded') as typeof URL.createObjectURL
    try {
      const { HeicImg } = await import('./HeicImg')
      const media: MediaReference = { kind: 'encrypted', provider: 'mega', sourceKind: 'folder', sourceId: 'source', nodeId: 'node' }
      const container = dom.document.createElement('div') as unknown as HTMLElement
      mounts.mount(<HeicImg src="" media={media} galleryId="0123456789abcdef" filename="a.heic" alt="" />, container)
      await new Promise((resolve) => setTimeout(resolve, 10))
      // The decoded rendition is what renders, and the held multi-MB original
      // is back in the resolver's working set — a rail of these cannot overflow it.
      expect(container.querySelector('img')?.getAttribute('src')).toBe('blob:decoded')
      expect(released).toBe(true)
    } finally {
      globals.fetch = prevFetch
      URL.createObjectURL = prevCreate
      const { clearHeicUrlCache } = await import('../../lib/heic')
      clearHeicUrlCache()
    }
  })

  test('a vault still resolves through its lease resolver and decodes only once the original lands', async () => {
    const prevFetch = globals.fetch
    const prevCreate = URL.createObjectURL
    const fetched: string[] = []
    globals.fetch = (async (input: unknown) => {
      fetched.push(String(input))
      return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))
    }) as unknown as typeof fetch
    let minted = 0
    URL.createObjectURL = (() => `blob:decoded-${++minted}`) as typeof URL.createObjectURL
    const acquired: Array<{ reference: MediaReference; preview: boolean }> = []
    let released = 0
    const resolver = {
      acquire: async (reference: MediaReference, preview = false) => {
        acquired.push({ reference, preview })
        return 'blob:vault-original'
      },
      release: () => { released += 1 },
    }
    // A vault lease carries one entry per still: previewMedia and media are
    // the same reference, never a rendition of their own.
    const media: MediaReference = { kind: 'encrypted', provider: 'vault', entryId: 'thumb:still', mimeType: 'image/heic' }
    const placeholder = 'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 4 3"/>'
    try {
      const { HeicImg } = await import('./HeicImg')
      const container = dom.document.createElement('div') as unknown as HTMLElement
      mounts.mount(<HeicImg src={placeholder} preview={placeholder} media={media} previewMedia={media} encryptedResolver={resolver as never} filename="a.heic" alt="" />, container)
      await new Promise((resolve) => setTimeout(resolve, 10))
      // Acquisition ran through the lease resolver — never the mocked
      // key-store path, whose 'blob:decrypted' would expose the bypass.
      expect(acquired).toHaveLength(1)
      // The placeholder is display furniture, not media: the only bytes ever
      // fetched for decoding are the materialized original's.
      expect(fetched).toEqual(['blob:vault-original'])
      expect(container.querySelector('img')?.getAttribute('src')).toBe('blob:decoded-1')
      // The decoded rendition frees the multi-MB original back to the bounded set.
      expect(released).toBe(1)
    } finally {
      globals.fetch = prevFetch
      URL.createObjectURL = prevCreate
      const { clearHeicUrlCache } = await import('../../lib/heic')
      clearHeicUrlCache()
    }
  })

  test('the painted resolved frame reports once per URL with its rendition flag', async () => {
    const { HeicImg } = await import('./HeicImg')
    const media: MediaReference = { kind: 'encrypted', provider: 'mega', sourceKind: 'folder', sourceId: 'source', nodeId: 'node' }
    const previewMedia: MediaReference = { kind: 'encrypted', provider: 'mega', sourceKind: 'folder', sourceId: 'source', nodeId: 'node', previewId: 'rendition' }
    const reported: Array<{ url: string; preview: boolean }> = []
    const Harness = () => {
      const [count, setCount] = useState(0)
      return <><button type="button" onClick={() => setCount((value) => value + 1)}>tick {count}</button><HeicImg src="" preview="data:image/svg+xml,placeholder" previewMedia={previewMedia} media={media} galleryId="0123456789abcdef" filename="a.jpg" alt="" onResolvedUrl={(url, preview) => { reported.push({ url, preview }) }} /></>
    }
    const container = dom.document.createElement('div') as unknown as HTMLElement
    mounts.mount(<Harness />, container)
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(container.querySelector('img')?.getAttribute('src')).toBe('blob:decrypted')
    // A preview-grade resolution reports preview: a host can vault it as
    // cover bytes; an original-grade one must not be asked to.
    expect(reported).toEqual([{ url: 'blob:decrypted', preview: true }])
    // A re-render re-runs the effect — the already-reported URL must not
    // fire again or the host writes duplicate vault entries.
    container.querySelector('button')!.dispatchEvent(new dom.Event('click', { bubbles: true }) as unknown as Event)
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(reported).toEqual([{ url: 'blob:decrypted', preview: true }])
  })

  test('a failed rendition falls back to the original src', async () => {
    const { HeicImg } = await import('./HeicImg')
    const container = dom.document.createElement('div') as unknown as HTMLElement
    mounts.mount(<HeicImg src="https://cdn.example/original.jpg" preview="https://cdn.example/thumb.jpg" filename="a.jpg" alt="" />, container)
    const img = container.querySelector('img')!
    expect(img.getAttribute('src')).toBe('https://cdn.example/thumb.jpg')
    img.dispatchEvent(new dom.Event('error') as unknown as Event)
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(img.getAttribute('src')).toBe('https://cdn.example/original.jpg')
  })

  test('a pending encrypted resolution never mounts an empty-string src', async () => {
    const { HeicImg } = await import('./HeicImg')
    const media: MediaReference = { kind: 'encrypted', provider: 'mega', sourceKind: 'folder', sourceId: 'source', nodeId: 'node' }
    const container = dom.document.createElement('div') as unknown as HTMLElement
    mounts.mount(<HeicImg src="" media={media} galleryId="0123456789abcdef" filename="a.jpg" alt="" />, container)
    // The resolution is asynchronous, so the first paint is always the
    // pending state. An empty-string src resolves against the document URL
    // and paints the browser's broken-image glyph for that whole window —
    // the attribute must be absent instead, which renders nothing at all.
    const img = container.querySelector('img')!
    expect(img.getAttribute('src')).toBeNull()
    expect(img.hasAttribute('src')).toBe(false)
    await new Promise((resolve) => setTimeout(resolve, 10))
    // Once bytes land the attribute appears — the absence is the pending
    // state, not a permanent removal.
    expect(img.getAttribute('src')).toBe('blob:decrypted')
  })

  test('a rejected acquisition signals onError exactly once', async () => {
    const { HeicImg } = await import('./HeicImg')
    acquireBehavior.current = async () => { throw new Error('no key on this device') }
    try {
      const media: MediaReference = { kind: 'encrypted', provider: 'mega', sourceKind: 'folder', sourceId: 'source', nodeId: 'node' }
      const errors: Event[] = []
      const container = dom.document.createElement('div') as unknown as HTMLElement
      // The keyless blank is still a failed paint: the cell's settlement and
      // the vault-share measurement both hang on this signal firing.
      mounts.mount(<HeicImg src="" media={media} galleryId="0123456789abcdef" filename="a.jpg" alt="" onError={(event: Event) => errors.push(event)} />, container)
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(errors).toHaveLength(1)
      // The effect's references are stable, so nothing re-runs the acquire:
      // the signal stays singular instead of ticking with every render.
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(errors).toHaveLength(1)
    } finally {
      acquireBehavior.current = defaultAcquire
    }
  })

  test('a rejection arriving after unmount or a reference change never signals onError', async () => {
    const { HeicImg } = await import('./HeicImg')
    const rejecters: Array<(error: Error) => void> = []
    acquireBehavior.current = () => new Promise<AcquiredDisplay>((_, reject) => { rejecters.push(reject) })
    try {
      const mediaA: MediaReference = { kind: 'encrypted', provider: 'mega', sourceKind: 'folder', sourceId: 'source', nodeId: 'node-a' }
      const mediaB: MediaReference = { ...mediaA, nodeId: 'node-b' }
      const errors: Event[] = []
      const Harness = () => {
        const [show, setShow] = useState(true)
        const [node, setNode] = useState('node-a')
        return <>
          <button type="button" class="hide" onClick={() => setShow(false)}>hide</button>
          <button type="button" class="swap" onClick={() => setNode('node-b')}>swap</button>
          {show ? <HeicImg src="" media={node === 'node-a' ? mediaA : mediaB} galleryId="0123456789abcdef" filename="a.jpg" alt="" onError={(event: Event) => errors.push(event)} /> : null}
        </>
      }
      const container = dom.document.createElement('div') as unknown as HTMLElement
      mounts.mount(<Harness />, container)
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(rejecters).toHaveLength(1)

      // Phase one — unmount: the effect cleanup cancels the pending acquire,
      // so its late rejection is swallowed.
      container.querySelector('button.hide')!.dispatchEvent(new dom.Event('click', { bubbles: true }) as unknown as Event)
      await new Promise((resolve) => setTimeout(resolve, 10))
      rejecters[0]!(new Error('no key on this device'))
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(errors).toHaveLength(0)

      // Phase two — reference change: node-a's cleanup cancels its pending
      // acquire when node-b takes over. The stale rejection stays silent,
      // while the live reference's rejection still signals exactly once.
      const swaps = dom.document.createElement('div') as unknown as HTMLElement
      mounts.mount(<Harness />, swaps)
      await new Promise((resolve) => setTimeout(resolve, 10))
      const before = rejecters.length
      swaps.querySelector('button.swap')!.dispatchEvent(new dom.Event('click', { bubbles: true }) as unknown as Event)
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(rejecters.length).toBe(before + 1)
      rejecters[before - 1]!(new Error('stale reference'))
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(errors).toHaveLength(0)
      rejecters[before]!(new Error('no key on this device'))
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(errors).toHaveLength(1)
    } finally {
      acquireBehavior.current = defaultAcquire
    }
  })
})
