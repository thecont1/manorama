import { useRef } from 'hono/jsx'

export type Explore = (id: string, lens: 'Example' | 'Discovery') => void

// A native dialog floats above the wall's clipping and the viewer's controls.
export function PhotoChoices({
  id,
  explore,
  extra = [],
  title = 'Photograph options',
}: {
  id: string
  explore?: Explore
  extra?: [string, () => void][]
  title?: string
}) {
  const box = useRef<HTMLDialogElement>(null)
  const subject = useRef<string | null>(null)
  const choices: [string, () => void][] = []
  if (explore) {
    choices.push(
      ['More like this…', () => explore(subject.current ?? id, 'Example')],
      ['Discovery', () => explore(subject.current ?? id, 'Discovery')]
    )
  }
  choices.push(...extra)
  return (
    <>
      <button
        type="button"
        class="roll-dots"
        aria-label={title}
        aria-haspopup="dialog"
        onClick={(e) => {
          const panel = box.current!
          const trigger = e.currentTarget as HTMLElement
          const rect = trigger.getBoundingClientRect()
          subject.current = trigger.dataset.contextPhoto ?? id
          const x = e.button === 2 ? e.clientX : rect.right - 232
          const y = e.button === 2 ? e.clientY : rect.bottom
          panel.showModal()
          panel.style.left =
            Math.max(8, Math.min(window.innerWidth - panel.offsetWidth - 8, x)) + 'px'
          panel.style.top =
            Math.max(
              8,
              y + panel.offsetHeight < window.innerHeight - 8 ? y : (e.button === 2 ? y : rect.top) - panel.offsetHeight
            ) + 'px'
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
