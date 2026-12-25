import { createClient } from 'honox/client'
import { render } from 'hono/jsx/dom'
import type { Child } from 'hono/jsx'

// honox stamps data-hono-hydrated when it *starts* hydrating an island — in dev
// that is seconds before the module graph loads and listeners exist. hono's DOM
// renderer runs passive effects on an animation frame after render, so
// data-hono-live waits one frame too: only then is it a true "listeners can
// fire" signal for events buffered during the gap.
createClient<Child>({
  hydrate: (node, parent) => {
    render(node, parent as HTMLElement)
    requestAnimationFrame(() => {
      parent.setAttribute('data-hono-live', '')
      window.dispatchEvent(new CustomEvent('hono:island-live', { detail: { island: parent } }))
    })
    // SSR <img onLoad/onError> handlers only attach during hydration — an
    // image whose fetch finished before then keeps its hidden pre-load
    // state forever (e.g. strip thumbnails on a warm cache). Re-dispatch
    // the settled outcome on already-complete images so the freshly bound
    // handlers see it once.
    for (const img of (parent as HTMLElement).querySelectorAll('img') as NodeListOf<HTMLImageElement>)
      if (img.complete && img.currentSrc)
        img.dispatchEvent(new Event(img.naturalWidth > 0 ? 'load' : 'error'))
  },
})
