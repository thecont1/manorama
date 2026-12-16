import type { Page } from '@playwright/test'
import { adb, appPid, parseMeminfo } from '../adb'

export const name = 'memory'

export const run = async (page: Page, serial: string) => {
  const js = await page.evaluate(() => {
    const m = (performance as unknown as { memory?: { jsHeapSizeLimit: number; totalJSHeapSize: number; usedJSHeapSize: number } }).memory
    return { performanceMemory: m ? { jsHeapSizeLimit: m.jsHeapSizeLimit, totalJSHeapSize: m.totalJSHeapSize, usedJSHeapSize: m.usedJSHeapSize } : null, images: document.images.length, frames: document.querySelectorAll('[data-frame], .viewer-frame').length }
  })
  const pid = appPid(serial)
  const dump = pid ? adb(['shell', 'dumpsys', 'meminfo', String(pid)], serial) : ''
  const { totalPssKb, rowsKb } = parseMeminfo(dump)
  return { ...js, pid, totalPssKb, meminfoKb: rowsKb, meminfoAvailable: dump.length > 0 }
}