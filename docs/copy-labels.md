# Action labels

One canonical label per job, applied on every shell (web, native, macOS).
Exceptions are listed explicitly; anything not listed is a bug, not a
platform quirk.

| Job | Canonical label | Intentional exceptions |
|---|---|---|
| Add a gallery to the Library | `+ Add Gallery` on the compact library control (web `admin-add-pill`, macOS catalogue pill, native heading button with the `+` icon) | Sentence form `Add a gallery` in explanatory contexts: the empty-library CTA, the Add sheet's title and its submit button |
| Rescan the source folder | `Refresh gallery contents` | — |
| Rebuild the offline Library when its local gallery list cannot be opened | `Rebuild offline Library…` | — |
| Library heading | `Library` | — |
| Reorder photographs | `Reorder` in the editor bar title; `Reorder photographs` in the card menu that opens it | — |
| Publish / share a local gallery | `Publish` while unpublished, `Share link` once a public link exists | — |
| Viewer chrome | one-word controls (`Display`, `Info`, `Share`) | the one-word rule applies to viewer chrome only — legal text and explanatory forms are exempt |
| Privacy destinations | `Privacy Policy`, `Terms` | `Terms of Use` on the native paywall — the App Store EULA row names Apple's document |
| Camera Roll collection menu | `Open collection`, `Rename…`, `Start a variation`, `Discovery` / `Follow the original example`, `Mark collection for gallery`, `Add marked`, then a separator and `Delete collection…` | `Open collection` is absent from the already-open collection; availability follows the collection's available members; `Delete collection…` is always available, including when members are missing |
| Camera Roll collection deletion | `Delete “${title}”?` with the body `The collection, its choices and its notes are deleted. Your photographs stay where they are.`, buttons `Delete` (destructive) and `Cancel` | failure reads `“…” could not be deleted.` with `Try again` |
| Camera Roll scan progress | `Reading new photographs — 1,204 of 8,806`; before counts arrive, `Looking through your folders…` | Counts are examples of shape, not fixed copy |

## Touch targets

Interactive controls carry at least a 44×44 CSS-pixel hit area in touch
contexts — `--m-touch`. The shared `.m-btn`, `.m-iconbtn`, `.m-switch`,
`.lib-menu` rows and segmented options already meet it. Compact desktop
treatments (the macOS catalogue's quiet buttons, viewer chrome pills) may
sit smaller where only a fine pointer reaches them; nothing may dip below
44px where a finger can land.
