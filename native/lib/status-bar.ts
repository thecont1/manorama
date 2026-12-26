import { StatusBar, Style } from '@capacitor/status-bar'

export type Ground = 'light' | 'dark'

/** The clock and battery are drawn over the page, so their colour has to
 *  answer to whatever the page shows under them. The owner's theme decides
 *  that in the Library. A gallery brings its own canvas, which can differ from
 *  the theme in either direction, and the photo picker is dark over both. */
export const createStatusBarGround = (paint: (ground: Ground) => Promise<void>) => {
  let theme: Ground = 'dark'
  let stage: Ground | null = null
  let picker = false
  let painted: Ground | null = null
  const settle = async () => {
    const ground = picker ? 'dark' : stage ?? theme
    if (ground === painted) return
    painted = ground
    // Capacitor plugins are no-ops in the browser preview. A refused paint
    // is not a painted one: the next ask for the same ground tries again.
    await paint(ground).catch(() => { if (painted === ground) painted = null })
  }
  return {
    theme: (next: Ground) => { theme = next; return settle() },
    /** `null` when no gallery is showing. */
    stage: (next: Ground | null) => { stage = next; return settle() },
    picker: (open: boolean) => { picker = open; return settle() },
  }
}

/** Capacitor names the background, not the glyphs: Dark gives light content
 *  on a dark ground, Light gives dark content on a light one. */
export const statusBarGround = createStatusBarGround((ground) =>
  StatusBar.setStyle({ style: ground === 'light' ? Style.Light : Style.Dark }))
