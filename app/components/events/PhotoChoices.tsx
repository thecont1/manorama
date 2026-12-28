import { useLayoutEffect, useRef, useState } from 'hono/jsx'

export type Explore = (id: string, lens: 'Example' | 'Discovery') => void

type Choices = [string, () => void][]

// A native dialog floats above the wall's clipping and the viewer's controls.
export function PhotoChoices({
  id,
  explore,
  extra = [],
  title = 'Photograph options',
}: {
  id: string
  explore?: Explore
  /** A viewer's menu can be opened on a neighbour, so it asks by id. */
  extra?: Choices | ((id: string) => Choices)
  title?: string
}) {
  const box = useRef<HTMLDialogElement>(null)
  // Captured when the menu opens: the strip can move on beneath it.
  const [at, open] = useState<{ id: string; x: number; y: number; flip: number } | null>(null)
  const subject = at?.id ?? id
  useLayoutEffect(() => {
    const panel = box.current
    if (!at || !panel) return
    if (!panel.open) panel.showModal()
    panel.style.left = Math.max(8, Math.min(window.innerWidth - panel.offsetWidth - 8, at.x)) + 'px'
    panel.style.top =
      Math.max(8, at.y + panel.offsetHeight < window.innerHeight - 8 ? at.y : at.flip - panel.offsetHeight) + 'px'
  }, [at])
  const choices: Choices = []
  if (explore) {
    choices.push(
      ['More like this…', () => explore(subject, 'Example')],
      ['Discovery', () => explore(subject, 'Discovery')]
    )
  }
  choices.push(...(typeof extra === 'function' ? extra(subject) : extra))
  return (
    <>
      <button
        type="button"
        class="roll-dots"
        aria-label={title}
        aria-haspopup="dialog"
        onClick={(e) => {
          const trigger = e.currentTarget as HTMLElement
          const rect = trigger.getBoundingClientRect()
          const pointer = e.button === 2
          open({
            id: trigger.dataset.contextPhoto ?? id,
            x: pointer ? e.clientX : rect.right - 232,
            y: pointer ? e.clientY : rect.bottom,
            flip: pointer ? e.clientY : rect.top,
          })
        }}
      >
        •••
      </button>
      <dialog
        class="roll-choices"
        data-escape-owner=""
        ref={box}
        aria-label={title}
        onKeyDown={(e: KeyboardEvent) => {
          e.stopPropagation()
          if (e.key === 'Escape') {
            e.preventDefault()
            box.current?.close()
          }
          if (['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) {
            e.preventDefault()
            const rows = Array.from(box.current?.querySelectorAll('button') ?? [])
            const at = rows.indexOf(document.activeElement as HTMLButtonElement)
            const next = e.key === 'Home' ? 0 : e.key === 'End' ? rows.length - 1
              : (at + (e.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length
            rows[next]?.focus()
          }
        }}
        onClick={(e) => {
          if (e.target === box.current) box.current?.close()
        }}
      >
        {choices.map(([label, run]) => (
          <button
            type="button"
            key={label}
            onClick={() => {
              box.current?.close()
              run()
            }}
          >
            {label}
          </button>
        ))}
      </dialog>
    </>
  )
}
