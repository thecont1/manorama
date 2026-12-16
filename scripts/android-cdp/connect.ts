import { chromium, type Browser, type Page } from '@playwright/test'
import { adb, appPid, pickSocket } from './adb'

export type Session = { browser: Browser; page: Page; release: () => Promise<void> }

/** Attaches to the app's live WebView. The forward is ours for the run and
 *  is removed on release, so a later run never inherits a stale mapping. */
export const connect = async (serial: string, port: number): Promise<Session> => {
  const socket = pickSocket(adb(['shell', 'cat', '/proc/net/unix'], serial), appPid(serial))
  // --no-rebind: a port another session already owns must fail here, not be
  // silently taken over and then removed by our cleanup.
  adb(['forward', '--no-rebind', `tcp:${port}`, `localabstract:${socket}`], serial)
  let browser: Browser | undefined
  try {
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
    const page = browser.contexts().flatMap((context) => context.pages()).find((candidate) => !candidate.url().startsWith('devtools'))
    if (!page) throw new Error('the WebView exposes no page')
    const held = browser
    return {
      browser: held,
      page,
      release: async () => {
        // close() on a CDP connection detaches; it does not stop the app.
        await held.close().catch(() => {})
        try { adb(['forward', '--remove', `tcp:${port}`], serial) } catch { /* already gone */ }
      },
    }
  } catch (error) {
    await browser?.close().catch(() => {})
    try { adb(['forward', '--remove', `tcp:${port}`], serial) } catch { /* already gone */ }
    throw error
  }
}