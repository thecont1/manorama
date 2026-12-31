import { useLayoutEffect, useRef, useState } from 'hono/jsx'
import { choicePresenter } from '../../lib/choice-menu'

export type Explore = (id: string, lens: 'Example' | 'Discovery') => void

export type Choice = [string, () => void] | null
export type Choices = Choice[]

type MenuPoint = { x: number; y: number; flip: number; webX?: number }

type ActiveMenu = MenuPoint & {
  choices: [string, () => void][]
  rows: (number | null)[]
  web: boolean
  token: number
}

const actionRows = (choices: Choices) => {
  const rows: (number | null)[] = []
  const actions: [string, () => void][] = []
  let previousSeparator = true
  for (const choice of choices) {
    if (!choice) {
      if (!previousSeparator) {
        rows.push(null)
        previousSeparator = true
      }
      continue
    }
    rows.push(actions.length)
    actions.push(choice)
    previousSeparator = false
  }
  while (rows.length && rows[rows.length - 1] === null) rows.pop()
  return { rows, actions }
}

/** The small choice menu shared by photographs and collections. The web
 *  dialog is the fallback everywhere; a native shell may register a presenter
 *  and answer with the chosen row instead. */
export function useChoiceMenu(title: string) {
  const box = useRef<HTMLDialogElement>(null)
  const generation = useRef(0)
  const expandedTrigger = useRef<HTMLElement | null>(null)
  const [active, setActive] = useState<ActiveMenu | null>(null)
  useLayoutEffect(() => {
    const panel = box.current
    if (!active?.web || !panel) return
    if (!panel.open) panel.showModal()
    panel.style.left = Math.max(8, Math.min(window.innerWidth - panel.offsetWidth - 8, active.webX ?? active.x)) + 'px'
    panel.style.top =
      Math.max(8, active.y + panel.offsetHeight < window.innerHeight - 8 ? active.y : active.flip - panel.offsetHeight) + 'px'
  }, [active])
  const close = () => {
    generation.current += 1
    expandedTrigger.current?.setAttribute('aria-expanded', 'false')
    expandedTrigger.current = null
    box.current?.close()
    setActive(null)
  }
  const open = (choices: Choices, point: MenuPoint, trigger?: HTMLElement) => {
    const { rows, actions } = actionRows(choices)
    if (!actions.length) return
    const token = ++generation.current
    const base = { ...point, choices: actions, rows, token }
    const presenter = choicePresenter()
    expandedTrigger.current?.setAttribute('aria-expanded', 'false')
    expandedTrigger.current = trigger ?? null
    trigger?.setAttribute('aria-expanded', 'true')
    const finish = () => {
      trigger?.setAttribute('aria-expanded', 'false')
      if (expandedTrigger.current === trigger) expandedTrigger.current = null
      if (generation.current === token) setActive(null)
    }
    if (!presenter) {
      setActive({ ...base, web: true })
      return
    }
    setActive({ ...base, web: false })
    // A native menu outlives the web view's render cycle: its answer can land
    // after the owner unmounted, and running the action then would act on a
    // dead tree. The dialog leaving the document is the unmount signal —
    // hono re-invokes effect cleanups at its own cadence (see ui/Sheet.tsx),
    // so an effect cleanup would invalidate open menus on plain re-renders;
    // checking the element's connection at answer time cannot.
    presenter(rows.map((row) => row === null ? null : actions[row][0]), { x: point.x, y: point.y })
      .then((chosen) => {
        if (generation.current !== token || !box.current?.isConnected) return
        finish()
        const row = chosen === null ? null : rows[chosen]
        if (row !== null && row !== undefined) actions[row][1]()
      })
      .catch(() => {
        if (generation.current !== token || !box.current?.isConnected) return
        setActive({ ...base, web: true })
      })
  }
  const dialog = (
    <dialog
      class="roll-choices"
      data-escape-owner=""
      ref={box}
      aria-label={title}
      onKeyDown={(e: KeyboardEvent) => {
        e.stopPropagation()
        if (e.key === 'Escape') {
          e.preventDefault()
          close()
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
        if (e.target === box.current) close()
      }}
    >
      {(active?.web ? active.rows : []).map((row, index) => row === null ? (
        <hr key={`separator-${index}`} aria-hidden="true" />
      ) : (
        <button
          type="button"
          key={active!.choices[row][0]}
          onClick={() => {
            const run = active!.choices[row][1]
            close()
            run()
          }}
        >
          {active!.choices[row][0]}
        </button>
      ))}
    </dialog>
  )
  return { open, isOpen: !!active, dialog }
}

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
  const menu = useChoiceMenu(title)
  const choicesFor = (subject: string): Choices => {
    const choices: Choices = []
    if (explore) {
      choices.push(
        ['More like this', () => explore(subject, 'Example')],
        ['Discovery', () => explore(subject, 'Discovery')]
      )
    }
    choices.push(...(typeof extra === 'function' ? extra(subject) : extra))
    return choices
  }
  return (
    <>
      <button
        type="button"
        class="roll-dots"
        aria-label={title}
        aria-haspopup="dialog"
        aria-expanded={menu.isOpen ? 'true' : 'false'}
        onClick={(e) => {
          const trigger = e.currentTarget as HTMLElement
          const rect = trigger.getBoundingClientRect()
          const pointer = e.button === 2
          const nextId = trigger.dataset.contextPhoto ?? id
          menu.open(choicesFor(nextId), {
            x: pointer ? e.clientX : rect.left,
            y: pointer ? e.clientY : rect.bottom,
            flip: pointer ? e.clientY : rect.top,
            webX: pointer ? e.clientX : rect.right - 232,
          }, trigger)
        }}
      >
        •••
      </button>
      {menu.dialog}
    </>
  )
}
