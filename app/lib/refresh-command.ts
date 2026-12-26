/** The keys a computer refreshes with: Ctrl+R and F5 on Windows and Linux,
 *  Command-R on a Mac or an iPad keyboard. Left alone, a webview answers them
 *  by reloading the page, which closes the open gallery and drops an unlocked
 *  offline Library. Shift is left to the reload. A layout that types no Latin
 *  letters (Russian, Greek, Hindi) names the key by its place instead; a Latin
 *  one keeps its own R, wherever that sits. */
export const isRefreshCommand = (event: Pick<KeyboardEvent, 'key' | 'code' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>): boolean => {
  if (event.altKey || event.shiftKey) return false
  if (event.key === 'F5') return !event.metaKey && !event.ctrlKey
  const letter = /^[\x20-\x7e]$/.test(event.key) ? event.key.toLowerCase() === 'r' : event.key.length === 1 && event.code === 'KeyR'
  return letter && event.metaKey !== event.ctrlKey
}

export const onRefreshCommand = (run: () => void): (() => void) => {
  const onKey = (event: KeyboardEvent) => {
    if (!isRefreshCommand(event)) return
    event.preventDefault()
    if (!event.repeat) run()
  }
  window.addEventListener('keydown', onKey)
  return () => window.removeEventListener('keydown', onKey)
}
