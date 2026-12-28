import { createContext, useContext } from 'hono/jsx'
import type { EventClusterGroup } from '../../../packages/core/event-clustering'

// Gallery membership is an explicit choice of originals. Neither selecting
// a stack for a drag nor keeping a Discovery suggestion makes that choice.
export const GalleryMarks = createContext<{
  ids: ReadonlySet<string>
  toggle: (id: string) => void
} | null>(null)

export function Bookmark({ marked, toggle, label, styleClass }: {
  marked: boolean
  toggle: () => void
  label: string
  styleClass: string
}) {
  return <button type="button" class={styleClass + (marked ? ' is-marked' : '')}
    aria-label={label} title={label} aria-pressed={marked ? 'true' : 'false'}
    onClick={(e: MouseEvent) => { e.stopPropagation(); toggle() }}>
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
      <path d="M4 2h8v12l-4-3-4 3z" fill={marked ? 'currentColor' : 'none'} stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" />
    </svg>
  </button>
}

export function GalleryMark({ id, cover = false }: { id: string; cover?: boolean }) {
  const marks = useContext(GalleryMarks)
  if (!marks) return null
  const marked = marks.ids.has(id)
  const subject = cover ? 'cover photograph' : 'photograph'
  return <Bookmark marked={marked} toggle={() => marks.toggle(id)} styleClass="roll-bookmark"
    label={marked ? 'Unmark this ' + subject : 'Mark this ' + subject + ' for a gallery'} />
}

export function markedGroup(groups: EventClusterGroup[], ids: string[]): EventClusterGroup | null {
  const chosen = new Set(ids)
  const sources = groups.filter(g => g.itemIds.some(id => chosen.has(id)))
  if (!sources.length) return null
  return {
    ...sources[0], itemIds: ids, coverItemId: ids[0],
    clusterIds: sources.flatMap(g => g.clusterIds), subDays: null,
    startDate: Math.min(...sources.map(g => g.startDate)),
    endDate: Math.max(...sources.map(g => g.endDate)),
    isMultiDay: sources.length > 1 || sources[0].isMultiDay,
  }
}

export function GallerySelection({ count, review, clear, create }: {
  count: number; review: () => void; clear: () => void; create: () => void
}) {
  return <div class="roll-selection" role="group" aria-label="Library selection">
    <button type="button" onClick={review} aria-label={`Review ${count} marked ${count === 1 ? 'photograph' : 'photographs'}`}>
      Review <span aria-live="polite">({count})</span>
    </button>
    <button type="button" onClick={clear}>Clear</button>
    <button type="button" class="roll-create" onClick={create}>Create gallery</button>
  </div>
}
