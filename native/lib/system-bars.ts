import { Capacitor, SystemBars } from '@capacitor/core'

/** The slice of the SystemBars plugin immersive viewing needs. */
export type SystemBarsController = Pick<typeof SystemBars, 'hide' | 'show'>

/** Immersive viewing on Android (parity A3): while a gallery is open the
 *  photographs own the whole screen; leaving the gallery brings the system
 *  bars back. Android-only by design — on iOS the viewer never hid the bars
 *  and nothing here touches that. The WebView plugin is a no-op in the
 *  browser preview, and a rejected native call must never break viewing, so
 *  failures are swallowed by design. */
export const setAndroidImmersiveViewing = async (
  open: boolean,
  controller: SystemBarsController = SystemBars,
  platform: string = Capacitor.getPlatform(),
): Promise<void> => {
  if (platform !== 'android') return
  try {
    if (open) await controller.hide()
    else await controller.show()
  } catch {
    // No immersive surface is better than a broken viewer.
  }
}
