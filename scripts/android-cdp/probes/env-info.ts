import type { Page } from '@playwright/test'
import { deviceFacts } from '../adb'

export const name = 'env-info'

export const run = async (page: Page, serial: string) => ({
  ...deviceFacts(serial),
  ...(await page.evaluate(() => ({
    userAgent: navigator.userAgent,
    devicePixelRatio: window.devicePixelRatio,
    viewport: { innerWidth: window.innerWidth, innerHeight: window.innerHeight },
    screen: { width: screen.width, height: screen.height },
    visualViewport: visualViewport ? { width: visualViewport.width, height: visualViewport.height, scale: visualViewport.scale } : null,
    url: location.href,
    platform: (window as unknown as { Capacitor?: { getPlatform(): string } }).Capacitor?.getPlatform?.(),
  }))),
})