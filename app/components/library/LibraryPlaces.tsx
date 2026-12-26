export type LibraryPlace = 'library' | 'camera-roll'

/** The app's two places, named where a screen's title goes. The Library is
 *  the owner's galleries; Camera Roll turns the device's photographs into new
 *  ones. They are separate screens with separate jobs, so the choice is
 *  between their names and the current one is the title — not a switch
 *  hanging off a title that only ever said "Library". The heading role moves
 *  between two buttons that stay mounted, so focus survives the change.
 *  `aria-pressed` mirrors `aria-current` for assistive technology that
 *  announces one and not the other. `libraryHeadingId` lets the galleries
 *  region keep its label whichever place is current. */
export const LibraryPlacesNav = ({ place, onPlace, cameraRollAllowed = false, libraryHeadingId }: {
  place: LibraryPlace
  onPlace: (place: LibraryPlace, trigger: HTMLElement) => void
  cameraRollAllowed?: boolean
  libraryHeadingId?: string
}) => {
  const entry = (id: LibraryPlace, label: string, disabled = false) => {
    const current = place === id
    return <span class="lib-place-title" id={id === 'library' ? libraryHeadingId : undefined}
      role={current ? 'heading' : undefined} aria-level={current ? 1 : undefined}>
      <button type="button" class="lib-place" aria-current={current ? 'page' : undefined} aria-pressed={current ? 'true' : 'false'}
        disabled={disabled} title={disabled ? `Explore ${label}` : undefined}
        onClick={(event) => onPlace(id, event.currentTarget as HTMLElement)}>{label}</button>
    </span>
  }
  return <nav class="lib-places" aria-label="manorama">
    {entry('library', 'Library')}
    {entry('camera-roll', 'Camera Roll', !cameraRollAllowed)}
  </nav>
}
