import { useEffect, useRef, useState } from 'hono/jsx'
import type { StackIndex } from './roll-stacks'

export type StackEditor = {
  index: StackIndex
  canUndo: boolean
  notice: string
  busy: boolean
  edit: (operation: 'merge' | 'ungroup' | 'remove' | 'cover' | 'undo', id?: string, source?: string[], individual?: boolean) => void
}

export function stackChoices(editor: StackEditor | undefined, id: string): [string, () => void][] {
  if (!editor || editor.busy) return []
  const choices: [string, () => void][] = []
  const stack = editor.index.get(id)
  if (stack) {
    if (!stack.cover) choices.push(['Make representative', () => editor.edit('cover', id)])
    choices.push(['Remove from stack', () => editor.edit('remove', id)], ['Ungroup', () => editor.edit('ungroup', id)])
  }
  if (editor.canUndo) choices.push(['Undo last stack edit', () => editor.edit('undo')])
  return choices
}

export function StackNotice({ editor }: { editor?: StackEditor }) {
  if (!editor?.notice) return null
  return <div class="roll-feedback" role="status">{editor.notice}
    {editor.canUndo && !editor.busy ? <button type="button" onClick={() => editor.edit('undo')}>Undo</button> : null}
  </div>
}

// There is one pointer, but a collection hangs two walls. Escape on either
// has to stop the drag, whichever wall it began on.
let stopDrag: (() => void) | null = null

// Keep the drag inside this particular wall. A pasteboard (including one
// read by a different app) never needs a path, a photo ID or image bytes.
export function useStackGesture(editor: StackEditor | undefined, scope: unknown, individual = false) {
  const [selection, select] = useState<string[]>([])
  const cancel = useRef<(() => void) | null>(null)
  const ignoreClick = useRef(false)
  function clear() {
    if (!cancel.current) return
    cancel.current()
    cancel.current = null
    stopDrag = null
  }
  useEffect(() => {
    select([])
    return clear
  }, [scope, editor?.index, individual])
  // The overlay stack takes Escape at the document, ahead of any tile, and
  // WebKit leaves focus on the page after a click. Claim it at the window,
  // but only while the selection is on the surface the reader can reach.
  useEffect(() => {
    if (!selection.length) return
    const escape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || document.querySelector('dialog[open]')) return
      const reachable = [...document.querySelectorAll<HTMLElement>('[data-stack-selected]')]
        .some(tile => selection.includes(tile.dataset.stackFrame!) && !tile.closest('[inert]'))
      if (!reachable) return
      e.preventDefault()
      e.stopImmediatePropagation()
      stopDrag?.()
      select([])
    }
    window.addEventListener('keydown', escape, true)
    return () => window.removeEventListener('keydown', escape, true)
  }, [selection])
  return (id: string, open: () => void) => {
    if (!editor) return { onClick: open }
    const selected = selection.includes(id)
    const toggle = () => select(selected ? selection.filter(value => value !== id) : [...selection, id])
    const merge = (source: string[], destination = id) => {
      // Keep the selection: the same merge can be tried once this one lands.
      if (editor.busy) return
      const key = editor.index.get(destination)?.key ?? destination
      const ids = source.filter(value => (editor.index.get(value)?.key ?? value) !== key)
      if (ids.length) editor.edit('merge', destination, ids, individual)
      select([])
      clear()
    }
    return {
      draggable: false,
      'data-stack-frame': id,
      'data-stack-selected': selected ? 'true' : undefined,
      'aria-keyshortcuts': 'M',
      onClick: (e: MouseEvent) => {
        if (ignoreClick.current && e.detail) { e.preventDefault(); return }
        if (e.shiftKey) { toggle(); return }
        select([])
        open()
      },
      onKeyDown: (e: KeyboardEvent) => {
        if (e.key === 'Escape' && selection.length) {
          e.stopPropagation()
          e.preventDefault()
          select([])
        } else if (e.key.toLowerCase() === 'm' && !e.metaKey && !e.altKey && !e.ctrlKey) {
          e.preventDefault()
          e.stopPropagation()
          if (selected || !selection.length || e.shiftKey) toggle()
          else merge(selection)
        }
      },
      onPointerDown: (e: PointerEvent) => {
        if (e.button !== 0 || e.metaKey || e.pointerType === 'touch' || editor.busy) return
        clear()
        ignoreClick.current = false
        const from = e.currentTarget as HTMLElement
        const wall = from.closest('.roll-wall, .viewer-filmstrip-track')
        if (!wall) return
        const ids = selected ? selection : [id]
        let preview: HTMLElement | undefined
        let target: HTMLElement | null = null
        const over = (p: PointerEvent) => {
          const tile = document.elementFromPoint(p.clientX, p.clientY)?.closest<HTMLElement>('[data-stack-frame]')
          if (!tile || !wall.contains(tile) || ids.includes(tile.dataset.stackFrame!)) return null
          return tile
        }
        const move = (p: PointerEvent) => {
          if (p.pointerId !== e.pointerId) return
          if (!preview) {
            if (Math.hypot(p.clientX - e.clientX, p.clientY - e.clientY) < 6) return
            ignoreClick.current = true
            preview = document.createElement('div')
            preview.className = 'event-drag-preview'
            preview.style.cssText = 'position:fixed;top:0;left:0;z-index:1800;pointer-events:none'
            const photo = from.querySelector('img')
            if (photo) {
              const image = document.createElement('img')
              image.src = photo.currentSrc || photo.src
              image.style.maxWidth = Math.min(96, photo.naturalWidth / (window.devicePixelRatio || 1)) + 'px'
              preview.appendChild(image)
            }
            if (ids.length > 1) {
              const count = document.createElement('span')
              count.textContent = ids.length + ' selected'
              preview.appendChild(count)
            }
            document.body.appendChild(preview)
          }
          p.preventDefault()
          preview.style.transform = 'translate3d(' + (p.clientX-48) + 'px,' + (p.clientY-48) + 'px,0)'
          target?.removeAttribute('data-stack-drop')
          target = over(p)
          target?.setAttribute('data-stack-drop', '')
        }
        const up = (p: PointerEvent) => {
          if (p.pointerId !== e.pointerId) return
          const destination = preview && over(p)?.dataset.stackFrame
          clear()
          if (destination) merge(ids, destination)
        }
        const escape = (key: KeyboardEvent) => {
          if (key.key !== 'Escape') return
          key.preventDefault()
          key.stopImmediatePropagation()
          clear()
        }
        cancel.current = () => {
          preview?.remove()
          target?.removeAttribute('data-stack-drop')
          document.removeEventListener('pointermove', move, true)
          document.removeEventListener('pointerup', up, true)
          document.removeEventListener('pointercancel', clear, true)
          window.removeEventListener('keydown', escape, true)
          window.removeEventListener('blur', clear)
        }
        stopDrag = clear
        document.addEventListener('pointermove', move, true)
        document.addEventListener('pointerup', up, true)
        document.addEventListener('pointercancel', clear, true)
        window.addEventListener('keydown', escape, true)
        window.addEventListener('blur', clear)
      },
    }
  }
}

export type StackGesture = ReturnType<typeof useStackGesture>
